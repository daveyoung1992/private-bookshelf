import {
  getReadingProgress, getReadingResume, parseReadingProgress, saveReadingProgress,
  withImmediateTransaction, withReadTransaction,
} from '../db.ts';
import { ReaderStateUnavailableError, type ReaderStateSnapshot } from '../reader-state.ts';
import type { Ctx } from './context.ts';
import { HttpError, json, objectBody } from './io.ts';
import { requireBook, bookVersionToken, requireContentVersion, withReaderBook } from './book-access.ts';
import { publicBook } from './books.ts';

export function routeReaderState(ctx: Ctx, method: string, bookId: string, kind: string) {
  const { db, res, url } = ctx;
  if (method === 'GET' && (kind === 'open' || kind === 'resume' || kind === 'progress')) {
    const snapshot = withReaderBook(ctx, bookId, withReadTransaction, (user, book) => {
      if (kind === 'resume') return getReadingResume(db, user.id, bookId);
      const progress = getReadingProgress(db, user.id, bookId);
      if (kind === 'progress') return { progress };
      let state: ReaderStateSnapshot | null = null;
      try {
        state = ctx.readerState.getInTransaction(user.id, book);
      } catch (error) {
        if (!(error instanceof ReaderStateUnavailableError) || !db.isTransaction) throw error;
      }
      return { book: publicBook(book), content_version: bookVersionToken(book), progress, state, state_available: state !== null };
    });
    json(res, 200, snapshot);
    return;
  }
  if (kind === 'progress' && method === 'PUT') {
    withReaderBook(ctx, bookId, withImmediateTransaction, (user, book) => {
      const body = objectBody(ctx);
      const progress = parseReadingProgress(body);
      if (!progress) throw new HttpError(400, 'invalid progress');
      if (body.listening_version !== undefined) {
        requireContentVersion(body.listening_version, bookVersionToken(book));
        if (!db.prepare('SELECT 1 FROM chapters WHERE book_id=? AND ordinal=?').get(bookId, progress.chapter)) {
          throw new HttpError(404, 'chapter not found');
        }
      }
      if (!saveReadingProgress(db, user.id, bookId, progress)) throw new HttpError(404, 'chapter not found');
    });
    json(res, 200, { ok: true });
    return;
  }
  const { user, book } = requireBook(ctx, bookId);
  if (kind === 'reader-state') {
    if (method === 'GET') {
      requireContentVersion(url.searchParams.get('content_version') ?? undefined, bookVersionToken(book));
      json(res, 200, { state: ctx.readerState.get(user.id, book) });
      return;
    }
    if (method === 'PUT') {
      const { content_version, ...delta } = objectBody(ctx);
      if (Object.hasOwn(delta, 'bookmarks')) {
        if (content_version === undefined) throw new HttpError(400, 'content_version required');
        requireContentVersion(content_version, bookVersionToken(book));
      }
      if (delta.voice_id != null && delta.voice_id !== '@private-bookshelf/book-cast') {
        const voices = ctx.ttsSettings.publicVoices();
        if (typeof delta.voice_id !== 'string' || !voices.some(({ id }) => id === delta.voice_id)) {
          throw new HttpError(400, 'voice not available');
        }
      }
      json(res, 200, { state: ctx.readerState.update(user.id, book, delta) });
      return;
    }
  }
  throw new HttpError(404, 'not found');
}
