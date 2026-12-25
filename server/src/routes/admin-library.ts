import { open } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { listAdminBooks, withReadTransaction } from '../db.ts';
import { recordAudit } from '../audit.ts';
import { listAdminLibrary } from '../admin-book-list.ts';
import { AdminInputError, createBook, disableBook, parseBookInput, updateBook } from '../admin.ts';
import type { User } from '../types.ts';
import { deleteBookPermanently } from '../book-deletion.ts';
import { bookFormat } from '../book-format.ts';
import { readingFilePath } from '../reading-files.ts';
import {
  createBookGroup, createCategory, deleteBookGroup, deleteCategory, listBookGroups, listCategories,
  parseBookGroupInput, parseCategoryInput, previewBookAccess, updateBookGroup, updateCategory,
} from '../library.ts';
import type { Ctx } from './context.ts';
import { HttpError, json, objectBody, decodePathSegment } from './io.ts';
import { requireAdmin, assertCurrentAdmin } from './access.ts';
import { publicBook } from './books.ts';

export function routeAdminLibrary(ctx: Ctx, method: string, category: boolean, encodedId?: string) {
  const admin = requireAdmin(ctx);
  const { db, res } = ctx;
  const kind = category ? "category" : "book_group";
  const resource = category ? "category" : "group";
  const id = encodedId === undefined ? undefined : decodePathSegment(encodedId);
  let status = 200;
  let verb: string;
  let target: string;
  let value: unknown = { ok: true };
  if (method === "GET" && id === undefined) {
    json(res, 200, category ? { categories: listCategories(db) } : { groups: listBookGroups(db) });
    return;
  }
  if (method === "POST" && id === undefined) {
    const body = objectBody(ctx);
    const entry = category ? createCategory(db, parseCategoryInput(body, true)) : createBookGroup(db, parseBookGroupInput(body, true));
    value = { [resource]: entry };
    status = 201;
    verb = "create";
    target = entry.id;
  } else if (method === "PUT" && id !== undefined) {
    const body = objectBody(ctx);
    const entry = category ? updateCategory(db, id, parseCategoryInput(body, false)) : updateBookGroup(db, id, parseBookGroupInput(body, false));
    value = { [resource]: entry };
    verb = "update";
    target = id;
  } else if (method === "DELETE" && id !== undefined) {
    if (category) deleteCategory(db, id);
    else deleteBookGroup(db, id);
    verb = "delete";
    target = id;
  } else {
    throw new HttpError(404, "not found");
  }
  recordAudit(db, {
    actor_id: admin.id, actor_username: admin.username,
    action: `admin.${kind}.${verb}`, target, outcome: "success",
  });
  json(res, status, value);
}

export function routeAccessPreview(ctx: Ctx) {
  const { res } = ctx;
  requireAdmin(ctx);
  json(res, 200, previewBookAccess(ctx.db, objectBody(ctx)));
}

export function routeCreateBook(ctx: Ctx) {
  const { res } = ctx;
  const admin = requireAdmin(ctx);
  let input;
  try { input = parseBookInput(objectBody(ctx), true); }
  catch (error) { throw new HttpError(400, error instanceof AdminInputError ? error.message : "invalid book"); }
  const book = createBook(ctx.db, input);
  recordAudit(ctx.db, {
    actor_id: admin.id, actor_username: admin.username,
    action: "admin.book.create", target: book.id, outcome: "success",
  });
  json(res, 201, { book: { ...publicBook(book), enabled: book.enabled } });
}

export function routeAdminBooks(ctx: Ctx) {
  const { res } = ctx;
  requireAdmin(ctx);
  res.setHeader('Cache-Control', 'private, no-store');
  if (ctx.url.searchParams.has('page')) {
    json(res, 200, listAdminLibrary(ctx.db, ctx.url.searchParams));
    return;
  }
  // Admin sees all books including disabled ones (management view only).
  const formats = new Map(ctx.db.prepare('SELECT book_id, original_name FROM reading_files').all().map((row) => [
    String(row.book_id), bookFormat(String(row.original_name)),
  ]));
  json(res, 200, { books: listAdminBooks(ctx.db).map((book) => ({
    ...publicBook(book), enabled: book.enabled, format: formats.get(book.id) ?? null,
    content_version: book.contentVersion ?? 1, content_hash: book.contentHash,
  })) });
}

export function routeChapterOperation(ctx: Ctx, method: string, encodedId: string, operation: string) {
  const { res } = ctx;
  const admin = requireAdmin(ctx);
  const id = decodePathSegment(encodedId);
  if (!ctx.db.prepare('SELECT 1 FROM books WHERE id=?').get(id)) throw new HttpError(404,'book_not_found');
  if (method === 'GET' && operation === 'analysis-inventory') {
    json(res,200,ctx.aiJobs.inventory.view(id));
    return;
  }
  if (operation === 'reprocess') {
    if (method === 'GET') {
      json(res, 200, ctx.reprocess.details(id));
      return;
    }
    if (method === 'POST') {
      const body = objectBody(ctx);
      if (body.action === 'cancel') {
        const jobId = typeof body.job_id === 'string' && body.job_id ? body.job_id : undefined;
        json(res, 200, ctx.reprocess.cancel(admin, id, jobId));
      } else if (body.confirm !== true) {
        json(res,200,ctx.reprocess.preview(admin,id,body));
      } else {
        json(res,202,ctx.reprocess.start(admin,id,body,true));
      }
      return;
    }
  }
  throw new HttpError(404, 'not found');
}

async function sendCurrentBookFile(ctx: Ctx, admin: User, id: string) {
  const { hash, version } = ctx.imports.currentFile(id);
  // A publish can change the SQLite pointer while this immutable file is open.
  const handle = await open(readingFilePath(ctx.config.dbPath, hash), 'r').catch(() => null);
  if (!handle) throw new HttpError(409, 'current reading file changed; retry download');
  try {
    const details = await handle.stat();
    if (!details.isFile() || details.size === 0) throw new HttpError(409, 'current reading file changed; retry download');
    assertCurrentAdmin(ctx, admin);
    const { res } = ctx;
    res.writeHead(200, {
      'content-type': 'application/epub+zip',
      'content-disposition': 'attachment; filename="book.epub"',
      'content-length': details.size,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    await pipeline(handle.createReadStream(), res);
    recordAudit(ctx.db, { actor_id: admin.id, actor_username: admin.username, action: 'admin.book.content.download',
      target: id, outcome: 'success', detail: `version=${version}` });
  } finally { await handle.close(); }
}

export async function routeBookContent(ctx: Ctx, encodedId: string, file: boolean) {
  const { res } = ctx;
  const admin = requireAdmin(ctx);
  const id = decodePathSegment(encodedId);
  if (file) {
    await sendCurrentBookFile(ctx, admin, id);
  } else {
    const content = withReadTransaction(ctx.db, () => ({
      ...ctx.imports.currentContent(id), can_revise_epub: ctx.epubImports.canRevise(id),
    }));
    json(res, 200, content);
  }
}

export async function routeBookRevision(ctx: Ctx, encodedId: string, format: 'txt' | 'epub') {
  const admin = requireAdmin(ctx);
  const imports = format === 'txt' ? ctx.imports : ctx.epubImports;
  const preview = await imports.revise(admin, decodePathSegment(encodedId), () => assertCurrentAdmin(ctx, admin));
  json(ctx.res, 201, { import: preview });
}

export function routeDeleteBook(ctx: Ctx, encodedId: string) {
  const { res } = ctx;
  const admin = requireAdmin(ctx);
  const id = decodePathSegment(encodedId);
  deleteBookPermanently(ctx.db, ctx.readingFileGc, ctx.sharedAudio, admin, id, objectBody(ctx));
  ctx.aiJobs.abortBook(id);
  ctx.audioJobs.abortBook(id);
  void Promise.all([ctx.imports.discardBookDrafts(id), ctx.epubImports.discardBookDrafts(id)]).catch(() => {
    console.warn('[private-bookshelf] deleted book drafts could not be discarded');
  });
  setImmediate(() => {
    try { ctx.sharedAudio.reclaimUnreferenced(); }
    catch { console.warn('[private-bookshelf] deleted book audio could not be reclaimed'); }
  });
  json(res, 200, { ok: true });
}

export function routeAdminBook(ctx: Ctx, method: string, encodedId: string) {
  const { res } = ctx;
  const admin = requireAdmin(ctx);
  const bookId = decodePathSegment(encodedId);
  const exists = ctx.db.prepare("SELECT 1 FROM books WHERE id = ?").get(bookId);
  if (!exists) throw new HttpError(404, "book not found");
  if (method === "PUT") {
    let input;
    try { input = parseBookInput(objectBody(ctx), false); }
    catch (error) { throw new HttpError(400, error instanceof AdminInputError ? error.message : "invalid book"); }
    const book = updateBook(ctx.db, bookId, input);
    recordAudit(ctx.db, {
      actor_id: admin.id, actor_username: admin.username,
      action: "admin.book.update", target: bookId, outcome: "success",
    });
    json(res, 200, { ok: true, book: { ...publicBook(book), enabled: book.enabled, content_hash: book.contentHash } });
    return;
  }
  if (method === "DELETE") {
    disableBook(ctx.db, bookId);
    recordAudit(ctx.db, {
      actor_id: admin.id, actor_username: admin.username,
      action: "admin.book.disable", target: bookId, outcome: "success",
    });
    json(res, 200, { ok: true });
    return;
  }
  throw new HttpError(404, 'not found');
}
