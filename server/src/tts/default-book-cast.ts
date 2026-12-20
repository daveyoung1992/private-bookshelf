import type { DatabaseSync } from 'node:sqlite';
import type { AiJobs } from '../analysis/ai-jobs.ts';
import { recordAudit } from '../audit.ts';
import { findUserById, withImmediateTransaction } from '../db.ts';
import type { AudioJobs } from './audio-jobs.ts';
import type { BookCast } from './book-cast.ts';
import type { ManagedTtsSettings } from './managed-settings.ts';

export class DefaultBookCast {
  private readonly db: DatabaseSync;
  private readonly cast: BookCast;
  private readonly settings: ManagedTtsSettings;
  private readonly jobs: AudioJobs;
  private readonly analysis: Pick<AiJobs, 'enqueueAutomatic' | 'getCastAnalysisId' | 'getCastAnalysis'>;

  constructor(db: DatabaseSync, cast: BookCast, settings: ManagedTtsSettings, jobs: AudioJobs, analysis: AiJobs) {
    this.db = db;
    this.cast = cast;
    this.settings = settings;
    this.jobs = jobs;
    this.analysis = analysis;
  }

  static migrateInProgress(db: DatabaseSync): void {
    withImmediateTransaction(db, () => {
      if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='default_book_cast_pending'").get()) return;
      db.exec(`CREATE TABLE default_book_cast_pending (
        book_id TEXT PRIMARY KEY REFERENCES books(id) ON DELETE CASCADE,
        content_version INTEGER NOT NULL, requested_by TEXT NOT NULL
      );
      INSERT INTO default_book_cast_pending (book_id,content_version,requested_by)
      SELECT j.book_id,j.content_version,j.requested_by FROM ai_analysis_jobs j JOIN books b ON b.id=j.book_id
      WHERE j.content_version=b.content_version AND j.content_hash=b.content_hash
        AND j.status IN ('queued','running','waiting_quota')
        AND NOT EXISTS (SELECT 1 FROM book_cast_revisions r WHERE r.book_id=b.id)`);
    });
  }

  /** Called within the transaction that creates the imported book and its receipt. */
  trackImport(bookId: string, adminId: string): void {
    this.db.prepare('INSERT INTO default_book_cast_pending VALUES (?,1,?)').run(bookId, adminId);
  }

  reconcile(bookId?: string): void {
    try {
      const pending = bookId === undefined
        ? this.db.prepare('SELECT book_id FROM default_book_cast_pending').all()
        : this.db.prepare('SELECT book_id FROM default_book_cast_pending WHERE book_id=?').all(bookId);
      for (const row of pending) {
        const id = String(row.book_id);
        try {
          const missingAnalysisOwner = this.publish(id);
          if (missingAnalysisOwner) this.analysis.enqueueAutomatic(id, missingAnalysisOwner);
        } catch { console.warn('[private-bookshelf] default book cast could not be published'); }
      }
    } catch { console.warn('[private-bookshelf] default book cast reconciliation could not complete'); }
  }

  /** Never revise a chapter retroactively. An unassigned speaker remains eligible for admin suggestions. */
  extend(bookId: string, jobId: string, chapterId: string): void {
    if (!this.db.isTransaction) throw new Error('cast extension must precede chapter visibility');
    const progress = this.db.prepare('SELECT * FROM automatic_cast_progress WHERE book_id=? AND job_id=?').get(bookId, jobId);
    if (!progress) return;
    this.db.exec('SAVEPOINT extend_cast');
    try {
      const admin = findUserById(this.db, String(progress.requested_by));
      const current = this.db.prepare("SELECT id FROM book_cast_revisions WHERE book_id=? AND state='published'").get(bookId);
      if (!admin || admin.disabled || admin.role !== 'admin' || current?.id !== progress.publication_id ||
          this.analysis.getCastAnalysis(bookId)?.roleSource?.jobId !== jobId) {
        this.db.prepare('DELETE FROM automatic_cast_progress WHERE book_id=?').run(bookId);
      } else if (this.settings.managed) {
        const counts = this.cast.extendAutomatic(bookId, String(progress.publication_id), chapterId);
        if (counts) recordAudit(this.db, { actor_id: admin.id, actor_username: admin.username,
          action: 'tts.cast.auto_extend', target: bookId, outcome: 'success',
          detail: 'added=' + counts.added + ',pending=' + counts.pending });
      }
    } catch {
      this.db.exec('ROLLBACK TO extend_cast');
      console.warn('[private-bookshelf] automatic cast extension skipped, review the pending roles');
    } finally {
      this.db.exec('RELEASE extend_cast');
    }
  }

  private publish(bookId: string): string | undefined {
    return withImmediateTransaction(this.db, () => {
      const pending = this.db.prepare(`SELECT p.content_version,p.requested_by,b.language,b.content_version AS current_version,
        EXISTS (SELECT 1 FROM book_cast_revisions r WHERE r.book_id=b.id) AS has_cast
        FROM default_book_cast_pending p JOIN books b ON b.id=p.book_id WHERE p.book_id=?`).get(bookId);
      if (!pending) return;
      const remove = () => this.db.prepare('DELETE FROM default_book_cast_pending WHERE book_id=?').run(bookId);
      if (pending.has_cast || pending.content_version !== pending.current_version) {
        remove();
        return;
      }
      const admin = findUserById(this.db, String(pending.requested_by));
      if (!admin || admin.disabled || admin.role !== 'admin') return;
      // Recover a confirmation committed immediately before the existing analysis enqueue step.
      const analysisStarted = this.db.prepare(`SELECT 1 FROM ai_analysis_jobs WHERE book_id=? AND content_version=?
        UNION ALL SELECT 1 FROM ai_analysis_deferred WHERE book_id=? AND content_version=? LIMIT 1`)
        .get(bookId, pending.content_version, bookId, pending.content_version);
      if (!analysisStarted) return admin.id;
      if (!this.settings.managed) return;
      const cast = this.cast.getAdmin(bookId);
      if (cast.analyzed_chapters.length === 0) return;
      const { suggested: draft } = this.cast.suggest(bookId, cast);
      if (!draft) return;
      const publication = this.cast.saveDraft(bookId, draft, { publish: true }).published!;
      this.cast.captureAutomatic(cast, publication.id, publication.assignments);
      if (publication.analysis_revision_id.startsWith('progressive:')) {
        this.db.prepare(`INSERT OR REPLACE INTO automatic_cast_progress
          (book_id,publication_id,job_id,requested_by) VALUES(?,?,?,?)`).run(
          bookId, publication.id, publication.analysis_revision_id.slice('progressive:'.length), admin.id);
      }
      this.jobs.ensureAutomatic(admin, bookId);
      recordAudit(this.db, { actor_id: admin.id, actor_username: admin.username,
        action: 'tts.cast.auto_publish', target: bookId, outcome: 'success' });
      remove();
    });
  }
}
