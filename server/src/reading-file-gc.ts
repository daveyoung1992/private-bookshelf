import { unlinkSync } from 'node:fs';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { withImmediateTransaction } from './db.ts';
import { readingFilePath } from './reading-files.ts';
import { READING_RECLAIM, recordReclaim } from './task-reclaim-audit.ts';

const DEFAULT_COOLDOWN_MS = 60 * 60 * 1000;
const INTERVAL_MS = 60 * 1000;
const DEFAULT_BATCH_SIZE = 64;

// Queue before the filesystem write. A failed publication (including a crash) then
// needs no synchronous rollback and shares the deletion grace period and reference check.
export function queuePendingReadingFile(db: DatabaseSync, hash: string): void {
  db.prepare(`INSERT INTO reading_file_gc_queue(hash, collect_after) VALUES (?, ?)
    ON CONFLICT(hash) DO UPDATE SET collect_after = MAX(collect_after, excluded.collect_after)`)
    .run(hash, Date.now() + DEFAULT_COOLDOWN_MS);
}

export function retainPublishedFile(db: DatabaseSync, hash: string): void {
  if (!db.isTransaction) throw new Error('file retention requires publication transaction');
  db.prepare('DELETE FROM reading_file_gc_queue WHERE hash = ?').run(hash);
}

export type ReadingFileGcOptions = {
  now?: () => number;
  cooldownMs?: number;
  batchSize?: number;
};

export type ReadingFileGcResult = {
  removed: number;
  referenced: number;
  failed: number;
};

export class ReadingFileGc {
  readonly #db: DatabaseSync;
  readonly #dbPath: string;
  readonly #now: () => number;
  readonly #cooldownMs: number;
  readonly #batchSize: number;
  readonly #enqueue: StatementSync;
  readonly #due: StatementSync;
  readonly #references: StatementSync;
  readonly #remove: StatementSync;
  readonly #retry: StatementSync;
  #timer?: ReturnType<typeof setInterval>;

  constructor(db: DatabaseSync, dbPath: string, options: ReadingFileGcOptions = {}) {
    this.#db = db;
    this.#dbPath = dbPath;
    this.#now = options.now ?? Date.now;
    this.#cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    this.#batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
    if (!Number.isSafeInteger(this.#cooldownMs) || this.#cooldownMs < 0) throw new RangeError('invalid reading file GC cooldown');
    if (!Number.isSafeInteger(this.#batchSize) || this.#batchSize < 1) throw new RangeError('invalid reading file GC batch size');

    db.exec(`
      CREATE TABLE IF NOT EXISTS reading_file_gc_queue (
        hash TEXT PRIMARY KEY NOT NULL,
        collect_after INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS reading_file_gc_due_idx ON reading_file_gc_queue(collect_after, hash);
      CREATE INDEX IF NOT EXISTS reading_files_original_hash_idx ON reading_files(original_hash);
      CREATE INDEX IF NOT EXISTS reading_files_epub_hash_idx ON reading_files(epub_hash);
      CREATE INDEX IF NOT EXISTS txt_book_versions_original_hash_idx ON txt_book_versions(original_hash);
      CREATE INDEX IF NOT EXISTS txt_book_versions_epub_hash_idx ON txt_book_versions(epub_hash);
    `);
    this.#enqueue = db.prepare(`
      WITH book_hashes(hash) AS (
        SELECT original_hash FROM reading_files WHERE book_id = :bookId
        UNION SELECT epub_hash FROM reading_files WHERE book_id = :bookId
        UNION SELECT original_hash FROM txt_book_versions WHERE book_id = :bookId
        UNION SELECT epub_hash FROM txt_book_versions WHERE book_id = :bookId
      )
      INSERT INTO reading_file_gc_queue (hash, collect_after)
      SELECT hash, :collectAfter FROM book_hashes
      WHERE length(hash) = 64 AND instr(hash, char(0)) = 0 AND hash NOT GLOB '*[^a-f0-9]*'
      ON CONFLICT(hash) DO UPDATE SET collect_after = MAX(collect_after, excluded.collect_after)
    `);
    this.#due = db.prepare(`SELECT hash FROM reading_file_gc_queue
      WHERE collect_after <= ? ORDER BY collect_after, hash LIMIT ?`);
    this.#references = db.prepare(`
      SELECT 1 FROM reading_files WHERE original_hash = :hash OR epub_hash = :hash
      UNION ALL
      SELECT 1 FROM txt_book_versions WHERE original_hash = :hash OR epub_hash = :hash
      LIMIT 1
    `);
    this.#remove = db.prepare('DELETE FROM reading_file_gc_queue WHERE hash = ?');
    this.#retry = db.prepare('UPDATE reading_file_gc_queue SET collect_after = ? WHERE hash = ?');
  }

  /** Call in the book-deletion write transaction, before deleting the book and its file references. */
  enqueueBook(bookId: string): void {
    if (!this.#db.isTransaction) throw new Error('enqueueBook requires a book-deletion transaction');
    // Extend the grace period on every deletion, including when this hash was
    // already queued by deleting a different book while a backup could see both.
    this.#enqueue.run({ ':bookId': bookId, ':collectAfter': this.#now() + this.#cooldownMs });
  }

  queueStatus(): { pending: number; due: number; next_eligible_at: string | null } {
    const row = this.#db.prepare(`SELECT count(*) AS pending,
      count(CASE WHEN collect_after <= ? THEN 1 END) AS due, min(collect_after) AS next_eligible_at
      FROM reading_file_gc_queue`).get(this.#now()) as { pending: number; due: number; next_eligible_at: number | null };
    return { ...row, next_eligible_at: row.next_eligible_at === null ? null : new Date(row.next_eligible_at).toISOString() };
  }

  /** Process one batch. Publishers must check file presence inside their own write transaction. */
  collect(): ReadingFileGcResult {
    let result: ReadingFileGcResult;
    const at = new Date(this.#now()).toISOString();
    try {
      result = this.#collectBatch();
    } catch (error) {
      recordReclaim(this.#db, READING_RECLAIM, null, true, at);
      throw error;
    }
    const { removed, referenced, failed } = result;
    if (removed || referenced || failed) {
      recordReclaim(this.#db, READING_RECLAIM, `removed=${removed} referenced=${referenced} failed=${failed}`, failed > 0, at);
    }
    return result;
  }

  #collectBatch(): ReadingFileGcResult {
    return withImmediateTransaction(this.#db, () => {
      const now = this.#now();
      const result: ReadingFileGcResult = { removed: 0, referenced: 0, failed: 0 };
      const due = this.#due.all(now, this.#batchSize) as { hash: string }[];
      for (const { hash } of due) {
        if (this.#references.get({ ':hash': hash })) {
          this.#remove.run(hash);
          result.referenced += 1;
          continue;
        }
        // Keep the write lock through unlink so a concurrent publisher cannot
        // commit a reference between the check and the removal.
        const path = readingFilePath(this.#dbPath, hash);
        try {
          unlinkSync(path);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code !== 'ENOENT') {
            this.#retry.run(now + INTERVAL_MS, hash);
            result.failed += 1;
            continue;
          }
        }
        this.#remove.run(hash);
        result.removed += 1;
      }
      return result;
    });
  }

  start(): void {
    if (this.#timer) return;
    const tick = () => {
      try {
        if (this.collect().failed) console.warn('[private-bookshelf] reading file cleanup will retry failed removals');
      } catch { console.warn('[private-bookshelf] reading file cleanup could not complete'); }
    };
    this.#timer = setInterval(tick, INTERVAL_MS).unref();
    tick();
  }

  close(): void {
    clearInterval(this.#timer);
    this.#timer = undefined;
  }
}
