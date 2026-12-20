import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { AiJobError, AiJobs, type AiJobSettings } from '../src/analysis/ai-jobs.ts';
import { analyzeChapter, readingInputs } from '../src/analysis/ai-provider.ts';
import { getReadingHints, parseReading, readingStructureVersion, saveReadingHint } from '../src/analysis/reading-hints.ts';
import { loadConfig } from '../src/config.ts';
import { createDatabase, listBooks, withImmediateTransaction } from '../src/db.ts';

const empty = { characters: [], dialogue: [] };
const emptyReading = { breaks: [], pronunciations: [], expressions: [] };
const reading = { ...emptyReading, pronunciations: [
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

test('numbered speakers and expression slices survive persistence across chapter requests', async t => {
  using db = database();
  const speech = ['风吹过长桥。'.repeat(130), '灯光亮了。'.repeat(150), '后来我们回去了。'].join('\n　');
  const { bookId, adminId } = fixture(db, '曾牛说：“' + speech + '”');
  const { settings } = models('turns-test');
  const jobs = new AiJobs(db, settings, { analyzeChapter, minStartIntervalMs: 0 });
  const calls = t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    const input = JSON.parse(JSON.parse(String(init.body)).messages[1].content);
    assert.ok(input.passages);
    return complete({ reading: emptyReading,
      characters: input.heading ? [{name:'曾牛',evidence:[{passage:1,quote:'曾牛'}]}] : [],
      dialogue: input.dialogueTargets.map(({id}: {id:number}) => ({id,speaker:'曾牛',tags:['轻声']})) });
  });
  try {
    const {id} = jobs.start(bookId,adminId);
    await waitFor(() => jobs.get(id),'ready');
    const {characters,dialogue} = jobs.result(id)!.candidate;
    assert.equal(dialogue.length,1);
    assert.equal(dialogue[0]!.characterId,characters[0]!.id);
    assert.equal(dialogue[0]!.quote,speech);
    const hints = getReadingHints(db,bookId,1,'progressive:' + id);
    assert.equal(hints.status,'ready');
    assert.equal(hints.expressions!.at(-1)!.end,dialogue[0]!.end);
    assert.ok(hints.expressions!.every(e=>e.expression.volume==='soft'));
    assert.ok(calls.mock.callCount() >= 2);
  } finally { jobs.close(); }
});

test('one ordinary call persists both outputs and derives only same-job, role-compatible published hints', async (t) => {
  using db = database();
  const { bookId, adminId } = fixture(db, '曾牛低声道：“走吧！”');
  const { settings } = models('combined-test');
  const jobs = new AiJobs(db, settings, { analyzeChapter, minStartIntervalMs: 0 });
  const first = { ...empty, dialogue: [{ passage: 1, quote: '走吧！', character_name: '曾牛' }],
    characters: [{ name: '曾牛', evidence: [{ passage: 1, quote: '曾牛' }] }], reading: { ...reading, expressions: [
      { source: 'text', passage: 1, quote: '走吧！', occurrence: 1, expression: { volume: 'soft' },
        evidence: [{ source: 'text', passage: 1, quote: '低声道', occurrence: 1 }] },
    ] } };
  // The second response deliberately rejects the candidate instead of omitting an expected ID.
  const outputs = [first, { ...empty, dialogue: [{ id: 2, kind: 'narration' }], reading: emptyReading }];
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
    assert.deepEqual(getReadingHints(db, bookId, 1, progressive).expressions, [{ start: 7, end: 10,
      expression: { volume: 'soft' }, evidence: [{ start: 2, end: 5 }], origin: 'ai' }]);
    assert.equal(jobs.usage('combined-test', '').calls, 1);
    const original = jobs.result(one.id)!.candidate;
    assert.equal(Object.hasOwn(original.dialogue[0], 'expression'), false);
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
  const supplementReading = { ...reading, expressions: [{ source: 'text', passage: 1, quote: '等等！', occurrence: 1,
    expression: { delivery: 'whisper' }, evidence: [{ source: 'text', passage: 1, quote: '曾牛悄声说', occurrence: 1 }] }] };
  t.mock.method(globalThis, 'fetch', async (_url: string | URL | Request, init?: RequestInit) => {
    const { model, input, prompt } = request(init);
    const firstPassage = input.passages[0].id;
    seen.push([model, firstPassage]);
    if (phase === 0) return complete({ ...empty, reading: emptyReading });
    assert.match(prompt, /^输出完整 JSON 对象/);
    if (firstPassage === 3 && phase === 1) return truncated();
    return complete({ characters: 'irrelevant', dialogue: 'irrelevant', reading: firstPassage === 1 ? supplementReading : emptyReading });
  });
  let taskId: string;
  let baseId: string;
  let bookId: string;
  {
    using db = database(path);
    const prefix = '曾牛悄声说：“等等！”';
    const fixtureData = fixture(db, prefix + '甲'.repeat(4_200 - prefix.length));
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
      assert.equal(jobs.readingJobs.get(taskId)?.error, 'output_limit');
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
    assert.deepEqual(getReadingHints(db, bookId, 1, baseId).expressions, [{ start: 7, end: 10,
      expression: { delivery: 'whisper' }, evidence: [{ start: 0, end: 5 }], origin: 'ai' }]);
    assert.equal(jobs.usage('reading-restart', '', 'model-1').calls, 3);
    assert.equal(jobs.usage('reading-restart', '', 'model-2').calls, 3);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(db.prepare('PRAGMA integrity_check').get()!.integrity_check, 'ok');
  } finally { jobs.close(); }
});

test('legacy hints keep pronunciation and break suggestions and only an explicit supplement adds expression coverage', async (t) => {
  using db = database();
  const { bookId, adminId } = fixture(db, '曾牛低声道：“走吧！”');
  const { settings } = models('legacy-expression');
  const ordinaryReading = { breaks: [{ source: 'text', passage: 1, quote: '低声道：', occurrence: 1, kind: 'pause' }],
    pronunciations: reading.pronunciations };
  const expression = { source: 'text', passage: 1, quote: '走吧！', occurrence: 1, expression: { volume: 'soft' },
    evidence: [{ source: 'text', passage: 1, quote: '低声道', occurrence: 1 }] };
  let calls = 0;
  const fetch = t.mock.method(globalThis, 'fetch', async (_url: string | URL | Request, init?: RequestInit) => {
    if (++calls === 1) return complete({ ...empty, reading: ordinaryReading });
    assert.match(request(init).prompt, /^输出完整 JSON 对象/);
    return complete({ reading: { ...emptyReading, expressions: [expression] } });
  });
  const jobs = new AiJobs(db, settings, { analyzeChapter, minStartIntervalMs: 0 });
  try {
    const ordinary = jobs.start(bookId, adminId);
    await waitFor(() => jobs.get(ordinary.id), 'ready');
    const progressive = `progressive:${ordinary.id}`;
    const partial = getReadingHints(db, bookId, 1, progressive);
    assert.equal(partial.expressions, undefined);
    assert.equal(partial.status, 'partial');
    assert.equal(partial.pronunciations.length, 1);
    assert.equal(partial.breaks.length, 1);
    assert.equal(fetch.mock.callCount(), 1);
    // Represent a persisted v1 row, including its original readiness and unrelated input digest.
    db.prepare(`UPDATE tts_reading_hints SET structure_version = 1, input_digest = 'legacy-input', status = 'ready',
      hints_json = json_set(hints_json, '$.digest', 'legacy-input', '$.status', 'ready') WHERE job_id = ?`).run(ordinary.id);
    const legacy = { ...partial, legacyReady: true };
    assert.deepEqual(getReadingHints(db, bookId, 1, progressive), legacy);
    const revision = jobs.saveRevision(ordinary.id, { userId: adminId, publish: true, patch: {} })!;
    assert.deepEqual(getReadingHints(db, bookId, 1, revision.id), legacy);
    const supplement = jobs.readingJobs.start(bookId, adminId, 1, 1);
    await waitFor(() => jobs.readingJobs.get(supplement.id), 'ready');
    const hints = getReadingHints(db, bookId, 1, revision.id);
    assert.deepEqual(hints.breaks, partial.breaks);
    assert.deepEqual(hints.pronunciations, partial.pronunciations);
    assert.deepEqual(hints.expressions, [{ start: 7, end: 10, expression: { volume: 'soft' },
      evidence: [{ start: 2, end: 5 }], origin: 'ai' }]);
    assert.equal(hints.status, 'ready');
    assert.deepEqual(getReadingHints(db, bookId, 1, progressive), legacy);
    const again = jobs.readingJobs.start(bookId, adminId, 1, 1);
    await waitFor(() => jobs.readingJobs.get(again.id), 'ready');
    assert.equal(fetch.mock.callCount(), 2);
    assert.equal(jobs.usage('legacy-expression', '').calls, 2);
  } finally { jobs.close(); }
});

test('unversioned short role checkpoints retain old verified reading marks without automatically requesting expression', async (t) => {
  using db = database();
  const { bookId, adminId } = fixture(db, '曾牛。');
  const { settings } = models('legacy-short-expression');
  const fetch = t.mock.method(globalThis, 'fetch', async () => complete({ ...empty, reading: emptyReading }));
  const jobs = new AiJobs(db, settings, { autoStart: false, analyzeChapter, minStartIntervalMs: 0 });
  try {
    const ordinary = jobs.start(bookId, adminId);
    const chapter = db.prepare('SELECT id, ordinal, title, text FROM chapters WHERE book_id = ?').get(bookId) as
      { id: string; ordinal: number; title: string; text: string };
    const [input] = readingInputs(chapter);
    const legacy = { ...parseReading(reading, chapter, input), digest: 'previous-protocol', expressions: undefined };
    db.prepare('INSERT INTO ai_analysis_chunks (job_id, chapter_id, chunk_index, candidate_json) VALUES (?, ?, ?, ?)')
      .run(ordinary.id, chapter.id, input.index, JSON.stringify(empty));
    db.prepare(`INSERT INTO tts_reading_checkpoints (task_kind, task_id, chapter_id, chunk_index, input_digest, structure_version,
      book_id, result_json, account_id, model_id) VALUES ('analysis', ?, ?, ?, ?, 1, ?, ?, ?, ?)`)
      .run(ordinary.id, chapter.id, input.index, legacy.digest, bookId, JSON.stringify(legacy), 'legacy-short-expression', 'model-1');
    jobs.startScheduler();
    await waitFor(() => jobs.get(ordinary.id), 'ready');
    const hints = getReadingHints(db, bookId, 1, `progressive:${ordinary.id}`);
    assert.equal(hints.pronunciations[0].original, '曾');
    assert.equal(hints.expressions, undefined);
    assert.equal(hints.status, 'partial');
    assert.equal(fetch.mock.callCount(), 0);
  } finally { jobs.close(); }
});

test('an old supplement resumes its v1 checkpoints and ready hints without paying again for missing expressions', async (t) => {
  using db = database();
  const { bookId, adminId } = fixture(db, `曾${'甲'.repeat(1_000)}`);
  const { settings } = models('old-supplement-expression');
  const fetch = t.mock.method(globalThis, 'fetch', async () => complete({ reading: emptyReading }));
  const options = { autoStart: false, analyzeChapter, minStartIntervalMs: 0 };
  const previous = new AiJobs(db, settings, options);
  const task = previous.readingJobs.start(bookId, adminId, 1, 1);
  const chapter = db.prepare('SELECT id, ordinal, title, text, content_hash FROM chapters WHERE book_id = ?').get(bookId) as
    { id: string; ordinal: number; title: string; text: string; content_hash: string };
  const book = db.prepare('SELECT id AS book_id, content_version, content_hash FROM books WHERE id = ?').get(bookId) as
    { book_id: string; content_version: number; content_hash: string };
  const [first, second] = readingInputs(chapter);
  const checkpoint = { ...parseReading(reading, chapter, first), digest: 'v1-first', expressions: undefined };
  db.prepare(`INSERT INTO tts_reading_checkpoints (task_kind, task_id, chapter_id, chunk_index, input_digest, structure_version,
    book_id, result_json, account_id, model_id) VALUES ('supplement', ?, ?, ?, ?, 1, ?, ?, ?, ?)`)
    .run(task.id, chapter.id, first.index, checkpoint.digest, bookId, JSON.stringify(checkpoint), 'old-supplement-expression', 'model-1');
  const hint = { ...parseReading(emptyReading, chapter, second), digest: 'v1-second', expressions: undefined };
  saveReadingHint(db, 'supplement', { ...book, id: 'old-task', base_analysis_id: null }, chapter, hint, {}, 1);
  previous.close();
  db.exec('ALTER TABLE tts_reading_jobs DROP COLUMN structure_version');
  const jobs = new AiJobs(db, settings, { ...options, autoStart: true });
  try {
    await waitFor(() => jobs.readingJobs.get(task.id), 'ready');
    assert.equal(fetch.mock.callCount(), 0);
    const hints = getReadingHints(db, bookId, 1, null);
    assert.equal(hints.expressions, undefined);
    assert.equal(hints.status, 'partial');
    assert.equal(hints.pronunciations[0].original, '曾');
    const supplement = jobs.readingJobs.start(bookId, adminId, 1, 1);
    await waitFor(() => jobs.readingJobs.get(supplement.id), 'ready');
    assert.equal(fetch.mock.callCount(), 2);
    assert.deepEqual(getReadingHints(db, bookId, 1, null).expressions, []);
    assert.equal(getReadingHints(db, bookId, 1, null).pronunciations[0].original, '曾');
  } finally { jobs.close(); }
});

test('role checkpoints fence same-index input or version changes and repeated saves record usage once', async (t) => {
  using db = database();
  const { bookId, adminId } = fixture(db, '甲'.repeat(2_001));
  const { settings } = models('expression-checkpoint');
  const seen: number[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string | URL | Request, init?: RequestInit) => {
    const { input } = request(init);
    seen.push(input.passages[0].id);
    return complete({ ...empty, reading: emptyReading });
  });
  const jobs = new AiJobs(db, settings, { autoStart: false, minStartIntervalMs: 0,
    analyzeChapter: (input) => analyzeChapter({ ...input, checkpoint: {
      get: input.checkpoint.get,
      save(index, candidate, usage) {
        input.checkpoint.save(index, candidate, usage);
        input.checkpoint.save(index, candidate, usage);
      },
    } }),
  });
  try {
    const ordinary = jobs.start(bookId, adminId);
    const chapter = db.prepare('SELECT id, ordinal, title, text FROM chapters WHERE book_id = ?').get(bookId) as
      { id: string; ordinal: number; title: string; text: string };
    const [first, second, third] = readingInputs(chapter);
    const stale = { ...empty, dialogue: [{ start: 0, end: 1, quote: '甲', character_name: null }] };
    const insert = db.prepare(`INSERT INTO ai_analysis_chunks (job_id, chapter_id, chunk_index, candidate_json, input_digest, structure_version)
      VALUES (?, ?, ?, ?, ?, ?)`);
    insert.run(ordinary.id, chapter.id, first.index, JSON.stringify(stale), 'different-context', readingStructureVersion);
    insert.run(ordinary.id, chapter.id, second.index, JSON.stringify(stale), second.digest, readingStructureVersion - 1);
    insert.run(ordinary.id, chapter.id, third.index, JSON.stringify(empty), third.digest, readingStructureVersion);
    jobs.startScheduler();
    await waitFor(() => jobs.get(ordinary.id), 'ready');
    assert.deepEqual(seen, [1, 3]);
    assert.deepEqual(jobs.result(ordinary.id)!.candidate.dialogue, []);
    assert.equal(jobs.usage('expression-checkpoint', '').calls, 2);
    assert.equal(getReadingHints(db, bookId, 1, `progressive:${ordinary.id}`).status, 'partial');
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
