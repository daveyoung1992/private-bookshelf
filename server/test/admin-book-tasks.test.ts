import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { createBook, createUser, parseUserInput } from '../src/admin.ts';
import { bookTaskBoard, type BookTaskSources } from '../src/admin-book-tasks.ts';
import { auth, startTestServer, type TestApp } from './helpers.ts';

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
  updated_at?: string; completed?: number;
}, id = randomUUID()) {
  const now = values.updated_at ?? '2026-06-01T11:00:00.000Z';
  app.db.prepare(`INSERT INTO ai_analysis_jobs
    (id, book_id, content_hash, content_version, account_id, model_id, config_id, status, error, retry_at,
     requested_by, created_at, updated_at, chapter_count, owner, lease_until)
    VALUES (?, ?, ?, 1, 'internal-account-secret', 'internal-model-secret', 'internal-config-secret', ?, ?, NULL,
      ?, ?, ?, 3, ?, ?)`)
    .run(id, book.id, book.contentHash, values.status, values.error ?? null, adminId(app), now, now,
      values.owner ?? null, values.lease_until ?? null);
  const chapters = app.db.prepare('SELECT id FROM chapters WHERE book_id = ? ORDER BY ordinal').all(book.id) as Array<{ id: string }>;
  for (const [index, chapter] of (values.completed ? chapters.slice(0, values.completed) : []).entries()) {
    app.db.prepare(`INSERT INTO ai_analysis_chapters (job_id, chapter_id, ordinal, content_hash, candidate_json)
      VALUES (?, ?, ?, ?, ?)`).run(id, chapter.id, index + 1, book.contentHash, '{}');
  }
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
  const draftCast = bookWithChapters(app, '待发布配音');
  insertCast(app, draftCast, 'published', { analysis_revision_id: 'previous-analysis' });
  const draftRevision = insertCast(app, draftCast, 'draft', { analysis_revision_id: 'analysis-draft' });
  const oldDraft = bookWithChapters(app, '旧分析的配音草稿');
  const oldDraftId = insertCast(app, oldDraft, 'draft', { analysis_revision_id: 'previous-analysis' });
  const readyCast = bookWithChapters(app, '配音已发布');
  const readyRevision = insertCast(app, readyCast, 'published', { analysis_revision_id: 'analysis-ready' });
  const outdatedCast = bookWithChapters(app, '旧配音');
  insertCast(app, outdatedCast, 'published', { analysis_revision_id: 'analysis-ready', content_version: 0 });

  const runningSynthesis = bookWithChapters(app, '后台合成中');
  const runningJob = insertAudioJob(app, runningSynthesis, {
    status: 'running', owner: 'audio-worker', lease_until: now + 30_000, chapters: 2, completed: 1, automatic: 1,
  });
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
  const filtered = await (await app.request(`${path}?book_id=${encodeURIComponent(second.id)}`, auth(admin))).json() as { books: Array<{ book_id: string; book_title: string }> };
  assert.deepEqual(filtered.books.map((book) => [book.book_id, book.book_title]), [[second.id, '第二本']]);
  const missing = await (await app.request(`${path}?book_id=missing`, auth(admin))).json() as { books: unknown[] };
  assert.deepEqual(missing.books, []);
  assert.equal((await app.request(path, auth(admin, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } }))).status, 404);
  const before = app.db.prepare('SELECT count(*) AS n FROM listening_progress').get()!.n;
  await app.request(`${path}`, auth(admin));
  assert.equal(app.db.prepare('SELECT count(*) AS n FROM listening_progress').get()!.n, before);
});
