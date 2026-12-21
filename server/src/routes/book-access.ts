import type { DatabaseSync } from 'node:sqlite';
import { readableBook } from '../acl.ts';
import { withReadTransaction } from '../db.ts';
import { AUDIT_ACTIONS, recordAudit } from '../audit.ts';
import type { Book, User } from '../types.ts';
import type { Ctx } from './context.ts';
import { HttpError } from './io.ts';
import { requireUser } from './access.ts';

/** All book-scoped handlers use this: one shared ACL gate, no exceptions. */
export function requireBook(ctx: Ctx, bookId: string) {
  const user = requireUser(ctx);
  const book = readableBook(ctx.db, user, bookId);
  if (!book) {
    recordAudit(ctx.db, {
      actor_id: user.id, actor_username: user.username,
      action: AUDIT_ACTIONS.bookDenied, target: knownAuditBook(ctx.db, bookId), outcome: "denied",
    });
    throw new HttpError(404, "book not found");
  }
  return { user, book };
}

export function knownAuditBook(db: DatabaseSync, bookId: string): string | null {
  return db.prepare('SELECT 1 FROM books WHERE id = ?').get(bookId) ? bookId : null;
}

export function bookVersionToken(book: Book): string {
  return `v${book.contentVersion ?? 1}:${book.contentHash}`;
}

export function requireContentVersion(requested: unknown, current: string) {
  if (requested === undefined) return;
  if (typeof requested !== 'string' || !requested || requested.length > 128) {
    throw new HttpError(400, 'invalid book content version');
  }
  if (requested !== current) throw new HttpError(409, 'book content version changed');
}

export function requireBookWriteVersion(requested: unknown, book: Book) {
  if (requested === undefined && (book.contentVersion ?? 1) > 1) {
    throw new HttpError(409, 'book content version changed');
  }
  requireContentVersion(requested, bookVersionToken(book));
}

export function withReaderBook<T>(ctx: Ctx, bookId: string, transaction: typeof withReadTransaction,
  work: (user: User, book: Book) => T): T {
  const user = requireUser(ctx);
  const denied = new HttpError(404, 'book not found');
  try {
    return transaction(ctx.db, () => {
      const book = readableBook(ctx.db, user, bookId);
      if (!book) throw denied;
      return work(user, book);
    });
  } catch (error) {
    if (error === denied) {
      recordAudit(ctx.db, {
        actor_id: user.id, actor_username: user.username,
        action: AUDIT_ACTIONS.bookDenied, target: knownAuditBook(ctx.db, bookId), outcome: 'denied',
      });
    }
    throw error;
  }
}
