import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { AiJobError, AiJobs, type AiChapterInput, type AiJobOptions, type AiJobSettings, type AiJobStatus } from '../src/analysis/ai-jobs.ts';
import { CharacterBriefs } from '../src/analysis/character-briefs.ts';
import { AiSettings } from '../src/analysis/ai-settings.ts';
import { AiProviderError, analyzeChapter, deferAiAccount } from '../src/analysis/ai-provider.ts';
import { updateBook } from '../src/admin.ts';
import { loadConfig } from '../src/config.ts';
import { createDatabase, listBooks } from '../src/db.ts';
import { ProviderConfigStore } from '../src/provider-config-store.ts';
import { BookCast } from '../src/tts/book-cast.ts';

function settingsFixture() {
  const state = { account: 'account', model: 'model', enabled: true, configured: true, targetHash: 'target-1' };
  const settings: AiJobSettings = {
    getDefault: () => state.configured ? { account_id: state.account, model_id: state.model } : null,
    resolveModel: (account, modelId) => state.enabled ? {
      baseUrl: 'https://example.invalid/v1', apiKey: 'fixture-value',
      modelId, structured: true, connectionKey: `${account}:${state.targetHash}`,
    } : null,
  };
  return { state, settings };
}

function fixture(options: AiJobOptions, dbPath = ':memory:') {
  const db = createDatabase(loadConfig({ PBS_DB_PATH: dbPath, PBS_DEMO_MODE: '1' }));
  const book = listBooks(db).find((value) => value.ageMin === null)!;
  const { state, settings } = settingsFixture();
  const jobs = new AiJobs(db, settings, options);
  return { db, book, jobs, state, close() { jobs.close(); db.close(); } };
}

async function waitFor(jobs: AiJobs, id: string, status: AiJobStatus, error?: string, retryCount?: number) {
  for (let attempts = 0; attempts < 400; attempts++) {
    const job = jobs.get(id);
    if (job?.status === status && (error === undefined || job.error === error)
      && (retryCount === undefined || job.retryCount === retryCount)) return job;
    await delay(5);
  }
  assert.fail(`expected ${status}, got ${JSON.stringify(jobs.get(id))}`);
}

function grounded(input: AiChapterInput, name = '林青', aliases: string[] = []) {
  const { chapter, beforeRequest } = input;
  beforeRequest();
  const start = chapter.text.lastIndexOf('\n') + 1;
  const quote = chapter.text.slice(start);
  const span = { start, end: chapter.text.length, quote };
  return {
    characters: [{ name, aliases, gender: 'female', age: '约二十岁', personality: ['谨慎'], confidence: 0.8, evidence: [span] }],
    dialogue: [{ ...span, character_name: name }],
  };
}

const usage = { input_tokens: 8, output_tokens: 2, total_tokens: 10, calls: 1 };

test('automatic briefs follow full coverage and reuse unchanged inputs across runs and reads', async t => {
  let briefs: CharacterBriefs;
  let calls = 0;
  const observations: unknown[] = [];
  const f = fixture({
    async analyzeChapter(input) {
      if (input.chapter.ordinal === 2) {
        observations.push([briefs.get(f.book).analysisIncomplete,
          f.db.prepare('SELECT count(*) n FROM book_character_briefs').get()!.n]);
      }
      return grounded(input);
    },
    onAnalysisComplete: (bookId, jobId) => briefs.schedule(bookId, jobId),
  });
  briefs = new CharacterBriefs(f.db, f.jobs, settingsFixture().settings, async ({ candidate }) => {
    assert.equal(f.db.isTransaction, false);
    calls++;
    return { characters: [{ character_id: candidate.characters[0]!.id, tier: 'main', identity: String(calls) }] };
  });
  t.after(() => { briefs.close(); f.close(); });
  const admin = String(f.db.prepare("SELECT id FROM users WHERE role='admin'").get()!.id);
  for (const round of [1, 2]) {
    const job = round === 1 ? f.jobs.start(f.book.id, admin) : f.jobs.startTarget(f.book.id, admin, {
      analysis_base: `${f.book.contentVersion}:${f.book.contentHash}`, ranges: [{ start: 2, end: 2 }],
      mode: 'rebuild', request_id: 'same-brief-input',
    });
    await waitFor(f.jobs, job.id, 'ready');
    await briefs.idle();
    assert.equal(f.jobs.getPublishedRevision(f.book.id), null);
    const result = briefs.get(f.book);
    assert.deepEqual(observations.at(-1), round === 1 ? [true, 0] : [false, 1]);
    assert.equal(result.status, 'ready');
    assert.equal(result.brief?.characters[0]?.identity, '1');
    assert.equal(result.brief?.characters[0]?.character_id, f.jobs.getCastAnalysis(f.book.id)?.read().characters[0]?.id);
    briefs.schedule(f.book.id, job.id);
    assert.equal(briefs.recover(), 0);
    await briefs.idle();
    assert.equal(calls, 1, `unchanged character input in round ${round}`);
  }
});

test('AI jobs checkpoint chapters in order and retry just the unfinished chapter', async (t) => {
  const calls: number[] = [];
  let fail = true;
  const { book, jobs, state, close } = fixture({ async analyzeChapter(input) {
    calls.push(input.chapter.ordinal);
    assert.equal(input.model.modelId, fail ? 'model' : 'new-model');
    if (input.chapter.ordinal === 2 && fail) throw { code: 'untrusted-provider-data', message: 'raw payload' };
    return { ...grounded(input), usage };
  } });
  t.after(close);
  assert.equal(jobs.getCastAnalysis(book.id), null);
  const job = jobs.start(book.id, 'admin');
  assert.equal(jobs.start(book.id, 'another-admin').id, job.id);
  assert.equal(job.status, 'queued');
  const failed = await waitFor(jobs, job.id, 'failed');
  assert.equal(failed.completedChapters, 1);
  assert.equal(failed.error, 'provider_error');
  assert.deepEqual(calls, [1, 2]);
  assert.equal(jobs.result(job.id)?.chapters.length, 1);
  const partial = jobs.adminResult(job.id, { page: 0 })!;
  assert.equal(partial.chapters.length, 1);
  fail = false;
  state.account = 'new-default';
  state.model = 'new-model';
  jobs.action(job.id, 'retry');
  const ready = await waitFor(jobs, job.id, 'ready');
  assert.equal(ready.completedChapters, 2);
  assert.equal(ready.accountId, 'new-default');
  assert.equal(ready.modelId, 'new-model');
  const afterRetry = jobs.adminResult(job.id, { page: 0 })!;
  assert.notEqual(afterRetry.resultVersion, partial.resultVersion);
  assert.equal(afterRetry.chapters.length, 2);
  assert.deepEqual(calls, [1, 2, 2]);
  assert.deepEqual(jobs.usage('account', '2000-01-01T00:00:00.000Z', 'model'), usage);
  assert.deepEqual(jobs.usage('new-default', '2000-01-01T00:00:00.000Z', 'new-model'), usage);
  const cast = jobs.getCastAnalysis(book.id)!;
  assert.equal(cast.roleSource.jobId, job.id);
  assert.deepEqual(cast.completedChapterIds, afterRetry.chapters.map(chapter => chapter.chapterId));
});

test('three unchanged status reads over a thousand chapters never load candidates, and result pages share a merge', (t) => {
  const { db, book, jobs, close } = fixture({ autoStart: false, analyzeChapter: async () => assert.fail('unexpected analysis') });
  t.after(close);
  const job = jobs.start(book.id, 'admin');
  const chapterCount = 1000;
  db.prepare('DELETE FROM ai_analysis_chapters WHERE job_id = ?').run(job.id);
  const insert = db.prepare(`INSERT INTO ai_analysis_chapters
    (job_id, chapter_id, ordinal, content_hash, candidate_json, completed_sequence) VALUES (?, ?, ?, ?, ?, ?)`);
  for (let ordinal = 1; ordinal <= chapterCount; ordinal++) {
    const chapterId = `chapter-${ordinal}`;
    const span = { chapterId, start: 0, end: 2, quote: '你好', paragraphIndex: 0, endParagraphIndex: 0 };
    const name = ordinal === 1 ? '小青' : '林青';
    insert.run(job.id, chapterId, ordinal, job.contentHash, JSON.stringify({
      characters: [{ name, aliases: ordinal === 1 ? [] : ['小青'], gender: null, age: null,
        confidence: null, personality: [], evidence: [span] }],
      dialogue: [{ ...span, speaker: name }],
    }), ordinal);
  }
  db.prepare(`UPDATE ai_analysis_jobs SET status = 'running', chapter_count = ? WHERE id = ?`).run(chapterCount + 1, job.id);
  const prepare = t.mock.method(db, 'prepare');
  const status = jobs.adminStatus(job.id)!;
  assert.equal(status.completedSequence, chapterCount);
  assert.equal(status.job.completedChapters, chapterCount);
  for (let tick = 0; tick < 3; tick++) assert.deepEqual(jobs.adminStatus(job.id), status);
  assert.equal(prepare.mock.calls.length, 4);
  assert.ok(prepare.mock.calls.every(({ arguments: [sql] }) => !/SELECT\s+chapter_id, ordinal, candidate_json|result_json/i.test(sql)));
  assert.doesNotMatch(JSON.stringify(status), /你好|characters|dialogue/);

  const first = jobs.adminResult(job.id, { page: 0 })!;
  assert.equal(first.resultVersion, status.resultVersion);
  assert.deepEqual(first.characters, [{ id: `${job.id}:1`, name: '林青' }]);
  assert.equal(first.dialogue.length, 20);
  const last = jobs.adminResult(job.id, { page: 49, characterId: first.characters[0].id })!;
  assert.equal(last.dialogue.length, 20);
  assert.equal(last.dialogue.at(-1)?.chapterId, 'chapter-1000');
  assert.equal(last.dialogue.at(-1)?.characterId, first.characters[0].id);
  assert.equal(jobs.adminResult(job.id)?.result.dialogue.length, chapterCount);
  assert.equal(prepare.mock.calls.filter(({ arguments: [sql] }) => /SELECT\s+chapter_id, ordinal, candidate_json/i.test(sql)).length, 1);
});

test('pausing fences a late response even if immediately resumed, and cancel prevents saving it', async (t) => {
  const entered = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const pending = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const signals: AbortSignal[] = [];
  const { book, jobs, close } = fixture({ async analyzeChapter(input) {
    const index = signals.push(input.signal) - 1;
    const output = grounded(input);
    entered[index].resolve();
    await pending[index].promise;
    return output;
  } });
  t.after(close);
  const job = jobs.start(book.id, 'admin');
  await entered[0].promise;
  assert.equal(jobs.action(job.id, 'pause')?.status, 'paused');
  assert.equal(signals[0].aborted, true);
  assert.equal(jobs.action(job.id, 'resume')?.status, 'queued');
  pending[0].resolve();
  await entered[1].promise;
  assert.equal(jobs.get(job.id)?.completedChapters, 0);
  assert.equal(jobs.action(job.id, 'cancel')?.status, 'canceled');
  assert.equal(signals[1].aborted, true);
  pending[1].resolve();
  await delay(10);
  assert.equal(jobs.get(job.id)?.status, 'canceled');
  assert.equal(jobs.get(job.id)?.completedChapters, 0);
  assert.throws(() => jobs.action(job.id, 'retry'), { code: 'invalid_transition' });
});

test('restart takes over an expired claim and preserves completed chapter checkpoints', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pbs-ai-jobs-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dbPath = join(root, 'books.sqlite');
  const interrupted = Promise.withResolvers<void>();
  const blocked = Promise.withResolvers<void>();
  const first = fixture({ async analyzeChapter(input) {
    if (input.chapter.ordinal === 1) return grounded(input);
    interrupted.resolve();
    const output = grounded(input);
    await blocked.promise;
    assert.equal(input.signal.aborted, true);
    input.onUsage(usage);
    return { ...output, usage };
  } }, dbPath);
  const job = first.jobs.start(first.book.id, 'admin');
  await interrupted.promise;
  assert.equal(first.jobs.get(job.id)?.completedChapters, 1);
  first.close();
  blocked.resolve();
  const db = createDatabase(loadConfig({ PBS_DB_PATH: dbPath, PBS_DEMO_MODE: '1' }));
  db.prepare(`UPDATE ai_analysis_jobs SET owner = 'exited-worker', lease_until = ?, status = 'running' WHERE id = ?`)
    .run(Date.now() - 10, job.id);
  db.close();
  const ordinals: number[] = [];
  const second = fixture({ async analyzeChapter(input) {
    ordinals.push(input.chapter.ordinal);
    return grounded(input);
  } }, dbPath);
  t.after(second.close);
  assert.equal((await waitFor(second.jobs, job.id, 'ready')).completedChapters, 2);
  assert.deepEqual(ordinals, [2]);
  assert.equal(second.jobs.usage('account', '2000-01-01T00:00:00.000Z').calls, 0);
});

test('automatic enqueue waits safely and binds to the default model once it is configured', async (t) => {
  const { book, jobs, state, close } = fixture({ analyzeChapter: async (input) => grounded(input) });
  t.after(close);
  state.configured = false;
  const job = jobs.enqueueAutomatic(book.id, 'import-admin')!;
  assert.equal(job.status, 'queued');
  assert.equal(job.error, 'not_configured');
  assert.equal(job.requestedBy, 'import-admin');
  assert.equal(jobs.enqueueAutomatic(book.id, 'other-admin')?.id, job.id);
  assert.equal(jobs.enqueueAutomatic('missing', 'import-admin'), null);
  await delay(15);
  assert.equal(jobs.getCastAnalysis(book.id), null);
  state.configured = true;
  assert.equal((await waitFor(jobs, job.id, 'ready')).accountId, 'account');
  assert.equal(jobs.enqueueAutomatic(book.id, 'import-admin')?.id, job.id);
});

test('startup recovery upgrades a legacy timeout and resumes the same job at chapter three', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pbs-ai-legacy-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dbPath = join(root, 'books.sqlite');
  const first = fixture({ async analyzeChapter(input) {
    if (input.chapter.ordinal === 3) throw new AiProviderError('invalid_request');
    return grounded(input);
  } }, dbPath);
  first.db.prepare(`INSERT INTO chapters (id, book_id, ordinal, title, content_ref, content_hash, word_count, text)
    SELECT 'chapter-three', book_id, 3, title, content_ref, content_hash, word_count, text FROM chapters WHERE book_id = ? AND ordinal = 2`)
    .run(first.book.id);
  const job = first.jobs.start(first.book.id, 'admin');
  assert.equal((await waitFor(first.jobs, job.id, 'failed')).completedChapters, 2);
  const castBefore = first.jobs.getCastAnalysis(first.book.id)!;
  const firstCharacterId = castBefore.read().characters[0].id;
  first.db.prepare(`UPDATE ai_analysis_jobs SET error = 'timeout' WHERE id = ?`).run(job.id);
  first.db.exec(`ALTER TABLE ai_analysis_jobs DROP COLUMN retry_count;
    DROP TRIGGER ai_analysis_chapters_record_completion;
    DROP INDEX ai_analysis_chapters_completion_idx;
    ALTER TABLE ai_analysis_chapters DROP COLUMN completed_sequence;`);
  first.close();

  const calls: number[] = [];
  const second = fixture({ autoStart: false, async analyzeChapter(input) {
    calls.push(input.chapter.ordinal);
    return grounded(input, '林小青', ['林青']);
  } }, dbPath);
  t.after(second.close);
  assert.equal(second.jobs.recoverFailedTimeouts(), 1);
  assert.equal(second.jobs.recoverFailedTimeouts(), 0);
  assert.equal(second.jobs.get(job.id)?.status, 'queued');
  const automatic = second.jobs.enqueueAutomatic(second.book.id, 'admin')!;
  assert.notEqual(automatic.id, job.id);
  assert.equal(automatic.reusedChapters, 2);
  assert.equal(second.jobs.getCastAnalysis(second.book.id)?.completedChapterIds.length, 2);
  second.jobs.startScheduler();
  assert.equal((await waitFor(second.jobs, job.id, 'ready')).completedChapters, 3);
  assert.equal((await waitFor(second.jobs, automatic.id, 'ready')).completedChapters, 3);
  assert.deepEqual(calls, [3]);
  const castAfter = second.jobs.getCastAnalysis(second.book.id)!;
  assert.equal(castAfter.id, castBefore.id);
  assert.deepEqual(castAfter.completedChapterIds, [...castBefore.completedChapterIds, 'chapter-three']);
  assert.equal(castAfter.read().characters[0].id, firstCharacterId);
  assert.equal(castAfter.read().characters[0].name, '林小青');
});

test('an earlier chapter completed later cannot take the ID of a character already available', (t) => {
  const { db, book, jobs, close } = fixture({ autoStart: false, analyzeChapter: async (input) => grounded(input) });
  t.after(close);
  const job = jobs.start(book.id, 'admin');
  const complete = db.prepare('UPDATE ai_analysis_chapters SET candidate_json = ? WHERE job_id = ? AND ordinal = ?');
  const candidate = (name: string) => JSON.stringify({
    characters: [{ name, aliases: [], age: null, gender: null, confidence: null, personality: [], evidence: [] }], dialogue: [],
  });
  complete.run(candidate('已分配'), job.id, 2);
  const initial = jobs.getCastAnalysis(book.id)!;
  const assignedId = initial.read().characters[0].id;
  complete.run(candidate('新角色'), job.id, 1);
  const updated = jobs.getCastAnalysis(book.id)!;
  assert.equal(updated.id, initial.id);
  assert.equal(updated.completedChapterIds.length, 2);
  assert.equal(initial.read().characters[0].name, '已分配');
  assert.equal(updated.read().characters.find(({ name }) => name === '已分配')?.id, assignedId);
  assert.notEqual(updated.read().characters.find(({ name }) => name === '新角色')?.id, assignedId);
});

test('retry resumes a legacy invalid-output failure at chapter four and exposes grounded progress to cast', async (t) => {
  const { db, book, jobs, close } = fixture({ async analyzeChapter(input) {
    if (input.chapter.ordinal === 4) throw new AiProviderError('invalid_request');
    return grounded(input);
  } });
  const { settings } = settingsFixture();
  let worker: AiJobs | undefined;
  t.after(() => { worker?.close(); close(); });
  const copyChapter = db.prepare(`INSERT INTO chapters (id, book_id, ordinal, title, content_ref, content_hash, word_count, text)
    SELECT ?, book_id, ?, title, content_ref, content_hash, word_count, text FROM chapters WHERE book_id = ? AND ordinal = 2`);
  copyChapter.run('chapter-three', 3, book.id);
  copyChapter.run('chapter-four', 4, book.id);
  db.prepare('UPDATE chapters SET text = ? WHERE id = ?').run('林青说：「走吧。」'.padEnd(2_127, '甲'), 'chapter-four');
  const job = jobs.start(book.id, 'admin');
  assert.equal((await waitFor(jobs, job.id, 'failed')).completedChapters, 3);
  db.prepare("UPDATE ai_analysis_jobs SET error = 'invalid_output', retry_count = 7 WHERE id = ?").run(job.id);
  const original = jobs.getCastAnalysis(book.id)!;
  const characterId = original.read().characters[0].id;
  jobs.close();

  const requests: number[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const { passages } = JSON.parse(JSON.parse(String(init.body)).messages[1].content);
    const first = passages[0].id;
    requests.push(first);
    let output = JSON.stringify({ characters: [], dialogue: [] });
    let finishReason = 'stop';
    if (requests.length === 1) finishReason = 'length'; // Even parseable content is incomplete at the cap.
    else if (requests.length === 2) output = '{"characters":[';
    else if (first === 1) output = JSON.stringify({
      characters: [null, { name: '林青', evidence: [null, { passage: 1, quote: '林青说' }] }],
      dialogue: [null, { passage: 1, quote: '走吧。', character_name: '林青' }, { passage: 1, quote: '猜测' }],
    });
    return Response.json({ choices: [{ message: { content: output }, finish_reason: finishReason }],
      usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 } });
  });
  worker = new AiJobs(db, settings, { analyzeChapter, retryBaseDelayMs: 0, minStartIntervalMs: 0, autoStart: false });
  assert.equal(worker.recoverFailedTimeouts(), 0);
  assert.equal(worker.action(job.id, 'retry')?.completedChapters, 3);
  worker.startScheduler();
  assert.equal((await waitFor(worker, job.id, 'ready')).completedChapters, 4);
  assert.deepEqual(requests, [1, 1, 1, 3, 5]);
  assert.equal(worker.usage('account', '2000-01-01T00:00:00.000Z').calls, 5);
  const current = worker.getCastAnalysis(book.id)!;
  assert.equal(current.id, original.id);
  assert.deepEqual(current.completedChapterIds, [...original.completedChapterIds, 'chapter-four']);
  assert.deepEqual(current.read().dialogue.filter(({ chapterId }) => chapterId === 'chapter-four')
    .map(({ quote, characterId }) => [quote, characterId]), [['走吧。', characterId]]);
  assert.deepEqual(original.read().dialogue.map(({ chapterId }) => chapterId), original.completedChapterIds);
});

for (const reason of ['timeout', 'invalid_output'] as const) {
  test(`${reason} stops after ten retries, even across a worker restart`, async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'pbs-ai-retry-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const dbPath = join(root, 'books.sqlite');
    let attempts = 0;
    const fail = async () => { attempts++; throw new AiProviderError(reason); };
    const first = fixture({ analyzeChapter: fail, retryBaseDelayMs: 30_000 }, dbPath);
    const job = first.jobs.start(first.book.id, 'admin');
    const waiting = await waitFor(first.jobs, job.id, 'queued', reason);
    const firstDelay = Date.parse(waiting.retryAt!) - Date.parse(waiting.updatedAt);
    assert.ok(firstDelay > 29_000 && firstDelay <= 30_000);
    assert.equal(waiting.retryCount, 1);
    assert.equal(waiting.maxRetry, 10);
    assert.equal(waiting.chapterResponseTimeoutMs, 113_000);
    assert.equal(attempts, 1);
    const makeDue = `UPDATE ai_analysis_jobs SET retry_at = '2000-01-01T00:00:00.000Z' WHERE id = ?`;
    first.db.prepare(makeDue).run(job.id);
    first.close();

    const second = fixture({ analyzeChapter: fail, retryBaseDelayMs: 30_000 }, dbPath);
    const waitingAgain = await waitFor(second.jobs, job.id, 'queued', reason, 2);
    const secondDelay = Date.parse(waitingAgain.retryAt!) - Date.parse(waitingAgain.updatedAt);
    assert.ok(secondDelay > 59_000 && secondDelay <= 60_000);
    assert.equal(waitingAgain.retryCount, 2);
    assert.equal(waitingAgain.chapterResponseTimeoutMs, 141_000);
    second.db.prepare(makeDue).run(job.id);
    second.close();

    const last = fixture({ async analyzeChapter(input) {
      if (input.model.modelId === 'recovery-model') return grounded(input);
      return fail();
    }, retryBaseDelayMs: 0 }, dbPath);
    t.after(last.close);
    const failed = await waitFor(last.jobs, job.id, 'failed', reason);
    assert.equal(failed.completedChapters, 0);
    assert.equal(failed.retryCount, 10);
    assert.equal(failed.chapterResponseTimeoutMs, 180_000);
    assert.equal(attempts, 11);
    last.state.model = 'recovery-model';
    last.jobs.modelSelectionChanged();
    assert.equal(last.jobs.recoverFailedTimeouts(), 0);
    await delay(15);
    assert.equal(last.jobs.get(job.id)?.status, 'failed');
    last.jobs.action(job.id, 'retry');
    assert.equal((await waitFor(last.jobs, job.id, 'ready')).modelId, 'recovery-model');
  });
}

test('restart bypasses an old model backoff and preserves segment checkpoints and token usage', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pbs-ai-segments-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dbPath = join(root, 'books.sqlite');
  const requests: Array<{ title: string; firstPassage: number; timeoutMs: number }> = [];
  let timeoutMs = 0;
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    timeoutMs = ms;
    return new AbortController().signal;
  });
  let fail = true;
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const { title, passages } = JSON.parse(JSON.parse(String(init.body)).messages[1].content);
    const firstPassage = passages[0].id;
    requests.push({ title, firstPassage, timeoutMs });
    if (title === 'long' && firstPassage > 1 && fail) return new Response(null, { status: 503 });
    const dialogue = title === 'long' && firstPassage === 1 ? [{ passage: 1, quote: '开章。', character_name: null }] : [];
    return Response.json({
      choices: [{ message: { content: JSON.stringify({ characters: [], dialogue }) }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 },
    });
  });
  const options = { analyzeChapter, minStartIntervalMs: 15, retryBaseDelayMs: 30_000 };
  const first = fixture(options, dbPath);
  first.state.account = 'segment-account';
  first.db.prepare(`UPDATE chapters SET title = 'long', text = ? WHERE book_id = ? AND ordinal = 1`)
    .run('开章。' + '甲'.repeat(4_497), first.book.id);
  const job = first.jobs.start(first.book.id, 'admin');
  const queued = await waitFor(first.jobs, job.id, 'queued', 'unavailable');
  assert.equal(queued.retryCount, 1);
  assert.equal(queued.chapterResponseTimeoutMs, 113_000);
  assert.equal(first.jobs.getCastAnalysis(first.book.id), null);
  assert.deepEqual(requests, [
    { title: 'long', firstPassage: 1, timeoutMs: 90_000 },
    { title: 'long', firstPassage: 3, timeoutMs: 90_000 },
  ]);
  const anotherBook = listBooks(first.db).find(({ id }) => id !== first.book.id)!;
  const anotherJob = first.jobs.enqueueAutomatic(anotherBook.id, 'admin')!;
  await waitFor(first.jobs, anotherJob.id, 'ready');
  assert.equal(first.jobs.get(job.id)?.error, 'unavailable');
  const requestsBeforeRestart = requests.length;
  assert.ok(Date.parse(first.jobs.get(job.id)!.retryAt!) > Date.now());
  first.close();

  fail = false;
  const second = fixture(options, dbPath);
  second.state.account = 'segment-account';
  second.state.model = 'segment-replacement';
  t.after(second.close);
  const ready = await waitFor(second.jobs, job.id, 'ready');
  assert.equal(ready.retryCount, 0);
  const resumedRequests = requests.slice(requestsBeforeRestart);
  assert.deepEqual(resumedRequests.map((entry) => entry.firstPassage), [3, 5, 7, 9, 1]);
  assert.deepEqual(resumedRequests.map((entry) => entry.timeoutMs), [113_000, 90_000, 90_000, 90_000, 90_000]);
  assert.deepEqual(second.jobs.result(job.id)?.candidate.dialogue.map(({ quote }) => quote), ['开章。']);
  const otherUsage = second.jobs.get(anotherJob.id)!.completedChapters;
  assert.deepEqual(second.jobs.usage('segment-account', '2000-01-01T00:00:00.000Z', 'model'), {
    input_tokens: 8 + 8 * otherUsage, output_tokens: 2 + 2 * otherUsage,
    total_tokens: 10 + 10 * otherUsage, calls: 2 + otherUsage,
  });
  assert.deepEqual(second.jobs.usage('segment-account', '2000-01-01T00:00:00.000Z', 'segment-replacement'), {
    input_tokens: 40, output_tokens: 10, total_tokens: 50, calls: 5,
  });
});

test('an in-flight segment can finish under its original model while the next segment uses the new default', async (t) => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const requests: Array<[string, number]> = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const { model, messages } = JSON.parse(String(init.body));
    const { passages } = JSON.parse(messages[1].content);
    requests.push([model, passages[0].id]);
    if (requests.length === 1) {
      entered.resolve();
      await release.promise;
      assert.equal(init.signal?.aborted, false);
    }
    const dialogue = model === 'in-flight-old' ? [{ passage: 1, quote: '开章。', character_name: null }] : [];
    return Response.json({ choices: [{ message: { content: JSON.stringify({ characters: [], dialogue }) } }],
      usage: { prompt_tokens: 8, completion_tokens: 2 } });
  });
  const { db, book, jobs, state, close } = fixture({ analyzeChapter, minStartIntervalMs: 0 });
  t.after(close);
  state.account = 'in-flight-account';
  state.model = 'in-flight-old';
  db.prepare(`UPDATE chapters SET title = 'long', text = ? WHERE book_id = ? AND ordinal = 1`)
    .run('开章。' + '甲'.repeat(2_124), book.id);
  const job = jobs.start(book.id, 'admin');
  await entered.promise;
  state.account = 'replacement-account';
  state.model = 'in-flight-new';
  jobs.modelSelectionChanged();
  assert.equal(jobs.get(job.id)?.modelId, 'in-flight-old');
  release.resolve();
  const ready = await waitFor(jobs, job.id, 'ready');
  assert.deepEqual(requests, [
    ['in-flight-old', 1], ['in-flight-new', 3], ['in-flight-new', 5], ['in-flight-new', 1],
  ]);
  assert.equal(ready.accountId, 'replacement-account');
  assert.equal(ready.modelId, 'in-flight-new');
  assert.equal(db.prepare('SELECT config_id FROM ai_analysis_jobs WHERE id = ?').get(job.id)?.config_id, 'replacement-account:target-1');
  assert.deepEqual(jobs.result(job.id)?.candidate.dialogue.map(({ quote }) => quote), ['开章。']);
  assert.deepEqual(jobs.usage('in-flight-account', '2000-01-01', 'in-flight-old'), usage);
  assert.deepEqual(jobs.usage('replacement-account', '2000-01-01', 'in-flight-new'), {
    input_tokens: 24, output_tokens: 6, total_tokens: 30, calls: 3,
  });
});

test('changing accounts bypasses old quota and throttle waits while preserving each account limit', async (t) => {
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const { model } = JSON.parse(String(init.body));
    requests.push(model);
    if (model === 'quota-old') {
      return Response.json({ usage: { prompt_tokens: 3 } }, { status: 429, headers: { 'retry-after': '90' } });
    }
    return Response.json({ choices: [{ message: { content: '{"characters":[],"dialogue":[]}' } }] });
  });
  const { book, jobs, state, close } = fixture({ analyzeChapter, minStartIntervalMs: 0 });
  t.after(close);
  state.account = 'quota-old-account';
  state.model = 'quota-old';
  const job = jobs.start(book.id, 'admin');
  const waiting = await waitFor(jobs, job.id, 'waiting_quota', 'rate_limit');
  assert.ok(Date.parse(waiting.retryAt!) > Date.now());
  state.model = 'quota-same-account';
  jobs.modelSelectionChanged();
  await delay(20);
  assert.deepEqual(jobs.get(job.id), waiting);

  const newDue = Date.now() + 60_000;
  deferAiAccount('quota-new-account', newDue);
  state.account = 'quota-new-account';
  state.model = 'quota-new';
  jobs.modelSelectionChanged();
  const deferred = await waitFor(jobs, job.id, 'queued', undefined, 1);
  assert.equal(deferred.retryAt, new Date(newDue).toISOString());
  assert.equal(deferred.modelId, 'quota-old');
  assert.deepEqual(requests, ['quota-old']);
  state.account = 'quota-free-account';
  state.model = 'quota-free';
  jobs.modelSelectionChanged();
  assert.equal((await waitFor(jobs, job.id, 'ready')).modelId, 'quota-free');
  assert.deepEqual(requests, ['quota-old', 'quota-free', 'quota-free']);
  assert.deepEqual(jobs.usage('quota-old-account', '2000-01-01', 'quota-old'), {
    input_tokens: 3, output_tokens: 0, total_tokens: 3, calls: 1,
  });
  assert.equal(jobs.usage('quota-new-account', '2000-01-01').calls, 0);
  assert.equal(jobs.usage('quota-free-account', '2000-01-01', 'quota-free').calls, 2);
});

test('a provider failure in flight can retry on the new default and its fallback usage stays with the original request', async (t) => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const { book, jobs, state, close } = fixture({ retryBaseDelayMs: 60_000, async analyzeChapter(input) {
    if (input.model.modelId === 'fallback-old') {
      input.beforeRequest();
      entered.resolve();
      await release.promise;
      throw new AiProviderError('auth', undefined, usage);
    }
    return { ...grounded(input), usage };
  } });
  t.after(close);
  state.model = 'fallback-old';
  const job = jobs.start(book.id, 'admin');
  await entered.promise;
  state.model = 'fallback-new';
  jobs.modelSelectionChanged();
  release.resolve();
  assert.equal((await waitFor(jobs, job.id, 'ready')).modelId, 'fallback-new');
  assert.deepEqual(jobs.usage('account', '2000-01-01', 'fallback-old'), usage);
  assert.equal(jobs.usage('account', '2000-01-01', 'fallback-new').calls, 2);
});

test('disabling the current model suspends new requests until a default can be used', async (t) => {
  let requests = 0;
  const { book, jobs, state, close } = fixture({ async analyzeChapter(input) {
    if (input.model.modelId === 'replacement') return grounded(input);
    input.beforeRequest();
    requests++;
    input.onUsage(usage);
    state.enabled = false;
    input.beforeRequest();
    assert.fail('disabled model must not be used');
  } });
  t.after(close);
  const job = jobs.start(book.id, 'admin');
  const waiting = await waitFor(jobs, job.id, 'queued', 'model_unavailable');
  assert.equal(waiting.completedChapters, 0);
  assert.equal(requests, 1);
  assert.equal(jobs.usage('account', '2000-01-01T00:00:00.000Z').calls, 1);
  state.enabled = true;
  state.model = 'replacement';
  jobs.modelSelectionChanged();
  assert.equal((await waitFor(jobs, job.id, 'ready')).modelId, 'replacement');
});

test('an enabled external model needs no book grant and jobs still pin the destination', async (t) => {
  const db = createDatabase(loadConfig({ PBS_DB_PATH: ':memory:' }));
  t.after(() => db.close());
  const book = listBooks(db)[0];
  function connect(site: string) {
    return new AiSettings(db, { PBS_AI_ACCOUNTS: JSON.stringify([{
      id: 'account', label: '测试账号', local: false, base_url: `https://${site}.invalid/v1`,
      models: [{ id: 'model', label: '测试模型', structured: true }],
    }]) });
  }
  const initial = connect('original');
  const analyzeChapter = async () => assert.fail('pinned job must not send text to the new destination');
  initial.setDefault({ account_id: 'account', model_id: 'model' });
  const worker = new AiJobs(db, initial, { analyzeChapter });
  assert.equal(initial.checkBookAccess(book.id, 'account'), false);
  const job = worker.start(book.id, 'admin');
  worker.close();
  const changed = connect('changed');
  const restarted = new AiJobs(db, changed, { analyzeChapter });
  t.after(() => restarted.close());
  assert.equal((await waitFor(restarted, job.id, 'failed')).error, 'config_changed');
});

test('a running job survives metadata edits and fences requests after an admin changes the AI target', async (t) => {
  const db = createDatabase(loadConfig({ PBS_DB_PATH: ':memory:' }));
  const store = new ProviderConfigStore(db, ':memory:');
  const book = listBooks(db)[0];
  const account = { id: 'account', label: 'Original', local: false, base_url: 'https://original.invalid/v1' };
  const model = { id: 'model', label: 'Original', structured: true };
  const settings = new AiSettings(db, { PBS_AI_ACCOUNTS: JSON.stringify([{ ...account, models: [model] }]) }, store);
  settings.setDefault({ account_id: account.id, model_id: model.id });
  let requests = 0;
  const jobs = new AiJobs(db, settings, { async analyzeChapter(input) {
    input.beforeRequest();
    requests++;
    settings.saveModelConfig(account.id, model.id, { ...model, label: 'Renamed model' });
    settings.saveAccountConfig(account.id, { ...account, label: 'Renamed account' });
    input.beforeRequest();
    requests++;
    settings.saveAccountConfig(account.id, { ...account, base_url: 'https://changed.invalid/v1' });
    input.beforeRequest();
    assert.fail('the next request must be fenced');
  } });
  t.after(() => { jobs.close(); db.close(); });
  const job = await waitFor(jobs, jobs.start(book.id, 'admin').id, 'failed');
  assert.equal(job.error, 'config_changed');
  assert.equal(requests, 2);
});

test('quota waits explicitly and records usage once per attempt', async (t) => {
  let reached = false;
  let blocked = true;
  const { book, jobs, close } = fixture({
    checkQuota() { if (blocked && reached) throw new AiProviderError('quota'); },
    async analyzeChapter(input) {
      if (!reached) {
        reached = true;
        throw new AiProviderError('rate_limit', undefined, usage);
      }
      const output = grounded(input);
      input.onUsage(usage);
      return { ...output, usage };
    },
  });
  t.after(close);
  const job = jobs.start(book.id, 'admin');
  assert.equal((await waitFor(jobs, job.id, 'waiting_quota')).error, 'rate_limit');
  assert.equal(jobs.usage('account', '2000-01-01T00:00:00.000Z').calls, 1);
  jobs.action(job.id, 'resume');
  const waiting = await waitFor(jobs, job.id, 'waiting_quota');
  assert.equal(waiting.error, 'quota');
  assert.ok(waiting.retryAt);
  blocked = false;
  jobs.action(job.id, 'retry');
  assert.equal((await waitFor(jobs, job.id, 'ready')).completedChapters, 2);
  assert.equal(jobs.usage('account', '2000-01-01T00:00:00.000Z').calls, 3);
});

test('a scheduled quota wait wakes by itself and continues the job', async (t) => {
  let attempts = 0;
  const { book, jobs, close } = fixture({ retryBaseDelayMs: 1, async analyzeChapter(input) {
    if (++attempts === 1) throw new AiProviderError('rate_limit', new Date(Date.now() + 100).toISOString());
    return grounded(input);
  } });
  t.after(close);
  const job = jobs.start(book.id, 'admin');
  assert.ok((await waitFor(jobs, job.id, 'waiting_quota')).retryAt);
  await waitFor(jobs, job.id, 'ready');
  assert.equal(attempts, 3);
});

test('merge aliases, verify offsets, preserve evidence, and publish immutable review revisions by version', async (t) => {
  const { db, book, jobs, close } = fixture({ async analyzeChapter(input) {
    return input.chapter.ordinal === 1 ? grounded(input, '林青', ['小青']) : grounded(input, '小青', ['林青']);
  } });
  t.after(close);
  const job = jobs.start(book.id, 'admin');
  await waitFor(jobs, job.id, 'ready');
  const result = jobs.result(job.id)!;
  const [character] = result.candidate.characters;
  assert.equal(result.candidate.characters.length, 1);
  assert.equal(character.name, '林青');
  assert.deepEqual(character.aliases, ['小青']);
  assert.equal(character.gender, 'female');
  assert.equal(character.age, '约二十岁');
  assert.equal(character.confidence, 0.8);
  assert.deepEqual(character.personality, ['谨慎']);
  assert.equal(character.evidence.length, 2);
  assert.equal(character.evidence[0].paragraphIndex, 1);
  assert.ok(result.candidate.dialogue.every((item) => item.characterId === character.id));
  assert.throws(() => jobs.saveRevision(job.id, { ...result.candidate, userId: 'reviewer', dialogue: [
    { ...result.candidate.dialogue[0], quote: '伪造的引文' },
  ] }), { code: 'invalid_revision' });
  const draft = jobs.saveRevision(job.id, {
    ...result.candidate, characters: [{ ...character, gender: null }], userId: 'reviewer', note: '复核性别',
  })!;
  assert.equal(jobs.result(job.id)?.candidate.characters[0].gender, 'female');
  assert.equal(jobs.result(job.id)?.revision?.characters[0].gender, null);
  const draftStatus = jobs.adminStatus(job.id)!;
  assert.equal(draftStatus.latestRevisionId, draft.id);
  assert.equal(jobs.adminResult(job.id, { page: 0 })?.character?.gender, null);
  assert.throws(() => jobs.saveRevision(job.id, { ...result.candidate, userId: 'other' }), { code: 'revision_conflict' });
  const published = jobs.saveRevision(job.id, { ...draft, userId: 'publisher', baseRevisionId: draft.id, publish: true })!;
  assert.equal(jobs.result(job.id)?.publishedRevisionId, published.id);
  assert.notEqual(jobs.adminStatus(job.id)?.resultVersion, draftStatus.resultVersion);
  assert.equal(jobs.adminResult(job.id)?.publishedRevision?.id, published.id);
  assert.equal(jobs.revision(job.id, draft.id)?.userId, 'reviewer');
  assert.equal(jobs.revision(job.id, published.id)?.baseRevisionId, draft.id);
  assert.equal(jobs.getCastAnalysis(book.id)?.id, published.id);
  assert.equal(jobs.getCastAnalysis(book.id)?.read().characters[0].gender, null);
  assert.equal(jobs.getCastAnalysis(book.id)?.completedChapterIds.length, 2);
  db.prepare('UPDATE books SET content_version = content_version + 1 WHERE id = ?').run(book.id);
  assert.equal(jobs.getCastAnalysis(book.id), null);
  assert.equal(jobs.get(job.id)?.current, false);
  assert.equal(jobs.result(job.id)?.publishedRevisionId, null);
  assert.throws(() => jobs.saveRevision(job.id, { ...draft, userId: 'other' }), { code: 'book_changed' });
  const newJob = jobs.start(book.id, 'admin');
  await waitFor(jobs, newJob.id, 'ready');
  assert.equal(jobs.result(newJob.id)?.revision, null);
});

function roleCast(f: ReturnType<typeof fixture>) {
  return new BookCast(f.db, f.jobs, {
    getRoutingGroup: () => undefined, getRoutingVoice: (id: string) => ['narrator', 'role-voice'].includes(id) ? { enabled: true, visibility: 'standalone' } : undefined,
    resolveTarget: () => ({ candidates: [{ account: { id: 'local' }, maxTextCodepoints: 240 }] }),
    canSendBook: () => true, publicVoices: () => [{ id: 'narrator', label: '旁白', kind: 'voice', language: 'zh-CN', provider: 'local' },
      { id: 'role-voice', label: '角色音色', kind: 'voice', language: 'zh-CN', provider: 'local' }],
    listGroups: () => [],
  } as any);
}

test('role edits work at a partial checkpoint and keep the ID through continuation', async (t) => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let failSecond = true;
  const f = fixture({ autoStart: true, async analyzeChapter(input) {
    if (input.chapter.ordinal === 2) {
      entered.resolve();
      await release.promise;
      if (failSecond) throw new AiJobError('timeout');
    }
    if (input.chapter.ordinal === 1) {
      const result = grounded(input, '林青');
      const evidence = result.characters[0]!.evidence[0]!;
      result.characters.push({ name: '小青', aliases: [], gender: null, age: null, personality: [], confidence: null, evidence: [evidence] });
      result.dialogue.push({ ...evidence, character_name: '小青' });
      return result;
    }
    return grounded(input, '小青');
  }});
  t.after(f.close);
  const cast = roleCast(f);
  const job = f.jobs.start(f.book.id, 'admin');
  await entered.promise;
  await waitFor(f.jobs, job.id, 'running');
  assert.equal(f.jobs.get(job.id)?.completedChapters, 1);
  const progressive = `progressive:${job.id}`;
  const initial = cast.saveDraft(f.book.id, { content_version: f.book.contentVersion ?? 1,
    analysis_revision_id: progressive, narration_voice_id: 'narrator', assignments: [], fallback: 'sentence' }, { publish: true });
  const characterId = initial.characters.find((role) => role.name === '林青')!.id;
  const sourceId = initial.characters.find((role) => role.name === '小青')!.id;
  const edited = f.jobs.saveRevision(job.id, { userId: 'admin', baseRevisionId: null, publish: true,
    expectedCastRevisionId: initial.published!.id, expectedCompletedChapters: 1,
    patch: { characters: [{ id: characterId, aliases: ['阿青'] }], dialogue: [] } })!;
  assert.equal(edited.characters.find((role) => role.id === characterId)!.id, characterId);
  const bound = cast.saveBinding(f.book.id, { content_version: f.book.contentVersion ?? 1, analysis_revision_id: progressive,
    expected_revision_id: initial.published!.id, character_id: characterId, voice_id: 'role-voice' });
  const merged = f.jobs.saveRevision(job.id, { userId: 'admin', baseRevisionId: edited.id, publish: true,
    expectedCastRevisionId: bound.published!.id, expectedCompletedChapters: 1,
    patch: { characters: [{ id: sourceId, mergeInto: characterId }], dialogue: [] } })!;
  assert.equal(merged.characters.length, 1);
  assert.equal(merged.characters[0]!.id, characterId);
  assert.deepEqual(cast.getAdmin(f.book.id).published?.assignments, [{ character_id: characterId, voice_id: 'role-voice' }]);
  assert.equal(cast.getAdmin(f.book.id).analysis_revision_id, merged.id);
  release.resolve();
  for (let attempts = 0; attempts < 400; attempts++) {
    const current = f.jobs.get(job.id);
    if (current?.status === 'queued' && current.error === 'timeout') break;
    await delay(5);
  }
  failSecond = false;
  await waitFor(f.jobs, job.id, 'ready');
  const continued = f.jobs.getCastAnalysis(f.book.id)!.read();
  assert.equal(continued.characters.length, 1);
  assert.equal(continued.characters[0]!.id, characterId);
  assert.ok(continued.characters[0]!.evidence.length >= 2);
  assert.equal(continued.dialogue.at(-1)!.characterId, characterId);
});

async function ambiguousRolesFixture(t: TestContext) {
  const f = fixture({ analyzeChapter: ambiguousRoles });
  t.after(f.close);
  roleCast(f);
  const job = f.jobs.start(f.book.id, 'admin');
  await waitFor(f.jobs, job.id, 'ready');
  return { jobs: f.jobs, job, roles: f.jobs.result(job.id)!.candidate.characters };
}

async function ambiguousRoles(input: AiChapterInput) {
  const result = grounded(input, input.chapter.ordinal === 1 ? '林青' : '小青');
  if (input.chapter.ordinal === 1) {
    const role = result.characters[0];
    result.characters.push({ ...role, name: '小青' }, { ...role, name: '林远', aliases: ['林青', '阿远'] });
  }
  return result;
}

for (const [sourceName, targetName] of [['林青', '小青'], ['小青', '林青']]) {
  test(`merging ${sourceName} into ${targetName} preserves a third role's existing alias`, async (t) => {
    const { jobs, job, roles } = await ambiguousRolesFixture(t);
    const source = roles.find((role) => role.name === sourceName)!;
    const target = roles.find((role) => role.name === targetName)!;
    const third = roles.find((role) => role.name === '林远')!;
    const merged = jobs.saveRevision(job.id, { userId: 'admin', publish: true, expectedCastRevisionId: null,
      patch: { characters: [{ id: source.id, mergeInto: target.id }] } })!;
    assert.equal(merged.characters.length, 2);
    assert.deepEqual(merged.characters.find((role) => role.id === third.id), third);
    assert.deepEqual(merged.characters.find((role) => role.id === target.id)?.aliases, [sourceName]);
    assert.deepEqual(merged.dialogue.map((line) => line.characterId), [target.id, target.id]);
  });
}

test('role edits reject new name owners and reserved names even with existing ambiguity', async (t) => {
  const { jobs, job, roles: [first, second, third] } = await ambiguousRolesFixture(t);
  for (const characters of [
    [{ id: second.id, aliases: [first.name] }],
    [{ id: third.id, aliases: [] }, { id: second.id, aliases: [first.name] }],
    [{ id: first.id, mergeInto: second.id, aliases: [third.name] }],
    [{ id: second.id, aliases: [second.name] }],
    [{ id: second.id, aliases: ['旁白'] }],
  ]) {
    assert.throws(() => jobs.saveRevision(job.id, { userId: 'admin', publish: true, expectedCastRevisionId: null,
      patch: { characters } }), { code: 'alias_conflict' });
  }
  const edited = jobs.saveRevision(job.id, { userId: 'admin', publish: true, expectedCastRevisionId: null,
    patch: { characters: [{ id: third.id, aliases: [first.name] }] } })!;
  assert.deepEqual(edited.characters.find((role) => role.id === third.id)?.aliases, [first.name]);
});

test('an unlisted book supports deferred scheduling and publication through a small review patch', async (t) => {
  let requests = 0;
  const { db, book, jobs, close } = fixture({ autoStart: false, async analyzeChapter(input) {
    requests++;
    const first = input.chapter.ordinal === 1;
    const output = grounded(input, first ? '林青' : '黄青', ['小青']);
    if (!first) {
      output.characters[0].gender = 'male';
      output.characters[0].confidence = 0.5;
    }
    return output;
  } });
  t.after(close);
  db.prepare('UPDATE books SET enabled = 0 WHERE id = ?').run(book.id);
  const job = jobs.start(book.id, 'admin');
  await delay(10);
  assert.equal(requests, 0);
  assert.equal(jobs.get(job.id)?.status, 'queued');
  jobs.startScheduler();
  jobs.startScheduler();
  await waitFor(jobs, job.id, 'ready');
  assert.equal(requests, 2);
  const result = jobs.result(job.id)!;
  const [target, source] = result.candidate.characters;
  const { chapterId, start, end } = result.candidate.dialogue[0];
  assert.equal(jobs.result(job.id, { includeChapters: false })?.chapters.length, 0);
  assert.throws(() => jobs.saveRevision(job.id, { userId: 'admin', patch: { characters: [
    { id: source.id, mergeInto: target.id }, { id: target.id, mergeInto: source.id },
  ] } }), { code: 'invalid_revision' });
  const revision = jobs.saveRevision(job.id, { userId: 'admin', publish: true, patch: {
    characters: [{ id: target.id, gender: null }, { id: source.id, mergeInto: target.id }],
    dialogue: [{ chapterId, start, end, characterId: null }],
  } })!;
  assert.equal(jobs.get(job.id)?.current, true);
  assert.equal(jobs.result(job.id)?.publishedRevisionId, revision.id);
  assert.equal(revision.characters.length, 1);
  assert.equal(revision.characters[0].gender, null);
  assert.deepEqual(revision.characters[0].aliases, ['小青', '黄青']);
  assert.equal(revision.characters[0].evidence.length, 2);
  assert.deepEqual(revision.dialogue.map(({ characterId }) => characterId), [null, target.id]);
  const observations = jobs.result(job.id)!.chapters.flatMap((chapter) => chapter.characters);
  assert.deepEqual(observations.map(({ gender, confidence }) => [gender, confidence]), [['female', 0.8], ['male', 0.5]]);
});

test('only the current book content can supply AI results to shared cast', async (t) => {
  const { db, book, jobs, close } = fixture({ async analyzeChapter(input) { return grounded(input); } });
  t.after(close);
  const first = jobs.start(book.id, 'admin');
  await waitFor(jobs, first.id, 'ready');
  updateBook(db, book.id, { title: '新书名' });
  assert.equal(jobs.getCastAnalysis(book.id)?.roleSource.jobId, first.id);
  updateBook(db, book.id, { title: '', chapters: [{ title: '新章节', text: '林青说：“到了。”' }] });
  assert.equal(jobs.get(first.id)?.current, false);
  assert.equal(jobs.getCastAnalysis(book.id), null);
  const next = jobs.start(book.id, 'admin');
  await waitFor(jobs, next.id, 'ready');
  assert.notEqual(next.id, first.id);
  assert.equal(jobs.getCastAnalysis(book.id)?.roleSource.jobId, next.id);
});

test('a late provider result for an old content version cannot write a checkpoint', async (t) => {
  const entered = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<void>();
  const { db, book, jobs, close } = fixture({ async analyzeChapter(input) {
    const result = grounded(input);
    entered.resolve();
    await pending.promise;
    return result;
  } });
  t.after(close);
  const old = jobs.start(book.id, 'admin');
  await entered.promise;
  db.prepare('UPDATE books SET content_hash = ? WHERE id = ?').run('new-hash', book.id);
  pending.resolve();
  const stale = await waitFor(jobs, old.id, 'failed');
  assert.equal(stale.error, 'book_changed');
  assert.equal(stale.completedChapters, 0);
  assert.throws(() => jobs.action(old.id, 'retry'), { code: 'book_changed' });
});
