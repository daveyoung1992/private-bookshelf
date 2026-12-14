import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { verifyReadingEpubLayout } from '../epub-document.ts';
import { readingFilePath } from '../reading-files.ts';

const statuses = { invalid_anchor: 400, layout_mismatch: 409, unsplittable: 422 } as const;

export class ReadingPlanError extends Error {
  readonly name = 'ReadingPlanError';
  readonly code: keyof typeof statuses;
  readonly status: number;

  constructor(code: keyof typeof statuses) {
    super(code);
    this.code = code;
    this.status = statuses[code];
  }
}

const MAX_READING_FILE_BYTES = 256 * 1024 ** 2;

function readPublishedFile(path: string): Buffer {
  const file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(file);
    if (!stat.isFile() || stat.size < 1 || stat.size > MAX_READING_FILE_BYTES) throw new ReadingPlanError('layout_mismatch');
    const bytes = Buffer.allocUnsafe(stat.size);
    for (let offset = 0; offset < bytes.length;) {
      const read = readSync(file, bytes, offset, bytes.length - offset, null);
      if (read === 0) throw new ReadingPlanError('layout_mismatch');
      offset += read;
    }
    if (fstatSync(file).size !== bytes.length) throw new ReadingPlanError('layout_mismatch');
    return bytes;
  } finally {
    closeSync(file);
  }
}

/** Resolve once for the current book version when preparing chapter plans, outside a write transaction. */
export function hasGeneratedHeading(db: DatabaseSync, bookId: string): boolean {
  const book = db.prepare(`SELECT b.content_hash, f.epub_hash FROM books b
    LEFT JOIN reading_files f ON f.book_id = b.id AND f.content_hash = b.content_hash
    WHERE b.id = ?`).get(bookId);
  if (!book) throw new ReadingPlanError('layout_mismatch');
  const chapters = db.prepare('SELECT ordinal, title, text FROM chapters WHERE book_id = ? ORDER BY ordinal').all(bookId) as
    Array<{ ordinal: number; title: string; text: string }>;
  if (book.epub_hash === null) {
    // The file route will derive the extra h1 and paragraphs directly from these chapters.
    return chapters.length > 0;
  }
  const path = db.prepare('PRAGMA database_list').all().find((database) => database.name === 'main')?.file;
  const hash = String(book.epub_hash);
  try {
    const bytes = readPublishedFile(readingFilePath(String(path || ':memory:'), hash));
    if (createHash('sha256').update(bytes).digest('hex') !== hash) throw new ReadingPlanError('layout_mismatch');
    return verifyReadingEpubLayout(bytes, bookId, chapters);
  } catch {
    throw new ReadingPlanError('layout_mismatch');
  }
}
