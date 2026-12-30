import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { DefaultBookCast } from '../src/tts/default-book-cast.ts';
import { AudioInventory } from '../src/tts/audio-inventory.ts';
import { SharedAudio } from '../src/tts/shared-audio.ts';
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
  assert.equal(rejection.status, 400);
  assert.equal((await rejection.json()).code, 'invalid_selection');
  // Audio-only confirmation still reports the actual readiness conflict.
  const audio = await app.request(path, auth(token, jsonBody({ start, end, mode: 'audio', force: false, confirm: true })));
  assert.equal(audio.status, 409);
  assert.equal((await audio.json()).code, 'chapter_analysis_pending');
}

test('unsupported or mixed scopes cannot promote a pending automatic job, even with a valid book_id', async t => {
  const { accounts } = mockModel(t);
  const pass = randomUUID();
  const app = await startTestServer({ [adminKey]: pass, PBS_AI_ACCOUNTS: accounts });
  t.after(() => app.close());
  const token = await app.login('admin', pass);
  const book_id = await importBook(app, token);
  const job = () => app.db.prepare('SELECT id,automatic,chapter_count,targeted FROM ai_analysis_jobs WHERE book_id=? AND automatic=1').get(book_id)!;
  const initial = job();
  assert.equal(initial.automatic, 1);
  assert.equal(initial.chapter_count, 4);
  assert.equal(initial.targeted, 0);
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
  const request = { target: { book_id, analysis_base, ranges: [{ start: 2, end: 2 }] }, mode: 'missing', request_id: randomUUID() };
  checkJson('POST', jobs, request);
  for (const body of [{ ...request, book_id }, { ...request, target: { ...request.target, ranges: [] } },
    { ...request, target: { book_id, ranges: request.target.ranges } }, { ...request, mode: 'unknown' }]) {
    const invalid = await post(body);
    assert.equal(invalid.status, 400);
    assert.equal(validate!(body), false);
  }
  for (const stale of [`2:${identity.content_hash}`, '1:changed']) {
    const rejected = await post({ book_id, analysis_base: stale });
    assert.equal(rejected.status, 409);
    assert.equal((await rejected.json()).code, 'book_changed');
    const scoped = await post({ ...request, target: { ...request.target, analysis_base: stale } });
    assert.equal(scoped.status, 409);
    assert.equal((await scoped.json()).code, 'book_changed');
  }
  assert.deepEqual(job(), initial);
  assert.equal(app.db.prepare('SELECT count(*) n FROM ai_analysis_jobs WHERE book_id=?').get(book_id)!.n, 1);
  for (const table of ['ai_analysis_usage', 'tts_reprocess_jobs', 'book_cast_revisions', 'audio_jobs', 'managed_tts_attempts']) {
    assert.equal(app.db.prepare(`SELECT count(*) n FROM ${table}`).get()!.n, 0, table);
  }
  assert.ok(app.db.prepare('SELECT 1 FROM default_book_cast_pending WHERE book_id=?').get(book_id));
  assert.equal(app.db.prepare("SELECT 1 FROM audit_log WHERE action='admin.ai.job.start'").get(), undefined);
  checkJson('POST', jobs, { book_id });
  checkJson('POST', jobs, { book_id, analysis_base });
  assert.equal((await app.request(`${jobs}/${initial.id}/action`, auth(token, jsonBody({ action: 'pause' })))).status, 200);
  const settings = await app.request('/api/admin/ai/settings', auth(token,
    jsonBody({ account_id: 'ai', model_id: 'fixture' }, { method: 'PUT' })));
  assert.equal(settings.status, 200);
  const accepted = await post({ book_id, analysis_base });
  assert.equal(accepted.status, 202);
  const data = await accepted.json();
  checkJson('POST', jobs, data, 202);
  assert.notEqual(data.job.id, initial.id);
  assert.equal(data.job.totalChapters, 6);
  assert.equal(data.job.targeted, false);
  assert.deepEqual(job(), initial);
  assert.equal(app.db.prepare("SELECT count(*) n FROM audit_log WHERE action='admin.ai.job.start' AND target=?").get(data.job.id)!.n, 1);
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
  let briefCalls = 0;
  const base = 'http://127.0.0.1:55149/v1';
  t.mock.method(globalThis, 'fetch', async (url: string | URL, init: RequestInit) => {
    if (String(url) !== `${base}/chat/completions`) return original(url, init);
    const prompt = JSON.parse(JSON.parse(String(init.body)).messages.at(-1).content);
    const ordinal = Number(prompt.title?.match(/\d+/)?.[0]);
    if (prompt.passages) chapters.push(ordinal);
    else briefCalls++;
    const result = !prompt.passages ? {
      characters: prompt.characters.map(({ character_id }: { character_id: string }) => ({ character_id, tier: 'main' })),
    } : ordinal === 5 ? {
      characters: [{ name: '小林', gender: 'male', evidence: [{ passage: 1, quote: '小林' }] }],
      dialogue: [{ passage: 1, quote: '继续吧。', character_name: '小林' }],
    } : { characters: [], dialogue: [] };
    return Response.json({ choices: [{ message: { content: JSON.stringify(result) } }],
      usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 } });
  });
  const accounts = JSON.stringify([{ id: 'ai', label: 'Fixture', base_url: base, local: true,
    models: [{ id: 'fixture', label: 'Fixture', structured: true }] }]);
  return { accounts, chapters, briefCalls: () => briefCalls };
}

function audioEffects(app: TestApp, book: string) {
  const count = (sql: string) => Number(app.db.prepare(sql).get(book)!.n);
  return {
    published: count("SELECT count(*) n FROM audit_log WHERE target=? AND action='tts.cast.auto_publish'"),
    extended: count("SELECT count(*) n FROM audit_log WHERE target=? AND action='tts.cast.auto_extend'"),
    jobs: count('SELECT count(*) n FROM audio_jobs WHERE book_id=?'),
    calls: count('SELECT count(*) n FROM managed_tts_attempts WHERE book_id=?'),
    sent: count('SELECT count(*) n FROM managed_tts_attempts WHERE book_id=? AND dispatched_at IS NOT NULL'),
    chars: count('SELECT coalesce(sum(requested_chars),0) n FROM managed_tts_attempts WHERE book_id=?'),
    cast: app.bookCast.getAdmin(book).published,
  };
}

async function importedFixture(t: TestContext) {
  const { accounts, chapters, briefCalls } = mockModel(t);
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
  async function enableAnalysis(pause = false) {
    if (pause) assert.equal((await post(`${jobs}/${id}/action`, { action: 'pause' })).status, 200);
    assert.equal((await post('/api/admin/ai/settings', { account_id: 'ai', model_id: 'fixture' }, 'PUT')).status, 200);
    if (!pause) await waitFor(ready);
  }
  async function analyze(start: number, end: number, mode: 'missing' | 'rebuild') {
    const row = app.db.prepare('SELECT content_version,content_hash FROM books WHERE id=?').get(book)!;
    const target = { book_id: book, analysis_base: `${row.content_version}:${row.content_hash}`, ranges: [{ start, end }] };
    const body = { target, mode, request_id: randomUUID() };
    checkJson('POST', jobs, body);
    const response = await post(jobs, body);
    assert.equal(response.status, 202);
    const { job } = await response.json();
    assert.equal(job.targeted, true);
    assert.equal(job.totalChapters, end - start + 1);
    assert.notEqual(job.id, id);
    await waitFor(() => app.db.prepare("SELECT 1 FROM ai_analysis_jobs WHERE id=? AND status='ready'").get(job.id));
    return job.id;
  }
  return { app, token, book, id, post, chapters, effects, ready, restart, enableAnalysis, analyze, briefCalls };
}

test('a manual task does not mask an interrupted automatic enqueue with a committed import receipt', async t => {
  const f = await importedFixture(t);
  await f.enableAnalysis(true);
  await f.analyze(1,1,'missing');
  assert.equal(f.effects().published,0);
  f.app.db.prepare('DELETE FROM ai_analysis_jobs WHERE id=? AND automatic=1').run(f.id!);
  const restarted = await f.restart();
  await waitFor(() => restarted.db.prepare(`SELECT 1 FROM ai_analysis_jobs WHERE book_id=? AND automatic=1
    AND status='ready'`).get(f.book));
  await waitFor(() => f.effects().published === 1);
  assert.deepEqual(f.chapters,[1,2,3,4]);
});

for (const scan of ['periodic', 'startup']) test(`${scan} scan requires independent demand after legacy whole-book analysis`, async t => {
  // Delay the immediate notification to exercise the same authorization decision on recovery.
  const reconcile = DefaultBookCast.prototype.reconcile;
  let service: DefaultBookCast;
  t.mock.method(DefaultBookCast.prototype, 'reconcile', function (this: DefaultBookCast, book?: string) {
    service = this;
    if (book === undefined) reconcile.call(this);
  });
  const { book, id, app, post, chapters, effects, restart, enableAnalysis, ready } = await importedFixture(t);
  await enableAnalysis(true);
  const before = effects();
  const accepted = await post(jobs, { book_id: book });
  assert.equal(accepted.status, 202);
  const full = (await accepted.json()).job;
  assert.notEqual(full.id, id);
  assert.equal(full.targeted, false);
  await waitFor(() => app.db.prepare("SELECT 1 FROM ai_analysis_jobs WHERE id=? AND status='ready'").get(full.id));
  assert.deepEqual(chapters, [1, 2, 3, 4, 5, 6]);
  assert.deepEqual({ ...app.db.prepare('SELECT automatic,status FROM ai_analysis_jobs WHERE id=?').get(id!) },
    { automatic: 1, status: 'paused' });
  assert.ok(app.db.prepare('SELECT 1 FROM default_book_cast_pending WHERE book_id=?').get(book));
  assert.equal(effects().published, 0);
  assert.equal(effects().jobs, 0);
  const current = scan === 'startup' ? await restart() : app;
  service!.reconcile();
  assert.deepEqual(effects(), before);
  assert.equal(current.db.prepare('SELECT 1 FROM audio_inventory_books WHERE book_id=?').get(book), undefined);
  assert.ok(current.db.prepare('SELECT 1 FROM default_book_cast_pending WHERE book_id=?').get(book));
  assert.equal((await post(`${jobs}/${id}/action`, { action: 'resume' })).status, 200);
  await waitFor(ready);
  service!.reconcile();
  await waitFor(() => effects().chars > 0);
  assert.deepEqual(chapters, [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(effects().cast?.assignments, []);
  assert.equal(effects().published, 1);
  assert.equal(effects().jobs, 1);
  assert.ok(effects().calls > 0);
});

for (const reanalyze of [false, true]) test(`automatic inventory survives missing ranges and restart (reanalyze=${reanalyze})`, async t => {
  const fixture = await importedFixture(t);
  const { token, book, id, chapters, effects, post, ready, restart, enableAnalysis, analyze } = fixture;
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
    assert.equal(result.status, 400);
    assert.equal((await result.json()).code, 'invalid_selection');
    const task = await analyze(2, 2, 'rebuild');
    assert.equal(app.db.prepare('SELECT count(*) n FROM tts_reprocess_jobs WHERE book_id=?').get(book)!.n, 0);
    assert.deepEqual(app.db.prepare('SELECT ordinal FROM ai_analysis_chapters WHERE job_id=?').all(task).map(row => row.ordinal), [2]);
    assert.deepEqual(chapters, [1, 2, 3, 4, 2]);
  }
  const usage = () => app.db.prepare(`SELECT c.ordinal,u.total_tokens FROM ai_analysis_usage u
    JOIN chapters c ON c.id=u.chapter_id WHERE c.book_id=? ORDER BY u.id`).all(book).map(row => [row.ordinal, row.total_tokens]);
  assert.deepEqual(usage(), chapters.map(n => [n, 10]));
  assert.deepEqual(effects(), before);
  app = await restart();
  assert.deepEqual(effects(), before);
  assert.deepEqual(app.bookCast.getAdmin(book).analyzed_chapters, [1, 2, 3, 4]);
  assert.equal(app.db.prepare('SELECT automatic FROM ai_analysis_jobs WHERE id=?').get(id!)!.automatic, 1);
  // The legacy whole-book request owns only its missing calls. It has no audio commission.
  const response = await post(jobs, { book_id: book });
  assert.equal(response.status, 202);
  const whole = (await response.json()).job;
  assert.notEqual(whole.id, id);
  assert.equal(whole.totalChapters, 6);
  assert.equal(whole.targeted, false);
  assert.equal(whole.reusedChapters, 4);
  await waitFor(() => app.db.prepare("SELECT 1 FROM ai_analysis_jobs WHERE id=? AND status='ready'").get(whole.id));
  assert.ok(ready());
  assert.deepEqual({ ...app.db.prepare('SELECT automatic,chapter_count FROM ai_analysis_jobs WHERE id=?').get(id!) },
    { automatic: 1, chapter_count: 4 });
  assert.deepEqual(chapters, reanalyze ? [1, 2, 3, 4, 2, 5, 6] : [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(usage(), chapters.map(n => [n, 10]));
  const after = effects();
  assert.equal(after.cast?.id, before.cast?.id);
  assert.deepEqual(after.cast?.assignments, before.cast?.assignments);
  assert.equal(after.extended, 0);
  assert.equal(after.calls, before.calls);
  assert.equal(after.chars, before.chars);
  assert.deepEqual(after, before);
  await restart();
  assert.deepEqual(effects(), before);
});

for (const range of [[1, 1], [5, 5], [1, 6]] as const) {
  test(`A10 pending import ignores analysis-only ${range.join('–')} through scans and recovery`, async t => {
    const reconcile = DefaultBookCast.prototype.reconcile;
    let service: DefaultBookCast;
    const notifications: string[] = [];
    t.mock.method(DefaultBookCast.prototype, 'reconcile', function (this: DefaultBookCast, id?: string) {
      service = this;
      if (id) notifications.push(id);
      return reconcile.call(this, id);
    });
    const fixture = await importedFixture(t);
    const { book, effects, post, id, enableAnalysis, analyze, restart, ready, chapters } = fixture;
    let { app } = fixture;
    await enableAnalysis(true);
    const before = effects();
    const result = await analyze(range[0], range[1], 'missing');
    const selected = Array.from({ length: range[1] - range[0] + 1 }, (_, index) => range[0] + index);
    assert.deepEqual(chapters, selected);
    assert.deepEqual(notifications, []);
    assert.deepEqual(app.bookCast.getAdmin(book).analyzed_chapters, selected);
    const unchanged = () => {
      assert.deepEqual(effects(), before);
      assert.ok(app.db.prepare('SELECT 1 FROM default_book_cast_pending WHERE book_id=?').get(book));
      assert.equal(app.db.prepare('SELECT 1 FROM audio_inventory_books WHERE book_id=?').get(book), undefined);
      assert.equal(app.db.prepare('SELECT 1 FROM automatic_cast_progress WHERE book_id=?').get(book), undefined);
      assert.deepEqual({ ...app.db.prepare('SELECT automatic,status FROM ai_analysis_jobs WHERE id=?').get(id!) },
        { automatic: 1, status: 'paused' });
      assert.equal(app.db.prepare('SELECT count(*) n FROM ai_analysis_usage WHERE job_id=?').get(result)!.n, selected.length);
    };
    unchanged();
    service!.reconcile();
    unchanged();
    app = await restart();
    service!.reconcile();
    unchanged();
    assert.deepEqual(chapters, selected);
    // A genuine resumption may consume the accepted head. A distant manual-only speaker stays unbound.
    assert.equal((await post(`${jobs}/${id}/action`, { action: 'resume' })).status, 200);
    await waitFor(ready);
    service!.reconcile();
    await waitFor(() => effects().chars > 0);
    assert.equal(effects().published, 1);
    assert.equal(effects().jobs, 1);
    assert.deepEqual(effects().cast?.assignments, []);
    assert.deepEqual(chapters, [...selected, ...[1, 2, 3, 4].filter(n => !selected.includes(n))]);
  });
}

for (const state of ['warm', 'paused', 'reclaimed']) {
  test(`A10 targeted dialogue keeps the partial cast and ${state} inventory across restart`, async t => {
    const fixture = await importedFixture(t);
    const { book, effects, chapters, enableAnalysis, analyze, restart } = fixture;
    let { app } = fixture;
    await enableAnalysis();
    await waitFor(() => app.db.prepare("SELECT 1 FROM audio_jobs WHERE book_id=? AND status='ready'").get(book));
    if (state === 'paused') {
      assert.equal((await fixture.post(`/api/admin/tts/inventory/${book}/pause`, {})).status, 200);
    }
    if (state === 'reclaimed') {
      app.db.prepare('INSERT OR REPLACE INTO shared_audio_reclaims VALUES(?,1,1)').run(book);
    }
    const before = effects();
    const manual = await analyze(5, 5, 'missing');
    assert.equal(app.db.prepare('SELECT targeted FROM ai_analysis_jobs WHERE id=?').get(manual)!.targeted, 1);
    assert.deepEqual(chapters, [1, 2, 3, 4, 5]);
    assert.deepEqual(effects(), before);
    app = await restart();
    assert.deepEqual(effects(), before);
    assert.equal(app.db.prepare('SELECT paused FROM audio_inventory_books WHERE book_id=?').get(book)!.paused,
      Number(state === 'paused'));
    assert.equal(!!app.db.prepare('SELECT 1 FROM shared_audio_reclaims WHERE book_id=?').get(book), state === 'reclaimed');
    assert.equal(app.db.prepare('SELECT sum(total_tokens) n FROM ai_analysis_usage WHERE job_id=?').get(manual)!.n, 10);
    assert.deepEqual(chapters, [1, 2, 3, 4, 5]);
  });
}

test('A11 sparse coverage and an identical rebuild persist one paid brief across restart', async t => {
  const { app, book, briefCalls, chapters, effects, enableAnalysis, analyze, restart } = await importedFixture(t);
  await enableAnalysis(true);
  const before = effects();
  await analyze(5, 6, 'missing');
  await analyze(2, 4, 'missing');
  assert.equal(briefCalls(), 0);
  assert.equal(app.db.prepare('SELECT 1 FROM book_character_briefs WHERE book_id=?').get(book), undefined);
  await analyze(1, 1, 'missing');
  await waitFor(() => app.db.prepare("SELECT 1 FROM book_character_briefs WHERE book_id=? AND status='ready'").get(book));
  assert.equal(briefCalls(), 1);
  const generation = () => app.db.prepare('SELECT input_generation FROM book_character_briefs WHERE book_id=?').get(book)!.input_generation;
  const previous = Number(generation());
  await analyze(5, 5, 'rebuild');
  assert.ok(Number(generation()) > previous);
  assert.equal(briefCalls(), 1);
  assert.deepEqual(chapters, [5, 6, 2, 3, 4, 1, 5]);
  await restart();
  assert.deepEqual(effects(), before);
  assert.equal(briefCalls(), 1);
});

test('A10 independent playback warms the same successors with or without a targeted result', async t => {
  const runs = [];
  for (const manual of [false, true]) {
    const f = await importedFixture(t);
    const { book, app, chapters, effects, enableAnalysis, analyze, restart } = f;
    await enableAnalysis();
    await waitFor(() => app.db.prepare("SELECT 1 FROM audio_jobs WHERE book_id=? AND status='ready'").get(book));
    const before = effects();
    if (manual) await analyze(6, 6, 'missing');
    assert.deepEqual(effects(), before);
    const key = app.db.prepare('SELECT content_version,cast_revision_id,requested_by FROM audio_inventory_books WHERE book_id=?')
      .get(book)!;
    app.db.prepare('UPDATE books SET enabled=1 WHERE id=?').run(book);
    const audio = new SharedAudio(app.db, app.config.dbPath);
    const inventory = new AudioInventory(app.db, audio);
    inventory.activity({ book_id: book, content_version: Number(key.content_version), cast_revision_id: String(key.cast_revision_id),
      user_id: String(key.requested_by), session_id: randomUUID(), ordinal: 5, sequence: 1, state: 'playing', rate: 1, played_ms: 0 });
    assert.equal(app.db.prepare('SELECT ordinal FROM audio_inventory_positions WHERE book_id=?').get(book)?.ordinal, 5);
    const resumed = await restart();
    await waitFor(() => resumed.db.prepare(`SELECT 1 FROM audio_jobs WHERE book_id=? AND chapter_start=6
      AND automatic=1 AND status='ready'`).get(book));
    await waitFor(() => f.ready());
    assert.deepEqual([...chapters].sort(), [1, 2, 3, 4, 5, 6]);
    const after = effects();
    assert.equal(after.cast?.id, before.cast?.id);
    assert.equal(after.cast?.assignments.length, 1);
    assert.equal(after.extended, 1);
    assert.ok(after.sent > before.sent && after.chars > before.chars);
    const { jobs: count, calls, chars, extended, sent } = after;
    runs.push({ count, calls, chars, extended, sent, assignments: after.cast?.assignments.length });
    await resumed.close();
  }
  assert.deepEqual(runs[0], runs[1]);
});
