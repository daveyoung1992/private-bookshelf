import type { DatabaseSync } from 'node:sqlite';
import { readableBook } from '../acl.ts';
import { getChapter } from '../db.ts';
import { DEFAULT_FORMAT, TTS_STREAM_FORMAT } from '../tts/formats.ts';
import type { SynthesisResult } from '../tts/provider.ts';
import { PCM_STREAM_FORMAT, relayPcm } from '../tts/relay-pcm.ts';
import { BookCastError } from '../tts/book-cast.ts';
import { AUDIT_ACTIONS, recordAudit } from '../audit.ts';
import { PlanConflict } from '../tts/reading-plan-store.ts';
import type { Book, User } from '../types.ts';
import type { Ctx } from './context.ts';
import { HttpError, json, objectBody, replyAudio, responseSignal } from './io.ts';
import { requireUser, requireCurrentUser } from './access.ts';
import {
  knownAuditBook, bookVersionToken, requireContentVersion, requireBookWriteVersion,
} from './book-access.ts';
import { validPlaybackId } from './playback.ts';

export function routeVoices(ctx: Ctx) {
  const { res, url } = ctx;
  const filters = {
    lang: url.searchParams.get('lang') ?? undefined,
    gender: url.searchParams.get('gender') ?? undefined,
    provider: url.searchParams.get('provider') ?? undefined,
  };
  const voices = ctx.ttsSettings.publicVoices(filters).map((voice) => voice.kind === 'voice' && voice.provider === 'azure'
    ? { ...voice, stream_format: PCM_STREAM_FORMAT } : voice);
  json(res, 200, { voices, default_format: DEFAULT_FORMAT });
}

export function routeSpeechPlan(ctx: Ctx, bookId: string, user: User, book: Book) {
  const { res } = ctx;
  const body = objectBody(ctx);
  const { voice_id, mode, content_version, playback_id, chapter_ordinal, source, start, end, plan_revision_id } = body;
  const fields = new Set(['voice_id','mode','content_version','playback_id','chapter_ordinal','source','start','end','plan_revision_id']);
  if (Object.keys(body).some(k=>!fields.has(k)) || typeof voice_id!=='string' || !voice_id ||
      (mode!=='buffered' && mode!=='pcm') || typeof content_version!=='string' || !validPlaybackId(playback_id) ||
      typeof chapter_ordinal!=='number' || !Number.isSafeInteger(chapter_ordinal) || chapter_ordinal<1 ||
      (source!=='text' && source!=='heading') || typeof start!=='number' || typeof end!=='number' ||
      (plan_revision_id!==undefined && typeof plan_revision_id!=='string')) throw new PlanConflict('invalid_anchor',400);
  requireContentVersion(content_version,bookVersionToken(book));
  const voice = ctx.ttsSettings.resolveTarget(voice_id,{bookId});
  if (!voice?.candidates.length) throw new BookCastError('invalid_voice',400);
  if (mode==='pcm' && (!voice || voice.candidates.length!==1 || voice.candidates[0]?.voice.provider!=='azure' ||
      ctx.ttsSettings.getRoutingGroup(voice_id))) throw new PlanConflict('unsupported_format',400);
  const page = ctx.reading.open({bookId,userId:user.id,playbackId:playback_id,ordinal:chapter_ordinal,mode:'single'},
    {source,start,end},{plan_revision_id},true);
  json(res,200,{content_version,chapter_ordinal,source,plan_revision_id:page.plan.id,
    parts:page.parts.map(({start,end,pause_after_ms})=>({start,end,...(pause_after_ms !== undefined && { pause_after_ms })})),next_offset:page.next_offset});
}

const SPEECH_ANCHOR_FIELDS = new Set([
  'book_id', 'content_version', 'voice_id', 'rate', 'chapter_ordinal', 'source', 'start', 'end', 'playback_id', 'plan_revision_id',
]);

function readSpeechAnchor(body: Record<string, unknown>) {
  const { book_id, content_version, voice_id, rate, chapter_ordinal, source, start, end } = body;
  if (Object.keys(body).some((key) => !SPEECH_ANCHOR_FIELDS.has(key)) ||
      typeof book_id !== 'string' || !book_id ||
      typeof content_version !== 'string' || !content_version || content_version.length > 128 ||
      typeof voice_id !== 'string' || !voice_id || (rate !== undefined && typeof rate !== 'number') ||
      typeof chapter_ordinal !== 'number' || !Number.isSafeInteger(chapter_ordinal) || chapter_ordinal < 1 ||
      (source !== 'heading' && source !== 'text') ||
      typeof start !== 'number' || !Number.isSafeInteger(start) || start < 0 ||
      typeof end !== 'number' || !Number.isSafeInteger(end) || end <= start) {
    throw new HttpError(400, 'invalid speech anchor');
  }
  return { book_id, chapter_ordinal, source, start, end } as const;
}

function resolveSpeechAnchor(db: DatabaseSync, anchor: ReturnType<typeof readSpeechAnchor>, maxChars: number): string {
  const chapter = getChapter(db, anchor.book_id, anchor.chapter_ordinal);
  if (!chapter) throw new HttpError(404, 'chapter not found');
  const source = anchor.source === 'heading' ? chapter.title : chapter.text;
  if (anchor.end > source.length) throw new HttpError(400, 'invalid speech anchor');
  if (anchor.end - anchor.start > maxChars * 2) throw new HttpError(400, `text must be 1–${maxChars} characters`);
  const text = source.slice(anchor.start, anchor.end);
  if (!text.isWellFormed()) throw new HttpError(400, 'invalid speech anchor');
  return text;
}

export async function routeSpeak(ctx: Ctx, streaming: boolean): Promise<void> {
  const { res, db, config, ttsRouter } = ctx;
  const user = requireUser(ctx);
  const body = objectBody(ctx);
  const bookId = typeof body.book_id === 'string' ? body.book_id : null;
  if (body.book_id !== undefined && !bookId) throw new HttpError(400, 'invalid book_id');
  const anchored = streaming || ['chapter_ordinal', 'source', 'start', 'end'].some((key) => Object.hasOwn(body, key));
  const anchor = anchored ? readSpeechAnchor(body) : null;
  const planned=body.playback_id!==undefined || body.plan_revision_id!==undefined;
  if (planned && (!anchor || !validPlaybackId(body.playback_id) || typeof body.plan_revision_id!=='string')) {
    throw new PlanConflict('invalid_anchor',400);
  }
  const binding = planned && anchor ? {bookId:anchor.book_id,userId:user.id,playbackId:String(body.playback_id),ordinal:anchor.chapter_ordinal,mode:'single' as const} : null;
  if (bookId === null && body.content_version !== undefined) throw new HttpError(400, 'book_id required for content version');

  const voiceId = typeof body.voice_id === 'string' ? body.voice_id : '';
  const rate = typeof body.rate === 'number' ? body.rate : 1;
  const format = streaming ? TTS_STREAM_FORMAT : typeof body.format === 'string' ? body.format : DEFAULT_FORMAT;
  if (!Number.isFinite(rate) || rate < 0.5 || rate > 2) throw new HttpError(400, 'rate must be 0.5–2');


  // Recheck the shared ACL and content version before every provider attempt and audio delivery.
  const checkBook = () => {
    // Fixed previews lack a book binding, but still require a live session through delivery.
    const current = requireCurrentUser(ctx, user);
    if (bookId === null) return;
    const book = readableBook(db, current, bookId);
    if (!book) {
      recordAudit(db, {
        actor_id: user.id, actor_username: user.username,
        action: AUDIT_ACTIONS.speakDenied, target: knownAuditBook(db, bookId), outcome: "denied",
      });
      throw new HttpError(404, "book not found");
    }
    requireBookWriteVersion(body.content_version, book);
    if (binding) ctx.reading.check(binding,{plan_revision_id:body.plan_revision_id});
  };
  checkBook();
  if (!ttsRouter) throw new HttpError(503, 'managed TTS is not configured');

  const maxChars = streaming ? 240 : 2000;
  const text = anchor ? resolveSpeechAnchor(db, anchor, maxChars) : typeof body.text === 'string' ? body.text.trim() : '';
  const chars = [...text].length;
  if (!text.trim() || chars > maxChars) throw new HttpError(400, `text must be 1–${maxChars} characters`);

  const personalLimit = config.ttsMonthlyCharLimit;
  const signal = responseSignal(res);
  const track = () => {
    recordAudit(db, { actor_id: user.id, actor_username: user.username,
      action: AUDIT_ACTIONS.speak, target: bookId, outcome: 'success', detail: `chars=${chars}` });
  };
  const selected = binding && anchor ? ctx.reading.resolve(binding,anchor,{plan_revision_id:body.plan_revision_id}).part : undefined;
  const reading = selected ? {start:selected.start,marks:selected.pronunciations}:undefined;
  const delivery = anchor && bookId ? ctx.deliveries?.observe(res, { userId: user.id, bookId, ordinal: anchor.chapter_ordinal }) : undefined;
  delivery?.queue();
  const request = { voiceId, bookId, userId: user.id, text, reading, rate, format, signal, personalLimit,
    preview: bookId === null, beforeAttempt: checkBook, observeDispatch: delivery?.dispatch };
  if (streaming && ttsRouter) {
    await ttsRouter.speakStream(request, (audio) => relayPcm(res, audio, signal, checkBook));
    track();
    return;
  }
  const result: SynthesisResult = await ttsRouter.speak(request);

  track();
  checkBook();
  replyAudio(res, result);
}
