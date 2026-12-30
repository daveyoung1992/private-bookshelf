import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { DefaultBookCast } from '../src/tts/default-book-cast.ts';
import { auth, jsonBody, startTestServer, type TestApp } from './helpers.ts';
import { checkJson, operationBody } from './openapi.ts';

const jobs = '/api/admin/ai/jobs';
const adminKey = ['PBS_ADMIN', 'PASS' + 'WORD'].join('_');

async function importBook(app: TestApp, token: string) {
  const upload = await app.request('/api/admin/imports?filename=scope.txt', auth(token, {
    method: 'POST', headers: { 'content-type': 'application/octet-stream' },
    body: Buffer.from(Array.from({ length: 6 }, (_, i) => `第${i + 1}章 山路\n${i === 4 ? '小林说：“继续吧。”' : '天亮了。'}`).join('\n')),
  }));
  assert.equal(upload.status, 201);
  const { import: preview } = await upload.json();
  const confirmed = await app.request(`/api/admin/imports/${preview.id}/confirm`, auth(token,
    jsonBody({ revision: preview.revision, enabled: false })));
  assert.equal(confirmed.status, 201);
  return String((await confirmed.json()).book.id);
}

async function checkMissing(app: TestApp, token: string, book: string, start: number, end: number, missing: number[]) {
  const path = `/api/admin/books/${book}/reprocess`;
  const request = (confirm: boolean) => app.request(path, auth(token, jsonBody({ start, end, mode: 'analysis', force: false, confirm })));
  const preview = await request(false);
  assert.equal(preview.status, 200);
  assert.deepEqual((await preview.json()).missing, missing);
  const rejection = await request(true);
  assert.equal(rejection.status, 409);
  assert.equal((await rejection.json()).code, 'chapter_analysis_pending');
}

test('unsupported or mixed scopes cannot promote a pending automatic job, even with a valid book_id', async t => {
  const pass = randomUUID();
  const app = await startTestServer({ [adminKey]: pass });
  t.after(() => app.close());
  const token = await app.login('admin', pass);
  const book_id = await importBook(app, token);
  const job = () => app.db.prepare('SELECT id,automatic,chapter_count FROM ai_analysis_jobs WHERE book_id=?').get(book_id)!;
  const initial = job();
  assert.equal(initial.automatic, 1);
  assert.equal(initial.chapter_count, 6);
  await checkMissing(app, token, book_id, 1, 1, [1]);
  await checkMissing(app, token, book_id, 2, 3, [2, 3]);
  await checkMissing(app, token, book_id, 1, 6, [1, 2, 3, 4, 5, 6]);
  const scope = { book_id, content_version: 1, start: 2, end: 2 };
  const post = (body: unknown) => app.request(jobs, auth(token, jsonBody(body)));
  const { validate } = operationBody('POST', jobs);
  for (const body of [{ scope }, { book_id, scope }, scope, { book_id, range: null }, { book_id, start: 1 }, {}]) {
    const response = await post(body);
    assert.equal(response.status, 400);
    assert.equal(validate!(body), false);
    checkJson('POST', jobs, await response.json(), 400);
  }
  const identity = app.db.prepare('SELECT content_version,content_hash FROM books WHERE id=?').get(book_id)!;
  const analysis_base = `${identity.content_version}:${identity.content_hash}`;
  for (const stale of [`2:${identity.content_hash}`, '1:changed']) {
    const rejected = await post({ book_id, analysis_base: stale });
    assert.equal(rejected.status, 409);
    assert.equal((await rejected.json()).code, 'book_changed');
  }
  assert.deepEqual(job(), initial);
  for (const table of ['ai_analysis_usage', 'tts_reprocess_jobs', 'book_cast_revisions', 'audio_jobs', 'managed_tts_attempts']) {
    assert.equal(app.db.prepare(`SELECT count(*) n FROM ${table}`).get()!.n, 0, table);
  }
  assert.ok(app.db.prepare('SELECT 1 FROM default_book_cast_pending WHERE book_id=?').get(book_id));
  assert.equal(app.db.prepare("SELECT 1 FROM audit_log WHERE action='admin.ai.job.start'").get(), undefined);
  checkJson('POST', jobs, { book_id });
  checkJson('POST', jobs, { book_id, analysis_base });
  const accepted = await post({ book_id, analysis_base });
  assert.equal(accepted.status, 202);
  const data = await accepted.json();
  checkJson('POST', jobs, data, 202);
  assert.equal(data.job.id, initial.id);
  assert.equal(data.job.totalChapters, 6);
  assert.equal(job().automatic, 0);
  assert.equal(app.db.prepare("SELECT count(*) n FROM audit_log WHERE action='admin.ai.job.start' AND target=?").get(initial.id!)!.n, 1);
});

async function waitFor(check: () => unknown) {
  for (let i = 0; i < 400; i++) {
    if (check()) return;
    await delay(25);
  }
  assert.fail('timed out waiting for analysis or automatic audio');
}

function mockModel(t: TestContext) {
  const interval = process.env.PBS_AI_MIN_START_INTERVAL_MS;
  process.env.PBS_AI_MIN_START_INTERVAL_MS = '0';
  t.after(() => {
    if (interval === undefined) delete process.env.PBS_AI_MIN_START_INTERVAL_MS;
    else process.env.PBS_AI_MIN_START_INTERVAL_MS = interval;
  });
  const original = globalThis.fetch;
  const chapters: number[] = [];
  const base = 'http://127.0.0.1:55149/v1';
  t.mock.method(globalThis, 'fetch', async (url: string | URL, init: RequestInit) => {
    if (String(url) !== `${base}/chat/completions`) return original(url, init);
    const prompt = JSON.parse(JSON.parse(String(init.body)).messages.at(-1).content);
    const ordinal = Number(prompt.title?.match(/\d+/)?.[0]);
    if (prompt.passages) chapters.push(ordinal);
    const result = !prompt.passages ? { characters: [] } : ordinal === 5 ? {
      characters: [{ name: '小林', gender: 'male', evidence: [{ passage: 1, quote: '小林' }] }],
      dialogue: [{ passage: 1, quote: '继续吧。', character_name: '小林' }],
    } : { characters: [], dialogue: [] };
    return Response.json({ choices: [{ message: { content: JSON.stringify(result) } }],
      usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 } });
  });
  const accounts = JSON.stringify([{ id: 'ai', label: 'Fixture', base_url: base, local: true,
    models: [{ id: 'fixture', label: 'Fixture', structured: true }] }]);
  return { accounts, chapters };
}

function audioEffects(app: TestApp, book: string) {
  const count = (sql: string) => Number(app.db.prepare(sql).get(book)!.n);
  return {
    published: count("SELECT count(*) n FROM audit_log WHERE target=? AND action='tts.cast.auto_publish'"),
    extended: count("SELECT count(*) n FROM audit_log WHERE target=? AND action='tts.cast.auto_extend'"),
    jobs: count('SELECT count(*) n FROM audio_jobs WHERE book_id=?'),
    calls: count('SELECT count(*) n FROM managed_tts_attempts WHERE book_id=?'),
    chars: count('SELECT coalesce(sum(requested_chars),0) n FROM managed_tts_attempts WHERE book_id=?'),
    cast: app.bookCast.getAdmin(book).published,
  };
}

async function importedFixture(t: TestContext) {
  const { accounts, chapters } = mockModel(t);
  const directory = await mkdtemp(join(tmpdir(), 'pbs-analysis-scope-'));
  const pass = randomUUID();
  const env = { [adminKey]: pass, PBS_DB_PATH: join(directory, 'db.sqlite'), PBS_AUDIO_MIN_FREE_BYTES: '0', PBS_AI_ACCOUNTS: accounts };
  let app = await startTestServer(env);
  t.after(async () => {
    if (app.db.isOpen) await app.close();
    await rm(directory, { recursive: true, force: true });
  });
  let token = await app.login('admin', pass);
  const post = (path: string, body: unknown, method = 'POST') => app.request(path, auth(token, jsonBody(body, { method })));
  const book = await importBook(app, token);
  const id = app.db.prepare('SELECT id FROM ai_analysis_jobs WHERE book_id=?').get(book)!.id;
  const ready = () => app.db.prepare("SELECT 1 FROM ai_analysis_jobs WHERE id=? AND status='ready'").get(id!);
  const effects = () => audioEffects(app, book);
  async function restart() {
    await app.close();
    app = await startTestServer(env);
    token = await app.login('admin', pass);
    return app;
  }
  async function enableAnalysis() {
    assert.equal((await post('/api/admin/ai/settings', { account_id: 'ai', model_id: 'fixture' }, 'PUT')).status, 200);
    await waitFor(ready);
  }
  return { app, token, book, id, post, chapters, effects, ready, restart, enableAnalysis };
}

for (const scan of ['periodic', 'startup']) test(`${scan} scan can publish a pending import after explicit whole-book analysis`, async t => {
  // Simulate skipping only the per-chapter callback. The unfiltered scan still consumes the results.
  const reconcile = DefaultBookCast.prototype.reconcile;
  let service: DefaultBookCast;
  t.mock.method(DefaultBookCast.prototype, 'reconcile', function (this: DefaultBookCast, book?: string) {
    service = this;
    if (book === undefined) reconcile.call(this);
  });
  const { book, id, app, post, chapters, effects, restart, enableAnalysis } = await importedFixture(t);
  const accepted = await post(jobs, { book_id: book });
  assert.equal(accepted.status, 202);
  assert.equal((await accepted.json()).job.id, id);
  await enableAnalysis();
  assert.deepEqual(chapters, [1, 2, 3, 4, 5, 6]);
  assert.equal(app.db.prepare('SELECT automatic FROM ai_analysis_jobs WHERE id=?').get(id!)!.automatic, 0);
  assert.ok(app.db.prepare('SELECT 1 FROM default_book_cast_pending WHERE book_id=?').get(book));
  assert.equal(effects().published, 0);
  assert.equal(effects().jobs, 0);
  if (scan === 'startup') await restart();
  else service!.reconcile();
  await waitFor(() => effects().chars > 0);
  assert.equal(effects().published, 1);
  assert.equal(effects().jobs, 1);
  assert.ok(effects().calls > 0);
});

for (const reanalyze of [false, true]) test(`automatic inventory survives missing ranges and restart (reanalyze=${reanalyze})`, async t => {
  const fixture = await importedFixture(t);
  const { token, book, id, chapters, effects, post, ready, restart, enableAnalysis } = fixture;
  let { app } = fixture;
  const reprocess = `/api/admin/books/${book}/reprocess`;
  const request = { start: 2, end: 2, mode: 'analysis', force: false };
  if (reanalyze) await checkMissing(app, token, book, 1, 1, [1]);
  assert.deepEqual(chapters, []);
  assert.equal(effects().jobs, 0);
  await enableAnalysis();
  assert.deepEqual(chapters, [1, 2, 3, 4]);
  await waitFor(() => app.db.prepare("SELECT 1 FROM audio_jobs WHERE book_id=? AND automatic=1 AND status='ready'").get(book));
  const before = effects();
  assert.equal(before.published, 1);
  assert.equal(before.extended, 0);
  assert.equal(before.jobs, 1);
  assert.ok(before.calls > 0 && before.chars > 0);
  assert.deepEqual(before.cast?.assignments, []);
  if (reanalyze) {
    await checkMissing(app, token, book, 4, 6, [5, 6]);
    await checkMissing(app, token, book, 1, 6, [5, 6]);
    assert.equal((await post(reprocess, { ...request, confirm: false })).status, 200);
    const result = await post(reprocess, { ...request, confirm: true });
    assert.equal(result.status, 202);
    const task = await result.json();
    assert.deepEqual([task.start, task.end, task.mode], [2, 2, 'analysis']);
    await waitFor(() => app.db.prepare("SELECT 1 FROM tts_reprocess_jobs WHERE id=? AND status='ready'").get(task.id));
    assert.deepEqual(chapters, [1, 2, 3, 4, 2]);
  }
  const usage = () => app.db.prepare(`SELECT c.ordinal,u.total_tokens FROM ai_analysis_usage u
    JOIN chapters c ON c.id=u.chapter_id WHERE u.job_id=? ORDER BY u.id`).all(id!).map(row => [row.ordinal, row.total_tokens]);
  assert.deepEqual(usage(), chapters.map(n => [n, 10]));
  assert.deepEqual(effects(), before);
  app = await restart();
  assert.deepEqual(effects(), before);
  assert.deepEqual(app.bookCast.getAdmin(book).analyzed_chapters, [1, 2, 3, 4]);
  assert.equal(app.db.prepare('SELECT automatic FROM ai_analysis_jobs WHERE id=?').get(id!)!.automatic, 1);
  // Explicit whole-book confirmation promotes the same job. Its automatic cast still extends.
  const response = await post(jobs, { book_id: book });
  assert.equal(response.status, 202);
  const promoted = (await response.json()).job;
  assert.equal(promoted.id, id);
  assert.equal(promoted.totalChapters, 6);
  await waitFor(ready);
  assert.deepEqual(chapters, reanalyze ? [1, 2, 3, 4, 2, 5, 6] : [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(usage(), chapters.map(n => [n, 10]));
  const after = effects();
  assert.equal(after.cast?.id, before.cast?.id);
  assert.equal(after.cast?.assignments.length, 1);
  assert.equal(after.extended, 1);
  assert.equal(after.calls, before.calls);
  assert.equal(after.chars, before.chars);
});
