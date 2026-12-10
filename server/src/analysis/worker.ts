import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { getAdminBook, getBook, listChapters, withImmediateTransaction } from "../db.ts";
import {
  analysisJobById, cachedJob, latestJob,
  type AnalysisJob, type AnalysisOutput, type Analyzer,
} from "./analyzer.ts";

/**
 * Server-side analysis worker (P3).
 *
 * `ensure` is idempotent on `(book_id, content_hash, analyzer_version)`: a
 * ready cached job is returned untouched, a queued/running job is reused, and
 * otherwise a new job runs to completion. Results are stored per book and
 * shared across users, but every HTTP read still passes `canRead(user, book)`.
 *
 * The worker is deliberately synchronous from the caller's perspective: the
 * rule analyzer is deterministic and fast, so `ensure` returns the final
 * status and clients do not need to poll. `run()` keeps the full state machine
 * (queued -> running -> ready/failed) in the database so an async/LLM worker
 * can replace it later without changing the client contract.
 */
export class AnalysisWorker {
  private readonly db: DatabaseSync;
  private readonly analyzer: Analyzer;

  constructor(db: DatabaseSync, analyzer: Analyzer) {
    this.db = db;
    this.analyzer = analyzer;
  }

  get version(): string {
    return this.analyzer.version;
  }

  async ensure(bookId: string, userId: string): Promise<AnalysisJob> {
    const cached = cachedJob(this.db, bookId, this.version);
    if (cached) return cached;

    const pending = latestJob(this.db, bookId, this.version);
    if (pending && (pending.status === "queued" || pending.status === "running")) return pending;

    const book = getBook(this.db, bookId);
    if (!book) throw new Error("book not found");

    const id = `job-${randomUUID().slice(0, 10)}`;
    this.db.prepare(`INSERT INTO analysis_jobs
      (id, book_id, content_hash, analyzer_version, status, requested_by, created_at)
      VALUES (?, ?, ?, ?, 'queued', ?, ?)`)
      .run(id, bookId, book.contentHash, this.version, userId, new Date().toISOString());

    await this.run(id);
    return analysisJobById(this.db, id) ?? { id, bookId, contentHash: book.contentHash,
      analyzerVersion: this.version, status: 'failed', error: 'book content changed or missing' };
  }

  /** Explicit retry entry for a failed job. */
  async retry(bookId: string, userId: string): Promise<AnalysisJob> {
    this.db.prepare(`DELETE FROM analysis_jobs WHERE book_id = ? AND status = 'failed'
      AND analyzer_version = ? AND content_hash = (SELECT content_hash FROM books WHERE id = ?)`)
      .run(bookId, this.version, bookId);
    return this.ensure(bookId, userId);
  }

  async run(jobId: string): Promise<void> {
    const row = this.db.prepare("SELECT * FROM analysis_jobs WHERE id = ?").get(jobId) as
      | Record<string, unknown> | undefined;
    if (!row || row.status === "ready") return;

    const bookId = String(row.book_id);
    const contentHash = String(row.content_hash);
    const book = getBook(this.db, bookId);
    if (!book || book.contentHash !== contentHash) {
      this.finish(jobId, "failed", "book content changed or missing");
      return;
    }

    this.db.prepare("UPDATE analysis_jobs SET status = 'running', error = NULL WHERE id = ?")
      .run(jobId);
    try {
      const chapters = listChapters(this.db, bookId)
        .map((chapter) => ({ id: chapter.id, text: chapter.text }));
      const output: AnalysisOutput = await this.analyzer.analyze({
        bookId,
        contentHash,
        chapters,
      });
      withImmediateTransaction(this.db, () => {
        if (getAdminBook(this.db, bookId)?.contentHash !== contentHash) {
          this.finish(jobId, 'failed', 'book content changed or missing');
          return;
        }
        this.persist(bookId, output);
        this.finish(jobId, 'ready', null);
      });
    } catch (error) {
      // Keep the reason sanitized and bounded; never leak provider internals.
      const reason = error instanceof Error ? error.message.slice(0, 200) : "analysis failed";
      this.finish(jobId, "failed", reason);
    }
  }

  private persist(bookId: string, output: AnalysisOutput): void {
    this.db.prepare("DELETE FROM analysis_segments WHERE book_id = ?").run(bookId);
    this.db.prepare("DELETE FROM analysis_characters WHERE book_id = ?").run(bookId);

    const insertCharacter = this.db.prepare(`INSERT INTO analysis_characters
      (book_id, character_id, display_name, aliases, gender_hint, description)
      VALUES (?, ?, ?, ?, ?, ?)`);
    for (const character of output.characters) {
      insertCharacter.run(
        bookId, character.characterId, character.displayName,
        JSON.stringify(character.aliases), character.genderHint, character.description,
      );
    }

    const insertSegment = this.db.prepare(`INSERT INTO analysis_segments
      (book_id, chapter_id, ordinal, start_offset, end_offset, character_id, text_hash, is_dialogue)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const segment of output.segments) {
      insertSegment.run(
        bookId, segment.chapterId, segment.ordinal, segment.startOffset,
        segment.endOffset, segment.characterId, segment.textHash,
        segment.isDialogue ? 1 : 0,
      );
    }
  }

  private finish(jobId: string, status: string, error: string | null): void {
    this.db.prepare("UPDATE analysis_jobs SET status = ?, error = ?, finished_at = ? WHERE id = ?")
      .run(status, error, new Date().toISOString(), jobId);
  }
}
