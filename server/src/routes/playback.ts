import { QualityError } from '../tts/playback-quality.ts';
import { qualityReport } from '../tts/quality-reports.ts';
import type { Ctx } from './context.ts';
import { HttpError, json, objectBody, decodePathSegment, responseSignal } from './io.ts';
import { requireAdmin } from './access.ts';
import { requireBook } from './book-access.ts';

export function validPlaybackId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
}

export function routeQualityReport(ctx: Ctx, method: string, section: string, id?: string) {
  const { res, url } = ctx;
  const admin = requireAdmin(ctx);
  res.setHeader('Cache-Control', 'no-store');
  const review = method === 'PUT' && section === 'incidents' && id !== undefined;
  if (method !== 'GET' && !review) throw new HttpError(405, 'method not allowed');
  if (!ctx.quality) throw new HttpError(503, 'quality reporting unavailable');
  if (review) {
    const body = objectBody(ctx);
    if (body.reviewed !== true || Object.keys(body).length !== 1) throw new QualityError('invalid_review', 400);
    json(res, 200, ctx.quality.markIncidentReviewed(id, admin));
  } else {
    json(res, 200, qualityReport(ctx.db, section, id, url.searchParams));
  }
}

export function routeQualityBatch(ctx: Ctx, method: string, encodedId: string) {
  const { res } = ctx;
  res.setHeader('Cache-Control', 'no-store');
  if (method !== 'POST') throw new HttpError(405, 'method not allowed');
  const { user, book } = requireBook(ctx, decodePathSegment(encodedId));
  if (!ctx.quality) throw new HttpError(503, 'quality reporting unavailable');
  const input = objectBody(ctx);
  if (input.content_version !== (book.contentVersion ?? 1)) throw new HttpError(409, 'book content version changed');
  if (typeof input.chapter_ordinal !== 'number' || !Number.isSafeInteger(input.chapter_ordinal) ||
      !ctx.db.prepare('SELECT 1 FROM chapters WHERE book_id=? AND ordinal=?').get(book.id, input.chapter_ordinal)) {
    throw new HttpError(400, 'invalid chapter');
  }
  ctx.quality.accept(user.id, book.id, book.contentVersion ?? 1, input);
  json(res, 202, { accepted: true });
}

type PlaybackTarget =
  | { kind: 'create'; bookId: string }
  | { kind: 'process'; bookId: string; id: string }
  | { kind: 'media'; id: string; resource: string };

export async function routePlayback(ctx: Ctx, method: string, target: PlaybackTarget) {
  const { req, res, url } = ctx;
  res.setHeader('Cache-Control', 'private, no-store');
  if (req.headers.origin && !ctx.config.corsOrigins.includes(req.headers.origin) &&
      req.headers.origin !== 'https://' + req.headers.host && req.headers.origin !== 'http://' + req.headers.host) {
    throw new HttpError(403, 'origin denied');
  }
  if (target.kind === 'create' && method === 'POST') {
    const started = performance.now();
    const bookId = decodePathSegment(target.bookId);
    const opened = await ctx.playback.open(req, bookId, objectBody(ctx), responseSignal(res));
    if (ctx.deliveries && ctx.user && 'sid' in opened) {
      const observation = ctx.deliveries.observe(res, { userId: ctx.user.id, bookId, ordinal: opened.chapter_ordinal }, started);
      observation.chapter(opened.duration_ms);
      json(res, 200, { ...opened, delivery_id: observation.id });
    } else json(res, 200, opened);
  } else if (target.kind === 'process' && (method === 'GET' || method === 'DELETE')) {
    json(res, 200, ctx.playback.control(req, decodePathSegment(target.bookId), target.id));
  } else if (target.kind === 'media') {
    const result = await ctx.playback.resource(req, res, target.id, target.resource, url, objectBody(ctx));
    if (result) json(res, 200, result);
  } else throw new HttpError(405, 'method not allowed');
}
