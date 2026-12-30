import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { createBook } from '../src/admin.ts';
import { AiJobs } from '../src/analysis/ai-jobs.ts';
import { ReadingFileGc } from '../src/reading-file-gc.ts';
import { AudioJobs } from '../src/tts/audio-jobs.ts';
import { ChapterReprocess } from '../src/tts/chapter-reprocess.ts';
import { auth, jsonBody, startTestServer, type TestApp } from './helpers.ts';
import { checkJson, entry, resolve } from './openapi.ts';

const path = '/api/admin/tasks';
const at = '2026-06-01T12:00:00.000Z';
const credential = randomUUID();

async function fixture(t: TestContext) {
  // Keep the actual queues and DTOs, but don't let a scheduler claim the test rows between requests.
  let jobs: AudioJobs;
  t.mock.method(AudioJobs.prototype, 'startScheduler', function (this: AudioJobs) { jobs = this; });
  t.mock.method(AiJobs.prototype, 'startScheduler', () => {});
  t.mock.method(ChapterReprocess.prototype, 'recover', () => {});
  const app = await startTestServer({ PBS_ADMIN_PASSWORD: credential, PBS_DEMO_MODE: '0' });
  t.after(() => app.close());
  const admin = await app.login('admin', credential);
  const request = (query: string) => app.request(`${path}?${query}`, auth(admin));
  async function read(query = 'view=active') {
    const response = await request(query);
    assert.equal(response.status, 200, await response.clone().text());
    const page = await response.json();
    checkJson('GET', path, page, 200);
    return page;
  }
  return { app, db: app.db, jobs: jobs!, admin, request, read };
}

function book(app: TestApp, title: string) {
  return createBook(app.db, { title, author: '测试作者', language: 'zh-CN',
    chapters: [1, 2, 3].map(n => ({ title: `第${n}章`, text: '测试正文' })) });
}

type Book = ReturnType<typeof book>;
function audio(app: TestApp, b: Book, id: string, status: string, error: string | null = null, lease: number | null = null, automatic = false) {
  app.db.prepare(`INSERT INTO audio_jobs (id, book_id, content_hash, content_version, analysis_revision_id,
    cast_revision_id, language, format, selection_json, chapter_start, chapter_end, requested_by, status,
    error, owner, lease_until, created_at, updated_at, automatic)
    VALUES (?, ?, ?, 1, 'analysis', 'cast', 'zh-CN', 'wav', '{"kind":"range","start":1,"end":3}',
      1, 3, 'admin', ?, ?, ?, ?, ?, ?, ?)`).run(id, b.id, b.contentHash, status, error, lease ? id : null, lease, at, at, Number(automatic));
}

function parent(app: TestApp, b: Book, id: string, status: string, error: string | null = null) {
  app.db.prepare(`INSERT INTO tts_reprocess_jobs (id, book_id, actor, base, start, end, mode, force, completed, status, error)
    VALUES (?, ?, 'admin', 'base', 1, 3, 'update', 0, 1, ?, ?)`).run(id, b.id, status, error);
}

function link(app: TestApp, b: Book, parentId: string, child: string, ordinal = 2) {
  const diff = randomUUID();
  app.db.prepare(`INSERT INTO tts_plan_diffs (id, book_id, created_by, base_json, target_json, operations_json,
    status, job_id, expires_at) VALUES (?, ?, 'admin', '{}', '{}', '[]', 'running', ?, 0)`).run(diff, b.id, child);
  app.db.prepare(`INSERT INTO tts_reprocess_chapters (job_id, ordinal, chapter_hash, generation, diff_id)
    VALUES (?, ?, 'hash', 1, ?)`).run(parentId, ordinal, diff);
  app.db.prepare('UPDATE audio_jobs SET diff_id = ? WHERE id = ?').run(diff, child);
}

test('active returns all jobs, ignores pagination, and keeps legacy pagination and filters intact', async t => {
  const { app, db, read } = await fixture(t);
  const b = book(app, '长队列');
  for (let n = 0; n < 105; n++) audio(app, b, `job-${n}`, 'queued');
  audio(app, b, 'completed', 'ready');
  audio(app, b, 'old', 'queued', 'cast_superseded');
  db.prepare(`INSERT INTO ai_analysis_jobs (id,book_id,content_hash,content_version,account_id,model_id,config_id,
    status,error,requested_by,created_at,updated_at,chapter_count)
    VALUES ('main',?,?,1,'account','model','config','waiting_quota','quota','admin',?,?,3)`).run(b.id, b.contentHash, at, at);
  db.prepare(`INSERT INTO tts_reading_jobs (id,book_id,content_hash,content_version,range_json,cursor_json,
    status,error,requested_by,created_at,updated_at) VALUES ('sub',?,?,1,'{}','{"completed":1,"total":3}',
    'waiting_quota','private-error','admin',?,?)`).run(b.id, b.contentHash, at, at);
  const queue = t.mock.method(ReadingFileGc.prototype, 'queueStatus');
  const active = await read('view=active&limit=1&offset=99');
  assert.equal(active.tasks.length, 107);
  assert.equal(active.next_offset, null);
  assert.equal(active.reading_file_queue, null);
  assert.equal(queue.mock.callCount(), 0);
  assert.equal(active.summary.queued_count, 107);
  assert.doesNotMatch(JSON.stringify(active), /private-error|audio:old|audio:completed/);
  const ai = await read('view=active&status=waiting&blocked_by=ai:main,reading:sub&limit=bad&offset=-1');
  assert.deepEqual(ai.tasks.map(task => [task.id, task.status, task.wait_reason, task.blocked_by_ids]),
    [['reading:sub', 'waiting', undefined, []], ['ai:main', 'waiting', 'quota', []]]);
  assert.deepEqual(ai.summary, active.summary);
  const legacy = await read('');
  assert.equal(legacy.tasks.length, 30);
  assert.equal(legacy.next_offset, 30);
  assert.ok(legacy.reading_file_queue);
  assert.ok(!('summary' in legacy));
  assert.equal((await read('view=history&status=superseded')).tasks[0].id, 'audio:old');
  const schemas = resolve('paths/reports.yaml#/components/schemas', entry);
  assert.ok(!('maxItems' in schemas.ActiveTaskPage.properties.tasks));
  assert.equal(schemas.TaskPage.properties.tasks.maxItems, 100);
});

test('analysis history and active tasks count only their own targets, including reused successes', async t => {
  const { app, db, read } = await fixture(t);
  const b = book(app, '历史任务');
  const job = db.prepare(`INSERT INTO ai_analysis_jobs (id,book_id,content_hash,content_version,account_id,model_id,config_id,
    status,requested_by,created_at,updated_at,chapter_count,targeted,scope_mode)
    VALUES (?,?,?,1,'account','model','config',?,'admin',?,?,3,1,'missing')`);
  const target = db.prepare(`INSERT INTO ai_analysis_chapters(job_id,chapter_id,ordinal,content_hash,candidate_json,reused_from_job_id)
    SELECT ?,id,ordinal,content_hash,?,? FROM chapters WHERE book_id=? AND ordinal=?`);
  job.run('first', b.id, b.contentHash, 'failed', at, at);
  target.run('first', '{}', null, b.id, 1);
  target.run('first', null, null, b.id, 3);
  job.run('retry', b.id, b.contentHash, 'queued', at, at);
  target.run('retry', 'null', 'first', b.id, 1);
  target.run('retry', null, null, b.id, 3);
  job.run('single', b.id, b.contentHash, 'queued', at, at);
  target.run('single', null, null, b.id, 2);
  const progress = async (view: string) => (await read(`category=ai&book_id=${b.id}&view=${view}`)).tasks
    .map((task: { job_id: string; progress: { completed: number; total: number } }) =>
      [task.job_id, task.progress.completed, task.progress.total]).sort();
  assert.deepEqual(await progress('active'), [['retry', 1, 2], ['single', 0, 1]]);
  db.exec(`UPDATE ai_analysis_chapters SET candidate_json='{}' WHERE job_id='retry' AND ordinal=3;
    UPDATE ai_analysis_jobs SET status='ready' WHERE id='retry';
    UPDATE ai_analysis_jobs SET status='canceled' WHERE id='single';`);
  db.prepare('UPDATE books SET content_version=2 WHERE id=?').run(b.id);
  assert.deepEqual(await progress('history'), [['first', 1, 2], ['retry', 2, 2], ['single', 0, 1]]);
});

test('history paginates terminal rows only, including replaced confirmations but no live drafts', async t => {
  const { app, admin, read } = await fixture(t);
  const b = book(app, '历史');
  const other = book(app, '待确认');
  parent(app, b, 'old', 'failed', 'confirmation_required');
  parent(app, b, 'new', 'ready');
  parent(app, other, 'latest', 'failed', 'confirmation_required');
  audio(app, other, 'pause', 'paused');
  audio(app, other, 'cancel', 'canceled');
  audio(app, other, 'failure', 'failed', 'private-error');
  const uploaded = await app.request('/api/admin/imports?filename=test.txt', auth(admin, { method: 'POST',
    headers: { 'content-type': 'application/octet-stream' }, body: Buffer.from('第一章 标题\n正文内容\n') }));
  const { import: draft } = await uploaded.json();
  const invalid = await app.request(`/api/admin/imports/${draft.id}/preview`, auth(admin,
    jsonBody({ chapter_rule: { pattern: '[' } }, { method: 'PUT' })));
  assert.equal(invalid.status, 200);
  const active = await read();
  assert.deepEqual(active.tasks.map(task => [task.id, task.status]).sort(), [
    ['audio:pause', 'paused'], [`draft:${draft.id}`, 'failed'], ['reprocess:latest', 'awaiting_confirmation'],
  ]);
  const history = await read('view=history');
  assert.deepEqual(history.tasks.map(task => [task.id, task.status]).sort(), [
    ['audio:cancel', 'canceled'], ['audio:failure', 'failed'], ['reprocess:new', 'ready'], ['reprocess:old', 'superseded'],
  ]);
  assert.ok(history.reading_file_queue);
  assert.doesNotMatch(JSON.stringify(history), /private-error/);
  const filter = `view=history&category=audio&book_id=${b.id}&limit=1`;
  const first = await read(filter);
  assert.equal(first.next_offset, 1);
  assert.equal(first.tasks[0].id, 'reprocess:old');
  const second = await read(`${filter}&offset=1`);
  assert.equal(second.next_offset, null);
  assert.equal(second.tasks[0].id, 'reprocess:new');
  assert.deepEqual((await read(`${filter}&status=failed`)).tasks, []);
  assert.deepEqual((await read(`book_id=${b.id}`)).tasks, []);
});

test('reprocess follows its active child, preserves parent progress and never exposes cancel or retry', async t => {
  const { app, db, read } = await fixture(t);
  const b = book(app, '章节更新');
  parent(app, b, 'parent', 'running');
  const [initial] = (await read()).tasks;
  assert.equal(initial.status, 'running');
  assert.deepEqual(initial.actions, []);
  assert.equal(initial.updated_at, db.prepare('SELECT updated_at FROM books WHERE id=?').get(b.id)!.updated_at);
  db.exec("UPDATE tts_reprocess_jobs SET status='waiting'");
  assert.equal((await read()).tasks[0].status, 'waiting');
  audio(app, b, 'prior', 'ready');
  link(app, b, 'parent', 'prior', 1);
  audio(app, b, 'child', 'paused');
  link(app, b, 'parent', 'child');
  db.exec("UPDATE audio_jobs SET updated_at='2026-05-01T00:00:00.000Z' WHERE id='prior'");
  for (const status of ['paused', 'running', 'queued', 'waiting']) {
    db.prepare("UPDATE audio_jobs SET status=?, error=? WHERE id='child'").run(status, status === 'waiting' ? 'capacity' : null);
    const page = await read();
    assert.deepEqual(await read(`view=active&status=${status}`), page);
    assert.equal(page.tasks.length, 1);
    const [task] = page.tasks;
    assert.deepEqual([task.id, task.operation, task.category, task.status, task.job_id, task.updated_at],
      ['reprocess:parent', 'chapter_reprocess', 'audio', status, 'child', at]);
    assert.deepEqual([task.book_id, task.book_title, task.content_version], [b.id, b.title, 1]);
    assert.deepEqual(task.progress, { completed: 1, total: 3 });
    assert.deepEqual(task.actions, [status === 'paused' ? 'resume' : 'pause']);
    assert.equal(task.wait_reason, status === 'waiting' ? 'capacity' : undefined);
    assert.equal(page.summary.queued_count, Number(status === 'queued' || status === 'waiting'));
    assert.equal(page.summary.running_count, Number(status === 'running'));
  }
  db.exec("UPDATE tts_reprocess_jobs SET status='failed', error='confirmation_required'");
  const confirmation = await read();
  assert.equal(confirmation.tasks.length, 1);
  assert.equal(confirmation.tasks[0].status, 'awaiting_confirmation');
  assert.deepEqual(confirmation.tasks[0].actions, []);
  assert.equal(confirmation.tasks[0].job_id, null);
  assert.equal(confirmation.summary.queued_count, 0);
});

test('live leases block the same lane or current chapter, and snapshot capacity controls global blockers', async t => {
  const { app, db, jobs, read } = await fixture(t);
  if (!db.prepare(`SELECT 1 FROM pragma_table_info('audio_jobs') WHERE name = 'worker_ordinal'`).get()) {
    db.exec('ALTER TABLE audio_jobs ADD COLUMN worker_ordinal INTEGER');
  }
  const snapshot = jobs.snapshot.bind(jobs);
  let workersLimit = 4;
  t.mock.method(jobs, 'snapshot', (now: number) => ({ ...snapshot(now), workers_limit: workersLimit }));
  const a = book(app, '甲'), b = book(app, '乙'), c = book(app, '丙');
  const lease = Date.now() + 60_000;
  audio(app, a, 'owner', 'running', null, lease);
  parent(app, a, 'busy', 'waiting');
  link(app, a, 'busy', 'owner');
  audio(app, a, 'same', 'queued');
  audio(app, a, 'different-chapter', 'queued');
  audio(app, a, 'same-chapter', 'queued');
  audio(app, b, 'stale', 'running', null, 1);
  audio(app, c, 'target', 'queued');
  parent(app, c, 'queued', 'running');
  link(app, c, 'queued', 'target');
  // The lease holder is on chapter 2 even though its persisted range starts at chapter 1.
  db.exec(`UPDATE audio_jobs SET worker_ordinal=2 WHERE id IN ('owner', 'stale');
    UPDATE audio_jobs SET automatic=1, chapter_start=3, chapter_end=3, worker_ordinal=2 WHERE id='different-chapter';
    UPDATE audio_jobs SET automatic=1, chapter_start=2, chapter_end=2 WHERE id='same-chapter';
    INSERT INTO audio_job_chapters (job_id, ordinal, content_hash, completed)
      VALUES ('same', 1, 'hash', 1), ('same', 2, 'hash', 0), ('same', 3, 'hash', 0);`);
  db.exec('PRAGMA query_only = ON');
  try {
    assert.deepEqual(jobs.snapshot(), { workers_used: 1, workers_limit: 4 });
  } finally { db.exec('PRAGMA query_only = OFF'); }
  const before = await read();
  const byId = new Map(before.tasks.map(task => [task.id, task.blocked_by_ids]));
  assert.deepEqual(byId.get('audio:same'), ['reprocess:busy']);
  assert.deepEqual(byId.get('audio:same-chapter'), ['reprocess:busy']);
  assert.deepEqual(byId.get('audio:different-chapter'), []);
  assert.deepEqual(byId.get('reprocess:queued'), []);
  assert.equal(db.prepare("SELECT owner FROM audio_jobs WHERE id='stale'").get()!.owner, 'stale');

  audio(app, a, 'auto-owner', 'running', null, lease, true);
  db.exec(`UPDATE audio_jobs SET worker_ordinal=3 WHERE id='auto-owner';
    UPDATE audio_jobs SET owner=NULL, status='ready' WHERE id='stale'`);
  const parallel = await read(`view=active&book_id=${a.id}`);
  assert.equal(parallel.summary.workers_used, 2);
  assert.deepEqual(parallel.tasks.find(task => task.id === 'audio:different-chapter').blocked_by_ids, ['audio:auto-owner']);
  assert.deepEqual(parallel.tasks.find(task => task.id === 'audio:same').blocked_by_ids, ['reprocess:busy']);
  db.exec("UPDATE audio_job_chapters SET completed=1 WHERE job_id='same' AND ordinal=2");
  const next = await read(`view=active&book_id=${a.id}`);
  assert.deepEqual(next.tasks.find(task => task.id === 'audio:same').blocked_by_ids, ['audio:auto-owner', 'reprocess:busy']);

  workersLimit = 3;
  audio(app, b, 'other', 'running', null, lease);
  for (const reason of ['capacity', 'rate_limit', 'quota', 'storage_full', 'chapter_analysis_pending', 'chapter_cast_pending']) {
    audio(app, c, reason, 'waiting', reason);
  }
  db.prepare(`UPDATE audio_jobs SET retry_at=? WHERE id='capacity'`).run(lease);
  const filtered = await read(`view=active&book_id=${c.id}`);
  assert.deepEqual(filtered.summary, { workers_used: 3, workers_limit: 3, running_count: 3, queued_count: 10, immediate_active_count: 0 });
  const target = filtered.tasks.find(task => task.id === 'reprocess:queued');
  assert.deepEqual(target.blocked_by_ids, ['audio:auto-owner', 'audio:other', 'reprocess:busy']);
  for (const task of filtered.tasks.filter(task => task !== target)) {
    assert.deepEqual(task.blocked_by_ids, []);
    assert.equal(task.wait_reason, task.reason);
  }
  const blockers = await read(`view=active&blocked_by=${target.blocked_by_ids.join(',')}`);
  assert.deepEqual(blockers.tasks.map(task => task.id).sort(), target.blocked_by_ids);
  assert.deepEqual(blockers.summary, filtered.summary);
  assert.deepEqual((await read('view=active&blocked_by=audio:owner,audio:gone')).tasks, []);

  db.exec("UPDATE audio_jobs SET retry_at=1 WHERE id='capacity'");
  const due = await read(`view=active&book_id=${c.id}`);
  assert.deepEqual(due.tasks.find(task => task.id === 'audio:capacity').blocked_by_ids, target.blocked_by_ids);
});

test('immediate summary counts leased pending and committing work once, including unlinked attempts', async t => {
  const { app, db, read } = await fixture(t);
  const b = book(app, '实时');
  const lease = Date.now() + 60_000;
  function attempt(id: string, state: string | null, status = 'pending', until = lease, source = 'immediate') {
    db.prepare(`INSERT INTO managed_tts_attempts (id,account_id,voice_id,book_id,user_id,requested_chars,
      started_at,lease_until,status,source,dispatched_at) VALUES (?,'account','voice',?,'user',5,1,?,?,?,?)`)
      .run(id, b.id, until, status, source, state === 'reserved' ? null : 1);
    if (state) db.prepare(`INSERT INTO tts_plan_work (work_key,book_id,attempt_id,state,updated_at)
      VALUES (?,?,?,?,1)`).run(`live:${id}`, b.id, id, state);
  }
  attempt('reserved', 'reserved');
  attempt('running', 'dispatched');
  attempt('commit', 'awaiting_commit', 'succeeded', 1);
  attempt('pending', null);
  attempt('expired', 'reserved', 'pending', 1);
  attempt('invalid', 'awaiting_commit');
  attempt('background', null, 'pending', lease, 'background');
  const page = await read('view=active&book_id=unknown');
  assert.deepEqual(page.tasks, []);
  assert.equal(page.summary.immediate_active_count, 4);
});

test('invalid views, IDs, control characters and misplaced blocker filters return 400', async t => {
  const { request, read } = await fixture(t);
  const long = 'b'.repeat(201);
  for (const query of ['view=', 'view=other', 'view=active&view=history', `book_id=${long}`, 'book_id=x%00',
    'view=history&book_id=x%7F', 'blocked_by=ai:job', 'view=history&blocked_by=audio:job',
    ...['', 'unknown', 'audio:', 'audio:ok,', 'ai:ok,reading:x%0A', 'audio:x%7F', `ai:ok,audio:${long}`]
      .map(ids => `view=active&blocked_by=${ids}`)]) {
    const response = await request(query);
    assert.equal(response.status, 400, query);
    assert.equal((await response.json()).error, 'invalid task filters');
  }
  const id = 'a'.repeat(194);
  assert.deepEqual((await read(`view=active&blocked_by=audio:${id},reading:ok&book_id=${'b'.repeat(200)}`)).tasks, []);
});
