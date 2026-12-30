import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { AiJobs, type AiChapterInput, type AiJobOptions, type AiJobStatus } from '../src/analysis/ai-jobs.ts';
import { activeChapter, coverage } from '../src/analysis/chapter-heads.ts';
import { analyzeChapter } from '../src/analysis/ai-provider.ts';
import { loadConfig } from '../src/config.ts';
import { createDatabase, listBooks } from '../src/db.ts';

const usage = { calls: 1, total_tokens: 10 };
const output = { characters: [], dialogue: [{ start: 0, end: 1, quote: '甲', character_name: null }], usage };
const one = (ordinal: number) => ({ start: ordinal, end: ordinal });

function fixture(t: TestContext, length = 4) {
  const root = mkdtempSync(join(tmpdir(), 'pbs-execution-'));
  const config = loadConfig({ PBS_DB_PATH: join(root, 'test.sqlite'), PBS_DEMO_MODE: '1' });
  const db = createDatabase(config);
  const book = listBooks(db)[0]!;
  const bookId = book.id;
  const admin = String(db.prepare("SELECT id FROM users WHERE role='admin'").get()!.id);
  const base = `${book.contentVersion}:${book.contentHash}`;
  db.prepare('DELETE FROM chapters WHERE book_id=?').run(bookId);
  db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<?)
    INSERT INTO chapters(id,book_id,ordinal,title,content_ref,content_hash,word_count,text)
    SELECT 'c'||i,?,i,'chapter'||i,'ref','h'||i,2,'甲。' FROM n`).run(length, bookId);
  const calls: number[] = [], callbacks: string[] = [], completions: string[] = [];
  const workers: { jobs: AiJobs; db: typeof db }[] = [];
  t.after(() => {
    for (const worker of workers) { worker.jobs.close(); worker.db.close(); }
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  function worker(options: Partial<AiJobOptions> = {}) {
    const conn = createDatabase(config);
    const jobs = new AiJobs(conn, {
      getDefault: () => ({ account_id: 'fixture', model_id: 'model' }),
      resolveModel: () => ({ baseUrl: 'https://fixture.invalid', modelId: 'model', structured: true, connectionKey: 'model' }),
    }, {
      autoStart: false,
      beforeChapterVisible: (_, id) => callbacks.push(id),
      onChapterAnalyzed: () => callbacks.push('after'),
      onAnalysisComplete: (_, id) => { assert.ok(conn.isTransaction); completions.push(id); },
      ...options,
      async analyzeChapter(input) {
        if (options.analyzeChapter === analyzeChapter) return analyzeChapter(input);
        input.beforeRequest();
        calls.push(input.chapter.ordinal);
        return options.analyzeChapter ? options.analyzeChapter(input) : output;
      },
    });
    workers.push({ jobs, db: conn });
    return jobs;
  }
  const start = (jobs: AiJobs, ordinal: number, mode: 'missing' | 'rebuild' = 'missing') =>
    jobs.startTarget(bookId, admin, { analysis_base: base, ranges: [one(ordinal)], mode, request_id: randomUUID() });
  return { db, bookId, admin, base, worker, calls, callbacks, completions, start,
    head: (n: number) => activeChapter(db, bookId, `c${n}`)?.job_id };
}

async function status(jobs: AiJobs, id: string, expected: AiJobStatus = 'ready') {
  for (let i = 0; i < 600; i++) {
    const row = jobs.get(id)!;
    if (row.status === expected) return row;
    if (row.status === 'failed') break;
    await wait(5);
  }
  assert.fail(`expected ${expected}, got ${JSON.stringify(jobs.get(id))}`);
}

function blocked() {
  const entered = Promise.withResolvers<AiChapterInput>();
  const resume = Promise.withResolvers<void>();
  return { entered: entered.promise, resume: resume.resolve, async analyzeChapter(input: AiChapterInput) {
    entered.resolve(input);
    await resume.promise;
    return output;
  } };
}

test('pre-existing targeted column does not skip execution migration or leave the book-wide lock', async t => {
  const f = fixture(t);
  const original = f.worker();
  original.close();
  f.db.exec(`ALTER TABLE ai_analysis_jobs DROP COLUMN scope_mode;
    ALTER TABLE ai_analysis_chapters DROP COLUMN import_target;
    CREATE UNIQUE INDEX ai_analysis_jobs_active_book_idx ON ai_analysis_jobs(book_id,content_version,content_hash)
      WHERE status IN ('queued','running','paused','waiting_quota');`);
  const upgraded = f.worker();
  const a = f.start(upgraded, 1), b = f.start(upgraded, 2);
  upgraded.startScheduler();
  await status(upgraded, a.id);
  await status(upgraded, b.id);
  assert.deepEqual(f.calls, [1, 2]);
  assert.equal(f.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='ai_analysis_jobs_active_book_idx'").get(), undefined);
});

test('same-priority work rotates books even when the first book has several tasks', async t => {
  const f = fixture(t);
  const jobs = f.worker({ async analyzeChapter() { return { characters: [], dialogue: [], usage }; } });
  const a = f.start(jobs, 3), b = f.start(jobs, 4);
  const other = listBooks(f.db).find(book => book.id !== f.bookId)!;
  const c = jobs.startTarget(other.id, f.admin, { analysis_base: `${other.contentVersion}:${other.contentHash}`,
    ranges: [one(1)], mode: 'missing', request_id: randomUUID() });
  jobs.startScheduler();
  for (const job of [a, b, c]) await status(jobs, job.id);
  assert.deepEqual(f.calls, [3, 1, 4]);
});

test('sparse 56/1000 coverage, normalized idempotency, lightweight historical reuse and no audio callbacks', async t => {
  const f = fixture(t, 1000);
  const jobs = f.worker();
  const request = { analysis_base: f.base, ranges: [{ start: 51, end: 100 }, { start: 50, end: 52 }],
    mode: 'missing' as const, request_id: randomUUID() };
  const submit = (input = request) => jobs.startTarget(f.bookId, f.admin, input);
  for (const ranges of [[], [one(0)], [one(1.1)], [one(1001)], [{ start: 5, end: 4 }]]) {
    assert.throws(() => submit({ ...request, ranges }), { status: 400 });
  }
  assert.throws(() => submit({ ...request, analysis_base: '1:stale' }), { code: 'book_changed' });
  assert.equal(jobs.list(f.bookId).length, 0);
  jobs.startScheduler();
  const far = f.start(jobs, 500);
  assert.equal((await status(jobs, far.id)).completedChapters, 1);
  assert.deepEqual(f.calls, [500]);
  assert.equal(jobs.prepare(f.bookId, 500), 'ready');
  assert.equal(jobs.prepare(f.bookId, 499, f.admin), 'unavailable');
  const first = submit({ ...request, ranges: [{ start: 1, end: 4 }], request_id: randomUUID() });
  const range = submit();
  assert.deepEqual(range.ranges, [{ start: 50, end: 100 }]);
  assert.equal(submit({ ...request, ranges: range.ranges! }).id, range.id);
  assert.throws(() => submit({ ...request, ranges: [one(50)] }), { code: 'request_conflict' });
  assert.equal((await status(jobs, range.id)).completedChapters, 51);
  assert.equal((await status(jobs, first.id)).completedChapters, 4);
  const reused = submit({ ...request, ranges: [{ start: 50, end: 52 }], request_id: randomUUID() });
  assert.deepEqual([reused.status, reused.targeted, reused.reusedChapters, reused.totalChapters], ['ready', true, 3, 3]);
  assert.equal(f.db.prepare('SELECT candidate_json FROM ai_analysis_chapters WHERE job_id=?').get(reused.id)?.candidate_json, 'null');
  assert.equal(jobs.result(reused.id)?.candidate.dialogue.length, 3);
  assert.equal(f.head(50), range.id);
  assert.equal(f.calls.length, 56);
  assert.equal(jobs.inventory.view(f.bookId).ready.length, 56);
  assert.equal(coverage(f.db, f.bookId).completed, 56);
  assert.deepEqual(f.callbacks, []);
  assert.deepEqual(f.completions, []);
  assert.equal(jobs.usage('fixture', '').calls, 56);
});

test('two connections share one dispatched chapter, while a later rebuild requires a second dispatch', async t => {
  const f = fixture(t, 2);
  const gate = blocked();
  const a = f.worker(gate), b = f.worker();
  const first = f.start(a, 1);
  const together = f.start(b, 1, 'rebuild');
  a.startScheduler();
  await gate.entered;
  const missing = f.start(b, 1);
  const later = f.start(b, 1, 'rebuild');
  const other = f.start(b, 2);
  b.startScheduler();
  await status(b, other.id);
  assert.deepEqual(f.calls, [1, 2]);
  assert.equal(b.get(later.id)?.completedChapters, 0);
  gate.resume();
  for (const id of [first.id, together.id, missing.id, later.id]) await status(b, id);
  assert.deepEqual(f.calls, [1, 2, 1]);
  assert.equal(b.get(together.id)?.reusedChapters, 1);
  assert.equal(b.get(missing.id)?.reusedChapters, 1);
  assert.equal(f.head(1), later.id);
  assert.equal(b.usage('fixture', '').calls, 3);
  assert.deepEqual(f.completions, [first.id, later.id]);
  assert.deepEqual(f.db.prepare('PRAGMA foreign_key_check').all(), []);
});

for (const action of ['pause', 'cancel'] as const) test(`${action} of the initiator preserves the other demand and its only call`, async t => {
  const f = fixture(t);
  const gate = blocked();
  const a = f.worker(gate), b = f.worker();
  const owner = f.start(a, 2, 'rebuild');
  const shared = f.start(b, 2, 'rebuild');
  a.startScheduler();
  const input = await gate.entered;
  b.action(owner.id, action);
  assert.equal(input.signal.aborted, false);
  gate.resume();
  await status(b, shared.id);
  assert.equal(f.head(2), shared.id);
  assert.equal(a.get(owner.id)?.completedChapters, 0);
  assert.equal(a.get(owner.id)?.status, action === 'pause' ? 'paused' : 'canceled');
  if (action === 'pause') {
    const resumed = a.action(owner.id, 'resume');
    assert.equal(resumed?.status, 'ready');
    assert.equal(resumed?.reusedChapters, 1);
  }
  assert.deepEqual(f.calls, [2]);
  assert.equal(a.usage('fixture', '').calls, 1);
});

test('failed rebuild preserves the old head and retries only its unmet target', async t => {
  const f = fixture(t);
  let fail = false;
  const jobs = f.worker({ async analyzeChapter() { if (fail) throw { code: 'invalid_credentials', usage }; return output; } });
  jobs.startScheduler();
  const first = f.start(jobs, 2);
  await status(jobs, first.id);
  fail = true;
  const rebuild = f.start(jobs, 2, 'rebuild');
  await status(jobs, rebuild.id, 'failed');
  assert.equal(f.db.prepare('SELECT 1 FROM ai_analysis_work WHERE owner IS NOT NULL OR lease_until IS NOT NULL OR in_flight=1').get(), undefined);
  assert.equal(f.db.prepare('SELECT 1 FROM ai_analysis_jobs WHERE owner IS NOT NULL OR lease_until IS NOT NULL').get(), undefined);
  const gap = f.start(jobs, 2);
  assert.equal(gap.status, 'ready');
  assert.equal(f.head(2), first.id);
  assert.equal(coverage(f.db, f.bookId).completed, 1);
  fail = false;
  jobs.action(rebuild.id, 'retry');
  await status(jobs, rebuild.id);
  assert.equal(f.head(2), rebuild.id);
  assert.equal(f.db.prepare('SELECT reused_from_job_id FROM ai_analysis_chapters WHERE job_id=?').get(gap.id)?.reused_from_job_id, first.id);
  assert.deepEqual(f.calls, [2, 2, 2]);
  assert.equal(jobs.usage('fixture', '').calls, 3);
});

test('expired in-flight lease fails closed across connections and stale responses cannot overwrite an explicit retry', async t => {
  const f = fixture(t);
  const gate = blocked();
  const a = f.worker(gate);
  const original = f.start(a, 3);
  a.startScheduler();
  await gate.entered;
  f.db.exec('UPDATE ai_analysis_work SET lease_until=1');
  const b = f.worker();
  b.startScheduler();
  assert.equal((await status(b, original.id, 'failed')).error, 'request_unknown');
  assert.equal(b.recoverFailedTimeouts(), 0);
  assert.deepEqual(f.calls, [3]);
  b.action(original.id, 'retry');
  await status(b, original.id);
  const generation = coverage(f.db, f.bookId).generation;
  gate.resume();
  await wait(35);
  assert.equal(coverage(f.db, f.bookId).generation, generation);
  assert.equal(f.db.prepare('SELECT generation FROM ai_analysis_work').get()?.generation, 2);
  assert.equal(b.usage('fixture', '').calls, 2);
  assert.deepEqual(f.calls, [3, 3]);
});

test('pausing and losing the owner keeps an unresolved dispatch fenced across restart', async t => {
  const f = fixture(t);
  const gate = blocked();
  const a = f.worker(gate);
  const task = f.start(a, 2);
  a.startScheduler();
  await gate.entered;
  a.action(task.id,'pause');
  assert.equal(f.db.prepare('SELECT in_flight FROM ai_analysis_work').get()!.in_flight,1);
  a.close();
  const b = f.worker();
  b.startScheduler();
  assert.equal((await status(b, task.id,'failed')).error,'request_unknown');
  gate.resume();
  await wait(20);
  assert.deepEqual(f.calls,[2]);
  assert.equal(coverage(f.db,f.bookId).completed,0);
});

test('a shutdown between dispatch and receipt never retries an unacknowledged chapter implicitly', async t => {
  const f = fixture(t);
  const gate = blocked();
  const a = f.worker(gate);
  const task = f.start(a, 3);
  a.startScheduler();
  await gate.entered;
  a.close();
  const b = f.worker();
  b.startScheduler();
  assert.equal((await status(b, task.id, 'failed')).error, 'request_unknown');
  gate.resume();
  await wait(25);
  assert.deepEqual(f.calls, [3]);
  assert.equal(f.head(3), undefined);
  assert.equal(f.db.prepare('SELECT 1 FROM ai_analysis_work WHERE owner IS NOT NULL').get(), undefined);
});

test('withdrawn automatic windows do not promote, drop or extend manual targets', async t => {
  const f = fixture(t, 600);
  let window = [500, 501];
  const gate = blocked();
  const jobs = f.worker({ ...gate, analysisWindow: () => ({ active: true, current: window.slice(0, 1), analysis: window, audio: [] }) });
  const automatic = jobs.enqueueAutomatic(f.bookId, f.admin)!;
  const manual = f.start(jobs, 500);
  jobs.startScheduler();
  await gate.entered;
  window = [2];
  jobs.refreshDemand(f.bookId);
  gate.resume();
  await status(jobs, manual.id);
  await status(jobs, automatic.id);
  assert.equal(f.head(500), manual.id);
  assert.equal(jobs.get(automatic.id)?.totalChapters, 1);
  assert.equal(jobs.get(manual.id)?.totalChapters, 1);
  assert.deepEqual(f.callbacks, [automatic.id, 'after']);
  assert.deepEqual(f.calls, [500, 2]);
});

test('a withdrawn automatic start cannot publish on its own, even after restart', async t => {
  const f = fixture(t);
  const gate = blocked();
  let window = [3];
  const analysisWindow = () => ({ active: !!window.length, current: window, analysis: window, audio: [] });
  const a = f.worker({ ...gate, analysisWindow });
  const automatic = a.enqueueAutomatic(f.bookId, f.admin)!;
  a.startScheduler();
  await gate.entered;
  window = [];
  a.refreshDemand(f.bookId);
  gate.resume();
  assert.equal((await status(a, automatic.id)).completedChapters, 0);
  a.close();
  const b = f.worker({ analysisWindow: () => null });
  b.startScheduler();
  b.refreshDemand(f.bookId);
  await wait(30);
  assert.equal(f.head(3), undefined);
  assert.deepEqual(f.callbacks, []);
  assert.deepEqual(f.calls, [3]);
  assert.equal(b.usage('fixture', '').calls, 1);
});

test('revoked admin and same-version chapter edits fence in-flight writes without losing billed usage', async t => {
  for (const change of ['permission', 'chapter']) {
    const f = fixture(t);
    const gate = blocked();
    const jobs = f.worker(gate);
    const target = f.start(jobs, 2);
    jobs.startScheduler();
    await gate.entered;
    if (change === 'permission') f.db.prepare('UPDATE users SET disabled=1 WHERE id=?').run(f.admin);
    else f.db.exec("UPDATE chapters SET content_hash='changed' WHERE id='c2'");
    gate.resume();
    assert.equal((await status(jobs, target.id, 'failed')).error, change === 'permission' ? 'book_not_authorized' : 'book_changed');
    assert.equal(f.head(2), undefined);
    assert.equal(jobs.usage('fixture', '').calls, 1);
    assert.deepEqual(f.calls, [2]);
    if (change === 'permission') assert.throws(() => jobs.action(target.id, 'retry'), { code: 'book_not_authorized' });
  }
});

test('a real segmented analyzer resumes a shared checkpoint after restart, without advancing the dispatch number', async t => {
  const f = fixture(t);
  f.db.prepare("UPDATE chapters SET text=? WHERE id='c3'").run('甲'.repeat(2900));
  const requests: number[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const prompt = JSON.parse(JSON.parse(String(init.body)).messages.at(-1).content);
    requests.push(prompt.passages[0].id);
    if (requests.length === 2) return new Response(null, { status: 503 });
    return Response.json({ choices: [{ message: { content: JSON.stringify({ characters: [], dialogue: [] }) } }],
      usage: { prompt_tokens: 8, completion_tokens: 2 } });
  });
  const options = { analyzeChapter, minStartIntervalMs: 0, retryBaseDelayMs: 30_000 };
  const a = f.worker(options);
  const initial = f.start(a, 3, 'rebuild');
  const shared = f.start(a, 3, 'rebuild');
  a.startScheduler();
  for (let i = 0; i < 200 && !a.get(initial.id)?.retryAt; i++) await wait(5);
  assert.ok(a.get(initial.id)?.retryAt);
  assert.equal(f.db.prepare('SELECT count(*) n FROM ai_analysis_chunks').get()?.n, 1);
  a.action(initial.id, 'pause');
  a.close();
  const b = f.worker(options);
  b.startScheduler();
  await wait(80);
  assert.deepEqual(requests, [1,3], 'transferring a checkpoint must not reset the provider cooldown');
  const work = f.db.prepare('SELECT retry_count,retry_at FROM ai_analysis_work').get()!;
  assert.equal(work.retry_count, 1);
  assert.ok(Date.parse(String(work.retry_at)) > Date.now());
  f.db.exec("UPDATE ai_analysis_work SET retry_at='2000-01-01T00:00:00Z'");
  b.modelSelectionChanged();
  await status(b, shared.id);
  assert.equal(b.action(initial.id, 'resume')?.reusedChapters, 1);
  assert.deepEqual(requests, [1, 3, 3, 5]);
  assert.equal(f.db.prepare('SELECT dispatch_no FROM ai_analysis_work').get()?.dispatch_no, 1);
  assert.equal(f.db.prepare('SELECT count(*) n FROM ai_analysis_chunks').get()?.n, 0);
  assert.equal(b.usage('fixture', '').calls, requests.length);
});
