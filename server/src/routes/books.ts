import { listVisibleBooks } from '../acl.ts';
import { shelfProgress, getChapter, listChapterSummaries, listChapters } from '../db.ts';
import type { Book, User } from '../types.ts';
import { readerEpub } from '../reader-epub.ts';
import { readReadingFile } from '../reading-files.ts';
import { getBookCover } from '../book-covers.ts';
import type { Ctx } from './context.ts';
import { HttpError, json, binary } from './io.ts';
import { requireCurrentUser } from './access.ts';
import { requireBook, bookVersionToken, requireContentVersion } from './book-access.ts';

export function publicBook(book: ReturnType<typeof listVisibleBooks>[number]) {
  return {
    id: book.id, title: book.title, author: book.author, summary: book.summary,
    language: book.language, tags: book.tags, age_min: book.ageMin,
    has_cover: book.coverRef !== null,
    category_id: book.categoryId ?? null, category_name: book.categoryName ?? null,
    created_at: book.createdAt, updated_at: book.updatedAt,
  };
}

function publicChapter(chapter: ReturnType<typeof listChapterSummaries>[number] & { text?: string }, includeText = false) {
  return {
    id: chapter.id, ordinal: chapter.ordinal, title: chapter.title,
    word_count: chapter.wordCount,
    ...(includeText ? { text: chapter.text } : {}),
  };
}

export function sendBookCover(ctx: Ctx, id: string) {
  const cover = getBookCover(ctx.db, id);
  if (!cover) throw new HttpError(404, "cover not found");
  binary(ctx.res, 200, cover.contentType, cover.bytes);
}

export function routeBooks(ctx: Ctx, user: User) {
  const { res } = ctx;
  const books = listVisibleBooks(ctx.db, user);
  const progress = shelfProgress(ctx.db, user.id);
  json(res, 200, { books: books.map(book => ({ ...publicBook(book), progress: progress(book) })) });
}

export function routeBookDetails(ctx: Ctx, book: Book) {
  const { res } = ctx;
  res.setHeader('X-PBS-Content-Version', bookVersionToken(book));
  json(res, 200, { book: publicBook(book) });
}

export async function routeBookFile(ctx: Ctx, bookId: string, user: User, book: Book) {
  const { db, config, res } = ctx;
  const lookup = db.prepare('SELECT epub_hash, content_hash FROM reading_files WHERE book_id = ?');
  const stored = lookup.get(bookId);
  let epub: Buffer;
  if (stored) {
    if (stored.content_hash !== book.contentHash) throw new HttpError(422, 'reading file unavailable');
    try {
      epub = await readReadingFile(config.dbPath, String(stored.epub_hash));
    } catch {
      throw new HttpError(422, 'reading file unavailable');
    }
  } else {
    const chapters = listChapters(db, bookId);
    if (!chapters.length) throw new HttpError(404, 'book has no reading content');
    epub = readerEpub(book, chapters);
  }
  // Web Crypto requires a non-shared view covering only the EPUB bytes.
  const bytes = epub.buffer instanceof ArrayBuffer
    ? new Uint8Array(epub.buffer, epub.byteOffset, epub.byteLength)
    : Uint8Array.from(epub);
  const hash = Buffer.from(await crypto.subtle.digest('SHA-256', bytes)).toString('hex');
  if (res.destroyed) return;
  const current = requireCurrentUser(ctx, user);
  const latest = requireBook({ ...ctx, user: current }, bookId).book;
  requireContentVersion(bookVersionToken(book), bookVersionToken(latest));
  if (stored?.epub_hash !== lookup.get(bookId)?.epub_hash ||
      (!stored && (book.title !== latest.title || book.author !== latest.author || book.language !== latest.language))) {
    throw new HttpError(409, 'book content version changed');
  }
  if (!epub.length || (stored && hash !== stored.epub_hash)) throw new HttpError(422, 'reading file unavailable');
  res.setHeader('X-PBS-File-SHA256', hash);
  res.setHeader('X-PBS-Content-Version', bookVersionToken(book));
  binary(res, 200, 'application/epub+zip', epub);
}

export function routeChapters(ctx: Ctx, bookId: string) {
  const { db, res } = ctx;
  json(res, 200, { chapters: listChapterSummaries(db, bookId).map((chapter) => publicChapter(chapter)) });
}

export function routeChapter(ctx: Ctx, bookId: string, book: Book, ordinal: number) {
  const { db, res, url } = ctx;
  const chapter = getChapter(db, bookId, ordinal);
  if (!chapter) throw new HttpError(404, "chapter not found");
  requireContentVersion(url.searchParams.get('content_version') ?? undefined, bookVersionToken(book));
  json(res, 200, { chapter: { ...publicChapter(chapter, true), content_version: bookVersionToken(book) } });
}
