import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { AiJobError, AiJobs, type AiJobSettings } from '../src/analysis/ai-jobs.ts';
import { analyzeChapter } from '../src/analysis/ai-provider.ts';
import { getReadingHints } from '../src/analysis/reading-hints.ts';
import { loadConfig } from '../src/config.ts';
import { createDatabase, listBooks, withImmediateTransaction } from '../src/db.ts';

const empty = { characters: [], dialogue: [] };
const emptyReading = { breaks: [], pronunciations: [] };
const reading = { breaks: [], pronunciations: [
  { source: 'text', passage: 1, quote: '曾', occurrence: 1, pinyin: ['zeng1'], replacement: null },
] };
const usage = { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 };
const complete = (value: unknown) => Response.json({ choices: [{ message: { content: JSON.stringify(value) } }], usage });
const truncated = () => Response.json({ choices: [{ finish_reason: 'length', message: { content: '{' } }], usage });

function database(path = ':memory:') {
  return createDatabase(loadConfig({ PBS_DB_PATH: path, PBS_DEMO_MODE: '1' }));
}

function fixture(db: ReturnType<typeof database>, text: string) {
  const bookId = listBooks(db)[0].id;
  const adminId = db.prepare("SELECT id FROM users WHERE role = 'admin' LIMIT 1").get()!.id as string;
  db.prepare('DELETE FROM chapters WHERE book_id = ? AND ordinal <> 1').run(bookId);
  db.prepare("UPDATE chapters SET title = '曾牛', text = ?, content_hash = 'test-chapter' WHERE book_id = ?").run(text, bookId);
  return { bookId, adminId };
}

function models(account: string) {
  const selected = { account_id: account, model_id: 'model-1' };
  const settings: AiJobSettings = {
    getDefault: () => selected,
    checkBookAccess: () => true,
    resolveModel: (accountId, modelId) => ({ baseUrl: 'https://fixture.invalid/v1', modelId, structured: true, connectionKey: accountId }),
  };
  return { settings, selected };
}

function request(init?: RequestInit): { model: string; input: { heading: string | null; passages: Array<{ id: number; start: number }> }; prompt: string } {
  const body = JSON.parse(init!.body as string);
  return { model: body.model, input: JSON.parse(body.messages[1].content), prompt: body.messages[0].content };
}

async function waitFor<T extends { status: string }>(get: () => T | null, status: string): Promise<T> {
  for (let n = 0; n < 400; n++) {
    const result = get();
    if (result?.status === status) return result;
    await delay(5);
  }
  assert.fail(`expected ${status}, got ${JSON.stringify(get())}`);
}

test('one ordinary call persists both outputs and derives only same-job, role-compatible published hints', async (t) => {
  using db = database();
  const { bookId, adminId } = fixture(db, '曾牛说话。');
  const { settings } = models('combined-test');
  const jobs = new AiJobs(db, settings, { analyzeChapter, minStartIntervalMs: 0 });
  const first = { ...empty, dialogue: [{ passage: 1, quote: '曾牛说话。', character_name: '曾牛' }],
    characters: [{ name: '曾牛', evidence: [{ passage: 1, quote: '曾牛' }] }], reading };
  const outputs = [first, { ...empty, reading: emptyReading }];
  const fetch = t.mock.method(globalThis, 'fetch', async (_url: string | URL | Request, init?: RequestInit) => {
    const { input } = request(init);
    assert.equal(input.heading, '曾牛');
    assert.equal(input.passages[0].start, 0);
    return complete(outputs.shift());
  });
  try {
    const one = jobs.start(bookId, adminId);
    await waitFor(() => jobs.get(one.id), 'ready');
    const progressive = `progressive:${one.id}`;
    assert.equal(getReadingHints(db, bookId, 1, progressive).pronunciations[0].original, '曾');
    assert.equal(jobs.usage('combined-test', '').calls, 1);
    const original = jobs.result(one.id)!.candidate;
    const revision = jobs.saveRevision(one.id, { userId: adminId, publish: true, ...original })!;
    assert.deepEqual(getReadingHints(db, bookId, 1, revision.id), getReadingHints(db, bookId, 1, progressive));
    const edited = jobs.saveRevision(one.id, { userId: adminId, publish: true, baseRevisionId: revision.id,
      ...original, dialogue: original.dialogue.map((line) => ({ ...line, characterId: null })) })!;
    assert.equal(getReadingHints(db, bookId, 1, edited.id).status, 'missing');
    assert.equal(getReadingHints(db, bookId, 1, null).status, 'missing');
    const two = jobs.start(bookId, adminId);
    await waitFor(() => jobs.get(two.id), 'ready');
    assert.equal(jobs.getCastAnalysis(bookId)?.id, edited.id);
    assert.equal(getReadingHints(db, bookId, 1, revision.id).pronunciations.length, 1);
    assert.equal(getReadingHints(db, bookId, 1, `progressive:${two.id}`).pronunciations.length, 0);
    assert.equal(fetch.mock.callCount(), 2);
    db.prepare('UPDATE books SET content_version = content_version + 1 WHERE id = ?').run(bookId);
    assert.equal(getReadingHints(db, bookId, 1, revision.id).status, 'missing');
  } finally { jobs.close(); }
});

test('legacy character checkpoints lead to reading-only gaps and supplement checkpoints survive restart and model switch', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pbs-reading-jobs-'));
  const path = join(dir, 'db.sqlite');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { settings, selected } = models('reading-restart');
  const options = { analyzeChapter, autoStart: false, minStartIntervalMs: 0, retryBaseDelayMs: 30_000 };
  const seen: Array<[string, number]> = [];
  let phase = 0;
  t.mock.method(globalThis, 'fetch', async (_url: string | URL | Request, init?: RequestInit) => {
    const { model, input, prompt } = request(init);
    const firstPassage = input.passages[0].id;
    seen.push([model, firstPassage]);
    if (phase === 0) return complete({ ...empty, reading: emptyReading });
    assert.match(prompt, /^输出完整 JSON 对象/);
    if (firstPassage === 3 && phase === 1) return truncated();
    return complete({ characters: 'irrelevant', dialogue: 'irrelevant', reading: firstPassage === 1 ? reading : emptyReading });
  });
  let taskId: string;
  let baseId: string;
  let bookId: string;
  {
    using db = database(path);
    const fixtureData = fixture(db, `曾${'甲'.repeat(4_199)}`);
    bookId = fixtureData.bookId;
    const { adminId } = fixtureData;
    const jobs = new AiJobs(db, settings, options);
    try {
      const ordinary = jobs.start(bookId, adminId);
      const chapterId = db.prepare('SELECT id FROM chapters WHERE book_id = ?').get(bookId)!.id as string;
      db.prepare('INSERT INTO ai_analysis_chunks (job_id, chapter_id, chunk_index, candidate_json) VALUES (?, ?, 0, ?)')
        .run(ordinary.id, chapterId, JSON.stringify(empty));
      jobs.startScheduler();
      await waitFor(() => jobs.get(ordinary.id), 'ready');
      assert.deepEqual(seen, [['model-1', 9]]);
      baseId = `progressive:${ordinary.id}`;
      assert.equal(getReadingHints(db, bookId, 1, baseId).status, 'partial');
      phase = 1;
      taskId = jobs.readingJobs.start(bookId, adminId, 1, 1).id;
      assert.throws(() => jobs.start(bookId, adminId), { code: 'active_job_exists', status: 409 });
      for (let i = 0; i < 400 && !jobs.readingJobs.get(taskId)?.retry_at; i++) await delay(5);
      assert.equal(jobs.readingJobs.get(taskId)?.error, 'invalid_output');
      assert.equal(db.prepare("SELECT count(*) AS n FROM tts_reading_checkpoints WHERE task_kind = 'supplement'").get()!.n, 1);
      assert.equal(getReadingHints(db, bookId, 1, baseId).pronunciations.length, 0);
    } finally { jobs.close(); }
  }
  phase = 2;
  selected.model_id = 'model-2';
  using db = database(path);
  const jobs = new AiJobs(db, settings, { ...options, autoStart: true });
  try {
    const finished = await waitFor(() => jobs.readingJobs.get(taskId), 'ready');
    assert.deepEqual([finished.completed, finished.total], [1, 1]);
    assert.equal(jobs.getCastAnalysis(bookId)?.id, baseId);
    assert.deepEqual(seen, [['model-1', 9], ['model-1', 1], ['model-1', 3], ['model-2', 3], ['model-2', 5], ['model-2', 7]]);
    assert.equal(getReadingHints(db, bookId, 1, baseId).status, 'ready');
    assert.equal(getReadingHints(db, bookId, 1, baseId).pronunciations[0].original, '曾');
    assert.equal(jobs.usage('reading-restart', '', 'model-1').calls, 3);
    assert.equal(jobs.usage('reading-restart', '', 'model-2').calls, 3);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(db.prepare('PRAGMA integrity_check').get()!.integrity_check, 'ok');
  } finally { jobs.close(); }
});

test('pause, cancel and automatic enqueue respect a reading request’s outstanding lease', async (t) => {
  using db = database();
  const { bookId, adminId } = fixture(db, '曾牛。');
  const { settings } = models('reading-cancel');
  const requestStarted = Promise.withResolvers<void>();
  const provider = Promise.withResolvers<Response>();
  let count = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    if (++count === 1) {
      requestStarted.resolve();
      return provider.promise;
    }
    return complete({ ...empty, reading: emptyReading });
  });
  const jobs = new AiJobs(db, settings, { analyzeChapter, minStartIntervalMs: 0 });
  try {
    assert.throws(() => jobs.readingJobs.start(bookId, 'missing-user', 1, 1), { code: 'book_not_authorized', status: 403 });
    const { id } = jobs.readingJobs.start(bookId, adminId, 1, 1);
    await requestStarted.promise;
    assert.equal(jobs.readingJobs.action(id, 'pause')?.status, 'paused');
    assert.equal(jobs.readingJobs.action(id, 'resume')?.status, 'queued');
    assert.equal(jobs.readingJobs.action(id, 'cancel')?.status, 'canceled');
    assert.throws(() => jobs.readingJobs.start(bookId, adminId, 1, 1), { code: 'active_job_exists' });
    assert.throws(() => jobs.start(bookId, adminId), { code: 'active_job_exists' });
    assert.equal(jobs.enqueueAutomatic(bookId, adminId), null);
    assert.equal(db.prepare('SELECT count(*) AS n FROM ai_analysis_deferred').get()!.n, 1);
    provider.resolve(complete({ reading }));
    await waitFor(() => jobs.list(bookId)[0] ?? null, 'ready');
    assert.equal(count, 2);
    assert.equal(db.prepare('SELECT count(*) AS n FROM ai_analysis_usage WHERE job_id = ?').get(id)!.n, 1);
    assert.equal(db.prepare('SELECT count(*) AS n FROM tts_reading_hints WHERE job_id = ?').get(id)!.n, 0);
  } finally { jobs.close(); }
});

test('reading results arriving after a new review revision are billed and fenced', async (t) => {
  using db = database();
  const { bookId, adminId } = fixture(db, '曾牛。');
  const { settings } = models('reading-revision-fence');
  const started = Promise.withResolvers<void>();
  const provider = Promise.withResolvers<Response>();
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    if (++calls === 1) return complete(empty);
    started.resolve();
    return provider.promise;
  });
  const jobs = new AiJobs(db, settings, { analyzeChapter, minStartIntervalMs: 0 });
  try {
    const ordinary = jobs.start(bookId, adminId);
    await waitFor(() => jobs.get(ordinary.id), 'ready');
    const task = jobs.readingJobs.start(bookId, adminId, 1, 1);
    await started.promise;
    const revision = jobs.saveRevision(ordinary.id, { userId: adminId, publish: true, patch: {} })!;
    provider.resolve(complete({ reading }));
    const failed = await waitFor(() => jobs.readingJobs.get(task.id), 'failed');
    assert.equal(failed.error, 'revision_conflict');
    assert.equal(getReadingHints(db, bookId, 1, revision.id).pronunciations.length, 0);
    assert.equal(getReadingHints(db, bookId, 1, `progressive:${ordinary.id}`).pronunciations.length, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM ai_analysis_usage WHERE job_id = ?').get(task.id)!.n, 1);
    assert.throws(() => jobs.readingJobs.action(task.id, 'retry'), { code: 'revision_conflict' });
  } finally { jobs.close(); }
});

test('reading enqueue joins an outer command transaction and returns task actions', () => {
  using db = database();
  const { bookId, adminId } = fixture(db, '曾牛。');
  const { settings } = models('reading-command');
  const jobs = new AiJobs(db, settings, { analyzeChapter, autoStart: false });
  try {
    let id: string | undefined;
    assert.throws(() => withImmediateTransaction(db, () => {
      const job = jobs.readingJobs.start(bookId, adminId, 1, 1);
      id = job.id;
      assert.equal(job.book_id, bookId);
      assert.deepEqual(job.actions, ['pause', 'cancel']);
      assert.deepEqual(jobs.readingJobs.get(id), job);
      throw new Error('command rolled back');
    }), /command rolled back/u);
    assert.equal(jobs.readingJobs.get(id!), null);
    const job = withImmediateTransaction(db, () => jobs.readingJobs.start(bookId, adminId, 1, 1));
    assert.deepEqual(jobs.readingJobs.action(job.id, 'pause')?.actions, ['resume', 'cancel']);
    assert.equal(jobs.readingJobs.get(job.id)?.book_id, bookId);
  } finally { jobs.close(); }
});

test('first-block quota records account scope and rechecks the live selection before its next request', async (t) => {
  using db = database();
  const { bookId, adminId } = fixture(db, '曾牛。');
  const { settings, selected } = models('reading-quota-old');
  const checks: string[] = [];
  const fetch = t.mock.method(globalThis, 'fetch', async () => complete({ reading }));
  const jobs = new AiJobs(db, settings, { analyzeChapter, minStartIntervalMs: 0, retryBaseDelayMs: 30_000,
    checkQuota(selection) {
      checks.push(selection.accountId);
      if (selection.accountId === 'reading-quota-old') throw new AiJobError('quota_exceeded');
    },
  });
  try {
    const { id } = jobs.readingJobs.start(bookId, adminId, 1, 1);
    await waitFor(() => jobs.readingJobs.get(id), 'waiting_quota');
    const row = db.prepare('SELECT retry_account_id, retry_model_id FROM tts_reading_jobs WHERE id = ?').get(id)!;
    assert.equal(row.retry_account_id, 'reading-quota-old');
    assert.equal(row.retry_model_id, null);
    assert.equal(fetch.mock.callCount(), 0);
    selected.model_id = 'model-2';
    jobs.modelSelectionChanged();
    await delay(20);
    assert.equal(jobs.readingJobs.get(id)?.status, 'waiting_quota');
    assert.deepEqual(checks, ['reading-quota-old']);
    selected.account_id = 'reading-quota-new';
    jobs.modelSelectionChanged();
    await waitFor(() => jobs.readingJobs.get(id), 'ready');
    assert.equal(fetch.mock.callCount(), 1);
    assert.deepEqual(checks, ['reading-quota-old', 'reading-quota-new']);
    assert.equal(getReadingHints(db, bookId, 1, null).pronunciations.length, 1);
    assert.equal(jobs.getCastAnalysis(bookId), null);
  } finally { jobs.close(); }
});
