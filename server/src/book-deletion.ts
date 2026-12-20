import type { DatabaseSync } from 'node:sqlite';
import { recordAudit } from './audit.ts';
import { cleanLegacyBookData, getAdminBook, withImmediateTransaction } from './db.ts';
import type { ReadingFileGc } from './reading-file-gc.ts';
import type { SharedAudio } from './tts/shared-audio.ts';
import type { User } from './types.ts';

export class BookDeletionError extends Error {
  readonly status: number;
  readonly code: 'invalid_book_confirmation' | 'book_not_found' | 'book_changed';

  constructor(status: number, code: BookDeletionError['code']) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

export function deleteBookPermanently(
  db: DatabaseSync, readingFiles: ReadingFileGc, audio: SharedAudio,
  admin: User, bookId: string, input: Record<string, unknown>,
): void {
  const { title, expected_current_version, expected_content_hash } = input;
  if (Object.keys(input).length !== 3 || typeof title !== 'string' || !title.trim() || title.length > 300 ||
      typeof expected_current_version !== 'number' || !Number.isSafeInteger(expected_current_version) || expected_current_version < 1 ||
      typeof expected_content_hash !== 'string' || !/^[a-f0-9]{32,64}$/u.test(expected_content_hash)) {
    throw new BookDeletionError(400, 'invalid_book_confirmation');
  }
  withImmediateTransaction(db, () => {
    const book = getAdminBook(db, bookId);
    if (!book) throw new BookDeletionError(404, 'book_not_found');
    if (expected_current_version !== (book.contentVersion ?? 1) || expected_content_hash !== book.contentHash || title !== book.title) {
      throw new BookDeletionError(409, 'book_changed');
    }
    readingFiles.enqueueBook(bookId);
    audio.removeBookReferences(bookId);
    db.prepare(`DELETE FROM cast_audio_lineage WHERE cast_revision_id IN (
      SELECT id FROM book_cast_revisions WHERE book_id = ? UNION SELECT id FROM book_cast_archive WHERE book_id = ?
    )`).run(bookId, bookId);
    db.prepare('DELETE FROM allowed_books WHERE book_id = ?').run(bookId);
    db.prepare('DELETE FROM user_progress WHERE book_id = ?').run(bookId);
    cleanLegacyBookData(db, bookId, 'delete-book');
    db.prepare('DELETE FROM books WHERE id = ?').run(bookId);
    recordAudit(db, { actor_id: admin.id, actor_username: admin.username, action: 'admin.book.delete_permanent',
      target: bookId, outcome: 'success', detail: `version=${expected_current_version}` });
  });
}
