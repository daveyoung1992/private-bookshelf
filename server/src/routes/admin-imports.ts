import { recordAudit } from '../audit.ts';
import { deleteBookCover, MAX_COVER_BYTES, setBookCover } from '../book-covers.ts';
import type { Ctx } from './context.ts';
import { HttpError, json, binary, readBytes, readBody, objectBody } from './io.ts';
import { requireAdmin, refreshAdmin, assertCurrentAdmin } from './access.ts';
import { sendBookCover } from './books.ts';

function enqueueImportedAnalysis(ctx: Ctx, bookId: string, adminId: string) {
  try { ctx.aiJobs.enqueueAutomatic(bookId, adminId); }
  catch { console.warn('[private-bookshelf] automatic character analysis could not be queued'); }
}

export async function routeImport(ctx: Ctx, format: 'txt' | 'epub', id?: string, tail?: string): Promise<void> {
  const { req, res, url } = ctx;
  const imports = format === 'txt' ? ctx.imports : ctx.epubImports;
  const admin = requireAdmin(ctx);
  const assertAdmin = () => assertCurrentAdmin(ctx, admin);
  if (!id && req.method === 'POST') {
    json(res, 201, { import: await imports.upload(req, url, admin, assertAdmin) });
    return;
  }
  if (id && !tail && req.method === 'GET') {
    const preview = await imports.get(admin, id, url.searchParams.get('chapter'), url.searchParams.get('rule'));
    assertAdmin();
    json(res, 200, { import: preview });
    return;
  }
  if (id && !tail && req.method === 'DELETE') {
    await imports.discard(admin, id);
    json(res, 200, { ok: true });
    return;
  }
  if (format === 'epub' && id && tail === 'cover' && req.method === 'GET') {
    const cover = ctx.epubImports.cover(admin, id);
    binary(res, 200, cover.contentType, cover.bytes);
    return;
  }
  if (id && tail === 'preview' && req.method === 'PUT') {
    ctx.body = await readBody(req);
    const currentAdmin = refreshAdmin(ctx);
    json(res, 200, { import: await imports.update(currentAdmin, id, objectBody(ctx), assertAdmin) });
    return;
  }
  if (id && tail === 'confirm' && req.method === 'POST') {
    ctx.body = await readBody(req);
    const currentAdmin = refreshAdmin(ctx);
    const result = await imports.confirm(currentAdmin, id, objectBody(ctx), assertAdmin);
    assertAdmin();
    enqueueImportedAnalysis(ctx, result.book.id, currentAdmin.id);
    json(res, result.created ? 201 : 200, { book: result.book });
    return;
  }
  throw new HttpError(404, 'not found');
}

export async function routeAdminCover(ctx: Ctx, id: string): Promise<void> {
  const { req, res, db } = ctx;
  const admin = requireAdmin(ctx);
  if (!db.prepare("SELECT 1 FROM books WHERE id = ?").get(id)) throw new HttpError(404, "book not found");
  if (req.method === "GET") {
    sendBookCover(ctx, id);
    return;
  }
  if (req.method === "PUT") {
    const bytes = await readBytes(req, MAX_COVER_BYTES);
    refreshAdmin(ctx);
    setBookCover(db, id, bytes);
  } else if (req.method === "DELETE") {
    deleteBookCover(db, id);
  } else {
    throw new HttpError(404, "not found");
  }
  recordAudit(db, {
    actor_id: admin.id, actor_username: admin.username,
    action: req.method === "PUT" ? "admin.book.cover.update" : "admin.book.cover.remove",
    target: id, outcome: "success",
  });
  json(res, 200, { ok: true });
}

export function routeCleanupProfiles(ctx: Ctx, method: string, id?: string) {
  const admin = requireAdmin(ctx);
  const { cleanupProfiles, db, res } = ctx;
  if (method === 'GET') {
    json(res, 200, id === undefined ? { profiles: cleanupProfiles.list() } : { profile: cleanupProfiles.get(id) });
    return;
  }
  const audit = (operation: string, target: string) => recordAudit(db, {
    actor_id: admin.id, actor_username: admin.username,
    action: `admin.cleanup_profile.${operation}`, target, outcome: 'success',
  });
  if (method === 'POST' && id === undefined) {
    const profile = cleanupProfiles.create(objectBody(ctx));
    audit('create', profile.id);
    json(res, 201, { profile });
  } else if (method === 'PUT' && id !== undefined) {
    const profile = cleanupProfiles.update(id, objectBody(ctx));
    audit('update', id);
    json(res, 200, { profile });
  } else if (method === 'DELETE' && id !== undefined) {
    const raw = ctx.url.searchParams.get('revision');
    if (!raw || !/^[1-9]\d*$/u.test(raw) || !Number.isSafeInteger(Number(raw))) throw new HttpError(400, 'invalid cleanup profile revision');
    cleanupProfiles.remove(id, Number(raw));
    audit('delete', id);
    json(res, 200, { ok: true });
  } else throw new HttpError(404, 'not found');
}
