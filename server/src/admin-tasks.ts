import type { ServerResponse } from 'node:http';
import { readAdminInt } from './admin-query.ts';
import { activeTaskPage, reprocessRows } from './admin-task-center.ts';
import { withReadTransaction } from './db.ts';
import { requireAdmin } from './routes/access.ts';
import type { DatabaseSync } from 'node:sqlite';
import type { AiJobs } from './analysis/ai-jobs.ts';
import type { EpubImports } from './epub-imports.ts';
import type { ReadingFileGc } from './reading-file-gc.ts';
import { AUDIO_RECLAIM, READING_RECLAIM } from './task-reclaim-audit.ts';
import type { AudioJobAction, AudioJobs } from './tts/audio-jobs.ts';
import type { TxtImports } from './txt-imports.ts';
import type { User } from './types.ts';

const categories = ['import', 'cleanup', 'ai', 'audio', 'reclaim'] as const;
const statuses = ['queued', 'running', 'awaiting_confirmation', 'paused', 'waiting', 'ready', 'failed',
  'partial', 'canceled', 'superseded'] as const;
type Category = typeof categories[number];
type Status = typeof statuses[number];
type Format = 'txt' | 'epub';
type Phase = 'previewing' | 'publishing' | 'invalid_preview' | 'awaiting_confirmation';
type Operation = Phase | 'imported' | 'revision' | 'restore' | 'analysis' | 'reading_analysis' | 'audio' | 'chapter_reprocess' | 'reading_reclaim' | 'audio_reclaim';

export type ImportTaskSnapshot = {
  id: string;
  format: Format;
  category: 'import' | 'cleanup';
  phase: Phase;
  updated_at: string;
  book_id: string | null;
  content_version: number | null;
};

type TaskRow = {
  id: string;
  category: Category;
  operation: Operation;
  format: Format | null;
  status: Status;
  book_id: string | null;
  book_title: string | null;
  content_version: number | null;
  updated_at: string;
  job_id: string | null;
  reclaim_detail: string | null;
};

type ReclaimResult = { removed: number; referenced: number; retrying: number }
  | { bytes: number; remaining_bytes: number; chapters: number };

export type Task = Omit<TaskRow, 'reclaim_detail'> & {
  actions?: readonly AudioJobAction[];
  progress?: { completed: number; total: number };
  analysis_revision_id?: string;
  cast_revision_id?: string;
  retry_at?: string | null;
  reason?: string;
  reclaim?: ReclaimResult;
};

type Sources = {
  db: DatabaseSync;
  imports: Pick<TxtImports, 'taskSnapshots'>;
  epubImports: Pick<EpubImports, 'taskSnapshots'>;
  aiJobs: Pick<AiJobs, 'readingJobs'>;
  audioJobs: Pick<AudioJobs, 'get' | 'snapshot'>;
  readingFileGc: Pick<ReadingFileGc, 'queueStatus'>;
};

type RouteContext = Sources & { user: User | null; url: URL; res: ServerResponse };

// Receipt/version rows outlive the audit window. The audit trail also covers books already removed from SQLite.
// Each table name in this helper is derived from the two fixed importer schemas below.
function importVersions(format: Format, rules: string) {
  const receipts = `${format}_import_receipts`;
  return `SELECT '${format}' AS format, s.book_id, s.version, s.created_at AS at, s.restored_from, r.title
    FROM ${rules} s LEFT JOIN ${receipts} r ON r.book_id = s.book_id AND r.version = s.version
    UNION ALL
    SELECT '${format}', r.book_id, r.version,
      COALESCE(h.created_at, b.created_at), NULL, r.title
    FROM ${receipts} r JOIN books b ON b.id = r.book_id
    LEFT JOIN txt_book_versions h ON h.book_id = r.book_id AND h.version = r.version
    WHERE NOT EXISTS (SELECT 1 FROM ${rules} s WHERE s.book_id = r.book_id AND s.version = r.version)`;
}

const historicalRows = `WITH versions AS (
  ${importVersions('txt', 'txt_import_rule_sets')}
  UNION ALL
  ${importVersions('epub', 'epub_rule_sets')}
), historical_audit AS (
  SELECT id, at, target AS book_id, action,
    CASE WHEN action GLOB 'admin.epub.*' THEN 'epub' ELSE 'txt' END AS format,
    CASE WHEN action GLOB '*.confirm' THEN 1
      WHEN detail GLOB 'version=[0-9]* chapters=*' THEN CAST(substr(detail, 9) AS INTEGER) END AS version
  FROM audit_log WHERE outcome = 'success' AND target IS NOT NULL AND action IN (
    'admin.import.confirm', 'admin.epub.confirm', 'admin.import.publish_revision', 'admin.epub.publish_revision',
    'admin.import.restore_version', 'admin.epub.restore_version')
), tasks AS (
  SELECT 'version:' || format || ':' || v.book_id || ':' || version AS id,
    CASE WHEN version = 1 THEN 'import' ELSE 'cleanup' END AS category,
    CASE WHEN version = 1 THEN 'imported' WHEN restored_from IS NOT NULL THEN 'restore' ELSE 'revision' END AS operation,
    format, 'ready' AS status, v.book_id, coalesce(v.title, b.title) AS book_title,
    version AS content_version, at AS updated_at, NULL AS job_id, NULL AS reclaim_detail
  FROM versions v JOIN books b ON b.id = v.book_id
  UNION ALL
  SELECT 'audit:' || a.id, CASE WHEN a.action GLOB '*.confirm' THEN 'import' ELSE 'cleanup' END,
    CASE WHEN a.action GLOB '*.confirm' THEN 'imported' WHEN a.action GLOB '*.restore_version' THEN 'restore' ELSE 'revision' END,
    a.format, 'ready', b.id, b.title, a.version, a.at, NULL, NULL
  FROM historical_audit a LEFT JOIN books b ON b.id = a.book_id
  WHERE NOT EXISTS (SELECT 1 FROM versions v WHERE v.book_id = a.book_id AND v.format = a.format AND v.version = a.version)
  UNION ALL
  SELECT 'audit:' || id, 'reclaim', CASE action WHEN '${READING_RECLAIM}' THEN 'reading_reclaim' ELSE 'audio_reclaim' END,
    NULL, CASE WHEN action = '${READING_RECLAIM}' THEN 'ready'
      WHEN outcome = 'failure' THEN 'failed' WHEN detail GLOB '* remaining=[1-9]* chapters=*' THEN 'partial'
      ELSE 'ready' END,
    NULL, NULL, NULL, at, NULL, detail
  FROM audit_log WHERE action IN ('${READING_RECLAIM}', '${AUDIO_RECLAIM}')
) SELECT * FROM tasks`;

const draftRows = `SELECT 'draft:' || (d.value->>'$.id') AS id, d.value->>'$.category' AS category,
    d.value->>'$.phase' AS operation, d.value->>'$.format' AS format,
    CASE d.value->>'$.phase' WHEN 'invalid_preview' THEN 'failed' WHEN 'awaiting_confirmation' THEN 'awaiting_confirmation'
      ELSE 'running' END AS status,
    d.value->>'$.book_id' AS book_id, b.title AS book_title, d.value->>'$.content_version' AS content_version,
    d.value->>'$.updated_at' AS updated_at, NULL AS job_id, NULL AS reclaim_detail
  FROM json_each(:drafts) d
  LEFT JOIN books b ON b.id = d.value->>'$.book_id'
  WHERE NOT EXISTS (SELECT 1 FROM txt_import_receipts WHERE id = d.value->>'$.id')
    AND NOT EXISTS (SELECT 1 FROM epub_import_receipts WHERE id = d.value->>'$.id')`;

function jobRows(active: boolean) {
  const analysisFilter = active ? "WHERE j.status IN ('queued','running','waiting','waiting_quota','paused')" : '';
  const audioFilter = active ? "WHERE j.status IN ('queued','running','waiting','paused') AND j.error IS NOT 'cast_superseded'" : '';
  return `SELECT 'ai:' || j.id, 'ai', 'analysis', NULL, CASE j.status WHEN 'waiting_quota' THEN 'waiting' ELSE j.status END,
    j.book_id, b.title, j.content_version, j.updated_at, j.id, NULL
  FROM ai_analysis_jobs j JOIN books b ON b.id = j.book_id
  WHERE (NOT EXISTS (SELECT 1 FROM tts_reprocess_chapters parent WHERE parent.ai_job_id=j.id)
    OR EXISTS (SELECT 1 FROM ai_chapter_reviews review WHERE review.job_id=j.id))
    ${active ? "AND j.status IN ('queued','running','waiting','waiting_quota','paused')" : ''}
  UNION ALL
  SELECT 'reading:' || j.id, 'ai', 'reading_analysis', NULL, CASE j.status WHEN 'waiting_quota' THEN 'waiting' ELSE j.status END,
    j.book_id, b.title, j.content_version, j.updated_at, j.id, NULL
  FROM tts_reading_jobs j JOIN books b ON b.id = j.book_id ${analysisFilter}
  UNION ALL
  SELECT 'audio:' || j.id, 'audio', 'audio', NULL, CASE WHEN j.error = 'cast_superseded' THEN 'superseded' ELSE j.status END,
    j.book_id, b.title, j.content_version, j.updated_at, j.id, NULL
  FROM audio_jobs j JOIN books b ON b.id = j.book_id ${audioFilter}`;
}

const activeRows = `SELECT *, NULL AS completed, NULL AS total, NULL AS error FROM (${draftRows} UNION ALL ${jobRows(true)})
  UNION ALL SELECT * FROM (${reprocessRows}) WHERE status IN ('running','waiting','awaiting_confirmation')
  ORDER BY updated_at DESC, id DESC`;

const taskRows = `SELECT * FROM (
    SELECT *, NULL AS completed, NULL AS total, NULL AS error FROM (${historicalRows} UNION ALL ${draftRows} UNION ALL ${jobRows(false)})
    UNION ALL ${reprocessRows} WHERE :history = 1
  ) WHERE (:history = 0 OR status IN ('ready','failed','partial','canceled','superseded'))
    AND (:category IS NULL OR category = :category) AND (:status IS NULL OR status = :status)
    AND (:book_id IS NULL OR book_id = :book_id)
  ORDER BY updated_at DESC, id DESC LIMIT :limit OFFSET :offset`;

// The underlying job DTOs carry additional fields. Publish only counters, revision IDs and known reason codes here.
const safeReasons = new Set([
  'revision_conflict', 'request_unknown', 'review_discarded', 'book_not_found', 'book_changed', 'book_not_authorized', 'model_not_authorized', 'model_unavailable',
  'configuration_changed', 'config_changed', 'account_disabled', 'model_disabled', 'external_transfer_denied',
  'book_ai_disabled', 'not_configured', 'quota_exceeded', 'insufficient_quota', 'rate_limited', 'timeout',
  'provider_unavailable', 'provider_error', 'invalid_response', 'invalid_output', 'invalid_credentials', 'auth',
  'unsupported_model', 'network_error', 'invalid_request', 'unauthorized', 'quota', 'rate_limit', 'unavailable',
  'chapter_too_large', 'regeneration_overlap', 'capacity', 'no_candidate', 'storage_full', 'storage_disabled', 'storage_incomplete',
  'content_changed', 'analysis_changed', 'cast_changed', 'cast_superseded',
  'cast_not_published', 'analysis_not_published', 'chapter_analysis_pending', 'chapter_cast_pending', 'chapter_not_found',
  'layout_mismatch', 'unsplittable', 'plan_changed', 'diff_stale', 'dispatch_limit', 'invalid_input', 'inventory_obsolete',
  'pronunciation_unsupported', 'speech_too_long', 'voice_pin_mismatch', 'voice_replacement_limit', 'voice_replacement_in_progress', 'voice_replacement_expired',
  'voice_unavailable', 'voice_not_found', 'attempt_interrupted', 'admin_required', 'render_failed',
]);

export function jobReason(error: string | null) {
  return error ? (safeReasons.has(error) ? error : 'task_error') : undefined;
}

export function jobRetryAt(value: string | number | null | undefined): string | null {
  if (value == null) return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function reclaimResult(operation: Operation, detail: string | null): ReclaimResult | undefined {
  if (!detail) return undefined;
  if (operation === 'reading_reclaim') {
    const match = /^removed=(\d+) referenced=(\d+) failed=(\d+)$/u.exec(detail);
    if (match) return { removed: Number(match[1]), referenced: Number(match[2]), retrying: Number(match[3]) };
  }
  if (operation === 'audio_reclaim') {
    const match = /^bytes=(\d+) remaining=(\d+) chapters=(\d+)$/u.exec(detail);
    if (match) return { bytes: Number(match[1]), remaining_bytes: Number(match[2]), chapters: Number(match[3]) };
  }
  return undefined;
}

type ProjectedRow = TaskRow & { completed: number | null; total: number | null; error: string | null };

function publicTask(sources: Sources, { reclaim_detail, completed, total, error, ...row }: ProjectedRow, active = false): Task {
  if (row.operation === 'chapter_reprocess') {
    return { ...row, progress: { completed: completed!, total: total! }, actions: [],
      reason: error === 'confirmation_required' ? undefined : jobReason(error) };
  }
  if (row.operation === 'reading_analysis' && row.job_id) {
    const job = sources.aiJobs.readingJobs.get(row.job_id);
    return job ? { ...row, progress: { completed: job.completed, total: job.total },
      retry_at: jobRetryAt(job.retry_at), reason: jobReason(job.error) } : row;
  }
  if (row.category === 'audio' && row.job_id) {
    const job = sources.audioJobs.get(row.job_id);
    if (job) return { ...row, progress: { completed: job.progress.chapters_completed, total: job.progress.chapters_total },
      ...(active && { actions: job.actions }), analysis_revision_id: job.analysis_revision_id, cast_revision_id: job.cast_revision_id,
      retry_at: job.retry_at, reason: jobReason(job.error) };
  }
  if (row.category === 'reclaim') return { ...row, reclaim: reclaimResult(row.operation, reclaim_detail) };
  return row;
}

// History keeps its original targets and successes even after another task replaces a chapter head.
function publicTasks(sources: Sources, rows: ProjectedRow[], active = false): Task[] {
  const tasks = rows.map(row => publicTask(sources, row, active));
  const analysis = new Map(tasks.filter(task => task.operation === 'analysis').map(task => [task.job_id, task]));
  if (analysis.size) {
    const counters = sources.db.prepare(`SELECT j.id, j.error, j.retry_at, count(c.candidate_json) - CASE WHEN j.error='review_discarded' OR EXISTS (
          SELECT 1 FROM ai_chapter_reviews WHERE job_id=j.id) THEN 1 ELSE 0 END AS completed,
        CASE WHEN j.targeted OR j.automatic THEN count(c.chapter_id) ELSE j.chapter_count END AS total
      FROM ai_analysis_jobs j LEFT JOIN ai_analysis_chapters c ON c.job_id = j.id AND c.wanted = 1
      WHERE j.id IN (SELECT value FROM json_each(?)) GROUP BY j.id`)
      .all(JSON.stringify([...analysis.keys()]));
    for (const row of counters) {
      const task = analysis.get(String(row.id))!;
      task.progress = { completed: Number(row.completed), total: Number(row.total) };
      task.reason = jobReason(row.error as string | null);
      task.retry_at = jobRetryAt(row.retry_at as string | null);
    }
  }
  return tasks;
}

function readFilter<T extends string>(params: URLSearchParams, key: string, allowed: readonly T[]): T | null {
  const value = params.get(key);
  if (value === null || value === '') return null;
  if (!allowed.includes(value as T)) throw new RangeError(`invalid task ${key}`);
  return value as T;
}

function taskFilters(params: URLSearchParams) {
  for (const key of ['view', 'book_id', 'blocked_by']) {
    if (params.getAll(key).length > 1) throw new RangeError('duplicate task filter');
  }
  const view = params.get('view');
  if (view !== null && view !== 'active' && view !== 'history') throw new RangeError('invalid task view');
  const book_id = params.get('book_id');
  const validId = (id: string) => id.length <= 200 && !/[\u0000-\u001f\u007f]/u.test(id);
  if (book_id !== null && !validId(book_id)) throw new RangeError('invalid task book');
  const ids = params.get('blocked_by')?.split(',');
  if (ids && (view !== 'active' || ids.some(id => !validId(id) || !/^(audio|ai|reading|reprocess):.+$/u.test(id)))) {
    throw new RangeError('invalid task blocker');
  }
  const filters = { category: readFilter(params, 'category', categories), status: readFilter(params, 'status', statuses),
    book_id: book_id || null };
  if (view === 'active') return { active: true as const, filters: { ...filters, blocked_by: ids ? new Set(ids) : null } };
  return { active: false as const, filters: { ...filters, history: Number(view === 'history'),
    limit: readAdminInt(params, 'limit', 30, 1, 100), offset: readAdminInt(params, 'offset', 0, 0, Number.MAX_SAFE_INTEGER) } };
}

/** Called at GET /api/admin/tasks after the shared HTTP layer has authenticated the current session. */
export function routeAdminTasks(ctx: RouteContext, json: (res: ServerResponse, status: number, value: unknown) => void): void {
  const admin = requireAdmin(ctx);
  let query;
  try {
    query = taskFilters(ctx.url.searchParams);
  } catch {
    json(ctx.res, 400, { error: 'invalid task filters' });
    return;
  }
  const drafts = JSON.stringify(!query.active && query.filters.history ? [] :
    [...ctx.imports.taskSnapshots(admin.id), ...ctx.epubImports.taskSnapshots(admin.id)]);
  if (query.active) {
    const { filters } = query;
    const page = withReadTransaction(ctx.db, () => {
      const rows = ctx.db.prepare(activeRows).all({ drafts }) as ProjectedRow[];
      return activeTaskPage(ctx.db, ctx.audioJobs, publicTasks(ctx, rows, true), filters);
    });
    json(ctx.res, 200, page);
    return;
  }
  const { limit, offset, category } = query.filters;
  const page = withReadTransaction(ctx.db, () => {
    const rows = ctx.db.prepare(taskRows).all({ ...query.filters, drafts, limit: limit + 1 }) as ProjectedRow[];
    return { tasks: publicTasks(ctx, rows.slice(0, limit)), next_offset: rows.length > limit ? offset + limit : null };
  });
  json(ctx.res, 200, { ...page,
    reading_file_queue: !category || category === 'reclaim' ? ctx.readingFileGc.queueStatus() : null,
  });
}
