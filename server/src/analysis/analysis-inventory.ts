import type { DatabaseSync } from 'node:sqlite';
import { competingJob } from './ai-job-runtime.ts';
import { canRead } from '../acl.ts';
import { findUserById, getAdminBook } from '../db.ts';

export type AnalysisWindow = { active: boolean; current: number[]; audio: number[]; analysis: number[] };
type Task = { id: string; book_id: string; automatic: number };
const empty = (): AnalysisWindow => ({active: false, current: [], audio: [], analysis: []});

// The audio scheduler owns playback positions and heat. Only explicit starts need a
// short-lived record before playback can emit its first inventory event.
export class AnalysisInventory {
  private readonly db: DatabaseSync;
  private readonly window?: (bookId: string) => AnalysisWindow | null;
  constructor(db: DatabaseSync, window?: (bookId: string) => AnalysisWindow | null) {
    this.db = db;
    this.window = window;
    db.exec(`CREATE TABLE IF NOT EXISTS ai_analysis_starts (
      job_id TEXT NOT NULL REFERENCES ai_analysis_jobs(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, ordinal INTEGER NOT NULL, expires INTEGER NOT NULL,
      PRIMARY KEY(job_id,user_id));`);
    if (!db.prepare("SELECT 1 FROM pragma_table_info('ai_analysis_jobs') WHERE name='automatic'").get()) {
      db.exec(`ALTER TABLE ai_analysis_jobs ADD COLUMN automatic INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE ai_analysis_jobs ADD COLUMN demand_priority INTEGER NOT NULL DEFAULT 0;`);
      // Old manual starts have an audit record. Restrict migration to the original
      // import task with a matching receipt; leave unidentifiable tasks alone.
      for (const table of ['txt_import_receipts', 'epub_import_receipts']) {
        if (!db.prepare('SELECT 1 FROM sqlite_schema WHERE name=?').get(table)) continue;
        db.exec(`UPDATE ai_analysis_jobs AS j SET automatic=1 WHERE j.content_version=1
          AND j.status IN ('queued','running','waiting_quota','paused')
          AND EXISTS (SELECT 1 FROM ${table} r WHERE r.book_id=j.book_id AND r.owner_id=j.requested_by)
          AND NOT EXISTS (SELECT 1 FROM ai_analysis_jobs a WHERE a.book_id=j.book_id AND a.rowid<j.rowid)
          AND NOT EXISTS (SELECT 1 FROM audit_log WHERE action='admin.ai.job.start' AND target=j.id)`);
      }
    }
  }

  job(bookId: string) {
    return this.db.prepare(`SELECT j.id,j.book_id,j.automatic,j.status FROM ai_analysis_jobs j JOIN books b ON b.id=j.book_id
      AND b.content_version=j.content_version AND b.content_hash=j.content_hash WHERE j.book_id=? ORDER BY j.rowid DESC LIMIT 1`)
      .get(bookId) as (Task & {status:string}) | undefined;
  }

  targets(bookId: string): AnalysisWindow {
    const current = this.window?.(bookId);
    if (current) return current;
    const first = this.db.prepare('SELECT ordinal FROM chapters WHERE book_id=? ORDER BY ordinal LIMIT 4')
      .all(bookId).map(row => Number(row.ordinal));
    return { ...empty(), audio: first.slice(0,1), analysis: first };
  }

  view(bookId: string) {
    const target = this.targets(bookId);
    const job = this.job(bookId);
    const ready = job ? this.db.prepare(`SELECT ordinal FROM ai_analysis_chapters WHERE job_id=? AND candidate_json IS NOT NULL
      ORDER BY ordinal`).all(job.id).map(r=>Number(r.ordinal)) : [];
    return { ...target, ready };
  }

  start(jobId: string, userId: string, ordinal: number) {
    this.db.prepare(`INSERT OR REPLACE INTO ai_analysis_starts VALUES(?,?,?,?)`).run(jobId,userId,ordinal,Date.now()+300_000);
  }

  next(job: Task) {
    if (!job.automatic) return this.db.prepare(`SELECT chapter_id,ordinal,content_hash,0 AS priority FROM ai_analysis_chapters
      WHERE job_id=? AND candidate_json IS NULL ORDER BY ordinal LIMIT 1`).get(job.id);
    const target = this.targets(job.book_id);
    const starts = this.db.prepare('SELECT user_id,ordinal FROM ai_analysis_starts WHERE job_id=? AND expires>? ORDER BY expires')
      .all(job.id,Date.now());
    const book = starts.length ? getAdminBook(this.db,job.book_id) : null;
    const explicit = starts.filter(row => {
      const user = findUserById(this.db,String(row.user_id));
      return user && !user.disabled && book && canRead(user,book);
    }).map(row=>Number(row.ordinal));
    // A dormant audio reserve alone is never a reason to dispatch AI work.
    const wanted = [...new Set([...explicit,...target.current,...target.audio.filter(n => target.analysis.includes(n)),...target.analysis])];
    const pending = this.db.prepare(`SELECT chapter_id,ordinal,content_hash FROM ai_analysis_chapters
      WHERE job_id=? AND ordinal=? AND candidate_json IS NULL`);
    for (const ordinal of wanted) {
      const row = pending.get(job.id,ordinal);
      if (row) return { ...row, priority: explicit.includes(ordinal) || target.current.includes(ordinal) ? 2 : target.audio.includes(ordinal) ? 1 : 0 };
    }
  }

  refresh(bookId: string) {
    const job = this.job(bookId);
    if (!job?.automatic || !['ready','queued','running','waiting_quota'].includes(job.status)) return false;
    if (job.status === 'ready' && this.db.prepare(`SELECT 1 FROM ai_analysis_jobs j WHERE j.id=? AND ${competingJob('tts_reading_jobs','j')}`).get(job.id)) return false;
    const next = this.next(job);
    if (!next) return false;
    this.db.prepare(`UPDATE ai_analysis_jobs SET demand_priority=?,
      status=CASE WHEN status='ready' THEN 'queued' ELSE status END,finished_at=NULL
      WHERE id=? AND (status='ready' OR demand_priority<>?)`).run(next.priority,job.id,next.priority);
    return true;
  }
}
