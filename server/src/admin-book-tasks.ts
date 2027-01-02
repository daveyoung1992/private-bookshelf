import type { ServerResponse } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { readAdminInt } from './admin-query.ts';
import { requireAdmin } from './routes/access.ts';
import type { AiJobs } from './analysis/ai-jobs.ts';
import { jobReason, jobRetryAt } from './admin-tasks.ts';
import { withReadTransaction } from './db.ts';
import { adminChapterTitle, readAdminChapterAudio, type AdminChapterAudio } from './tts/admin-book-audio.ts';
import type { AudioInventory } from './tts/audio-inventory.ts';
import type { User } from './types.ts';

/** A running job whose lease is gone is detached, not live progress. */
const AUDIO_ACTIVE = new Set(['queued', 'running', 'waiting', 'paused']);
const LOST_AFTER_MS = 120_000;
const LIVE_WINDOW_MS = 30 * 60_000;
// Keep these aligned with AudioInventory's play/pause retention windows.
const LISTEN_PLAYING_MS = 6 * 60_000;
const LISTEN_PAUSED_MS = 5 * 60_000;
const INVENTORY_STATUS_REASONS = new Set(['queued', 'running', 'waiting', 'paused', 'failed']);
const DEFAULT_PAGE = 50;
const MAX_PAGE = 100;

export type AnalysisTaskState = 'none' | 'waiting' | 'running' | 'paused' | 'ready' | 'failed' | 'canceled' | 'stale';
export type AdminBookAnalysisTask = {
  state: AnalysisTaskState;
  job_id: string | null;
  progress: { completed: number; total: number } | null;
  reason?: string;
  retry_at: string | null;
  updated_at: string | null;
  stale: boolean;
};
export type AdminBookAnalysis = AdminBookAnalysisTask & { reading: AdminBookAnalysisTask | null };
export type AdminBookCast = {
  state: 'waiting' | 'draft' | 'ready' | 'outdated';
  waiting_for?: 'analysis' | 'voice';
  revision_id: string | null;
  reason?: 'content_changed' | 'analysis_changed';
  updated_at: string | null;
};
export type AdminBookSynthesis = {
  state: 'idle' | 'queued' | 'running' | 'waiting' | 'paused' | 'failed' | 'stale';
  job_id: string | null;
  kind: 'replenishment' | 'targeted' | 'regeneration' | 'plan_diff' | null;
  automatic: boolean;
  progress: {
    chapters_completed: number; chapters_total: number;
    segments_completed: number; segments_total: number;
    current_chapter_ordinal: number | null;
  } | null;
  reason?: string;
  retry_at: string | null;
  updated_at: string | null;
  stale: boolean;
};
export type AdminBookReplenishment = {
  state: 'none' | 'paused' | 'running' | 'waiting' | 'failed' | 'pending' | 'satisfied';
  paused: boolean | null;
  target: number | null;
  allocated: number | null;
  continuous_ready: number | null;
  continuous_end: number | null;
  focus_ordinal?: number | null;
  priority: number | null;
  next_ordinal: number | null;
  playable_ms: number | null;
  reason?: string;
};
export type AdminBookImmediate = {
  state: 'idle' | 'reserved' | 'running' | 'committing' | 'stale';
  active: number;
  stale: number;
  updated_at: string | null;
};
export type AdminBookPlayback = {
  state: 'idle' | 'playing' | 'waiting' | 'starting' | 'paused' | 'stale';
  report: 'none' | 'reported' | 'unreported' | 'stale';
  quality_sessions: number;
  stale_quality_sessions: number;
  activity_sessions: number;
  activity_stale_sessions: number;
  stale_sessions: number;
  sources: { shared: number; live: number; unknown: number };
  chapters: number[];
  reported_at: string | null;
  activity_at: string | null;
};
export type ActiveTaskSummary = {
  id: string;
  kind: NonNullable<AdminBookSynthesis['kind']> | 'chapter_reprocess' | 'analysis' | 'reading_analysis';
  status: 'queued' | 'running' | 'waiting' | 'paused' | 'awaiting_confirmation';
  reason: string | null;
  range_label: string;
  retry_at: string | null;
};
export type ChapterGridCell = {
  ordinal: number;
  title: string;
  state: 'failed' | 'audio_processing' | 'analyzing' | 'audio_ready' | 'analysis_ready' | 'reclaimed' | 'empty';
  queued: boolean;
  paused: boolean;
  awaiting_confirmation: boolean;
  audio_partial: boolean;
  task_ids: string[];
  primary_task_id: string | null;
  reason: string | null;
};
export type AdminBookTask = {
  book_id: string;
  book_title: string;
  content_version: number;
  enabled: boolean;
  analysis: AdminBookAnalysis;
  cast: AdminBookCast;
  synthesis: AdminBookSynthesis;
  replenishment: AdminBookReplenishment;
  immediate: AdminBookImmediate;
  playback: AdminBookPlayback;
  active_tasks?: ActiveTaskSummary[];
  chapters?: ChapterGridCell[];
};
export type AdminBookTaskPage = {
  books: AdminBookTask[];
  next_offset: number | null;
  checked_at: string;
};
export type AdminBookTaskQuery = { book_id?: string; limit?: number; offset?: number };
export type BookTaskSources = {
  db: DatabaseSync;
  inventory: Pick<AudioInventory, 'list' | 'book'>;
  castAnalysisId: (bookId: string) => string | null;
};

type PageBook = { id: string; title: string; content_version: number; content_hash: string; enabled: number; chapter_count: number };
type AiJobRow = {
  id: string; book_id: string; status: string; error: string | null; retry_at: string | null;
  updated_at: string; owner: string | null; lease_until: number | null; failed_ordinal: number | null;
};
type ReadingJobRow = {
  id: string; book_id: string; status: string; error: string | null; retry_at: string | null;
  updated_at: string; range_json: string; cursor_json: string; owner: string | null; lease_until: number | null;
};
type CastRow = {
  book_id: string; state: 'draft' | 'published'; id: string; content_hash: string; content_version: number;
  analysis_revision_id: string; updated_at: string;
};
type AudioJobRow = {
  id: string; book_id: string; status: string; error: string | null; retry_at: number | null;
  updated_at: string; chapter_start: number; chapter_end: number; automatic: number | null; regeneration_json: string | null; diff_id: string | null;
  owner: string | null; lease_until: number | null;
  chapters_completed: number; chapters_total: number; segments_completed: number; segments_total: number;
  current_chapter_ordinal: number | null;
};
type InventoryRow = ReturnType<AudioInventory['list']>[number];
type QualityRow = {
  book_id: string; chapter_ordinal: number; source: string; state: string; updated_at: number;
};
type ListeningRow = { book_id: string; state: string; ordinal: number; touched: number };
type WorkRow = {
  book_id: string; work_state: string; work_updated_at: number | null;
  attempt_id: string | null; attempt_status: string | null; dispatched_at: number | null;
  lease_until: number | null; started_at: number | null;
};
type PendingAttemptRow = {
  id: string; book_id: string; dispatched_at: number | null; lease_until: number | null; started_at: number;
};

type PlaybackCounts = {
  playing: number; waiting: number; starting: number; paused: number; stale: number; active: number;
  sources: { shared: number; live: number; unknown: number }; chapters: Set<number>;
  reported_at: number | null;
};
type ActivityCounts = {
  playing: number; paused: number; stale: number; fresh: number; chapters: Set<number>;
  activity_at: number | null;
};
type ImmediateCounts = {
  reserved: number; running: number; committing: number; stale: number; updated_at: number | null;
};

function tableExists(db: DatabaseSync, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name));
}
function iso(ms: number | null | undefined): string | null {
  return typeof ms === 'number' && Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}
function timeText(value: unknown): string | null {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null;
}
function rowsFor<T>(db: DatabaseSync, sql: string, ids: readonly string[]): T[] {
  if (!ids.length) return [];
  return db.prepare(sql).all(JSON.stringify(ids)) as unknown as T[];
}
function emptyPlayback(): AdminBookPlayback {
  return {
    state: 'idle', report: 'none', quality_sessions: 0, stale_quality_sessions: 0,
    activity_sessions: 0, activity_stale_sessions: 0, stale_sessions: 0,
    sources: { shared: 0, live: 0, unknown: 0 }, chapters: [], reported_at: null, activity_at: null,
  };
}
function emptyReplenishment(): AdminBookReplenishment {
  return {
    state: 'none', paused: null, target: null, allocated: null, continuous_ready: null,
    continuous_end: null, priority: null, next_ordinal: null, playable_ms: null,
  };
}
function emptyImmediate(): AdminBookImmediate {
  return { state: 'idle', active: 0, stale: 0, updated_at: null };
}

function analysisState(status: string, stale: boolean): AnalysisTaskState {
  if (status === 'running') return stale ? 'stale' : 'running';
  if (status === 'queued' || status === 'waiting' || status === 'waiting_quota') return 'waiting';
  if (status === 'paused' || status === 'ready' || status === 'failed' || status === 'canceled') return status;
  return 'stale';
}

function bookAnalysis(book: PageBook, completed: number, jobs: AiJobRow[], now: number): AdminBookAnalysisTask {
  const total = book.chapter_count;
  const running = (row: AiJobRow) => row.status === 'running' && !!row.owner && Number(row.lease_until) > now;
  const job = jobs.find(running) ?? jobs.find(row => activeStatus(row.status) && row.status !== 'paused')
    ?? jobs.find(row => row.status === 'paused') ?? jobs[0];
  const stale = job?.status === 'running' && !running(job);
  const reason = jobReason(job?.error ?? null);
  const state = total === 0 ? 'none' : completed === total ? 'ready' : job ? analysisState(job.status, stale) : 'waiting';
  return {
    state,
    job_id: job?.id ?? null,
    progress: total > 0 ? { completed, total } : null,
    ...(reason && { reason }),
    retry_at: jobRetryAt(job?.retry_at),
    updated_at: timeText(job?.updated_at),
    stale,
  };
}

function readingTask(row: ReadingJobRow | undefined, now: number): AdminBookAnalysisTask | null {
  if (!row) return null;
  const stale = row.status === 'running' && (!row.owner || row.lease_until === null || Number(row.lease_until) <= now);
  const reason = jobReason(row.error);
  let progress: { completed: number; total: number } | null = null;
  try {
    const cursor = JSON.parse(row.cursor_json) as { completed?: unknown; total?: unknown };
    if (typeof cursor.completed === 'number' && typeof cursor.total === 'number') {
      progress = { completed: cursor.completed, total: cursor.total };
    }
  } catch { /* Corrupt legacy cursor: keep state without progress. */ }
  return {
    state: analysisState(row.status, stale),
    job_id: row.id,
    progress,
    ...(reason && { reason }),
    retry_at: jobRetryAt(row.retry_at),
    updated_at: timeText(row.updated_at),
    stale,
  };
}

function castTask(book: PageBook, revisions: { published?: CastRow; draft?: CastRow }, analysisId: string | null): AdminBookCast {
  const matches = (row: CastRow): boolean =>
    row.content_version === Number(book.content_version) && row.content_hash === book.content_hash &&
    analysisId !== null && row.analysis_revision_id === analysisId;
  const { published, draft } = revisions;
  if (published && matches(published)) {
    return { state: 'ready', revision_id: published.id, updated_at: timeText(published.updated_at) };
  }
  if (draft && matches(draft)) {
    return { state: 'draft', revision_id: draft.id, updated_at: timeText(draft.updated_at) };
  }
  const row = published ?? draft;
  if (row) {
    const contentChanged = row.content_version !== Number(book.content_version) || row.content_hash !== book.content_hash;
    return {
      state: 'outdated', revision_id: row.id, reason: contentChanged ? 'content_changed' : 'analysis_changed',
      updated_at: timeText(row.updated_at),
    };
  }
  return { state: 'waiting', waiting_for: analysisId ? 'voice' : 'analysis', revision_id: null, updated_at: null };
}

function audioKind(row: AudioJobRow): NonNullable<AdminBookSynthesis['kind']> {
  if (row.regeneration_json) return 'regeneration';
  if (row.diff_id) return 'plan_diff';
  if (row.automatic) return 'replenishment';
  return 'targeted';
}

function audioLeaseActive(row: AudioJobRow, now: number): boolean {
  return !!row.owner && row.lease_until !== null && row.lease_until > now;
}

function synthesisTask(rows: readonly AudioJobRow[], now: number): AdminBookSynthesis {
  const active = rows.find(row => row.status === 'running' && audioLeaseActive(row, now))
    ?? rows.find(row => AUDIO_ACTIVE.has(row.status));
  const latest = rows[0];
  const row = active ?? (latest?.status === 'failed' ? latest : undefined);
  if (!row) {
    return {
      state: 'idle', job_id: null, kind: null, automatic: false, progress: null,
      retry_at: null, updated_at: null, stale: false,
    };
  }
  const stale = row.status === 'running' && !audioLeaseActive(row, now);
  const state: AdminBookSynthesis['state'] = stale ? 'stale'
    : row.status === 'queued' ? 'queued'
      : row.status === 'running' ? 'running'
        : row.status === 'waiting' ? 'waiting'
          : row.status === 'paused' ? 'paused'
            : row.status === 'failed' ? 'failed' : 'idle';
  const reason = jobReason(row.error);
  return {
    state,
    job_id: row.id,
    kind: audioKind(row),
    automatic: Boolean(row.automatic),
    progress: {
      chapters_completed: Number(row.chapters_completed), chapters_total: Number(row.chapters_total),
      segments_completed: Number(row.segments_completed), segments_total: Number(row.segments_total),
      current_chapter_ordinal: row.current_chapter_ordinal === null ? null : Number(row.current_chapter_ordinal),
    },
    ...(reason && { reason }),
    retry_at: jobRetryAt(row.retry_at),
    updated_at: timeText(row.updated_at),
    stale,
  };
}

function replenishmentTask(row: InventoryRow | undefined, audio: readonly AudioJobRow[], now: number): AdminBookReplenishment {
  if (!row) return emptyReplenishment();
  const blocked = row.reason;
  const running = audio.some(job => job.automatic && job.status === 'running' && audioLeaseActive(job, now));
  let state: AdminBookReplenishment['state'];
  if (row.paused) state = 'paused';
  else if (running) state = 'running';
  else if (blocked === 'failed') state = 'failed';
  else if (blocked) state = 'waiting';
  else if (row.next_ordinal !== null) state = 'pending';
  else state = 'satisfied';
  const reason = blocked && !INVENTORY_STATUS_REASONS.has(blocked) ? jobReason(blocked) : undefined;
  return {
    state,
    paused: row.paused,
    target: row.target,
    allocated: row.allocated,
    continuous_ready: row.continuous_ready,
    continuous_end: row.continuous_end,
    priority: row.priority,
    next_ordinal: row.next_ordinal,
    playable_ms: row.playable_ms,
    ...(reason && { reason }),
  };
}

function immediateTasks(db: DatabaseSync, ids: readonly string[], now: number): Map<string, AdminBookImmediate> {
  const counts = new Map<string, ImmediateCounts>();
  const get = (bookId: string): ImmediateCounts => {
    let value = counts.get(bookId);
    if (!value) {
      value = { reserved: 0, running: 0, committing: 0, stale: 0, updated_at: null };
      counts.set(bookId, value);
    }
    return value;
  };
  const touch = (entry: ImmediateCounts, ...times: Array<number | null | undefined>) => {
    for (const time of times) {
      if (typeof time === 'number' && Number.isFinite(time) && (entry.updated_at === null || time > entry.updated_at)) {
        entry.updated_at = time;
      }
    }
  };
  const seenAttempts = new Set<string>();
  if (tableExists(db, 'tts_plan_work') && tableExists(db, 'managed_tts_attempts')) {
    const work = rowsFor<WorkRow>(db, `SELECT w.book_id, w.state AS work_state, w.updated_at AS work_updated_at,
        a.id AS attempt_id, a.status AS attempt_status, a.dispatched_at, a.lease_until, a.started_at
      FROM tts_plan_work w LEFT JOIN managed_tts_attempts a ON a.id = w.attempt_id
      WHERE w.book_id IN (SELECT value FROM json_each(?))
        AND substr(w.work_key, 1, 5) = 'live:'
        AND w.state IN ('reserved', 'dispatched', 'awaiting_commit')`, ids);
    for (const row of work) {
      if (row.attempt_id) seenAttempts.add(row.attempt_id);
      const entry = get(row.book_id);
      touch(entry, row.work_updated_at, row.started_at);
      if (row.work_state === 'awaiting_commit' && row.attempt_status === 'succeeded') entry.committing++;
      else if (row.attempt_status === 'pending' && row.lease_until !== null && Number(row.lease_until) > now &&
        row.work_state !== 'awaiting_commit') {
        if (row.work_state === 'reserved' && row.dispatched_at === null) entry.reserved++;
        else entry.running++;
      } else entry.stale++;
    }
  }
  if (tableExists(db, 'managed_tts_attempts')) {
    const pending = rowsFor<PendingAttemptRow>(db, `SELECT id, book_id, dispatched_at, lease_until, started_at
      FROM managed_tts_attempts
      WHERE book_id IN (SELECT value FROM json_each(?)) AND status = 'pending'
        AND (source IS NULL OR source = 'immediate')`, ids);
    for (const row of pending) {
      if (seenAttempts.has(row.id)) continue;
      const entry = get(row.book_id);
      touch(entry, row.started_at);
      if (row.lease_until !== null && Number(row.lease_until) > now) {
        if (row.dispatched_at === null) entry.reserved++;
        else entry.running++;
      } else entry.stale++;
    }
  }
  const result = new Map<string, AdminBookImmediate>();
  for (const bookId of ids) {
    const entry = counts.get(bookId);
    if (!entry) {
      result.set(bookId, emptyImmediate());
      continue;
    }
    const state: AdminBookImmediate['state'] = entry.committing > 0 ? 'committing'
      : entry.running > 0 ? 'running'
        : entry.reserved > 0 ? 'reserved'
          : entry.stale > 0 ? 'stale' : 'idle';
    result.set(bookId, {
      state,
      active: entry.reserved + entry.running + entry.committing,
      stale: entry.stale,
      updated_at: iso(entry.updated_at),
    });
  }
  return result;
}

function playbackTasks(db: DatabaseSync, ids: readonly string[], now: number): Map<string, AdminBookPlayback> {
  const quality = new Map<string, PlaybackCounts>();
  const activity = new Map<string, ActivityCounts>();
  if (tableExists(db, 'playback_quality_sessions')) {
    const sessions = ids.length ? db.prepare(`SELECT book_id, chapter_ordinal, source, state, updated_at
      FROM playback_quality_sessions
      WHERE book_id IN (SELECT value FROM json_each(?)) AND updated_at >= ?`).all(JSON.stringify(ids), now - LIVE_WINDOW_MS) as unknown as QualityRow[] : [];
    for (const session of sessions) {
      let entry = quality.get(session.book_id);
      if (!entry) {
        entry = { playing: 0, waiting: 0, starting: 0, paused: 0, stale: 0, active: 0,
          sources: { shared: 0, live: 0, unknown: 0 }, chapters: new Set(), reported_at: null };
        quality.set(session.book_id, entry);
      }
      const updated = Number(session.updated_at);
      if (entry.reported_at === null || updated > entry.reported_at) entry.reported_at = updated;
      const raw = String(session.state).toLowerCase();
      if (['ended', 'completed', 'stopped', 'closed', 'error', 'failed'].includes(raw)) continue;
      let effective: 'playing' | 'waiting' | 'starting' | 'paused' | 'stale' | null = null;
      if (raw === 'lost') effective = 'stale';
      else if (raw === 'paused') effective = 'paused';
      else if (raw === 'playing' || raw === 'waiting' || raw === 'starting') {
        effective = now - updated > LOST_AFTER_MS ? 'stale' : raw;
      } else effective = now - updated > LOST_AFTER_MS ? 'stale' : 'starting';
      if (!effective) continue;
      if (effective === 'stale') { entry.stale++; continue; }
      entry[effective]++;
      entry.active++;
      entry.chapters.add(Number(session.chapter_ordinal));
      const source = session.source === 'shared' || session.source === 'live' ? session.source : 'unknown';
      entry.sources[source]++;
    }
  }
  if (tableExists(db, 'listening_progress') && ids.length) {
    const rows = db.prepare(`SELECT book_id, state, ordinal, touched
      FROM listening_progress
      WHERE book_id IN (SELECT value FROM json_each(?)) AND state IN ('playing', 'paused') AND touched >= ?`)
      .all(JSON.stringify(ids), now - LIVE_WINDOW_MS) as unknown as ListeningRow[];
    for (const row of rows) {
      let entry = activity.get(row.book_id);
      if (!entry) {
        entry = { playing: 0, paused: 0, stale: 0, fresh: 0, chapters: new Set(), activity_at: null };
        activity.set(row.book_id, entry);
      }
      const touched = Number(row.touched);
      if (entry.activity_at === null || touched > entry.activity_at) entry.activity_at = touched;
      const limit = row.state === 'paused' ? LISTEN_PAUSED_MS : LISTEN_PLAYING_MS;
      if (now - touched > limit) { entry.stale++; continue; }
      if (row.state === 'playing') entry.playing++;
      else entry.paused++;
      entry.fresh++;
      entry.chapters.add(Number(row.ordinal));
    }
  }
  const result = new Map<string, AdminBookPlayback>();
  for (const bookId of ids) {
    const q = quality.get(bookId);
    const a = activity.get(bookId);
    const qualitySessions = q?.active ?? 0;
    const activitySessions = a?.fresh ?? 0;
    const staleQuality = q?.stale ?? 0;
    const staleActivity = a?.stale ?? 0;
    const staleSessions = staleQuality + staleActivity;
    let state: AdminBookPlayback['state'] = 'idle';
    let report: AdminBookPlayback['report'] = 'none';
    if (q && (q.playing > 0 || q.waiting > 0 || q.starting > 0)) {
      state = q.playing > 0 ? 'playing' : q.waiting > 0 ? 'waiting' : 'starting';
      report = 'reported';
    } else if (a && a.playing > 0) {
      state = 'playing';
      report = 'unreported';
    } else if (q && q.paused > 0) {
      state = 'paused';
      report = 'reported';
    } else if (a && a.paused > 0) {
      state = 'paused';
      report = 'unreported';
    } else if (staleSessions > 0) {
      state = 'stale';
      report = 'stale';
    }
    if (state === 'idle') {
      const empty = emptyPlayback();
      empty.stale_sessions = staleSessions;
      empty.stale_quality_sessions = staleQuality;
      empty.activity_stale_sessions = staleActivity;
      empty.sources = q?.sources ?? empty.sources;
      empty.reported_at = iso(q?.reported_at ?? null);
      empty.activity_at = iso(a?.activity_at ?? null);
      if (staleSessions > 0) { empty.state = 'stale'; empty.report = 'stale'; }
      result.set(bookId, empty);
      continue;
    }
    const chapters = new Set<number>();
    if (q && q.active > 0) for (const ordinal of q.chapters) chapters.add(ordinal);
    if (a && a.fresh > 0) for (const ordinal of a.chapters) chapters.add(ordinal);
    result.set(bookId, {
      state, report,
      quality_sessions: qualitySessions,
      stale_quality_sessions: staleQuality,
      activity_sessions: activitySessions,
      activity_stale_sessions: staleActivity,
      stale_sessions: staleSessions,
      sources: q?.sources ?? { shared: 0, live: 0, unknown: 0 },
      chapters: [...chapters].sort((left, right) => left - right),
      reported_at: iso(q?.reported_at ?? null),
      activity_at: iso(a?.activity_at ?? null),
    });
  }
  return result;
}

type Impact = {
  id: string; reason: string | null; status: ActiveTaskSummary['status'] | 'failed';
  state: 'failed' | 'audio_processing' | 'analyzing';
};
const priority = { failed: 0, audio_processing: 1, analyzing: 2 };

function gridCell(row: AdminChapterAudio, analyzed: boolean, tasks: Impact[]): ChapterGridCell {
  tasks.sort((a, b) => priority[a.state] - priority[b.state]
    || Number(b.status === 'running') - Number(a.status === 'running'));
  const primary = tasks.at(0);
  const state = tasks.find(task => !(analyzed && task.state === 'failed' && task.id.startsWith('ai:')))?.state
    ?? (row.status === 'reclaimed' ? 'reclaimed'
      : !analyzed ? 'empty' : row.status === 'complete' ? 'audio_ready' : 'analysis_ready');
  return {
    ordinal: row.chapter_ordinal, title: row.title, state,
    queued: !!primary && tasks.every(task => task.status === 'queued' || task.status === 'waiting'),
    paused: tasks.some(task => task.status === 'paused'),
    awaiting_confirmation: tasks.some(task => task.status === 'awaiting_confirmation'),
    audio_partial: state === 'analysis_ready' && row.status === 'partial',
    task_ids: [...new Set(tasks.map(task => task.id))], primary_task_id: primary?.id ?? null, reason: primary?.reason ?? null,
  };
}

function activeStatus(status: string): ActiveTaskSummary['status'] | null {
  if (status === 'waiting_quota') return 'waiting';
  if (status === 'queued' || status === 'running' || status === 'waiting' || status === 'paused') return status;
  return null;
}

type ReprocessRow = {
  id: string; status: string; error: string | null; mode: string; start: number; end: number;
  ordinal: number | null; chapter_status: string | null; chapter_error: string | null; revision_id: string | null;
  child_id: string | null; latest: number;
};

type Projection = {
  active: ActiveTaskSummary[];
  range: (start: number, count: number) => string;
  cover: (ordinal: number, task: Omit<Impact, 'state'>, state: Impact['state']) => void;
};

function projectReprocess(db: DatabaseSync, bookId: string, audio: Map<string, AudioJobRow>, failedIds: string[],
  { active, range, cover }: Projection) {
  // Reprocess stores chapter hashes instead of a content version. Prefer the cursor's child.
  const rows = db.prepare(`SELECT r.id, r.status, r.error, r.mode, r.start, r.end,
      ch.ordinal, c.status AS chapter_status, c.error AS chapter_error, c.revision_id, d.job_id AS child_id,
      r.rowid = (SELECT max(rowid) FROM tts_reprocess_jobs WHERE book_id = $book) AS latest
    FROM tts_reprocess_jobs r LEFT JOIN tts_reprocess_chapters c ON c.job_id = r.id
    LEFT JOIN chapters ch ON ch.book_id = r.book_id AND ch.ordinal = c.ordinal AND ch.content_hash = c.chapter_hash
    LEFT JOIN tts_plan_diffs d ON d.id = c.diff_id AND d.book_id = r.book_id
    WHERE r.book_id = $book AND (r.status IN ('running','waiting') OR (latest AND r.status = 'failed')
      OR d.job_id IN (SELECT value FROM json_each($jobs)))
    ORDER BY r.rowid DESC, (c.ordinal = r.start + r.completed) DESC, c.ordinal DESC`)
    .all({ $book: bookId, $jobs: JSON.stringify([...audio.keys(), ...failedIds]) }) as ReprocessRow[];
  const children = new Map<string, string | null>();
  for (const [parentId, chapters] of Map.groupBy(rows, row => row.id)) {
    const parent = chapters[0]!;
    const id = `reprocess:${parentId}`;
    const replaced = parent.status === 'failed' && !parent.latest;
    let child: AudioJobRow | undefined;
    for (const row of chapters) if (row.child_id) {
      children.set(row.child_id, replaced ? null : id);
      child ??= audio.get(row.child_id);
    }
    if (replaced) continue;
    const confirmation = parent.status === 'failed' && parent.error === 'confirmation_required';
    const status = confirmation ? 'awaiting_confirmation' : activeStatus(child?.status ?? parent.status);
    const reason = confirmation ? null : jobReason(child ? child.error : parent.error) ?? null;
    if (status) active.push({ id, kind: 'chapter_reprocess', status, reason,
      range_label: range(parent.start, parent.end - parent.start + 1), retry_at: confirmation ? null : jobRetryAt(child?.retry_at) });
    for (const row of chapters) {
      if (row.ordinal === null || row.chapter_status === 'ready') continue;
      if (row.chapter_status === 'failed' && parent.latest && !confirmation && row.chapter_error !== 'confirmation_required') {
        cover(row.ordinal, { id, status: 'failed', reason: jobReason(row.chapter_error) ?? reason }, 'failed');
      } else if (status) {
        const analysis = !confirmation && !row.child_id && row.chapter_status === 'pending' && !row.revision_id && parent.mode !== 'audio';
        cover(row.ordinal, { id, status, reason }, analysis ? 'analyzing' : 'audio_processing');
      }
    }
  }
  return children;
}

function projectAnalysis(db: DatabaseSync, bookId: string, titles: Map<number, string>, ai: AiJobRow[], reading: ReadingJobRow[],
  { active, range, cover }: Projection) {
  const add = (job: AiJobRow | ReadingJobRow, kind: 'analysis' | 'reading_analysis', label: string, pending: number[]) => {
    const id = `${kind === 'analysis' ? 'ai' : 'reading'}:${job.id}`;
    const reason = jobReason(job.error) ?? null;
    const status = activeStatus(job.status);
    if (status) {
      const task = { id, kind, status, reason, range_label: label, retry_at: jobRetryAt(job.retry_at) };
      active.push(task);
      for (const ordinal of pending) cover(ordinal, task, 'analyzing');
    } else if (job.status === 'failed' && pending.length) {
      cover(pending[0]!, { id, reason, status: 'failed' }, 'failed');
    }
  };
  const members = db.prepare(`SELECT a.job_id, c.ordinal, a.candidate_json IS NULL AS pending
    FROM ai_analysis_chapters a JOIN chapters c ON c.id = a.chapter_id AND c.content_hash = a.content_hash AND c.ordinal = a.ordinal
    WHERE c.book_id = ? AND a.wanted = 1 AND a.job_id IN (SELECT value FROM json_each(?)) ORDER BY c.ordinal`)
    .all(bookId, JSON.stringify(ai.filter(job => activeStatus(job.status)).map(job => job.id))) as {
      job_id: string; ordinal: number; pending: number;
    }[];
  const byJob = Map.groupBy(members, row => row.job_id);
  for (const job of ai) {
    if (job.failed_ordinal !== null) {
      cover(job.failed_ordinal, { id: `ai:${job.id}`, reason: jobReason(job.error) ?? null, status: 'failed' }, 'failed');
      continue;
    }
    const targets = byJob.get(job.id) ?? [];
    const first = targets[0]?.ordinal;
    const last = targets.at(-1)?.ordinal;
    let label = '范围未记录';
    if (first !== undefined && last !== undefined) {
      label = range(first, targets.length);
      if (last - first + 1 !== targets.length) {
        const summary = targets.length <= 4 ? targets.map(row => titles.get(row.ordinal)).join('、')
          : `${titles.get(first)}…${titles.get(last)}`;
        label = `${summary} · 共 ${targets.length} 章（非连续）`;
      }
    }
    add(job, 'analysis', label, targets.filter(row => row.pending).map(row => row.ordinal));
  }
  const ordinals = [...titles.keys()];
  for (const job of reading.filter((row, i) => activeStatus(row.status) || (i === 0 && row.status === 'failed'))) {
    let start = 1, end = 0, cursor = 0;
    try {
      const bounds = JSON.parse(job.range_json);
      if (Number.isSafeInteger(bounds.start) && Number.isSafeInteger(bounds.end)) ({ start, end } = bounds);
      const saved = JSON.parse(job.cursor_json);
      cursor = Number.isSafeInteger(saved.ordinal) ? saved.ordinal : start - 1 + (Number.isSafeInteger(saved.completed) ? saved.completed : 0);
    } catch { /* Keep the active summary even if a legacy cursor is unreadable. */ }
    const selected = ordinals.filter(n => n >= start && n <= end);
    add(job, 'reading_analysis', range(start, selected.length), selected.filter(n => n > cursor));
  }
}

function bookDetails(db: DatabaseSync, book: PageBook, index: AdminChapterAudio[], analyzed: ReadonlySet<number>,
  audio: AudioJobRow[], ai: AiJobRow[], reading: ReadingJobRow[]) {
  const titles = new Map(index.map(row => [row.chapter_ordinal, row.title]));
  const impacts = new Map<number, Impact[]>();
  const projection: Projection = {
    active: [],
    range: (start, count) => start > 0 && count > 0
      ? `${titles.get(start) ?? adminChapterTitle('', start)} · 共 ${count} 章` : '已有录音',
    cover(ordinal, task, state) {
      const tasks = impacts.get(ordinal) ?? [];
      tasks.push({ id: task.id, status: task.status, reason: task.reason, state });
      impacts.set(ordinal, tasks);
    },
  };
  const { active, cover, range } = projection;
  const audioById = new Map(audio.filter(job => AUDIO_ACTIVE.has(job.status) && job.error !== 'cast_superseded')
    .map(job => [job.id, job]));
  const failures = index.flatMap(row => {
    if (row.status !== 'failed' || !row.failed_jobs) return [];
    const jobs = JSON.parse(row.failed_jobs) as { id: string; error: string | null }[];
    return jobs.map(job => ({ ...job, ordinal: row.chapter_ordinal }));
  });
  const children = projectReprocess(db, book.id, audioById, failures.map(job => job.id), projection);
  const parents = new Map(active.map(task => [task.id, task]));
  const pending = rowsFor<{ job_id: string; ordinal: number }>(db, `SELECT job_id, ordinal FROM audio_job_chapters
    WHERE job_id IN (SELECT value FROM json_each(?)) AND completed = 0`, [...audioById.keys()]);
  const byJob = Map.groupBy(pending, row => row.job_id);
  for (const job of audioById.values()) {
    const parent = children.get(job.id);
    if (parent !== undefined) {
      const task = parent && parents.get(parent);
      if (task) for (const row of byJob.get(job.id) ?? []) cover(row.ordinal, task, 'audio_processing');
      continue;
    }
    const kind = audioKind(job);
    const task = { id: `audio:${job.id}`, kind, status: activeStatus(job.status)!, reason: jobReason(job.error) ?? null,
      range_label: kind === 'regeneration' ? '已有录音' : range(job.chapter_start, job.chapters_total || job.chapter_end - job.chapter_start + 1),
      retry_at: jobRetryAt(job.retry_at) };
    active.push(task);
    for (const row of byJob.get(job.id) ?? []) cover(row.ordinal, task, 'audio_processing');
  }
  for (const job of failures) {
    const parent = children.get(job.id);
    if (parent === null || (parent && parents.get(parent)?.status === 'awaiting_confirmation')) continue;
    cover(job.ordinal, { id: parent ?? `audio:${job.id}`, status: 'failed', reason: jobReason(job.error) ?? null }, 'failed');
  }
  projectAnalysis(db, book.id, titles, ai, reading, projection);
  return { active_tasks: active, chapters: index.map(row => gridCell(row, analyzed.has(row.chapter_ordinal), impacts.get(row.chapter_ordinal) ?? [])) };
}

/** Read-only per-book task board. Never recovers leases, prunes state or dispatches work. */
export function bookTaskBoard(
  sources: BookTaskSources,
  query: AdminBookTaskQuery = {},
  now = Date.now(),
): AdminBookTaskPage {
  const read = () => readBoard(sources, query, now);
  return sources.db.isTransaction ? read() : withReadTransaction(sources.db, read);
}

function readBoard(sources: BookTaskSources, query: AdminBookTaskQuery, now: number): AdminBookTaskPage {
  const { db } = sources;
  const limit = query.limit ?? DEFAULT_PAGE;
  const offset = query.offset ?? 0;
  const bookRows = db.prepare(`SELECT b.id, b.title, b.content_version, b.content_hash, b.enabled,
      (SELECT count(*) FROM chapters c WHERE c.book_id = b.id) AS chapter_count
    FROM books b WHERE (? IS NULL OR b.id = ?) ORDER BY b.created_at DESC, b.rowid DESC LIMIT ? OFFSET ?`)
    .all(query.book_id ?? null, query.book_id ?? null, limit + 1, offset) as unknown as PageBook[];
  const more = bookRows.length > limit;
  const page = more ? bookRows.slice(0, limit) : bookRows;
  const ids = page.map((book) => book.id);
  const books = new Map<string, AdminBookTask>();

  const selected = query.book_id !== undefined ? page[0] : undefined;
  const coveredChapters = `FROM ai_current_chapter_heads WHERE book_id IN (SELECT value FROM json_each(?))`;
  const analyzed = new Set(selected
    ? rowsFor<{ ordinal: number }>(db, `SELECT ordinal ${coveredChapters}`, [selected.id]).map(row => row.ordinal) : []);
  const coverage = new Map(selected ? [[selected.id, analyzed.size]]
    : rowsFor<{ book_id: string; completed: number }>(db, `SELECT book_id, count(*) AS completed
      ${coveredChapters} GROUP BY book_id`, ids).map(row => [row.book_id, row.completed]));

  const active = "('queued','running','waiting','waiting_quota','paused')";
  // Inventory can dispatch a distant chapter first. For older checkpoints without a
  // dispatch slot, use the first unfinished target. Supersession is local to that chapter.
  const aiJobs = Map.groupBy(rowsFor<AiJobRow>(db, `WITH relevant AS (
    SELECT j.rowid AS sequence, j.id, j.book_id, j.status, j.error, j.retry_at, j.updated_at,
      j.owner, j.lease_until, c.ordinal AS failed_ordinal
    FROM ai_analysis_jobs j JOIN books b ON b.id = j.book_id
      AND NOT EXISTS (SELECT 1 FROM tts_reprocess_chapters parent WHERE parent.ai_job_id=j.id)
    LEFT JOIN ai_analysis_chapters checkpoint ON j.status = 'failed' AND checkpoint.job_id = j.id AND checkpoint.ordinal = (
      SELECT p.ordinal FROM ai_analysis_chapters p
      LEFT JOIN ai_analysis_work w ON w.job_id = j.id AND w.book_id = j.book_id
        AND w.content_version = j.content_version AND w.content_hash = j.content_hash
        AND w.chapter_id = p.chapter_id AND w.chapter_hash = p.content_hash
      WHERE p.job_id = j.id AND p.candidate_json IS NULL AND p.wanted = 1
      ORDER BY w.dispatched DESC, w.dispatch_no DESC, p.ordinal LIMIT 1
    )
    LEFT JOIN chapters c ON c.book_id = j.book_id AND c.id = checkpoint.chapter_id
      AND c.ordinal = checkpoint.ordinal AND c.content_hash = checkpoint.content_hash
    WHERE j.book_id IN (SELECT value FROM json_each(?))
      AND j.content_version = b.content_version AND j.content_hash = b.content_hash
      AND (j.status IN ${active} OR (c.id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM ai_analysis_jobs newer JOIN ai_analysis_chapters p ON p.job_id = newer.id
        WHERE newer.rowid > j.rowid AND newer.book_id = j.book_id AND newer.content_version = j.content_version
          AND newer.content_hash = j.content_hash AND newer.status IN ${active}
          AND p.chapter_id = c.id AND p.content_hash = c.content_hash AND p.ordinal = c.ordinal
          AND p.wanted = 1 AND p.candidate_json IS NULL
      ) AND NOT EXISTS (
        SELECT 1 FROM ai_current_chapter_heads h JOIN ai_analysis_jobs source ON source.id = h.job_id
        JOIN ai_analysis_chapters result ON result.job_id = h.job_id AND result.chapter_id = h.chapter_id
        WHERE h.book_id = j.book_id AND h.chapter_id = c.id AND
          CASE WHEN checkpoint.after_dispatch IS NOT NULL AND result.dispatch_no IS NOT NULL
            THEN result.dispatch_no > checkpoint.after_dispatch ELSE source.rowid > j.rowid END
      )))
  ) SELECT * FROM relevant WHERE failed_ordinal IS NULL OR sequence IN (
    SELECT max(sequence) FROM relevant WHERE failed_ordinal IS NOT NULL GROUP BY book_id, failed_ordinal
  ) ORDER BY sequence DESC`, ids), row => row.book_id);
  const readingJobs = tableExists(db, 'tts_reading_jobs')
    ? Map.groupBy(rowsFor<ReadingJobRow>(db, `SELECT r.id, r.book_id, r.status, r.error, r.retry_at, r.updated_at,
        r.range_json, r.cursor_json, r.owner, r.lease_until
      FROM tts_reading_jobs r JOIN books b ON b.id = r.book_id
      WHERE r.book_id IN (SELECT value FROM json_each(?))
        AND r.content_version = b.content_version AND r.content_hash = b.content_hash
      ORDER BY r.rowid DESC`, ids), row => row.book_id)
    : new Map<string, ReadingJobRow[]>();

  const castRows = tableExists(db, 'book_cast_revisions')
    ? rowsFor<CastRow>(db, `SELECT book_id, state, id, content_hash, content_version, analysis_revision_id, updated_at
        FROM book_cast_revisions WHERE book_id IN (SELECT value FROM json_each(?))`, ids)
    : [];
  const publishedCast = new Map<string, CastRow>();
  const draftCast = new Map<string, CastRow>();
  for (const row of castRows) (row.state === 'published' ? publishedCast : draftCast).set(row.book_id, row);

  const audioJobs = tableExists(db, 'audio_jobs')
    ? Map.groupBy(rowsFor<AudioJobRow>(db, `SELECT j.id, j.book_id, j.status, j.error, j.retry_at, j.updated_at,
        j.chapter_start, j.chapter_end, j.automatic, j.regeneration_json, j.diff_id, j.owner, j.lease_until,
        (SELECT count(*) FROM audio_job_chapters c WHERE c.job_id = j.id) AS chapters_total,
        (SELECT count(*) FROM audio_job_chapters c WHERE c.job_id = j.id AND c.completed = 1) AS chapters_completed,
        (SELECT count(*) FROM audio_job_segments s WHERE s.job_id = j.id) AS segments_total,
        (SELECT count(*) FROM audio_job_segments s WHERE s.job_id = j.id AND s.completed = 1) AS segments_completed,
        (SELECT c.ordinal FROM audio_job_chapters c WHERE c.job_id = j.id AND c.completed = 0 ORDER BY c.ordinal LIMIT 1) AS current_chapter_ordinal
      FROM audio_jobs j JOIN books b ON b.id = j.book_id
      WHERE j.book_id IN (SELECT value FROM json_each(?))
        AND j.content_version = b.content_version AND j.content_hash = b.content_hash
        AND ((j.status IN ('queued','running','waiting','paused') AND j.error IS NOT 'cast_superseded')
          OR (j.status = 'failed' AND j.rowid = (
          SELECT max(recent.rowid) FROM audio_jobs recent WHERE recent.book_id = b.id
            AND recent.content_version = b.content_version AND recent.content_hash = b.content_hash
        )))
      ORDER BY j.rowid DESC`, ids), (row) => row.book_id)
    : new Map<string, AudioJobRow[]>();

  const published = selected && publishedCast.get(selected.id);
  const index = selected && readAdminChapterAudio(db, selected.id, selected.content_version,
    published?.content_version === selected.content_version && published.content_hash === selected.content_hash ? published.id : null);
  const inventoryRows = new Map<string, InventoryRow>();
  try {
    if (query.book_id === undefined) {
      for (const row of sources.inventory.list()) inventoryRows.set(row.book_id, row);
    } else if (selected) {
      const row = sources.inventory.book(selected.id, index);
      if (row) inventoryRows.set(selected.id, row);
    }
  } catch { /* Optional derived state; keep the rest of the board available. */ }

  const immediate = immediateTasks(db, ids, now);
  const playback = playbackTasks(db, ids, now);

  for (const book of page) {
    const bookId = book.id;
    const completed = coverage.get(bookId) ?? 0;
    const analysisId = completed > 0 ? sources.castAnalysisId(bookId) : null;
    const ai = aiJobs.get(bookId) ?? [];
    const readings = readingJobs.get(bookId) ?? [];
    const audio = audioJobs.get(bookId) ?? [];
    const analysis = bookAnalysis(book, completed, ai, now);
    const reading = readingTask(readings[0], now);
    const inventory = inventoryRows.get(bookId);
    const replenishment = replenishmentTask(inventory, audio, now);
    if (index) replenishment.focus_ordinal = inventory?.focus_ordinal ?? null;
    books.set(bookId, {
      book_id: bookId,
      book_title: book.title,
      content_version: Number(book.content_version),
      enabled: Number(book.enabled) === 1,
      analysis: { ...analysis, reading },
      cast: castTask(book, { published: publishedCast.get(bookId), draft: draftCast.get(bookId) }, analysisId),
      synthesis: synthesisTask(audio, now),
      replenishment,
      ...(index && bookDetails(db, book, index, analyzed, audio, ai, readings)),
      immediate: immediate.get(bookId) ?? emptyImmediate(),
      playback: playback.get(bookId) ?? emptyPlayback(),
    });
  }
  return {
    books: page.map((book) => books.get(book.id)!),
    next_offset: more ? offset + limit : null,
    checked_at: new Date(now).toISOString(),
  };
}

function readBookId(params: URLSearchParams): string | undefined {
  const raw = params.get('book_id');
  if (raw === null || raw === '') return undefined;
  if (raw.length > 200 || /[\u0000-\u001f\u007f]/u.test(raw)) throw new RangeError('invalid task book_id');
  return raw;
}

type RouteContext = {
  db: DatabaseSync;
  inventory: BookTaskSources['inventory'];
  aiJobs: Pick<AiJobs, 'getCastAnalysisId'>;
  user: User | null;
  url: URL;
  res: ServerResponse;
};

/** Called at GET /api/admin/tasks/books after the shared HTTP layer has authenticated the session. */
export function routeAdminBookTasks(ctx: RouteContext, json: (res: ServerResponse, status: number, value: unknown) => void): void {
  requireAdmin(ctx);
  let query: { book_id?: string; limit: number; offset: number };
  try {
    query = {
      book_id: readBookId(ctx.url.searchParams),
      limit: readAdminInt(ctx.url.searchParams, 'limit', DEFAULT_PAGE, 1, MAX_PAGE),
      offset: readAdminInt(ctx.url.searchParams, 'offset', 0, 0, Number.MAX_SAFE_INTEGER),
    };
  } catch {
    json(ctx.res, 400, { error: 'invalid task filters' });
    return;
  }
  const page = bookTaskBoard({
    db: ctx.db,
    inventory: ctx.inventory,
    castAnalysisId: (bookId) => ctx.aiJobs.getCastAnalysisId(bookId),
  }, query, Date.now());
  json(ctx.res, 200, page);
}
