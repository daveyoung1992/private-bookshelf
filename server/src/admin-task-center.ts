import type { DatabaseSync } from 'node:sqlite';
import type { Task } from './admin-tasks.ts';
import type { AudioJobs } from './tts/audio-jobs.ts';

// A confirmation is actionable only until the next request for this book, even if that request failed.
export const reprocessRows = `SELECT 'reprocess:' || r.id AS id, 'audio' AS category,
    'chapter_reprocess' AS operation, NULL AS format,
    CASE WHEN r.status = 'failed' AND r.error = 'confirmation_required' THEN
      CASE WHEN EXISTS (SELECT 1 FROM tts_reprocess_jobs newer
        WHERE newer.book_id = r.book_id AND newer.rowid > r.rowid)
        THEN 'superseded' ELSE 'awaiting_confirmation' END
      ELSE r.status END AS status,
    r.book_id, b.title AS book_title, b.content_version,
    coalesce((SELECT max(a.updated_at) FROM tts_reprocess_chapters c
      JOIN tts_plan_diffs d ON d.id = c.diff_id AND d.book_id = r.book_id JOIN audio_jobs a ON a.id = d.job_id
      WHERE c.job_id = r.id AND a.book_id = r.book_id), b.updated_at) AS updated_at,
    NULL AS job_id, NULL AS reclaim_detail, r.completed, r.end - r.start + 1 AS total, r.error
  FROM tts_reprocess_jobs r JOIN books b ON b.id = r.book_id`;

// Same live work and unlinked pending attempts as immediateTasks in admin-book-tasks.ts.
// A succeeded attempt awaiting commit no longer needs a pending provider lease.
function immediateActiveCount(db: DatabaseSync, now: number): number {
  const row = db.prepare(`WITH live AS (
      SELECT w.attempt_id, w.state FROM tts_plan_work w JOIN books b ON b.id = w.book_id
      WHERE w.work_key GLOB 'live:*' AND w.state IN ('reserved', 'dispatched', 'awaiting_commit')
    )
    SELECT (SELECT count(*) FROM live w JOIN managed_tts_attempts a ON a.id = w.attempt_id
        WHERE (w.state = 'awaiting_commit' AND a.status = 'succeeded')
           OR (w.state <> 'awaiting_commit' AND a.status = 'pending' AND a.lease_until > :now))
      + (SELECT count(*) FROM managed_tts_attempts a JOIN books b ON b.id = a.book_id
        WHERE a.status = 'pending' AND a.lease_until > :now
          AND (a.source IS NULL OR a.source = 'immediate')
          AND NOT EXISTS (SELECT 1 FROM live w WHERE w.attempt_id = a.id)) AS active`).get({ now })!;
  return Number(row.active);
}

function foldAudioChildren(db: DatabaseSync, tasks: Task[]) {
  const folded = new Map<string, string>();
  const parents = tasks.filter(task => task.operation === 'chapter_reprocess');
  if (!parents.length) return folded;
  const byId = new Map(tasks.map(task => [task.id, task]));

  // The durable cursor advances one chapter at a time. Prefer its child if multiple links are still live.
  const links = db.prepare(`SELECT 'reprocess:' || r.id AS parent, 'audio:' || d.job_id AS child
    FROM tts_reprocess_jobs r JOIN tts_reprocess_chapters c ON c.job_id = r.id
    JOIN tts_plan_diffs d ON d.id = c.diff_id AND d.book_id = r.book_id
    JOIN audio_jobs a ON a.id = d.job_id AND a.book_id = r.book_id
    WHERE r.id IN (SELECT value FROM json_each(?)) AND a.status IN ('queued','running','waiting','paused')
    ORDER BY (c.ordinal = r.start + r.completed) DESC, c.ordinal DESC`)
    .all(JSON.stringify(parents.map(task => task.id.slice('reprocess:'.length))));
  for (const link of links) {
    const parent = byId.get(String(link.parent));
    const child = byId.get(String(link.child));
    if (!parent || !child) continue;
    folded.set(child.id, parent.id);
    if (parent.status === 'awaiting_confirmation' || parent.job_id !== null) continue;
    parent.status = child.status;
    parent.job_id = child.job_id;
    parent.actions = child.actions?.filter(action => action === 'pause' || action === 'resume') ?? [];
    parent.reason = child.reason;
    parent.retry_at = child.retry_at;
  }
  return folded;
}

type Filters = {
  category: Task['category'] | null;
  status: Task['status'] | null;
  book_id: string | null;
  blocked_by: Set<string> | null;
};

/** Called inside the route's read transaction, before applying any task filters. */
export function activeTaskPage(db: DatabaseSync, audioJobs: Pick<AudioJobs, 'snapshot'>, tasks: Task[], filters: Filters) {
  const now = Date.now();
  const workers = audioJobs.snapshot(now);
  const folded = foldAudioChildren(db, tasks);
  const visible = new Set(tasks.filter(task => !folded.has(task.id)).map(task => task.id));
  const holders = new Map<string, string>();
  for (const row of db.prepare(`SELECT 'audio:' || id AS id, book_id FROM audio_jobs
      WHERE owner IS NOT NULL AND lease_until > ? ORDER BY id`).all(now)) {
    const id = folded.get(String(row.id)) ?? String(row.id);
    if (visible.has(id)) holders.set(String(row.book_id), id);
  }
  const full = workers.workers_used >= workers.workers_limit;
  const summary = { ...workers, running_count: 0, queued_count: 0, immediate_active_count: immediateActiveCount(db, now) };
  const matches = [];
  for (const task of tasks) {
    if (!visible.has(task.id)) continue;
    const queued = task.status === 'queued' || task.status === 'waiting';
    if (task.status === 'running') summary.running_count++;
    if (queued) summary.queued_count++;
    if ((filters.category && task.category !== filters.category) || (filters.status && task.status !== filters.status)
        || (filters.book_id !== null && task.book_id !== filters.book_id)
        || (filters.blocked_by && !filters.blocked_by.has(task.id))) continue;

    const blocked = new Set<string>();
    // Only the audio queue competes for these slots. Quota, storage and provider waits are independent.
    if (queued && task.category === 'audio' && task.job_id && (!task.reason || task.reason === 'capacity')) {
      for (const [book, id] of holders) {
        if (id !== task.id && (full || book === task.book_id)) blocked.add(id);
      }
    }
    const wait_reason = queued && task.reason !== 'task_error' ? task.reason : undefined;
    matches.push({ ...task, wait_reason, blocked_by_ids: [...blocked] });
  }
  return { tasks: matches, summary, next_offset: null, reading_file_queue: null };
}
