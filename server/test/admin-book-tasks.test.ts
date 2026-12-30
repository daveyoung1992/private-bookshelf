import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { createBook, createUser, parseUserInput } from '../src/admin.ts';
import { bookTaskBoard, type AdminBookTaskPage, type BookTaskSources } from '../src/admin-book-tasks.ts';
import { commitChapterHead } from '../src/analysis/chapter-heads.ts';
import { AudioInventory } from '../src/tts/audio-inventory.ts';
import { SharedAudio } from '../src/tts/shared-audio.ts';
import { listAdminBookAudio } from '../src/tts/admin-book-audio.ts';
import { auth, startTestServer, type TestApp } from './helpers.ts';
import { checkJson } from './openapi.ts';

const passField = ['pass', 'word'].join('');
const adminKey = ['PBS_ADMIN', passField.toUpperCase()].join('_');
const credential = randomUUID();

async function appFixture(t: TestContext, env: NodeJS.ProcessEnv = {}) {
  const app = await startTestServer({ [adminKey]: credential, PBS_DEMO_MODE: '0', ...env });
  t.after(() => app.close());
  return app;
}

function adminId(app: TestApp): string {
  return String(app.db.prepare("SELECT id FROM users WHERE username = 'admin'").get()!.id);
}

function bookWithChapters(app: TestApp, title: string, count = 3) {
  return createBook(app.db, {
    title,
    author: '测试作者',
    language: 'zh-CN',
    chapters: Array.from({ length: count }, (_, index) => ({
      title: `第 ${index + 1} 章`,
      text: `这是第 ${index + 1} 章的正文。`,
    })),
  });
}

function insertAnalysisJob(app: TestApp, book: { id: string; contentHash: string }, values: {
  status: string; owner?: string | null; lease_until?: number | null; error?: string | null;
  updated_at?: string; completed?: number; targets?: number[];
}, id = randomUUID()) {
  const now = values.updated_at ?? '2026-06-01T11:00:00.000Z';
  app.db.prepare(`INSERT INTO ai_analysis_jobs
    (id, book_id, content_hash, content_version, account_id, model_id, config_id, status, error, retry_at,
     requested_by, created_at, updated_at, chapter_count, owner, lease_until)
    VALUES (?, ?, ?, 1, 'internal-account-secret', 'internal-model-secret', 'internal-config-secret', ?, ?, NULL,
      ?, ?, ?, 3, ?, ?)`)
    .run(id, book.id, book.contentHash, values.status, values.error ?? null, adminId(app), now, now,
      values.owner ?? null, values.lease_until ?? null);
  if (values.targets) {
    app.db.prepare('UPDATE ai_analysis_jobs SET targeted=1, chapter_count=? WHERE id=?').run(values.targets.length, id);
  }
  const targets = values.targets ?? Array.from({ length: values.completed ?? 0 }, (_, i) => i + 1);
  app.db.prepare(`INSERT INTO ai_analysis_chapters (job_id, chapter_id, ordinal, content_hash, candidate_json)
    SELECT ?,id,ordinal,content_hash,CASE WHEN row_number() OVER (ORDER BY ordinal) <= ? THEN '{}' END
    FROM chapters WHERE book_id=? AND ordinal IN (SELECT value FROM json_each(?))`)
    .run(id, values.completed ?? 0, book.id, JSON.stringify(targets));
  return id;
}

function insertReadingJob(app: TestApp, book: { id: string; contentHash: string }, values: {
  status: string; cursor: { completed: number; total: number }; owner?: string | null; lease_until?: number | null;
}) {
  const now = '2026-06-01T11:00:00.000Z';
  const id = randomUUID();
  app.db.prepare(`INSERT INTO tts_reading_jobs
    (id, book_id, content_version, content_hash, range_json, cursor_json, status, owner, lease_until,
     requested_by, created_at, updated_at)
    VALUES (?, ?, 1, ?, '{"start":1,"end":3}', ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, book.id, book.contentHash, JSON.stringify(values.cursor), values.status, values.owner ?? null,
      values.lease_until ?? null, adminId(app), now, now);
  return id;
}

function insertCast(app: TestApp, book: { id: string; contentHash: string }, state: 'draft' | 'published', values: {
  id?: string; analysis_revision_id?: string; content_version?: number; content_hash?: string; updated_at?: string;
}) {
  const id = values.id ?? randomUUID();
  app.db.prepare(`INSERT INTO book_cast_revisions
    (book_id, state, id, content_hash, content_version, analysis_revision_id, narration_voice_id,
     assignments_json, fallback, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'voice-narrator', '[]', 'sentence', ?)`)
    .run(book.id, state, id, values.content_hash ?? book.contentHash, values.content_version ?? 1,
      values.analysis_revision_id ?? 'analysis-ready', values.updated_at ?? '2026-06-01T11:00:00.000Z');
  return id;
}

function insertAudioJob(app: TestApp, book: { id: string; contentHash: string }, values: {
  id?: string; status: string; owner?: string | null; lease_until?: number | null; error?: string | null;
  automatic?: number; chapters?: number; completed?: number; updated_at?: string; regeneration_json?: string | null;
}) {
  const id = values.id ?? randomUUID();
  const now = values.updated_at ?? '2026-06-01T11:00:00.000Z';
  app.db.prepare(`INSERT INTO audio_jobs
    (id, book_id, content_hash, content_version, analysis_revision_id, cast_revision_id, language, format,
     selection_json, chapter_start, chapter_end, requested_by, automatic, regeneration_json, status, error,
     retry_at, created_at, updated_at, owner, lease_until, workflow_version)
    VALUES (?, ?, ?, 1, 'analysis-ready', 'cast-ready', 'zh-CN', 'wav', '{"kind":"first","count":1}', 1, 1,
      ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, 1)`)
    .run(id, book.id, book.contentHash, adminId(app), values.automatic ?? 1, values.regeneration_json ?? null,
      values.status, values.error ?? null, now, now, values.owner ?? null, values.lease_until ?? null);
  const chapters = Math.max(1, values.chapters ?? 1);
  for (let ordinal = 1; ordinal <= chapters; ordinal++) {
    const completed = ordinal <= (values.completed ?? 0) ? 1 : 0;
    app.db.prepare(`INSERT INTO audio_job_chapters (job_id, ordinal, content_hash, planned, completed)
      VALUES (?, ?, ?, 1, ?)`).run(id, ordinal, book.contentHash, completed);
    app.db.prepare(`INSERT INTO audio_job_segments
      (job_id, ordinal, position, source, start, end, character_id, completed)
      VALUES (?, ?, 0, 'text', 0, 4, NULL, ?)`).run(id, ordinal, completed);
  }
  return id;
}

function insertImmediateWork(app: TestApp, book: { id: string }, values: {
  workState: string; attemptStatus: string; leaseUntil: number | null; dispatchedAt?: number | null;
  workKey?: string; attemptId?: string;
}) {
  const workKey = values.workKey ?? `live:${randomUUID()}:secret-segment`;
  const attemptId = values.attemptId ?? randomUUID();
  app.db.prepare(`INSERT INTO managed_tts_attempts
    (id, account_id, voice_id, group_id, book_id, provider, dispatched_at, user_id, requested_chars,
     started_at, lease_until, status, error, source, work_key)
    VALUES (?, 'internal-tts-account', 'internal-voice', NULL, ?, 'mock', ?, ?, 12, ?, ?, ?, NULL, 'immediate', ?)`)
    .run(attemptId, book.id, values.dispatchedAt ?? null, adminId(app), 1000, values.leaseUntil, values.attemptStatus, workKey);
  app.db.prepare(`INSERT INTO tts_plan_work
    (work_key, book_id, manifest_id, attempt_id, job_id, state, committed_hash, updated_at)
    VALUES (?, ?, NULL, ?, NULL, ?, NULL, ?)`).run(workKey, book.id, attemptId, values.workState, 1000);
  return { workKey, attemptId };
}

function insertQualitySession(app: TestApp, book: { id: string }, values: {
  state: string; source?: string; updatedAt: number; chapter?: number; id?: string;
}) {
  const id = values.id ?? randomUUID();
  app.db.prepare(`INSERT INTO playback_quality_sessions
    (id, user_id, book_id, content_version, chapter_ordinal, mode, source, state, rate,
     started_at, updated_at, created_at)
    VALUES (?, ?, ?, 1, ?, 'cast', ?, ?, 1, ?, ?, ?)`)
    .run(id, adminId(app), book.id, values.chapter ?? 1, values.source ?? 'shared', values.state,
      values.updatedAt - 30_000, values.updatedAt, values.updatedAt);
  return id;
}

function insertListening(app: TestApp, book: { id: string }, values: {
  state: string; touched: number; ordinal?: number; session?: string;
}) {
  const sessionId = values.session ?? randomUUID();
  app.db.prepare(`INSERT INTO listening_progress
    (book_id, user_id, session_id, ordinal, content_version, cast_revision_id, lease, sequence,
     revision, state, touched)
    VALUES (?, ?, ?, ?, 1, 'cast-ready', 'lease-1', 1, 1, ?, ?)`)
    .run(book.id, adminId(app), sessionId, values.ordinal ?? 1, values.state, values.touched);
  return sessionId;
}

test('unified book task board reports real server states and never exposes internals', async (t) => {
  const app = await appFixture(t);
  const now = Date.parse('2026-06-01T12:00:00.000Z');

  const waitingAnalysis = bookWithChapters(app, '等待分析');
  const runningAnalysis = bookWithChapters(app, '分析进度');
  insertAnalysisJob(app, runningAnalysis, { status: 'running', owner: 'worker-secret', lease_until: now + 30_000, completed: 1 });
  insertReadingJob(app, runningAnalysis, { status: 'paused', cursor: { completed: 2, total: 4 } });

  const staleAnalysis = bookWithChapters(app, '分析租约过期');
  insertAnalysisJob(app, staleAnalysis, { status: 'running', owner: 'worker-secret', lease_until: now - 1 });

  const waitingCast = bookWithChapters(app, '等待配音');
  insertAnalysisJob(app, waitingCast, { status: 'ready', completed: 3 });
  const draftCast = bookWithChapters(app, '待发布配音');
  insertAnalysisJob(app, draftCast, { status: 'ready', completed: 3 });
  insertCast(app, draftCast, 'published', { analysis_revision_id: 'previous-analysis' });
  const draftRevision = insertCast(app, draftCast, 'draft', { analysis_revision_id: 'analysis-draft' });
  const oldDraft = bookWithChapters(app, '旧分析的配音草稿');
  const oldDraftId = insertCast(app, oldDraft, 'draft', { analysis_revision_id: 'previous-analysis' });
  insertAnalysisJob(app, oldDraft, { status: 'ready', completed: 3 });
  const readyCast = bookWithChapters(app, '配音已发布');
  insertAnalysisJob(app, readyCast, { status: 'ready', completed: 3 });
  const readyRevision = insertCast(app, readyCast, 'published', { analysis_revision_id: 'analysis-ready' });
  const outdatedCast = bookWithChapters(app, '旧配音');
  insertCast(app, outdatedCast, 'published', { analysis_revision_id: 'analysis-ready', content_version: 0 });

  const runningSynthesis = bookWithChapters(app, '后台合成中');
  const runningJob = insertAudioJob(app, runningSynthesis, {
    status: 'running', owner: 'audio-worker', lease_until: now + 30_000, chapters: 2, completed: 1, automatic: 1,
  });
  insertAudioJob(app, runningSynthesis, { status: 'queued', automatic: 0 });
  const staleSynthesis = bookWithChapters(app, '合成租约过期');
  insertAudioJob(app, staleSynthesis, { status: 'running', owner: 'audio-worker', lease_until: now - 1 });
  const failedSynthesis = bookWithChapters(app, '合成失败');
  insertAudioJob(app, failedSynthesis, { status: 'failed', error: 'Synthetic-private-text-marker' });

  const invPaused = bookWithChapters(app, '补货暂停');
  const invWaiting = bookWithChapters(app, '补货等待');
  const invPending = bookWithChapters(app, '待补货');
  const invSatisfied = bookWithChapters(app, '库存充足');

  const immediateRunning = bookWithChapters(app, '即时合成中');
  insertImmediateWork(app, immediateRunning, {
    workState: 'dispatched', attemptStatus: 'pending', leaseUntil: now + 60_000, dispatchedAt: now - 1000,
  });
  const immediateStale = bookWithChapters(app, '即时合成过期');
  insertImmediateWork(app, immediateStale, {
    workState: 'dispatched', attemptStatus: 'pending', leaseUntil: now - 1, dispatchedAt: now - 5000,
  });
  const immediateCommit = bookWithChapters(app, '即时合成提交');
  insertImmediateWork(app, immediateCommit, {
    workState: 'awaiting_commit', attemptStatus: 'succeeded', leaseUntil: now - 1000, dispatchedAt: now - 2000,
  });

  const playing = bookWithChapters(app, '实时播放');
  insertQualitySession(app, playing, { state: 'playing', source: 'shared', updatedAt: now - 10_000, chapter: 2 });
  const unreported = bookWithChapters(app, '未上报播放');
  insertListening(app, unreported, { state: 'playing', touched: now - 10_000, ordinal: 3 });
  const stalePlayback = bookWithChapters(app, '过期播放');
  insertQualitySession(app, stalePlayback, { state: 'playing', updatedAt: now - 300_000 });
  const staleListening = bookWithChapters(app, '过期活动');
  insertListening(app, staleListening, { state: 'playing', touched: now - 400_000 });
  const idlePlayback = bookWithChapters(app, '无播放');

  const inventoryRows = [
    { book_id: invPaused.id, priority: 2, positions: [1], focus_ordinal: 1, continuous_ready: 0, continuous_end: null,
      target: 2, allocated: 1, playable_ms: null, next_ordinal: 2, paused: true, reason: 'paused' },
    { book_id: invWaiting.id, priority: 1, positions: [1], focus_ordinal: 1, continuous_ready: 0, continuous_end: null,
      target: 1, allocated: 1, playable_ms: null, next_ordinal: 2, paused: false, reason: 'storage_full' },
    { book_id: invPending.id, priority: 0, positions: [], focus_ordinal: null, continuous_ready: 1, continuous_end: 1,
      target: 1, allocated: 1, playable_ms: null, next_ordinal: 2, paused: false, reason: null },
    { book_id: invSatisfied.id, priority: 0, positions: [], focus_ordinal: null, continuous_ready: 1, continuous_end: 1,
      target: 1, allocated: 1, playable_ms: null, next_ordinal: null, paused: false, reason: null },
  ];
  const analysisIds = new Map<string, string>([
    [waitingCast.id, 'analysis-waiting'],
    [draftCast.id, 'analysis-draft'],
    [oldDraft.id, 'analysis-changed'],
    [readyCast.id, 'analysis-ready'],
    [outdatedCast.id, 'analysis-changed'],
  ]);
  const sources = {
    db: app.db,
    inventory: { list: () => inventoryRows } as unknown as BookTaskSources['inventory'],
    castAnalysisId: (bookId: string) => analysisIds.get(bookId) ?? null,
  } as BookTaskSources;
  const page = bookTaskBoard(sources, { limit: 100 }, now);
  const byId = new Map(page.books.map((book) => [book.book_id, book]));
  const get = (id: string) => {
    const found = byId.get(id);
    assert.ok(found, `missing book ${id}`);
    return found;
  };

  assert.ok(!('chapters' in get(invWaiting.id)));
  assert.ok(!('active_tasks' in get(invWaiting.id)));
  assert.ok(!('focus_ordinal' in get(invWaiting.id).replenishment));
  assert.equal(get(waitingAnalysis.id).analysis.state, 'waiting');
  const running = get(runningAnalysis.id);
  assert.equal(running.analysis.state, 'running');
  assert.deepEqual(running.analysis.progress, { completed: 1, total: 3 });
  assert.equal(running.analysis.stale, false);
  assert.equal(running.analysis.reading?.state, 'paused');
  assert.deepEqual(running.analysis.reading?.progress, { completed: 2, total: 4 });
  assert.equal(get(staleAnalysis.id).analysis.state, 'stale');
  assert.equal(get(staleAnalysis.id).analysis.stale, true);

  assert.equal(get(waitingCast.id).cast.state, 'waiting');
  assert.equal(get(waitingCast.id).cast.waiting_for, 'voice');
  assert.equal(get(draftCast.id).cast.state, 'draft');
  assert.equal(get(draftCast.id).cast.revision_id, draftRevision);
  assert.equal(get(oldDraft.id).cast.state, 'outdated');
  assert.equal(get(oldDraft.id).cast.revision_id, oldDraftId);
  assert.equal(get(oldDraft.id).cast.reason, 'analysis_changed');
  assert.equal(get(readyCast.id).cast.state, 'ready');
  assert.equal(get(readyCast.id).cast.revision_id, readyRevision);
  assert.equal(get(outdatedCast.id).cast.state, 'outdated');
  assert.equal(get(outdatedCast.id).cast.reason, 'content_changed');

  const synthesis = get(runningSynthesis.id).synthesis;
  assert.equal(synthesis.state, 'running');
  assert.equal(synthesis.job_id, runningJob);
  assert.equal(synthesis.kind, 'replenishment');
  assert.equal(synthesis.automatic, true);
  assert.deepEqual(synthesis.progress, {
    chapters_completed: 1, chapters_total: 2, segments_completed: 1, segments_total: 2,
    current_chapter_ordinal: 2,
  });
  assert.equal(get(staleSynthesis.id).synthesis.state, 'stale');
  assert.equal(get(staleSynthesis.id).synthesis.stale, true);
  assert.equal(get(failedSynthesis.id).synthesis.state, 'failed');
  assert.equal(get(failedSynthesis.id).synthesis.reason, 'task_error');

  assert.equal(get(invPaused.id).replenishment.state, 'paused');
  assert.equal(get(invWaiting.id).replenishment.state, 'waiting');
  assert.equal(get(invWaiting.id).replenishment.reason, 'storage_full');
  assert.equal(get(invPending.id).replenishment.state, 'pending');
  assert.equal(get(invSatisfied.id).replenishment.state, 'satisfied');
  assert.equal(get(idlePlayback.id).replenishment.state, 'none');

  assert.equal(get(immediateRunning.id).immediate.state, 'running');
  assert.equal(get(immediateRunning.id).immediate.active, 1);
  assert.equal(get(immediateRunning.id).immediate.stale, 0);
  assert.equal(get(immediateStale.id).immediate.state, 'stale');
  assert.equal(get(immediateStale.id).immediate.active, 0);
  assert.equal(get(immediateStale.id).immediate.stale, 1);
  assert.equal(get(immediateCommit.id).immediate.state, 'committing');
  assert.equal(get(immediateCommit.id).immediate.active, 1);

  const live = get(playing.id).playback;
  assert.equal(live.state, 'playing');
  assert.equal(live.report, 'reported');
  assert.equal(live.quality_sessions, 1);
  assert.deepEqual(live.chapters, [2]);
  assert.deepEqual(live.sources, { shared: 1, live: 0, unknown: 0 });
  const reportMissing = get(unreported.id).playback;
  assert.equal(reportMissing.state, 'playing');
  assert.equal(reportMissing.report, 'unreported');
  assert.equal(reportMissing.activity_sessions, 1);
  assert.deepEqual(reportMissing.chapters, [3]);
  const disconnected = get(stalePlayback.id).playback;
  assert.equal(disconnected.state, 'stale');
  assert.equal(disconnected.report, 'stale');
  assert.equal(disconnected.stale_quality_sessions, 1);
  assert.equal(get(staleListening.id).playback.state, 'stale');
  assert.equal(get(staleListening.id).playback.activity_stale_sessions, 1);
  assert.equal(get(idlePlayback.id).playback.state, 'idle');
  assert.equal(get(idlePlayback.id).playback.report, 'none');

  const serialized = JSON.stringify(page);
  for (const secret of [
    'internal-account-secret', 'internal-model-secret', 'internal-config-secret', 'worker-secret',
    'internal-tts-account', 'internal-voice', 'secret-segment', 'Synthetic-private-text-marker',
  ]) {
    assert.ok(!serialized.includes(secret), `unified board leaked ${secret}`);
  }
});

test('unified book task board route requires admin, validates filters, paginates and is read-only', async (t) => {
  const app = await appFixture(t);
  createUser(app.db, parseUserInput({ username: 'task-board-reader', [passField]: credential, access_scope: 'all' }, true));
  const member = await app.login('task-board-reader', credential);
  const admin = await app.login('admin', credential);
  const first = bookWithChapters(app, '第一本');
  const second = bookWithChapters(app, '第二本');
  const path = '/api/admin/tasks/books';
  assert.equal((await app.request(path)).status, 401);
  assert.equal((await app.request(path, auth(member))).status, 403);
  for (const query of ['?limit=0', '?limit=101', '?offset=-1', `?book_id=${'x'.repeat(201)}`]) {
    assert.equal((await app.request(`${path}${query}`, auth(admin))).status, 400, query);
  }
  const all = await app.request(`${path}?limit=1`, auth(admin));
  assert.equal(all.status, 200);
  assert.equal(all.headers.get('cache-control'), 'no-store');
  const firstPage = await all.json() as { books: Array<{ book_id: string }>; next_offset: number | null; checked_at: string };
  assert.equal(firstPage.books.length, 1);
  assert.equal(firstPage.next_offset, 1);
  assert.ok(Number.isFinite(Date.parse(firstPage.checked_at)));
  const secondPage = await (await app.request(`${path}?limit=1&offset=1`, auth(admin))).json() as { books: Array<{ book_id: string }>; next_offset: number | null };
  assert.equal(secondPage.books.length, 1);
  assert.equal(secondPage.next_offset, null);
  assert.deepEqual(new Set([firstPage.books[0]!.book_id, secondPage.books[0]!.book_id]), new Set([first.id, second.id]));
  const filtered = await (await app.request(`${path}?book_id=${encodeURIComponent(second.id)}`, auth(admin))).json() as AdminBookTaskPage;
  assert.deepEqual(filtered.books.map((book) => [book.book_id, book.book_title]), [[second.id, '第二本']]);
  checkJson('GET', path, filtered, 200);
  assert.equal(filtered.books[0].replenishment.focus_ordinal, null);
  assert.deepEqual(filtered.books[0].active_tasks, []);
  assert.equal(filtered.books[0].chapters?.length, 3);
  const missing = await (await app.request(`${path}?book_id=missing`, auth(admin))).json() as { books: unknown[] };
  assert.deepEqual(missing.books, []);
  assert.equal((await app.request(path, auth(admin, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } }))).status, 404);
  const before = app.db.prepare('SELECT count(*) AS n FROM listening_progress').get()!.n;
  await app.request(`${path}`, auth(admin));
  assert.equal(app.db.prepare('SELECT count(*) AS n FROM listening_progress').get()!.n, before);
});

function detail(app: TestApp, book: { id: string }, analysisId: string | null = 'analysis-ready') {
  const page = bookTaskBoard({ db: app.db, inventory: { list: () => [], book: () => null },
    castAnalysisId: () => analysisId }, { book_id: book.id });
  checkJson('GET', '/api/admin/tasks/books', page, 200);
  return page.books[0]!;
}

function indexRecording(app: TestApp, bookId: string, ordinal: number, complete: boolean) {
  const id = JSON.stringify([bookId, 1, 'cast-ready', ordinal]);
  const clip = JSON.stringify([id, 'text', 0, 2, 1]);
  app.db.prepare(`INSERT INTO shared_audio_chapters (id,book_id,content_version,cast_revision_id,chapter_ordinal,expected)
    VALUES (?,?,1,'cast-ready',?,?)`).run(id, bookId, ordinal, JSON.stringify(complete ? [clip] : [clip, 'missing']));
  app.db.exec(`INSERT OR IGNORE INTO shared_audio_objects VALUES ('indexed-only',100)`);
  app.db.prepare(`INSERT INTO shared_audio_segments (id,chapter_id,source,start,end,rate,hash,bytes,content_type)
    VALUES (?,?,'text',0,2,1,'indexed-only',100,'audio/wav')`).run(clip, id);
}

test('single-book inventory uses only its index, reports focus and never dispatches pending demand', async t => {
  const app = await appFixture(t);
  const { db } = app;
  const store = new SharedAudio(db, ':memory:');
  const inventory = new AudioInventory(db, store);
  const book = bookWithChapters(app, '正在收听');
  const other = bookWithChapters(app, '其他书');
  const revision = { book_id: book.id, cast_revision_id: 'cast-ready', content_version: 1 };
  for (const b of [book, other]) {
    insertCast(app, b, 'published', { id: b === book ? 'cast-ready' : 'other' });
    inventory.register({ ...revision, book_id: b.id, cast_revision_id: b === book ? 'cast-ready' : 'other',
      requested_by: adminId(app), chapter_end: 3 });
  }
  inventory.activity({ ...revision, user_id: adminId(app), ordinal: 2, sequence: 1, state: 'playing', rate: 1,
    played_ms: 0, session_id: 'focus' });
  indexRecording(app, book.id, 2, true);
  const list = t.mock.method(inventory, 'list');
  const usage = t.mock.method(store, 'chapterUsage');
  t.mock.method(store, 'inventoryBudget', () => 100_000_000);
  const sources = { db, inventory, castAnalysisId: () => 'analysis-ready' };
  const before = db.prepare('SELECT total_changes() AS n').get()!.n;
  const exec = t.mock.method(db, 'exec');
  const [result] = bookTaskBoard(sources, { book_id: book.id }).books;
  assert.deepEqual(bookTaskBoard(sources, { book_id: 'missing' }).books, []);
  assert.equal(list.mock.callCount(), 0);
  assert.equal(usage.mock.callCount(), 0);
  assert.equal(result!.replenishment.focus_ordinal, 2);
  assert.equal(result!.replenishment.state, 'pending');
  assert.equal(result!.replenishment.next_ordinal, 3);
  assert.deepEqual(result!.active_tasks, []);
  assert.deepEqual(result!.chapters!.map(row => row.task_ids), [[], [], []]);
  assert.equal(db.prepare('SELECT total_changes() AS n').get()!.n, before);
  assert.equal(exec.mock.calls[0]!.arguments[0], 'BEGIN');
  assert.ok(exec.mock.calls.every(call => !/IMMEDIATE/i.test(call.arguments[0])));

  const manual = insertAudioJob(app, book, { status: 'running', automatic: 0, owner: 'worker', lease_until: Date.now() + 60_000 });
  const [withManual] = bookTaskBoard(sources, { book_id: book.id }).books;
  assert.equal(withManual!.replenishment.state, 'pending');
  assert.equal(withManual!.replenishment.next_ordinal, 3);
  assert.deepEqual(withManual!.active_tasks?.map(task => [task.id, task.kind, task.status]), [[`audio:${manual}`, 'targeted', 'running']]);
});

test('chapter grid matches the directory, resolves overlapping work and hides old audio without analysis', async t => {
  const app = await appFixture(t);
  const { db } = app;
  const book = bookWithChapters(app, '状态网格', 7);
  insertCast(app, book, 'published', { id: 'cast-ready' });
  db.prepare("UPDATE chapters SET title='　 ' WHERE book_id=? AND ordinal=1").run(book.id);
  indexRecording(app, book.id, 4, true);
  indexRecording(app, book.id, 5, false);
  db.prepare('INSERT INTO shared_audio_reclaims VALUES (?,1,6)').run(book.id);
  const failure = insertAudioJob(app, book, { status: 'failed', error: 'hidden-provider-message', chapters: 3 });
  // Only the first unfinished chapter of a matching job can fail. A complete recording wins over an old failure.
  insertAudioJob(app, book, { status: 'failed', chapters: 4, completed: 3 });
  const unrelated = insertAudioJob(app, book, { status: 'failed', chapters: 7, completed: 6 });
  db.prepare("UPDATE audio_job_chapters SET manifest_id='retired' WHERE job_id=?").run(unrelated);
  const fill = insertAudioJob(app, book, { status: 'queued', automatic: 0, chapters: 2 });
  const regen = insertAudioJob(app, book, { status: 'paused', regeneration_json: '{}', chapters: 2, completed: 1 });
  insertAnalysisJob(app, book, { status: 'ready', completed: 7 });
  const ai = insertAnalysisJob(app, book, { status: 'waiting_quota', error: 'quota' });
  db.prepare(`INSERT INTO ai_analysis_chapters(job_id,chapter_id,ordinal,content_hash)
    SELECT ?,id,ordinal,content_hash FROM chapters WHERE book_id=? AND ordinal<=3`).run(ai, book.id);
  const reading = insertReadingJob(app, book, { status: 'queued', cursor: { completed: 2, total: 3 } });
  const audio = listAdminBookAudio(db, app.bookCast, book.id, new URLSearchParams());
  assert.deepEqual(audio.chapters.map(row => row.status), ['failed','empty','empty','complete','partial','reclaimed','empty']);
  const result = detail(app, book);
  const cells = result.chapters!;
  assert.deepEqual(cells.map(row => row.state), ['failed','audio_processing','analyzing','audio_ready','analysis_ready','reclaimed','analysis_ready']);
  assert.equal(cells[0]!.title, '第 1 章');
  assert.equal(cells[0]!.primary_task_id, `audio:${failure}`);
  assert.equal(cells[0]!.reason, 'task_error');
  assert.equal(cells[0]!.queued, false);
  assert.deepEqual(new Set(cells[0]!.task_ids), new Set([`audio:${failure}`, `ai:${ai}`, `audio:${fill}`]));
  assert.equal(cells[1]!.paused, true);
  assert.equal(cells[1]!.queued, false);
  assert.deepEqual(new Set(cells[1]!.task_ids), new Set([`audio:${regen}`, `ai:${ai}`, `audio:${fill}`]));
  assert.deepEqual(cells[2]!.task_ids, [`ai:${ai}`, `reading:${reading}`]);
  assert.equal(cells[2]!.queued, true);
  assert.equal(cells[2]!.reason, 'quota');
  assert.equal(cells[4]!.audio_partial, true);
  assert.equal(cells[6]!.audio_partial, false);
  const tasks = new Map(result.active_tasks!.map(task => [task.id, task]));
  assert.equal(tasks.size, 4);
  assert.equal(tasks.get(`audio:${fill}`)!.kind, 'targeted');
  assert.equal(tasks.get(`audio:${fill}`)!.range_label, '第 1 章 · 共 2 章');
  assert.equal(tasks.get(`audio:${regen}`)!.kind, 'regeneration');
  assert.equal(tasks.get(`audio:${regen}`)!.range_label, '已有录音');
  assert.equal(tasks.get(`ai:${ai}`)!.status, 'waiting');
  assert.equal(tasks.get(`reading:${reading}`)!.kind, 'reading_analysis');
  assert.doesNotMatch(JSON.stringify(result), /hidden-provider-message|indexed-only|internal-account/);
  db.prepare('DELETE FROM ai_chapter_heads WHERE book_id=?').run(book.id);
  const legacy = detail(app, book, null).chapters!;
  assert.equal(legacy[3]!.state, 'empty');
  assert.equal(legacy[4]!.state, 'empty');
  assert.equal(legacy[4]!.audio_partial, false);
});

test('reprocessing folds children, projects waits, and supersedes old confirmations and failures', async t => {
  const app = await appFixture(t);
  const { db } = app;
  const book = bookWithChapters(app, '章节更新');
  insertAnalysisJob(app, book, { status: 'ready', completed: 3 });
  insertCast(app, book, 'published', { id: 'cast-ready' });
  const child = insertAudioJob(app, book, { status: 'paused', automatic: 0 });
  db.prepare(`INSERT INTO tts_reprocess_jobs (id,book_id,actor,base,start,end,mode,force,status)
    VALUES ('parent',?,'admin','base',1,2,'update',0,'waiting')`).run(book.id);
  db.prepare(`INSERT INTO tts_reprocess_chapters (job_id,ordinal,chapter_hash,generation)
    SELECT 'parent',ordinal,content_hash,1 FROM chapters WHERE book_id=? AND ordinal<=2`).run(book.id);
  db.prepare(`INSERT INTO tts_plan_diffs (id,book_id,created_by,base_json,target_json,operations_json,status,job_id,expires_at)
    VALUES ('diff',?,'admin','{}','{}','[]','running',?,0)`).run(book.id, child);
  db.exec(`UPDATE tts_reprocess_chapters SET diff_id='diff',revision_id='revision',status='waiting' WHERE ordinal=1`);
  const parentId = 'reprocess:parent';
  const read = () => detail(app, book);
  const paused = read();
  assert.deepEqual(paused.active_tasks, [{ id: parentId, kind: 'chapter_reprocess', status: 'paused', reason: null,
    range_label: '第 1 章 · 共 2 章', retry_at: null }]);
  assert.deepEqual(paused.chapters![0]!.task_ids, [parentId]);
  assert.equal(paused.chapters![0]!.paused, true);
  assert.equal(paused.chapters![0]!.state, 'audio_processing');
  assert.equal(paused.chapters![1]!.state, 'analyzing');
  const retry = Date.parse('2026-06-01T12:00:00.000Z');
  for (const status of ['queued', 'waiting', 'running']) {
    db.prepare(`UPDATE audio_jobs SET status=?, error='capacity', retry_at=? WHERE id=?`).run(status, retry, child);
    const page = read();
    assert.equal(page.active_tasks![0]!.status, status);
    assert.equal(page.active_tasks![0]!.retry_at, new Date(retry).toISOString());
    assert.equal(page.chapters![0]!.reason, 'capacity');
    assert.equal(page.chapters![0]!.queued, status !== 'running');
    assert.equal(page.chapters![0]!.paused, false);
  }
  db.prepare("UPDATE audio_jobs SET status='ready' WHERE id=?").run(child);
  assert.equal(read().active_tasks![0]!.status, 'waiting');
  db.exec(`UPDATE tts_reprocess_jobs SET status='running'`);
  assert.equal(read().active_tasks![0]!.status, 'running');
  db.exec(`UPDATE tts_reprocess_jobs SET status='failed',error='confirmation_required';
    UPDATE tts_reprocess_chapters SET status='failed',error='confirmation_required' WHERE ordinal=1`);
  for (const status of ['paused', 'failed']) {
    db.prepare('UPDATE audio_jobs SET status=? WHERE id=?').run(status, child);
    const confirm = read();
    assert.equal(confirm.active_tasks!.length, 1);
    assert.equal(confirm.active_tasks![0]!.status, 'awaiting_confirmation');
    assert.equal(confirm.chapters![0]!.state, 'audio_processing');
    assert.equal(confirm.chapters![0]!.awaiting_confirmation, true);
    assert.equal(confirm.chapters![0]!.paused, false);
    assert.equal(confirm.chapters![0]!.reason, null);
    assert.equal(confirm.chapters![0]!.primary_task_id, parentId);
  }
  db.exec(`INSERT INTO tts_reprocess_jobs (id,book_id,actor,base,start,end,mode,force,status,error)
      SELECT 'later',book_id,actor,base,3,3,'audio',0,'failed','storage_full' FROM tts_reprocess_jobs`);
  db.prepare(`INSERT INTO tts_reprocess_chapters (job_id,ordinal,chapter_hash,generation,status,error)
    SELECT 'later',ordinal,content_hash,1,'failed','storage_full' FROM chapters WHERE book_id=? AND ordinal=3`).run(book.id);
  const later = read();
  assert.deepEqual(later.active_tasks, []);
  assert.deepEqual(later.chapters![0]!.task_ids, []);
  assert.equal(later.chapters![2]!.state, 'failed');
  assert.equal(later.chapters![2]!.primary_task_id, 'reprocess:later');
  assert.equal(later.chapters![2]!.reason, 'storage_full');
  db.exec(`INSERT INTO tts_reprocess_jobs (id,book_id,actor,base,start,end,mode,force,status)
    SELECT 'final',book_id,actor,base,3,3,'audio',0,'ready' FROM tts_reprocess_jobs WHERE id='later'`);
  assert.ok(read().chapters!.every(cell => cell.state === 'analysis_ready'));
});

test('failed analysis marks only its unfinished checkpoint until replaced', async t => {
  const app = await appFixture(t);
  const { db } = app;
  const book = bookWithChapters(app, '分析检查点');
  const ai = insertAnalysisJob(app, book, { status: 'failed', error: 'timeout', completed: 1 });
  db.prepare(`INSERT INTO ai_analysis_chapters (job_id,chapter_id,ordinal,content_hash)
    SELECT ?,id,ordinal,content_hash FROM chapters WHERE book_id=? AND ordinal>1`).run(ai, book.id);
  const reading = insertReadingJob(app, book, { status: 'failed', cursor: { completed: 2, total: 3 } });
  const failed = detail(app, book);
  assert.deepEqual(failed.active_tasks, []);
  assert.deepEqual(failed.chapters!.map(cell => cell.primary_task_id), [null, `ai:${ai}`, `reading:${reading}`]);
  assert.equal(failed.chapters![1]!.reason, 'timeout');
  insertAnalysisJob(app, book, { status: 'ready', completed: 3 });
  insertReadingJob(app, book, { status: 'ready', cursor: { completed: 3, total: 3 } });
  assert.ok(detail(app, book).chapters!.every(cell => cell.state === 'analysis_ready'));
});

test('a dispatched failure and retry stay on their actual target even after other tasks finish', async t => {
  const app = await appFixture(t);
  const { db } = app;
  const book = bookWithChapters(app, '失败与重试', 6);
  const failed = insertAnalysisJob(app, book, { status: 'failed', targets: [1, 4, 6], error: 'timeout' });
  db.prepare(`INSERT INTO ai_analysis_work(book_id,content_version,content_hash,chapter_id,chapter_hash,job_id,dispatched,dispatch_no)
    SELECT book_id,1,?,id,content_hash,?,1,1 FROM chapters WHERE book_id=? AND ordinal=4`)
    .run(book.contentHash, failed, book.id);
  insertAnalysisJob(app, book, { status: 'ready', completed: 2 });
  const read = () => detail(app, book);
  assert.deepEqual(read().chapters!.map(row => row.primary_task_id), [null, null, null, `ai:${failed}`, null, null]);
  const retry = insertAnalysisJob(app, book, { status: 'queued', targets: [4, 6] });
  db.prepare('UPDATE ai_analysis_chapters SET wanted=0 WHERE job_id=? AND ordinal=6').run(retry);
  const retrying = read();
  assert.deepEqual(retrying.chapters![3]!.task_ids, [`ai:${retry}`]);
  assert.equal(retrying.chapters![5]!.state, 'empty');
  assert.equal(retrying.active_tasks![0]!.range_label, '第 4 章 · 共 1 章');
  db.prepare("UPDATE ai_analysis_jobs SET status='ready' WHERE id=?").run(retry);
  db.prepare("UPDATE ai_analysis_chapters SET candidate_json='{}' WHERE job_id=? AND ordinal=4").run(retry);
  const chapter = db.prepare('SELECT id FROM chapters WHERE book_id=? AND ordinal=4').get(book.id)!;
  commitChapterHead(db, retry, String(chapter.id));
  assert.equal(read().chapters![3]!.state, 'analysis_ready');
  assert.deepEqual(read().chapters![3]!.task_ids, []);
  insertAnalysisJob(app, book, { status: 'ready', completed: 6 });
  const rebuild = insertAnalysisJob(app, book, { status: 'failed', targets: [4], error: 'timeout' });
  const full = read();
  assert.deepEqual(full.analysis.progress, { completed: 6, total: 6 });
  assert.equal(full.analysis.state, 'ready');
  assert.equal(full.chapters![3]!.state, 'analysis_ready');
  assert.equal(full.chapters![3]!.reason, 'timeout');
  assert.equal(full.chapters![3]!.primary_task_id, `ai:${rebuild}`);
});

test('sparse overlapping tasks keep independent checkpoints and measure only current chapter coverage', async t => {
  const app = await appFixture(t);
  const { db } = app;
  const book = bookWithChapters(app, '稀疏目标', 1000);
  const submit = (targets: number[], status = 'ready', completed = targets.length) => {
    const id = insertAnalysisJob(app, book, { status, targets, completed });
    db.prepare("UPDATE ai_analysis_jobs SET scope_mode='rebuild' WHERE id=?").run(id);
    const results = db.prepare('SELECT chapter_id FROM ai_analysis_chapters WHERE job_id=? AND candidate_json IS NOT NULL').all(id);
    for (const row of results) commitChapterHead(db, id, String(row.chapter_id));
    return id;
  };
  const read = () => detail(app, book);
  submit([500]);
  assert.deepEqual(read().analysis.progress, { completed: 1, total: 1000 });
  assert.equal(read().analysis.state, 'waiting');
  submit(Array.from({ length: 51 }, (_, i) => i + 50));
  submit([1, 2, 3, 4]);
  submit([50, 51, 52]);
  const old = submit([2], 'failed', 0);
  const other = submit([300, 700], 'failed', 0);
  const running = submit([1, 10, 500], 'running', 1);
  db.prepare('UPDATE ai_analysis_jobs SET owner=?, lease_until=? WHERE id=?').run('worker', Date.now() + 60_000, running);
  const queued = submit([10, 999], 'queued', 0);
  const page = read();
  assert.deepEqual(page.analysis.progress, { completed: 56, total: 1000 });
  assert.equal(page.analysis.job_id, running);
  assert.equal(page.analysis.state, 'running');
  const tasks = new Map(page.active_tasks!.map(task => [task.id, task]));
  assert.equal(tasks.size, 2);
  assert.match(tasks.get(`ai:${running}`)!.range_label, /第 1 章.*第 500 章.*共 3 章.*非连续/);
  assert.match(tasks.get(`ai:${queued}`)!.range_label, /第 10 章.*第 999 章.*共 2 章/);
  const cells = page.chapters!;
  assert.deepEqual(cells[0]!.task_ids, []);
  assert.equal(cells[1]!.state, 'analysis_ready');
  assert.equal(cells[1]!.primary_task_id, `ai:${old}`);
  assert.deepEqual(new Set(cells[9]!.task_ids), new Set([`ai:${running}`, `ai:${queued}`]));
  assert.equal(cells[9]!.primary_task_id, `ai:${running}`);
  assert.equal(cells[9]!.queued, false);
  assert.equal(cells[299]!.primary_task_id, `ai:${other}`);
  assert.equal(cells[699]!.state, 'empty');
  assert.equal(cells[100]!.state, 'empty');
  assert.equal(cells[499]!.state, 'analyzing');
  db.prepare("UPDATE ai_analysis_jobs SET status='canceled' WHERE id IN (?,?)").run(running, queued);
  const retry = submit([300], 'queued', 0);
  assert.deepEqual(read().chapters![299]!.task_ids, [`ai:${retry}`]);
  db.prepare("UPDATE ai_analysis_jobs SET status='canceled' WHERE id=?").run(retry);
  submit([300]);
  assert.deepEqual(read().chapters![299]!.task_ids, []);
  assert.equal(read().chapters![1]!.primary_task_id, `ai:${old}`);
  submit([2]);
  assert.deepEqual(read().chapters![1]!.task_ids, []);
  assert.deepEqual(read().analysis.progress, { completed: 57, total: 1000 });
  db.prepare("UPDATE chapters SET content_hash='edited' WHERE book_id=? AND ordinal=500").run(book.id);
  assert.equal(read().chapters![499]!.state, 'empty');
  assert.equal(read().analysis.progress!.completed, 56);
  db.prepare("UPDATE books SET content_hash='different' WHERE id=?").run(book.id);
  assert.equal(read().analysis.progress!.completed, 0);
  db.prepare('UPDATE books SET content_hash=?,content_version=2 WHERE id=?').run(book.contentHash, book.id);
  assert.equal(read().analysis.progress!.completed, 0);
  assert.ok(read().chapters!.every(cell => cell.state === 'empty'));
});

test('a 2000-chapter board reads the whole book in a constant number of SQL statements', async t => {
  const app = await appFixture(t);
  const { db } = app;
  const inventory = new AudioInventory(db, new SharedAudio(db, ':memory:'));
  const sources = { db, inventory, castAnalysisId: () => 'analysis-ready' };
  const measure = (size: number) => {
    const book = bookWithChapters(app, `长书 ${size}`, size);
    const cast = insertCast(app, book, 'published', {});
    inventory.register({ book_id: book.id, content_version: 1, cast_revision_id: cast, requested_by: adminId(app), chapter_end: size });
    const audio = insertAudioJob(app, book, { status: 'queued', automatic: 0, chapters: size });
    const prepare = t.mock.method(db, 'prepare');
    const start = performance.now();
    const [result] = bookTaskBoard(sources, { book_id: book.id }).books;
    const ms = performance.now() - start;
    prepare.mock.restore();
    assert.notEqual(result!.replenishment.state, 'none');
    assert.equal(result!.chapters!.length, size);
    assert.equal(result!.chapters!.at(-1)!.ordinal, size);
    assert.equal(result!.chapters!.at(-1)!.primary_task_id, `audio:${audio}`);
    assert.equal(result!.chapters!.at(-1)!.queued, true);
    t.diagnostic(`${size} chapters: ${prepare.mock.callCount()} prepared statements, ${ms.toFixed(1)} ms`);
    return prepare.mock.callCount();
  };
  const small = measure(200);
  assert.ok(small > 0);
  assert.equal(measure(2000), small);
});
