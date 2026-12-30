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
  private readonly analysis: AiJobs;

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
      INSERT OR IGNORE INTO default_book_cast_pending (book_id,content_version,requested_by)
      SELECT j.book_id,j.content_version,j.requested_by FROM ai_analysis_jobs j JOIN books b ON b.id=j.book_id
      WHERE j.content_version=b.content_version AND j.content_hash=b.content_hash
        AND j.automatic=1 AND j.targeted=0 AND j.status IN ('queued','running','waiting_quota')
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
    const progress = this.db.prepare('SELECT * FROM automatic_cast_progress WHERE book_id=?').get(bookId);
    if (!progress) return;
    this.db.exec('SAVEPOINT extend_cast');
    try {
      if (!this.settings.managed || this.paused(bookId) || !this.permittedChapters(bookId, { chapterId, jobId }).has(chapterId)) return;
      const admin = findUserById(this.db, String(progress.requested_by));
      const current = this.db.prepare("SELECT id FROM book_cast_revisions WHERE book_id=? AND state='published'").get(bookId);
      if (!admin || admin.disabled || admin.pending || admin.role !== 'admin' || current?.id !== progress.publication_id ||
          this.analysis.getCastAnalysis(bookId)?.roleSource?.jobId !== progress.job_id) {
        this.db.prepare('DELETE FROM automatic_cast_progress WHERE book_id=?').run(bookId);
      } else {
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

  private paused(bookId: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM audio_job_inventory_intents WHERE book_id=? AND paused=1').get(bookId);
  }

  /** A consumer must have accepted this exact head. Recheck the inventory window and
   * authenticated, unexpired starts even when resuming a previously committed import. */
  private permittedChapters(bookId: string, event?: { chapterId: string; jobId: string }): Set<string> {
    const sources = this.db.prepare(`SELECT j.id,j.book_id,j.automatic,c.ordinal,c.chapter_id
      FROM ai_current_chapter_heads h JOIN ai_analysis_chapters c ON c.chapter_id=h.chapter_id
        AND c.content_hash=h.chapter_hash AND c.ordinal=h.ordinal AND coalesce(c.reused_from_job_id,c.job_id)=h.job_id
      JOIN ai_analysis_jobs j ON j.id=c.job_id AND j.book_id=h.book_id
        AND j.content_hash=h.content_hash AND j.content_version=h.content_version
      WHERE h.book_id=? AND j.automatic=1 AND j.targeted=0 AND c.wanted=1 AND c.candidate_json IS NOT NULL
        AND j.status IN ('queued','running','waiting_quota','ready')
        AND (j.requires_admin=0 OR EXISTS (
          SELECT 1 FROM users u WHERE u.id=j.requested_by AND u.role='admin' AND u.disabled=0 AND u.pending=0))
        ${event ? 'AND h.chapter_id=? AND j.id=?' : ''}`)
      .all(bookId, ...(event ? [event.chapterId, event.jobId] : [])) as Array<{
        id: string; book_id: string; automatic: number; ordinal: number; chapter_id: string;
      }>;
    return new Set(sources.filter(source => this.analysis.inventory.needs(source, source.ordinal))
      .map(source => source.chapter_id));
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
      if (!admin || admin.disabled || admin.pending || admin.role !== 'admin') return;
      // Recover a confirmation committed immediately before the existing analysis enqueue step.
      const analysisStarted = this.db.prepare(`SELECT 1 FROM ai_analysis_jobs j JOIN books b ON b.id=j.book_id
        AND b.content_hash=j.content_hash AND b.content_version=j.content_version WHERE j.book_id=? AND j.automatic=1
        UNION ALL SELECT 1 FROM ai_analysis_deferred d JOIN books b ON b.id=d.book_id
        AND b.content_hash=d.content_hash AND b.content_version=d.content_version WHERE d.book_id=? LIMIT 1`)
        .get(bookId, bookId);
      if (this.paused(bookId)) return;
      if (!analysisStarted) {
        // Old scans also created pending rows for manual jobs. Only a real import
        // receipt can recover an interrupted enqueue after its job disappeared.
        const receipt = this.db.prepare(`SELECT 1 FROM txt_import_receipts WHERE book_id=? AND owner_id=?
          UNION ALL SELECT 1 FROM epub_import_receipts WHERE book_id=? AND owner_id=? LIMIT 1`)
          .get(bookId, admin.id, bookId, admin.id);
        if (receipt) return admin.id;
        return;
      }
      if (!this.settings.managed) return;
      // A pending import commissions the first chapter only. Other ready chapters cannot stand in for it.
      const first = this.db.prepare('SELECT id,ordinal FROM chapters WHERE book_id=? ORDER BY ordinal LIMIT 1').get(bookId);
      if (!first || this.db.prepare(`SELECT 1 FROM shared_audio_reclaims
        WHERE book_id=? AND content_version=? AND chapter_ordinal=?`).get(bookId, pending.content_version, first.ordinal!)) return;
      const authorized = this.permittedChapters(bookId);
      if (!authorized.has(String(first.id))) return;
      const cast = this.cast.getAdmin(bookId);
      if (!cast.analyzed_chapters.includes(Number(first.ordinal))) return;
      // Matching normally considers the whole cast. Do not bind a role solely because it
      // was discovered by an unrelated analysis while publication was waiting for chapter one.
      if (authorized.size < cast.analyzed_chapters.length) {
        const speakers = new Set(this.analysis.getCastAnalysis(bookId)?.read().dialogue
          .filter(line => authorized.has(line.chapterId)).map(line => line.characterId));
        cast.characters = cast.characters.filter(character => speakers.has(character.id)
          || character.evidence.some(item => authorized.has(item.chapterId)));
      }
      const { suggested: draft } = this.cast.suggest(bookId, cast);
      if (!draft) return;
      const publication = this.cast.saveDraft(bookId, draft, { publish: true }).published!;
      this.cast.captureAutomatic(cast, publication.id, publication.assignments);
      if (cast.role_source && !cast.role_source.baseRevisionId) {
        this.db.prepare(`INSERT OR REPLACE INTO automatic_cast_progress
          (book_id,publication_id,job_id,requested_by) VALUES(?,?,?,?)`).run(
          bookId, publication.id, cast.role_source.jobId, admin.id);
      }
      this.jobs.ensureAutomatic(admin, bookId);
      recordAudit(this.db, { actor_id: admin.id, actor_username: admin.username,
        action: 'tts.cast.auto_publish', target: bookId, outcome: 'success' });
      remove();
    });
  }
}
