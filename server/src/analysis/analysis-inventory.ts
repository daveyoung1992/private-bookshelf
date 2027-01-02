import type { DatabaseSync } from 'node:sqlite';
import { competingJob } from './ai-job-runtime.ts';
import { finishIfSatisfied, reuseChapter, type ChapterTarget } from './chapter-execution.ts';
import { canRead } from '../acl.ts';
import { findUserById, getAdminBook, withImmediateTransaction } from '../db.ts';

export type AnalysisWindow = { active: boolean; current: number[]; audio: number[]; analysis: number[] };
type Task = { id: string; book_id: string; automatic: number };
const empty = (): AnalysisWindow => ({ active: false, current: [], audio: [], analysis: [] });

// Only a real import seeds the first four chapters. A missing playback window on a later
// scan may finish that seed, but cannot create a new one or expand a manual task.
export class AnalysisInventory {
  private readonly db: DatabaseSync;
  private readonly window?: (bookId: string) => AnalysisWindow | null;
  constructor(db: DatabaseSync, window?: (bookId: string) => AnalysisWindow | null, migrateTargets = false) {
    this.db = db;
    this.window = window;
    db.exec(`CREATE TABLE IF NOT EXISTS ai_analysis_starts (
      job_id TEXT NOT NULL REFERENCES ai_analysis_jobs(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, ordinal INTEGER NOT NULL, expires INTEGER NOT NULL,
      PRIMARY KEY(job_id,user_id));`);
    const migrate = !db.prepare("SELECT 1 FROM pragma_table_info('ai_analysis_jobs') WHERE name='automatic'").get();
    if (migrate) {
      db.exec(`ALTER TABLE ai_analysis_jobs ADD COLUMN automatic INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE ai_analysis_jobs ADD COLUMN demand_priority INTEGER NOT NULL DEFAULT 0;`);
    }
    if (!migrate && !migrateTargets) return;
    for (const table of ['txt_import_receipts', 'epub_import_receipts']) {
      if (!db.prepare('SELECT 1 FROM sqlite_schema WHERE name=?').get(table)) continue;
      if (migrate) {
        db.exec(`UPDATE ai_analysis_jobs AS j SET automatic=1 WHERE j.content_version=1 AND j.targeted=0
          AND j.status IN ('queued','running','waiting_quota','paused')
          AND EXISTS (SELECT 1 FROM ${table} r WHERE r.book_id=j.book_id AND r.owner_id=j.requested_by)
          AND NOT EXISTS (SELECT 1 FROM ai_analysis_jobs a WHERE a.book_id=j.book_id AND a.rowid<j.rowid)
          AND NOT EXISTS (SELECT 1 FROM audit_log WHERE action='admin.ai.job.start' AND target=j.id)`);
      }
      // Only an unfulfilled legacy import with a receipt may restore its original seed.
      db.exec(`UPDATE ai_analysis_chapters AS c SET import_target=1 WHERE c.job_id IN (
        SELECT j.id FROM ai_analysis_jobs j JOIN ${table} r ON r.book_id=j.book_id AND r.owner_id=j.requested_by
        WHERE j.scope_mode='legacy' AND j.automatic=1 AND j.content_version=1 AND j.status IN ('queued','waiting_quota')
          AND NOT EXISTS(SELECT 1 FROM ai_analysis_chapters a WHERE a.job_id=j.id AND a.candidate_json IS NOT NULL)
          AND NOT EXISTS(SELECT 1 FROM ai_analysis_chapters a WHERE a.job_id=j.id AND a.wanted=0)
      ) AND c.ordinal IN (SELECT ordinal FROM ai_analysis_chapters WHERE job_id=c.job_id ORDER BY ordinal LIMIT 4)`);
    }
  }

  job(bookId: string) {
    return this.db.prepare(`SELECT j.id,j.book_id,j.automatic,j.status FROM ai_analysis_jobs j JOIN books b ON b.id=j.book_id
      AND b.content_version=j.content_version AND b.content_hash=j.content_hash WHERE j.book_id=? AND j.automatic=1
      ORDER BY j.rowid DESC LIMIT 1`).get(bookId) as (Task & { status: string }) | undefined;
  }

  seed(id: string, bookId: string) {
    if (!this.window?.(bookId)) {
      this.db.prepare(`INSERT INTO ai_analysis_chapters(job_id,chapter_id,ordinal,content_hash,import_target)
        SELECT ?,id,ordinal,content_hash,1 FROM chapters WHERE book_id=? ORDER BY ordinal LIMIT 4`).run(id, bookId);
    }
    this.refresh(bookId);
  }

  targets(bookId: string): AnalysisWindow {
    const current = this.window?.(bookId);
    if (current) return current;
    const job = this.job(bookId);
    if (!job || ['paused', 'canceled', 'failed'].includes(job.status)) return empty();
    const first = this.db.prepare(`SELECT ordinal FROM ai_analysis_chapters WHERE job_id=? AND import_target=1 ORDER BY ordinal`)
      .all(job.id).map(row => Number(row.ordinal));
    return { ...empty(), audio: first.slice(0, 1), analysis: first };
  }

  view(bookId: string) {
    const ready = this.db.prepare('SELECT ordinal FROM ai_current_chapter_heads WHERE book_id=? ORDER BY ordinal')
      .all(bookId).map(row => Number(row.ordinal));
    return { ...this.targets(bookId), ready };
  }

  start(jobId: string, userId: string, ordinal: number) {
    this.db.prepare('INSERT OR REPLACE INTO ai_analysis_starts VALUES(?,?,?,?)').run(jobId, userId, ordinal, Date.now() + 300_000);
  }

  private wanted(job: Task) {
    const target = this.targets(job.book_id);
    const starts = this.db.prepare('SELECT user_id,ordinal FROM ai_analysis_starts WHERE job_id=? AND expires>? ORDER BY expires')
      .all(job.id, Date.now());
    const book = starts.length ? getAdminBook(this.db, job.book_id) : null;
    const explicit = starts.filter(row => {
      const user = findUserById(this.db, String(row.user_id));
      return user && !user.disabled && book && canRead(user, book);
    }).map(row => Number(row.ordinal));
    // A dormant audio reserve alone is never a reason to dispatch AI work.
    const wanted = new Map<number, number>();
    for (const ordinal of [...explicit, ...target.current]) wanted.set(ordinal, 2);
    for (const ordinal of target.audio) if (!wanted.has(ordinal) && target.analysis.includes(ordinal)) wanted.set(ordinal, 1);
    for (const ordinal of target.analysis) if (!wanted.has(ordinal)) wanted.set(ordinal, 0);
    return wanted;
  }

  needs(job: Task, ordinal: number) {
    return !job.automatic || this.wanted(job).has(ordinal);
  }

  next(job: Task): (ChapterTarget & { priority: number }) | undefined {
    if (!job.automatic) return this.db.prepare(`SELECT chapter_id,ordinal,content_hash,after_dispatch,0 AS priority
      FROM ai_analysis_chapters WHERE job_id=? AND candidate_json IS NULL ORDER BY ordinal LIMIT 1`)
      .get(job.id) as (ChapterTarget & { priority: number }) | undefined;
    const pending = this.db.prepare(`SELECT chapter_id,ordinal,content_hash,after_dispatch FROM ai_analysis_chapters
      WHERE job_id=? AND ordinal=? AND candidate_json IS NULL AND wanted=1`);
    for (const [ordinal, priority] of this.wanted(job)) {
      const row = pending.get(job.id, ordinal) as ChapterTarget | undefined;
      if (row) return { ...row, priority };
    }
  }

  refresh(bookId: string): boolean {
    if (!this.db.isTransaction) return withImmediateTransaction(this.db, () => this.refresh(bookId));
    const job = this.job(bookId);
    if (!job || !['ready', 'queued', 'running', 'waiting_quota'].includes(job.status)) return false;
    if (job.status === 'ready' && this.db.prepare(`SELECT 1 FROM ai_analysis_jobs j WHERE j.id=? AND ${competingJob('tts_reading_jobs', 'j')}`).get(job.id)) return false;
    const wanted = this.wanted(job);
    // Once the inventory owns the window, loss of its position must not re-seed the book.
    if (this.window?.(bookId)) this.db.prepare('UPDATE ai_analysis_chapters SET import_target=0 WHERE job_id=? AND import_target=1').run(job.id);
    this.db.prepare(`UPDATE ai_analysis_chapters SET wanted=0 WHERE job_id=? AND candidate_json IS NULL AND wanted=1
      AND ordinal NOT IN (SELECT value FROM json_each(?))`).run(job.id, JSON.stringify([...wanted.keys()]));
    const add = this.db.prepare(`INSERT INTO ai_analysis_chapters(job_id,chapter_id,ordinal,content_hash)
      SELECT ?,id,ordinal,content_hash FROM chapters WHERE book_id=? AND ordinal=?
      ON CONFLICT(job_id,chapter_id) DO UPDATE SET wanted=1 WHERE wanted=0`);
    const pending = this.db.prepare(`SELECT chapter_id,ordinal,content_hash,after_dispatch FROM ai_analysis_chapters
      WHERE job_id=? AND ordinal=? AND candidate_json IS NULL`);
    let priority: number | undefined;
    for (const [ordinal, rank] of wanted) {
      add.run(job.id, bookId, ordinal);
      const chapter = pending.get(job.id, ordinal) as ChapterTarget | undefined;
      if (chapter && !reuseChapter(this.db, bookId, job.id, chapter)) priority ??= rank;
    }
    this.db.prepare(`UPDATE ai_analysis_jobs SET chapter_count=(SELECT count(*) FROM ai_analysis_chapters WHERE job_id=? AND wanted=1),
      demand_priority=? WHERE id=?`).run(job.id, priority ?? 0, job.id);
    if (priority === undefined) {
      if (job.status !== 'running') finishIfSatisfied(this.db, job.id);
      return false;
    }
    this.db.prepare("UPDATE ai_analysis_jobs SET status='queued',finished_at=NULL WHERE id=? AND status='ready'").run(job.id);
    return true;
  }
}
