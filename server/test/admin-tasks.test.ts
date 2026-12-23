import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createUser } from '../src/admin.ts';
import { recordAudit } from '../src/audit.ts';
import { ReadingFileGc } from '../src/reading-file-gc.ts';
import { epubFixture } from './epub-fixture.ts';
import { auth, jsonBody, startTestServer, type TestApp } from './helpers.ts';

const tasksPath = '/api/admin/tasks';
const credential = randomUUID();
const privateSource = 'Synthetic-private-text-marker';

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'pbs-task-center-'));
  const env = { PBS_DB_PATH: join(dir, 'test.sqlite'), PBS_ADMIN_PASSWORD: credential };
  let app = await startTestServer(env);
  t.after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });
  return {
    get app() { return app; },
    async restart() {
      await app.close();
      app = await startTestServer(env);
    },
  };
}

async function responseJson(response: Response, status = 200) {
  assert.equal(response.status, status, await response.clone().text());
  return response.json();
}

function upload(app: TestApp, token: string, format: 'txt' | 'epub') {
  const type = format === 'txt' ? 'imports' : 'epub-imports';
  const source = format === 'txt' ? Buffer.from(`第一章 开始\n${privateSource}\n`) : Buffer.from(epubFixture());
  const url = `/api/admin/${type}`;
  const uploaded = app.request(`${url}?filename=${privateSource}.${format}`, auth(token, {
    method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: source,
  }));
  return uploaded.then((response) => responseJson(response, 201)).then(({ import: draft }) => ({ draft, path: `${url}/${draft.id}` }));
}

async function read(app: TestApp, token: string, query = '') {
  const response = await app.request(`${tasksPath}${query}`, auth(token));
  assert.equal(response.headers.get('cache-control'), 'no-store');
  return responseJson(response);
}

test('task center authorizes administrators, scopes live drafts to their owners, and reads completed imports across restart', async (t) => {
  const f = await fixture(t);
  const { app } = f;
  createUser(app.db, { username: 'tasks-reader', password: credential, accessScope: 'all' });
  createUser(app.db, { username: 'tasks-admin', password: credential, role: 'admin' });
  const admin = await app.login('admin', credential);
  const other = await app.login('tasks-admin', credential);
  const member = await app.login('tasks-reader', credential);
  assert.equal((await app.request(tasksPath)).status, 401);
  assert.equal((await app.request(tasksPath, auth(member))).status, 403);
  for (const query of ['?category=unknown', '?status=unknown', '?limit=0', '?offset=-1']) {
    assert.equal((await app.request(`${tasksPath}${query}`, auth(admin))).status, 400);
  }

  const txt = await upload(app, admin, 'txt');
  const epub = await upload(app, admin, 'epub');
  const drafts = await read(app, admin, '?category=import&status=awaiting_confirmation');
  assert.deepEqual(drafts.tasks.map(({ format }: { format: string }) => format).sort(), ['epub', 'txt']);
  assert.doesNotMatch(JSON.stringify(drafts), new RegExp(privateSource));
  assert.deepEqual((await read(app, other)).tasks, []);
  const draftId = `draft:${txt.draft.id}`;
  assert.ok(drafts.tasks.some(({ id }: { id: string }) => id === draftId));

  const { book: first } = await responseJson(await app.request(`${txt.path}/confirm`, auth(admin,
    jsonBody({ title: '任务测试 TXT', revision: txt.draft.revision }))), 201);
  const { book: second } = await responseJson(await app.request(`${epub.path}/confirm`, auth(admin,
    jsonBody({ title: '任务测试 EPUB' }))), 201);
  const firstPage = await read(app, other, '?category=import&status=ready&limit=1');
  assert.equal(firstPage.next_offset, 1);
  const secondPage = await read(app, other, '?category=import&status=ready&limit=1&offset=1');
  assert.equal(secondPage.next_offset, null);
  assert.deepEqual(new Set([...firstPage.tasks, ...secondPage.tasks].map((task) => task.book_id)), new Set([first.id, second.id]));

  // Exercise legacy receipt-only records and audit-only records for removed books.
  app.db.prepare("DELETE FROM txt_import_rule_sets WHERE book_id = ?").run(first.id);
  app.db.prepare("DELETE FROM audit_log WHERE action = 'admin.import.confirm' AND target = ?").run(first.id);
  app.db.prepare('DELETE FROM books WHERE id = ?').run(second.id);
  await upload(app, admin, 'txt');
  await f.restart();
  const restartedAdmin = await f.app.login('admin', credential);
  const after = await read(f.app, restartedAdmin, '?category=import');
  assert.deepEqual(after.tasks.map((task: { format: string; status: string; book_id: string | null }) =>
    [task.format, task.status, task.book_id]).sort(), [['epub', 'ready', null], ['txt', 'ready', first.id]]);
});

test('task center projects committed versions, real job progress and file reclamation results', async (t) => {
  const { app } = await fixture(t);
  const admin = await app.login('admin', credential);
  const epub = await upload(app, admin, 'epub');
  const { book } = await responseJson(await app.request(`${epub.path}/confirm`, auth(admin,
    jsonBody({ title: '版本测试 EPUB' }))), 201);
  const { import: revision } = await responseJson(await app.request(`/api/admin/books/${book.id}/epub-revision`, auth(admin, jsonBody({}))), 201);
  const cleanup = await read(app, admin, '?category=cleanup');
  assert.deepEqual(cleanup.tasks.map((task: { format: string; status: string }) =>
    [task.format, task.status]), [['epub', 'awaiting_confirmation']]);
  const path = `/api/admin/epub-imports/${revision.id}`;
  const { import: changed } = await responseJson(await app.request(`${path}/preview`, auth(admin, jsonBody({ cleanup_rules: [] }, { method: 'PUT' }))));
  await responseJson(await app.request(`${path}/confirm`, auth(admin, jsonBody({ revision: changed.revision }))));
  const published = await read(app, admin, '?category=cleanup&status=ready');
  assert.deepEqual(published.tasks.map((task: { operation: string; content_version: number }) =>
    [task.operation, task.content_version]), [['revision', 2]]);

  const now = new Date().toISOString();
  const actorId = app.db.prepare("SELECT id FROM users WHERE username = 'admin'").get()!.id;
  const contentHash = app.db.prepare('SELECT content_hash FROM books WHERE id = ?').get(book.id)!.content_hash;
  app.db.prepare('DELETE FROM ai_analysis_jobs WHERE book_id = ?').run(book.id);
  const retryAt = new Date(Date.now() + 60_000).toISOString();
  app.db.prepare(`INSERT INTO ai_analysis_jobs (id, book_id, content_hash, content_version, account_id, model_id, config_id,
    status, error, retry_at, requested_by, created_at, updated_at, chapter_count) VALUES ('ai-1', ?, ?, 2, 'internal-account',
      'internal-model', 'internal-config', 'waiting_quota', ?, ?, ?, ?, ?, 2)`)
    .run(book.id, contentHash, privateSource, retryAt, actorId, now, now);
  const chapter = app.db.prepare('SELECT id FROM chapters WHERE book_id = ? ORDER BY ordinal LIMIT 1').get(book.id)!;
  app.db.prepare(`INSERT INTO ai_analysis_chapters (job_id, chapter_id, ordinal, content_hash, candidate_json)
    VALUES ('ai-1', ?, 1, ?, ?)`).run(chapter.id, contentHash, JSON.stringify({ privateSource }));
  const analysis = (await read(app, admin, '?category=ai&status=waiting')).tasks;
  assert.equal(analysis.length, 1);
  assert.equal(analysis[0].reason, 'task_error');
  assert.equal(analysis[0].retry_at, retryAt);
  assert.deepEqual(analysis[0].progress, { completed: 1, total: 2 });
  assert.doesNotMatch(JSON.stringify(analysis), /internal-|Synthetic-private-text-marker/);

  app.db.prepare(`INSERT INTO audio_jobs (id, book_id, content_hash, content_version, analysis_revision_id, cast_revision_id,
    language, format, selection_json, chapter_start, chapter_end, requested_by, status, error, created_at, updated_at)
    VALUES ('audio-1', ?, ?, 2, 'analysis-2', 'cast-2', 'zh-CN', 'mp3', '{"kind":"all"}', 1, 2, ?, 'waiting', 'storage_full', ?, ?)`)
    .run(book.id, contentHash, actorId, now, now);
  app.db.prepare(`INSERT INTO audio_job_chapters (job_id, ordinal, content_hash, planned, completed)
    VALUES ('audio-1', 1, ?, 1, 1), ('audio-1', 2, ?, 0, 0)`).run(contentHash, contentHash);
  const audio = (await read(app, admin, '?category=audio&status=waiting')).tasks;
  assert.deepEqual(audio.map((task: { progress: unknown; reason: string; cast_revision_id: string }) =>
    [task.progress, task.reason, task.cast_revision_id]), [[{ completed: 1, total: 2 }, 'storage_full', 'cast-2']]);

  const gc = new ReadingFileGc(app.db, app.config.dbPath, { now: () => 100 });
  app.db.prepare('INSERT INTO reading_file_gc_queue (hash, collect_after) VALUES (?, ?)').run('a'.repeat(64), 100);
  assert.deepEqual((await read(app, admin, '?category=reclaim')).reading_file_queue,
    { pending: 1, due: 1, next_eligible_at: new Date(100).toISOString() });
  gc.collect();
  await responseJson(await app.request('/api/admin/tts/audio-storage/cleanup', auth(admin, jsonBody({}))));
  recordAudit(app.db, { action: 'system.audio_reclaim', outcome: 'failure', detail: privateSource });
  const reclaim = await read(app, admin, '?category=reclaim');
  assert.equal(reclaim.reading_file_queue.pending, 0);
  assert.equal(reclaim.tasks.length, 3);
  assert.ok(reclaim.tasks.some((task: { operation: string; reclaim?: { removed?: number } }) =>
    task.operation === 'reading_reclaim' && task.reclaim?.removed === 1));
  assert.ok(reclaim.tasks.some((task: { operation: string; reclaim?: { bytes?: number } }) =>
    task.operation === 'audio_reclaim' && task.reclaim?.bytes === 0));
  assert.doesNotMatch(JSON.stringify(reclaim), /aaaaa|Synthetic-private-text-marker/);
  const failed = await read(app, admin, '?category=reclaim&status=failed');
  assert.equal(failed.tasks.length, 1);
  recordAudit(app.db, { action: 'system.reading_file_reclaim', outcome: 'failure', detail: null });
  const automatic = await read(app, admin, '?category=reclaim');
  const readingFailure = automatic.tasks.find((task: { operation: string; reclaim?: unknown }) =>
    task.operation === 'reading_reclaim' && !task.reclaim);
  assert.equal(readingFailure?.status, 'ready');
  const stillFailed = await read(app, admin, '?category=reclaim&status=failed');
  assert.equal(stillFailed.tasks.length, 1);
});
