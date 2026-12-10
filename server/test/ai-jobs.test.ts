import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { AiJobs, type AiChapterInput, type AiJobOptions, type AiJobSettings, type AiJobStatus } from '../src/analysis/ai-jobs.ts';
import { AiSettings } from '../src/analysis/ai-settings.ts';
import { AiProviderError, analyzeChapter } from '../src/analysis/ai-provider.ts';
import { RulesAnalyzer, analysisResult } from '../src/analysis/analyzer.ts';
import { AnalysisWorker } from '../src/analysis/worker.ts';
import { loadConfig } from '../src/config.ts';
import { createDatabase, listBooks } from '../src/db.ts';
import { ProviderConfigStore } from '../src/provider-config-store.ts';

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

test('AI jobs checkpoint chapters in order and retry just the unfinished chapter', async (t) => {
  const calls: number[] = [];
  let fail = true;
  const { db, book, jobs, state, close } = fixture({ async analyzeChapter(input) {
    calls.push(input.chapter.ordinal);
    assert.equal(input.model.modelId, 'model');
    if (input.chapter.ordinal === 2 && fail) throw { code: 'untrusted-provider-data', message: 'raw payload' };
    return { ...grounded(input), usage };
  } });
  t.after(close);
  const readerWorker = new AnalysisWorker(db, new RulesAnalyzer());
  await readerWorker.ensure(book.id, 'reader');
  const existing = analysisResult(db, book.id);
  const job = jobs.start(book.id, 'admin');
  assert.equal(jobs.start(book.id, 'another-admin').id, job.id);
  assert.equal(job.status, 'queued');
  const failed = await waitFor(jobs, job.id, 'failed');
  assert.equal(failed.completedChapters, 1);
  assert.equal(failed.error, 'provider_error');
  assert.deepEqual(calls, [1, 2]);
  assert.equal(jobs.result(job.id)?.chapters.length, 1);
  fail = false;
  state.account = 'new-default';
  state.model = 'new-model';
  jobs.action(job.id, 'retry');
  const ready = await waitFor(jobs, job.id, 'ready');
  assert.equal(ready.completedChapters, 2);
  assert.equal(ready.accountId, 'account');
  assert.deepEqual(calls, [1, 2, 2]);
  assert.deepEqual(jobs.usage('account', '2000-01-01T00:00:00.000Z'), { input_tokens: 16, output_tokens: 4, total_tokens: 20, calls: 2 });
  assert.deepEqual(analysisResult(db, book.id), existing);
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
  assert.equal(second.jobs.enqueueAutomatic(second.book.id, 'admin')?.id, job.id);
  assert.equal(second.jobs.getCastAnalysis(second.book.id)?.completedChapterIds.length, 2);
  second.jobs.startScheduler();
  assert.equal((await waitFor(second.jobs, job.id, 'ready')).completedChapters, 3);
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

    const last = fixture({ analyzeChapter: fail, retryBaseDelayMs: 0 }, dbPath);
    t.after(last.close);
    const failed = await waitFor(last.jobs, job.id, 'failed', reason);
    assert.equal(failed.completedChapters, 0);
    assert.equal(failed.retryCount, 10);
    assert.equal(failed.chapterResponseTimeoutMs, 180_000);
    assert.equal(attempts, 11);
    assert.equal(last.jobs.recoverFailedTimeouts(), 0);
  });
}

test('segment checkpoints and token usage survive a transient provider error and restart', async (t) => {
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
  first.db.prepare(`UPDATE ai_analysis_jobs SET retry_at = '2000-01-01T00:00:00.000Z' WHERE id = ?`).run(job.id);
  first.close();

  fail = false;
  const second = fixture(options, dbPath);
  t.after(second.close);
  const ready = await waitFor(second.jobs, job.id, 'ready');
  assert.equal(ready.retryCount, 0);
  const resumedRequests = requests.slice(requestsBeforeRestart);
  assert.deepEqual(resumedRequests.map((entry) => entry.firstPassage), [3, 5, 7, 9, 1]);
  assert.deepEqual(resumedRequests.map((entry) => entry.timeoutMs), [113_000, 90_000, 90_000, 90_000, 90_000]);
  assert.deepEqual(second.jobs.result(job.id)?.candidate.dialogue.map(({ quote }) => quote), ['开章。']);
  const otherUsage = second.jobs.get(anotherJob.id)!.completedChapters;
  assert.deepEqual(second.jobs.usage('segment-account', '2000-01-01T00:00:00.000Z', 'model'), {
    input_tokens: 48 + 8 * otherUsage, output_tokens: 12 + 2 * otherUsage,
    total_tokens: 60 + 10 * otherUsage, calls: 7 + otherUsage,
  });
});

test('disabling a model between requests stops the job and preserves usage', async (t) => {
  let requests = 0;
  const { book, jobs, state, close } = fixture({ async analyzeChapter(input) {
    input.beforeRequest();
    requests++;
    input.onUsage(usage);
    state.enabled = false;
    input.beforeRequest();
    assert.fail('disabled model must not be used');
  } });
  t.after(close);
  const failed = await waitFor(jobs, jobs.start(book.id, 'admin').id, 'failed');
  assert.equal(failed.error, 'model_unavailable');
  assert.equal(failed.completedChapters, 0);
  assert.equal(requests, 1);
  assert.equal(jobs.usage('account', '2000-01-01T00:00:00.000Z').calls, 1);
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
  assert.throws(() => jobs.saveRevision(job.id, { ...result.candidate, userId: 'other' }), { code: 'revision_conflict' });
  const published = jobs.saveRevision(job.id, { ...draft, userId: 'publisher', baseRevisionId: draft.id, publish: true })!;
  assert.equal(jobs.result(job.id)?.publishedRevisionId, published.id);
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
