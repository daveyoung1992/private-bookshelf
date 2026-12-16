import type { ServerResponse } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import type { AiJobs } from './analysis/ai-jobs.ts';
import type { EpubImports } from './epub-imports.ts';
import type { ReadingFileGc } from './reading-file-gc.ts';
import { AUDIO_RECLAIM, READING_RECLAIM } from './task-reclaim-audit.ts';
import type { AudioJobs } from './tts/audio-jobs.ts';
import type { TxtImports } from './txt-imports.ts';
import type { User } from './types.ts';

const categories = ['import', 'cleanup', 'ai', 'audio', 'reclaim'] as const;
const statuses = ['queued', 'running', 'awaiting_confirmation', 'paused', 'waiting', 'ready', 'failed',
  'partial', 'canceled', 'superseded'] as const;
type Category = typeof categories[number];
type Status = typeof statuses[number];
type Format = 'txt' | 'epub';
type Phase = 'previewing' | 'publishing' | 'invalid_preview' | 'awaiting_confirmation';
type Operation = Phase | 'imported' | 'revision' | 'restore' | 'analysis' | 'reading_analysis' | 'audio' | 'reading_reclaim' | 'audio_reclaim';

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

type Task = Omit<TaskRow, 'reclaim_detail'> & {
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
  aiJobs: Pick<AiJobs, 'get' | 'readingJobs'>;
  audioJobs: Pick<AudioJobs, 'get'>;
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

const taskRows = `WITH versions AS (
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
  SELECT 'draft:' || (d.value->>'$.id'), d.value->>'$.category', d.value->>'$.phase', d.value->>'$.format',
    CASE d.value->>'$.phase' WHEN 'invalid_preview' THEN 'failed' WHEN 'awaiting_confirmation' THEN 'awaiting_confirmation'
      ELSE 'running' END,
    d.value->>'$.book_id', b.title, d.value->>'$.content_version', d.value->>'$.updated_at', NULL, NULL
  FROM json_each(:drafts) d
  LEFT JOIN books b ON b.id = d.value->>'$.book_id'
  WHERE NOT EXISTS (SELECT 1 FROM txt_import_receipts WHERE id = d.value->>'$.id')
    AND NOT EXISTS (SELECT 1 FROM epub_import_receipts WHERE id = d.value->>'$.id')
  UNION ALL
  SELECT 'ai:' || j.id, 'ai', 'analysis', NULL, CASE j.status WHEN 'waiting_quota' THEN 'waiting' ELSE j.status END,
    j.book_id, b.title, j.content_version, j.updated_at, j.id, NULL
  FROM ai_analysis_jobs j JOIN books b ON b.id = j.book_id
  UNION ALL
  SELECT 'reading:' || j.id, 'ai', 'reading_analysis', NULL, CASE j.status WHEN 'waiting_quota' THEN 'waiting' ELSE j.status END,
    j.book_id, b.title, j.content_version, j.updated_at, j.id, NULL
  FROM tts_reading_jobs j JOIN books b ON b.id = j.book_id
  UNION ALL
  SELECT 'audio:' || j.id, 'audio', 'audio', NULL, CASE WHEN j.error = 'cast_superseded' THEN 'superseded' ELSE j.status END,
    j.book_id, b.title, j.content_version, j.updated_at, j.id, NULL
  FROM audio_jobs j JOIN books b ON b.id = j.book_id
  UNION ALL
  SELECT 'audit:' || id, 'reclaim', CASE action WHEN '${READING_RECLAIM}' THEN 'reading_reclaim' ELSE 'audio_reclaim' END,
    NULL, CASE WHEN action = '${READING_RECLAIM}' AND detail GLOB '* failed=[1-9]*'
        AND detail NOT GLOB 'removed=0 referenced=0 *' THEN 'partial'
      WHEN outcome = 'failure' THEN 'failed' WHEN detail GLOB '* remaining=[1-9]* chapters=*' THEN 'partial'
      ELSE 'ready' END,
    NULL, NULL, NULL, at, NULL, detail
  FROM audit_log WHERE action IN ('${READING_RECLAIM}', '${AUDIO_RECLAIM}')
)
SELECT * FROM tasks WHERE (:category IS NULL OR category = :category) AND (:status IS NULL OR status = :status)
ORDER BY updated_at DESC, id DESC LIMIT :limit OFFSET :offset`;

// The underlying job DTOs carry additional fields. Publish only counters, revision IDs and known reason codes here.
const safeReasons = new Set([
  'book_not_found', 'book_changed', 'book_not_authorized', 'model_not_authorized', 'model_unavailable',
  'configuration_changed', 'config_changed', 'account_disabled', 'model_disabled', 'external_transfer_denied',
  'book_ai_disabled', 'not_configured', 'quota_exceeded', 'insufficient_quota', 'rate_limited', 'timeout',
  'provider_unavailable', 'provider_error', 'invalid_response', 'invalid_output', 'invalid_credentials', 'auth',
  'unsupported_model', 'network_error', 'invalid_request', 'unauthorized', 'quota', 'rate_limit', 'unavailable',
  'chapter_too_large', 'capacity', 'no_candidate', 'storage_full', 'storage_disabled', 'storage_incomplete',
  'voice_storage_disabled', 'content_changed', 'analysis_changed', 'cast_changed', 'cast_superseded',
  'cast_not_published', 'analysis_not_published', 'chapter_analysis_pending', 'chapter_cast_pending', 'chapter_not_found',
  'layout_mismatch', 'unsplittable', 'plan_changed', 'diff_stale', 'dispatch_limit', 'invalid_input', 'inventory_obsolete',
  'pronunciation_unsupported', 'speech_too_long', 'voice_pin_mismatch', 'voice_replacement_limit', 'voice_replacement_in_progress', 'voice_replacement_expired',
  'voice_unavailable', 'voice_not_found', 'attempt_interrupted', 'admin_required', 'render_failed',
]);

export function jobReason(error: string | null) {
  return error ? (safeReasons.has(error) ? error : 'task_error') : undefined;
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

function publicTask(sources: Sources, { reclaim_detail, ...row }: TaskRow): Task {
  if (row.operation === 'reading_analysis' && row.job_id) {
    const job = sources.aiJobs.readingJobs.get(row.job_id);
    return job ? { ...row, progress: { completed: job.completed, total: job.total }, retry_at: job.retry_at, reason: jobReason(job.error) } : row;
  }
  if (row.category === 'ai' && row.job_id) {
    const job = sources.aiJobs.get(row.job_id);
    if (job) return { ...row, progress: { completed: job.completedChapters, total: job.totalChapters },
      retry_at: job.retryAt, reason: jobReason(job.error) };
  }
  if (row.category === 'audio' && row.job_id) {
    const job = sources.audioJobs.get(row.job_id);
    if (job) return { ...row, progress: { completed: job.progress.chapters_completed, total: job.progress.chapters_total },
      analysis_revision_id: job.analysis_revision_id, cast_revision_id: job.cast_revision_id,
      retry_at: job.retry_at, reason: jobReason(job.error) };
  }
  if (row.category === 'reclaim') return { ...row, reclaim: reclaimResult(row.operation, reclaim_detail) };
  return row;
}

function readFilter<T extends string>(params: URLSearchParams, key: string, allowed: readonly T[]): T | null {
  const value = params.get(key);
  if (value === null || value === '') return null;
  if (!allowed.includes(value as T)) throw new RangeError(`invalid task ${key}`);
  return value as T;
}

function readInt(params: URLSearchParams, key: string, fallback: number, min: number, max: number): number {
  const raw = params.get(key);
  if (raw === null) return fallback;
  const value = Number(raw);
  if (!/^\d+$/u.test(raw) || !Number.isSafeInteger(value) || value < min || value > max) throw new RangeError(`invalid task ${key}`);
  return value;
}

/** Called at GET /api/admin/tasks after the shared HTTP layer has authenticated the current session. */
export function routeAdminTasks(ctx: RouteContext, json: (res: ServerResponse, status: number, value: unknown) => void): void {
  if (!ctx.user || ctx.user.role !== 'admin') {
    json(ctx.res, ctx.user ? 403 : 401, { error: ctx.user ? 'admin only' : 'authentication required' });
    return;
  }
  let query;
  try {
    query = {
      category: readFilter(ctx.url.searchParams, 'category', categories),
      status: readFilter(ctx.url.searchParams, 'status', statuses),
      limit: readInt(ctx.url.searchParams, 'limit', 30, 1, 100),
      offset: readInt(ctx.url.searchParams, 'offset', 0, 0, Number.MAX_SAFE_INTEGER),
    };
  } catch {
    json(ctx.res, 400, { error: 'invalid task filters' });
    return;
  }
  const drafts = [...ctx.imports.taskSnapshots(ctx.user.id), ...ctx.epubImports.taskSnapshots(ctx.user.id)];
  const rows = ctx.db.prepare(taskRows).all({ ...query, drafts: JSON.stringify(drafts), limit: query.limit + 1 }) as TaskRow[];
  json(ctx.res, 200, {
    tasks: rows.slice(0, query.limit).map((row) => publicTask(ctx, row)),
    next_offset: rows.length > query.limit ? query.offset + query.limit : null,
    reading_file_queue: !query.category || query.category === 'reclaim' ? ctx.readingFileGc.queueStatus() : null,
  });
}
