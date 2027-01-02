import type { DatabaseSync } from 'node:sqlite';
import { AiJobError, leaseDuration } from './ai-job-runtime.ts';
import { activeChapter } from './chapter-heads.ts';
import type { BookVersion } from './reading-hints.ts';

export type AnalysisRange = { start: number; end: number };
export type AnalysisTarget = {
  analysis_base: string; ranges: AnalysisRange[]; mode: 'missing' | 'rebuild'; request_id: string;
};
export type ChapterTarget = { chapter_id: string; ordinal: number; content_hash: string; after_dispatch: number | null };
type Job = BookVersion & { id: string; targeted: number; automatic: number; requested_by: string };
export type Execution = { chapter: ChapterTarget; owner: string; generation: number; sequence: number };

export function normalizeTarget(input: AnalysisTarget): AnalysisTarget {
  if (!input || typeof input.analysis_base !== 'string' || !input.analysis_base.trim() || input.analysis_base.length > 160 ||
      typeof input.request_id !== 'string' || !input.request_id.trim() || input.request_id.length > 160 ||
      !['missing', 'rebuild'].includes(input.mode) || !Array.isArray(input.ranges) || !input.ranges.length ||
      Object.keys(input).some(key => !['analysis_base', 'request_id', 'mode', 'ranges'].includes(key))) {
    throw new AiJobError('invalid_target', 400);
  }
  const ranges: AnalysisRange[] = [];
  for (const range of input.ranges) {
    if (!range || !Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.end) || range.start < 1 ||
        range.end < range.start || Object.keys(range).some(key => key !== 'start' && key !== 'end')) {
      throw new AiJobError('invalid_range', 400);
    }
  }
  for (const { start, end } of [...input.ranges].sort((a, b) => a.start - b.start)) {
    const previous = ranges.at(-1);
    if (previous && start <= previous.end + 1) previous.end = Math.max(previous.end, end);
    else ranges.push({ start, end });
  }
  return { ...input, ranges };
}

export function initChapterExecution(db: DatabaseSync) {
  const ensureColumns = (table: string, columns: Record<string, string>) => {
    const existing = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name));
    for (const [name, definition] of Object.entries(columns)) {
      if (!existing.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
    }
    return existing;
  };
  const jobs = ensureColumns('ai_analysis_jobs', {
    scope_mode: "TEXT NOT NULL DEFAULT 'missing'", targeted: 'INTEGER NOT NULL DEFAULT 0', request_id: 'TEXT', ranges_json: 'TEXT',
    requires_admin: 'INTEGER NOT NULL DEFAULT 1',
  });
  if (!jobs.has('scope_mode')) db.exec("UPDATE ai_analysis_jobs SET scope_mode='legacy'");
  const chapters = ensureColumns('ai_analysis_chapters', {
    reused_from_job_id: 'TEXT', after_dispatch: 'INTEGER', dispatch_no: 'INTEGER',
    wanted: 'INTEGER NOT NULL DEFAULT 1', import_target: 'INTEGER NOT NULL DEFAULT 0',
  });
  // One durable slot per chapter identity. A lease generation fences writers. The dispatch
  // counter advances independently, only once per execution, even across segment retries.
  db.exec(`CREATE TABLE IF NOT EXISTS ai_analysis_turns (
      book_id TEXT PRIMARY KEY REFERENCES books(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS ai_analysis_work (
      book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE, content_version INTEGER NOT NULL,
      content_hash TEXT NOT NULL, chapter_id TEXT NOT NULL, chapter_hash TEXT NOT NULL,
      job_id TEXT NOT NULL REFERENCES ai_analysis_jobs(id) ON DELETE CASCADE,
      generation INTEGER NOT NULL DEFAULT 0, owner TEXT, lease_until INTEGER,
      dispatch_no INTEGER NOT NULL DEFAULT 0, dispatched INTEGER NOT NULL DEFAULT 0,
      in_flight INTEGER NOT NULL DEFAULT 0, baseline TEXT, publication TEXT,
      PRIMARY KEY(book_id, content_version, content_hash, chapter_id, chapter_hash)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS ai_analysis_work_owner ON ai_analysis_work(owner) WHERE owner IS NOT NULL;
    CREATE INDEX IF NOT EXISTS ai_analysis_work_lease ON ai_analysis_work(lease_until) WHERE owner IS NOT NULL;
    CREATE INDEX IF NOT EXISTS ai_analysis_work_job ON ai_analysis_work(job_id,chapter_id);
    CREATE INDEX IF NOT EXISTS ai_analysis_chapters_reused ON ai_analysis_chapters(job_id) WHERE reused_from_job_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS ai_analysis_targets ON ai_analysis_chapters(chapter_id, content_hash, job_id)
      WHERE candidate_json IS NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS ai_analysis_request ON ai_analysis_jobs(requested_by, book_id, request_id)
      WHERE request_id IS NOT NULL;
    DROP INDEX IF EXISTS ai_analysis_jobs_active_book_idx;`);
  ensureColumns('ai_analysis_work', { retry_at: 'TEXT', retry_count: 'INTEGER', retry_history: 'TEXT',
    retry_account: 'TEXT', retry_model: 'TEXT' });
  return !chapters.has('import_target');
}

export function assertAdmin(db: DatabaseSync, userId: string) {
  if (!db.prepare("SELECT 1 FROM users WHERE id=? AND disabled=0 AND pending=0 AND role='admin'").get(userId)) {
    throw new AiJobError('book_not_authorized', 403);
  }
}

export function addTargets(db: DatabaseSync, book: BookVersion, id: string, target?: AnalysisTarget) {
  const insert = db.prepare(`INSERT INTO ai_analysis_chapters(job_id,chapter_id,ordinal,content_hash,after_dispatch)
    SELECT ?, c.id,c.ordinal,c.content_hash, CASE WHEN ? THEN coalesce(w.dispatch_no,0) END
    FROM chapters c LEFT JOIN ai_analysis_work w ON w.book_id=c.book_id AND w.content_version=? AND w.content_hash=?
      AND w.chapter_id=c.id AND w.chapter_hash=c.content_hash
    WHERE c.book_id=? AND c.ordinal BETWEEN ? AND ? ORDER BY c.ordinal`);
  for (const { start, end } of target?.ranges ?? [{ start: 1, end: Number.MAX_SAFE_INTEGER }]) {
    const { changes } = insert.run(id, Number(target?.mode === 'rebuild'), book.content_version, book.content_hash,
      book.book_id, start, end);
    if (target && changes !== end - start + 1) throw new AiJobError('invalid_range', 400);
    if (!changes) throw new AiJobError('no_chapters');
  }
  db.prepare(`UPDATE ai_analysis_jobs SET chapter_count=(SELECT count(*) FROM ai_analysis_chapters WHERE job_id=?) WHERE id=?`)
    .run(id, id);
}

// Keep candidate_json non-NULL for old progress queries. Never hydrate, copy or publish
// a producer's JSON when attaching an existing head to one or more new targets.
const reuse = `UPDATE ai_analysis_chapters AS target SET candidate_json='null',
    reused_from_job_id=h.job_id,dispatch_no=source.dispatch_no
  FROM ai_current_chapter_heads h JOIN ai_analysis_chapters source ON source.job_id=h.job_id AND source.chapter_id=h.chapter_id
  WHERE h.book_id=? AND target.job_id=? AND target.wanted=1 AND target.candidate_json IS NULL
    AND target.chapter_id=h.chapter_id AND target.ordinal=h.ordinal AND target.content_hash=h.chapter_hash
    AND (target.after_dispatch IS NULL OR target.after_dispatch<source.dispatch_no)`;

export function reuseChapter(db: DatabaseSync, bookId: string, jobId: string, chapter: ChapterTarget) {
  return Boolean(db.prepare(`${reuse} AND target.chapter_id=?`).run(bookId, jobId, chapter.chapter_id).changes);
}

export function reuseTargets(db: DatabaseSync, bookId: string, id: string) {
  db.prepare(reuse).run(bookId, id);
  return finishIfSatisfied(db, id);
}

export function finishIfSatisfied(db: DatabaseSync, id: string) {
  const now = new Date().toISOString();
  return Boolean(db.prepare(`UPDATE ai_analysis_jobs SET status='ready',error=NULL,finished_at=?,updated_at=?,
    retry_count=0,retry_history='[]',retry_at=NULL,retry_account_id=NULL,retry_model_id=NULL
    WHERE id=? AND status IN ('queued','running','waiting_quota') AND NOT EXISTS (
      SELECT 1 FROM ai_analysis_chapters WHERE job_id=? AND candidate_json IS NULL AND wanted=1)`)
    .run(now, now, id, id).changes);
}

export function clearCheckpoints(db: DatabaseSync, id: string, chapterId: string) {
  db.prepare('DELETE FROM ai_analysis_chunks WHERE job_id=? AND chapter_id=?').run(id, chapterId);
  db.prepare("DELETE FROM tts_reading_checkpoints WHERE task_kind='analysis' AND task_id=? AND chapter_id=?").run(id, chapterId);
}

const identity = 'book_id=? AND content_version=? AND content_hash=? AND chapter_id=? AND chapter_hash=?';
export function claimChapter(db: DatabaseSync, job: Job, chapter: ChapterTarget, owner: string, time: number, model?: {accountId:string;modelId:string}): Execution | undefined {
  const key = [job.book_id, job.content_version, job.content_hash, chapter.chapter_id, chapter.content_hash];
  const work = db.prepare(`SELECT * FROM ai_analysis_work WHERE ${identity}`).get(...key);
  if (work?.owner) return;
  const previous = work ? String(work.job_id) : job.id;
  const dispatch = Number(work?.dispatch_no ?? 0);
  const continuing = Boolean(work?.dispatched && (chapter.after_dispatch === null || chapter.after_dispatch < dispatch));
  if (continuing && work?.retry_at && Date.parse(String(work.retry_at))>time && work.retry_account===model?.accountId &&
      (!work.retry_model || work.retry_model===model?.modelId)) return;
  if (work && previous !== job.id && work.dispatched) {
    // A second target must not bypass the original segment's cooldown or retry budget.
    if (db.prepare(`SELECT 1 FROM ai_analysis_jobs j JOIN ai_analysis_chapters c ON c.job_id=j.id
      WHERE j.id=? AND c.chapter_id=? AND c.wanted AND c.candidate_json IS NULL
        AND j.status IN ('queued','running','waiting_quota')`).get(previous, chapter.chapter_id)) return;
    if (continuing) {
      if (work.retry_count != null) db.prepare(`UPDATE ai_analysis_jobs SET retry_count=?,retry_history=? WHERE id=?`)
        .run(work.retry_count,work.retry_history!,job.id);
      clearCheckpoints(db, job.id, chapter.chapter_id);
      db.prepare('UPDATE ai_analysis_chunks SET job_id=? WHERE job_id=? AND chapter_id=?').run(job.id, previous, chapter.chapter_id);
      db.prepare(`UPDATE tts_reading_checkpoints SET task_id=? WHERE task_kind='analysis' AND task_id=? AND chapter_id=?`)
        .run(job.id, previous, chapter.chapter_id);
    } else clearCheckpoints(db, previous, chapter.chapter_id);
  }
  const generation = Number(work?.generation ?? 0) + 1;
  const base = continuing ? work!.baseline : activeChapter(db, job.book_id, chapter.chapter_id)?.job_id ?? null;
  const publication = continuing ? work!.publication : db.prepare(`SELECT revision_id FROM ai_analysis_publications
    WHERE book_id=? AND content_version=? AND content_hash=?`).get(job.book_id, job.content_version, job.content_hash)?.revision_id ?? null;
  db.prepare(`INSERT INTO ai_analysis_work(book_id,content_version,content_hash,chapter_id,chapter_hash,job_id,
      generation,owner,lease_until,dispatched,baseline,publication) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(book_id,content_version,content_hash,chapter_id,chapter_hash) DO UPDATE SET
      job_id=excluded.job_id,generation=excluded.generation,owner=excluded.owner,
      lease_until=excluded.lease_until,dispatched=excluded.dispatched,baseline=excluded.baseline,publication=excluded.publication`)
    .run(...key, job.id, generation, owner, time + leaseDuration, Number(continuing), base, publication);
  db.prepare(`UPDATE ai_analysis_work SET retry_at=NULL,retry_count=NULL,retry_history=NULL,retry_account=NULL,retry_model=NULL
    WHERE owner=?`).run(owner);
  return { chapter, owner, generation, sequence: continuing ? dispatch : dispatch + 1 };
}

export function dispatchChapter(db: DatabaseSync, work: Execution, inFlight: boolean) {
  if (!db.prepare(`UPDATE ai_analysis_work SET dispatch_no=?,dispatched=1,in_flight=?
    WHERE owner=? AND generation=? AND lease_until>?`).run(work.sequence, Number(inFlight), work.owner, work.generation, Date.now()).changes) {
    throw new AiJobError('book_changed');
  }
}

// Preserve completed checkpoints, but never infer an unacknowledged dispatch was unsent.
export function recoverExecutions(db: DatabaseSync, time: number) {
  const now = new Date(time).toISOString();
  const expired = db.prepare(`SELECT w.*,c.ordinal FROM ai_analysis_work w JOIN ai_analysis_chapters c
    ON c.job_id=w.job_id AND c.chapter_id=w.chapter_id LEFT JOIN ai_analysis_jobs j ON j.id=w.job_id
    WHERE w.owner IS NOT NULL AND (w.lease_until<=? OR j.lease_until<=? OR j.owner IS NOT w.owner)`)
    .all(time, time) as Array<BookVersion & { chapter_id: string; chapter_hash: string; ordinal: number;
      dispatch_no: number; generation: number; in_flight: number; owner: string }>;
  for (const row of expired) {
    if (row.in_flight) {
      db.prepare(`UPDATE ai_analysis_jobs SET status='failed',error='request_unknown',finished_at=?,updated_at=?
        WHERE owner=? AND status='paused'`).run(now,now,row.owner);
      const work = { owner: row.owner, generation: row.generation, sequence: row.dispatch_no,
        chapter: { chapter_id: row.chapter_id, content_hash: row.chapter_hash, ordinal: row.ordinal, after_dispatch: null } };
      for (const demand of chapterDemand(db, row, work)) {
        db.prepare(`UPDATE ai_analysis_jobs SET status='failed',error='request_unknown',finished_at=?,updated_at=? WHERE id=?`)
          .run(now, now, demand.id);
      }
    }
    db.prepare('UPDATE ai_analysis_work SET owner=NULL,lease_until=NULL,in_flight=0 WHERE owner=?').run(row.owner);
    db.prepare(`UPDATE ai_analysis_jobs SET lease_until=? WHERE owner=?`).run(time, row.owner);
  }
  db.prepare(`UPDATE ai_analysis_jobs SET status=CASE WHEN status='running' THEN 'queued' ELSE status END,
    owner=NULL,lease_until=NULL,updated_at=? WHERE lease_until<=?`).run(now, time);
}

export function chapterDemand(db: DatabaseSync, job: BookVersion, work: Execution) {
  const { chapter, sequence } = work;
  return db.prepare(`SELECT j.id,j.automatic,j.targeted,j.requested_by,j.book_id,j.content_version,j.content_hash
    FROM ai_analysis_chapters c JOIN ai_analysis_jobs j ON j.id=c.job_id
    WHERE c.chapter_id=? AND c.content_hash=? AND c.ordinal=? AND c.candidate_json IS NULL AND c.wanted=1
      AND (c.after_dispatch IS NULL OR c.after_dispatch<?) AND j.book_id=? AND j.content_version=? AND j.content_hash=?
      AND j.status IN ('queued','running','waiting_quota') AND (j.requires_admin=0 OR EXISTS (
        SELECT 1 FROM users u WHERE u.id=j.requested_by AND u.role='admin' AND u.disabled=0 AND u.pending=0)) ORDER BY j.rowid`)
    .all(chapter.chapter_id, chapter.content_hash, chapter.ordinal, sequence, job.book_id, job.content_version, job.content_hash) as Job[];
}
