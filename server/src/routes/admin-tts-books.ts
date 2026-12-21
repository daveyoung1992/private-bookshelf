import { getBookContentIdentity } from '../db.ts';
import { DEFAULT_FORMAT } from '../tts/formats.ts';
import { BookCastError, CAST_PREVIEW_MAX_CHARS } from '../tts/book-cast.ts';
import { AudioJobError } from '../tts/audio-jobs.ts';
import { recordAudit } from '../audit.ts';
import { PlanConflict } from '../tts/reading-plan-store.ts';
import { handleReadingAdmin, auditionReadingPlan } from '../tts/admin-reading-plan.ts';
import { selectRange } from '../tts/chapter-audio-reader.ts';
import {
  getAdminChapterMedia, readAdminChapterClip, deleteAdminChapterMedia,
} from '../tts/admin-chapter-media.ts';
import { previewRoleRecordings, executeRoleRecordings } from '../tts/admin-role-recordings.ts';
import { listAdminBookAudio, withAudioBindingStatus } from '../tts/admin-book-audio.ts';
import type { User } from '../types.ts';
import type { Ctx } from './context.ts';
import { HttpError, json, binary, readBody, objectBody, replyAudio, responseSignal } from './io.ts';
import { requireAdmin, refreshAdmin, requireCurrentUser, assertCurrentAdmin } from './access.ts';

function enqueueConfirmedAudio(ctx: Ctx, admin: User, bookId: string) {
  try { ctx.audioJobs.ensureAutomatic(admin, bookId); }
  catch (error) {
    if (!(error instanceof AudioJobError) || error.code !== 'storage_disabled') {
      console.warn('[private-bookshelf] automatic audio generation could not be queued');
    }
  }
}

function previewCharacterId(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value || value.length > 200) throw new BookCastError('invalid_character', 400);
  return value;
}

async function routeCastPreview(ctx: Ctx, method: string, bookId: string, admin: User) {
  const { db, res, bookCast, ttsRouter } = ctx;
  if (method === 'GET') {
    const characterId = previewCharacterId(ctx.url.searchParams.get('character_id') ?? undefined);
    json(res, 200, bookCast.previewSample(bookId, characterId));
    return;
  }
  if (!ttsRouter) throw new HttpError(503, 'managed TTS is not configured');
  const { voice_id, character_id, text, ...extra } = objectBody(ctx);
  if (Object.keys(extra).length || typeof voice_id !== 'string' || !voice_id || voice_id.length > 160 ||
      (text !== undefined && typeof text !== 'string')) throw new HttpError(400, 'invalid preview');
  const characterId = previewCharacterId(character_id);
  const sample = bookCast.previewSample(bookId, characterId);
  const content = typeof text === 'string' ? text.trim() || sample.text : sample.text;
  const chars = [...content].length;
  if (!content.isWellFormed() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(content) || chars > CAST_PREVIEW_MAX_CHARS) {
    throw new HttpError(400, `preview text must be 1–${CAST_PREVIEW_MAX_CHARS} characters`);
  }
  const identity = getBookContentIdentity(db, bookId)!;
  const beforeAttempt = () => {
    requireAdmin({ user: requireCurrentUser(ctx, admin) }, 'administrator required');
    const book = getBookContentIdentity(db, bookId);
    if (!book) throw new HttpError(404, 'book not found');
    if (book.content_version !== identity.content_version || book.content_hash !== identity.content_hash) {
      throw new BookCastError('content_changed');
    }
  };
  const result = await ttsRouter.speak({ voiceId: voice_id, bookId, userId: admin.id, text: content, rate: 1,
    format: DEFAULT_FORMAT, signal: responseSignal(res), castAssigned: true, preview: true, beforeAttempt,
    personalLimit: ctx.config.ttsMonthlyCharLimit });
  recordAudit(db, { actor_id: admin.id, actor_username: admin.username, action: 'admin.tts.cast.preview',
    target: bookId, outcome: 'success', detail: `chars=${chars}` });
  beforeAttempt();
  replyAudio(res, result, result.actualVoiceLabel);
}

function serveAdminClip(ctx: Ctx, bookId: string, ordinal: number, clipId: string) {
  const { req, res } = ctx;
  const clip = readAdminChapterClip(ctx.diffs, bookId, ordinal, clipId);
  const renewal = setInterval(() => {
    try { if (!clip.renew()) res.destroy(); } catch { res.destroy(); }
  }, 30_000);
  const release = () => {
    clearInterval(renewal);
    res.off('close', release);
    res.off('finish', release);
    clip.release();
  };
  res.once('close', release);
  res.once('finish', release);
  try {
    const size = clip.audio.length;
    const range = selectRange(req.headers.range, size);
    res.setHeader('Accept-Ranges', 'bytes');
    if (range.status === 416) res.setHeader('Content-Range', `bytes */${size}`);
    if (!('start' in range)) return json(res, range.status, { error: 'invalid_range' });
    if (range.status === 206) res.setHeader('Content-Range', `bytes ${range.start}-${range.end - 1}/${size}`);
    binary(res, range.status, clip.contentType, clip.audio.subarray(range.start, range.end));
  } catch (error) { release(); throw error; }
}

export async function routeAdminTtsBook(
  ctx: Ctx, admin: User, method: string, parts: string[], audit: (operation: string, target?: string) => void,
) {
  const { db, res, ttsSettings, ttsRouter } = ctx;
  const [, id, action] = parts;
  if (!id) throw new HttpError(404, 'not found');
  if (action === 'reading-plan') {
    const tail=parts.slice(3);
    const body=method==='GET'?{}:objectBody(ctx);
    res.setHeader('Cache-Control','no-store');
    if (method==='POST' && tail.length===1 && tail[0]==='audition') {
      if (!ttsRouter) throw new HttpError(503,'managed TTS is not configured');
      const audio = await auditionReadingPlan(ctx.diffs,ttsRouter,admin,id,body,responseSignal(res),
        ()=>assertCurrentAdmin(ctx,admin),ctx.config.ttsMonthlyCharLimit);
      res.setHeader('X-PBS-Expression', JSON.stringify(audio.appliedExpression ?? {}));
      if (audio.expressionReasons?.length) res.setHeader('X-PBS-Expression-Reason', audio.expressionReasons.join(','));
      replyAudio(res, audio);
      return;
    }
    const result=handleReadingAdmin(ctx.diffs,ctx.audioJobs,ctx.aiJobs,admin,id,method,tail,body,ctx.url.searchParams);
    json(res,result.status,result.data);
    return;
  }
  if (action === 'audio') res.setHeader('Cache-Control', 'private, no-store');
  if (action === 'audio' && parts.length >= 4) {
    const ordinal = Number(parts[3]);
    if (!/^[1-9]\d*$/.test(parts[3]!) || !Number.isSafeInteger(ordinal)) throw new PlanConflict('invalid_request', 400);
    if (parts.length === 4 && method === 'GET') return json(res, 200, getAdminChapterMedia(ctx.diffs, id, ordinal));
    if (parts.length === 6 && parts[4] === 'clips' && parts[5] && method === 'GET') {
      return serveAdminClip(ctx, id, ordinal, parts[5]);
    }
    if (parts.length === 4 && method === 'DELETE') {
      ctx.body = await readBody(ctx.req);
      if (refreshAdmin(ctx).id !== admin.id) throw new HttpError(403, 'administrator required');
      const deleted = deleteAdminChapterMedia(ctx.diffs, ctx.inventory, id, ordinal, objectBody(ctx));
      audit('audio.delete', id);
      return json(res, 200, deleted);
    }
  }
  if (action === 'audio' && parts.length === 3 && method === 'GET') {
    json(res, 200, listAdminBookAudio(db, ctx.bookCast, id, ctx.url.searchParams));
    return;
  }
  if (action === 'cast' && parts.length === 4 &&
    (parts[3] === 'binding' || parts[3] === 'fallback') && method === 'PUT') {
    const result = parts[3] === 'binding' ? ctx.bookCast.saveBinding(id, objectBody(ctx)) : ctx.bookCast.saveFallback(id, objectBody(ctx));
    if (parts[3] === 'fallback' && result.published?.stale_reason === null) enqueueConfirmedAudio(ctx, admin, id);
    audit(`cast.${parts[3]}`, id);
    json(res, 200, withAudioBindingStatus(db, ctx.bookCast, ttsSettings, result));
    return;
  }
  if (action === 'cast' && parts.length === 4 && parts[3] === 'preview' &&
    (method === 'GET' || method === 'POST')) {
    await routeCastPreview(ctx, method, id, admin);
    return;
  }
  if (action === 'cast' && parts[3] === 'regeneration' &&
      parts.length === 5 && parts[4] === 'preview' && method === 'POST') {
    return json(res, 200, previewRoleRecordings(ctx.diffs, admin, id, objectBody(ctx)));
  }
  if (action === 'cast' && parts.length === 4 && parts[3] === 'regeneration' && method === 'POST') {
    const body=objectBody(ctx);
    if ('diff_id' in body) {
      const result = executeRoleRecordings(ctx.diffs, ctx.audioJobs, admin, id, body);
      audit('cast.regenerate', id);
      return json(res, 202, result);
    }
    const {start,end,character_id,expected_cast_revision_id,confirm}=body;
    if (confirm!==true) throw new AudioJobError('regeneration_confirmation_required',400);
    if (Object.keys(body).some(k=>!['start','end','character_id','expected_cast_revision_id','confirm'].includes(k)) ||
        typeof start!=='number'||typeof end!=='number'||typeof expected_cast_revision_id!=='string'||
        (character_id!=null&&typeof character_id!=='string')) throw new AudioJobError('invalid_audio_job',400);
    if (ctx.bookCast.publishedToken(id)?.cast_revision_id!==expected_cast_revision_id) throw new BookCastError('cast_changed');
    const diff=ctx.diffs.preview(admin,id,{start,end,purpose:'regenerate',publishedOnly:true,character_id:character_id as string|null|undefined});
    const result=ctx.diffs.apply(admin,id,diff.diff_id,ctx.audioJobs);
    audit('cast.regenerate', id);
    json(res, 202, result);
    return;
  }
  if (action === 'cast' && parts.length === 4 && parts[3] === 'regenerate' && method === 'POST') {
    if (!ctx.castAudio || !ttsSettings.listRoutingAccounts().some(({ enabled, allowStorage }) => enabled && allowStorage)) {
      throw new AudioJobError('storage_disabled', 503);
    }
    const result = ctx.bookCast.regenerate(id, objectBody(ctx));
    enqueueConfirmedAudio(ctx, admin, id);
    audit('cast.regenerate', id);
    json(res, 200, result);
    return;
  }
  if (action === 'cast' && parts.length === 3) {
    if (method === 'GET') {
      const cast = ctx.bookCast.getAdmin(id);
      const data = withAudioBindingStatus(db, ctx.bookCast, ttsSettings, cast);
      json(res, 200, { ...data, ...ctx.bookCast.suggest(id, cast) });
    }
    else if (method === 'PUT') {
      const { publish, ...draft } = objectBody(ctx);
      if (publish !== undefined && typeof publish !== 'boolean') throw new BookCastError('invalid_cast', 400);
      const result = ctx.bookCast.saveDraft(id, draft, { publish: publish === true });
      if (publish) enqueueConfirmedAudio(ctx, admin, id);
      audit(publish ? 'cast.publish' : 'cast.draft', id);
      json(res, 200, result);
    } else if (method === 'POST') {
      const { draft_id } = objectBody(ctx);
      if (typeof draft_id !== 'string' || !draft_id || draft_id.length > 100) throw new BookCastError('invalid_cast', 400);
      const result = ctx.bookCast.publish(id, draft_id);
      enqueueConfirmedAudio(ctx, admin, id);
      audit('cast.publish', id);
      json(res, 200, result);
    } else throw new HttpError(404, 'not found');
    return;
  }
  throw new HttpError(404, 'not found');
}
