import { getChapter } from '../db.ts';
import { readerCharacterId } from '../analysis/reader-character-id.ts';
import { DEFAULT_FORMAT } from '../tts/formats.ts';
import type { SynthesisResult } from '../tts/provider.ts';
import { ManagedTtsRoutingError, type ManagedSpeakRequest } from '../tts/managed-router.ts';
import { BookCastError, type BookCastRange } from '../tts/book-cast.ts';
import { AudioJobError, canonicalBoundaries } from '../tts/audio-jobs.ts';
import type { SharedAudio, SharedAudioKey } from '../tts/shared-audio.ts';
import { AUDIT_ACTIONS, recordAudit } from '../audit.ts';
import type { ReadingRange } from '../tts/reading-plan.ts';
import { atomic, physical, PlanConflict } from '../tts/reading-plan-store.ts';
import type { User } from '../types.ts';
import type { Ctx } from './context.ts';
import { HttpError, json, objectBody, replyAudio, responseSignal } from './io.ts';
import { requireCurrentUser } from './access.ts';
import { requireBook } from './book-access.ts';
import { validPlaybackId } from './playback.ts';

export function routePrepareCast(ctx: Ctx, method: string, bookId: string, user: User) {
  const { db, res, url } = ctx;
  const ordinal = method === 'POST' ? objectBody(ctx).chapter_ordinal : Number(url.searchParams.get('chapter_ordinal'));
  if (typeof ordinal !== 'number' || !Number.isSafeInteger(ordinal) || ordinal < 1 || !getChapter(db,bookId,ordinal)) {
    throw new HttpError(400, 'invalid_chapter');
  }
  let state = ctx.aiJobs.prepare(bookId,ordinal,method === 'POST' ? user.id : undefined);
  if (state === 'ready') {
    try {
      const token = ctx.bookCast.getSharedPlayback(user,bookId);
      ctx.bookCast.assertSharedCurrent(user,bookId,{...token,chapter_ordinal:ordinal});
    } catch (error) {
      if (!(error instanceof BookCastError)) throw error;
      state = 'unavailable';
    }
  }
  json(res,200,{ready:state === 'ready',state});
}

export function routeCastStatus(ctx: Ctx, bookId: string, user: User) {
  const { res } = ctx;
  const status = ctx.bookCast.getPlayback(user, bookId);
  if (status.reason === 'voice_unavailable') {
    const revision = ctx.bookCast.getSharedPlayback(user, bookId);
    if (ctx.sharedAudio.hasRevision({ ...revision, book_id: bookId })) {
      status.cast_revision_id = revision.cast_revision_id;
      status.ready = true;
      status.reason = null;
    }
  }
  json(res, 200, status);
}

export function routeCastActivity(ctx: Ctx, bookId: string, user: User) {
  const { db, res } = ctx;
  const activity = objectBody(ctx);
  const { playback_id, chapter_ordinal, content_version, cast_revision_id, state } = activity;
  if (!validPlaybackId(playback_id) || typeof chapter_ordinal !== 'number' || !Number.isSafeInteger(chapter_ordinal) ||
      chapter_ordinal < 1 || !getChapter(db, bookId, chapter_ordinal) || typeof content_version !== 'number' ||
      typeof cast_revision_id !== 'string' || (state !== 'playing' && state !== 'paused' && state !== 'completed' && state !== 'ended')) {
    throw new BookCastError('invalid_anchor', 400);
  }
  const token = { content_version, cast_revision_id };
  const process = ctx.playback.compat(ctx.req, bookId, user, playback_id, chapter_ordinal);
  atomic(db,()=>{
    const sessionId = process?.id ?? playback_id.toLowerCase();
    // A client-supplied playback ID alone must not create inventory demand.
    const hasLease = activity.sequence !== undefined && db.prepare(`SELECT 1 FROM tts_plan_sessions
      WHERE book_id=? AND user_id=? AND playback_id=? AND mode='cast' AND chapter_ordinal=?
        AND content_version=? AND cast_revision_id=? AND expires>?`)
      .get(bookId, user.id, playback_id.toLowerCase(), chapter_ordinal, content_version, cast_revision_id, Date.now());
    const progress = !hasLease ? undefined : ctx.playback.progress.report({
      book_id: bookId, user_id: user.id, session_id: sessionId, ordinal: chapter_ordinal, ...token,
    }, playback_id.toLowerCase(), state, activity, true);
    if (progress?.duplicate) return;
    if (state === 'completed') {
      const finished = progress?.covered && ctx.sharedAudio.finish(bookId, user.id, playback_id, chapter_ordinal, token);
      if (finished && process && typeof activity.manifest_id === 'string') {
        db.prepare('INSERT OR IGNORE INTO tts_plan_finished VALUES(?,?,?,?)').run(bookId, user.id, process.id, activity.manifest_id);
      }
    } else ctx.sharedAudio.touch(bookId, user.id, process?.id ?? playback_id, chapter_ordinal, token, state !== 'playing');
    ctx.reading.activity({bookId,userId:user.id,playbackId:playback_id,ordinal:chapter_ordinal,mode:'cast'},
      {plan_revision_id:activity.plan_revision_id,manifest_id:activity.manifest_id},cast_revision_id,state);
    ctx.bookCast.readerActivity(user, bookId, token, playback_id, chapter_ordinal, state);
  });
  json(res, 200, { ok: true });
}

function readCastRange(body: Record<string, unknown>, mode: 'plan' | 'speak' | 'available-audio'): BookCastRange {
  const speak = mode !== 'plan';
  const fields = new Set(['chapter_ordinal', 'source', 'start', 'end', 'content_version', 'cast_revision_id', 'playback_id']);
  fields.add('plan_revision_id');
  fields.add('manifest_id');
  if (!speak) { fields.add('plan_protocol'); fields.add('listening_process_id'); }
  if ((!speak && body.plan_protocol !== undefined && body.plan_protocol !== 1) ||
      (body.plan_protocol === 1 && !validPlaybackId(body.playback_id)) ||
      (body.plan_revision_id !== undefined && typeof body.plan_revision_id !== 'string') ||
      (body.manifest_id != null && typeof body.manifest_id !== 'string')) throw new BookCastError('invalid_anchor',400);
  if (speak) for (const key of ['rate', 'sentence_start']) fields.add(key);
  if (mode === 'speak') for (const key of ['temporary_voice_id', 'temporary_character_id']) fields.add(key);
  const { chapter_ordinal, source, start, end, content_version, cast_revision_id } = body;
  if (Object.keys(body).some((key) => !fields.has(key)) ||
      typeof chapter_ordinal !== 'number' || typeof start !== 'number' || typeof end !== 'number' ||
      typeof content_version !== 'number' || (source !== 'heading' && source !== 'text') ||
      (cast_revision_id !== undefined && typeof cast_revision_id !== 'string')) {
    throw new BookCastError('invalid_anchor', 400);
  }
  return { chapter_ordinal, source, start, end, content_version,
    cast_revision_id: typeof cast_revision_id === 'string' ? cast_revision_id : undefined };
}

function readTemporaryCast(body: Record<string, unknown>) {
  const { temporary_voice_id, temporary_character_id } = body;
  if (temporary_voice_id === undefined && temporary_character_id === undefined) return;
  const validId = (id: unknown): id is string => typeof id === 'string' && id.length > 0 && id.length <= 200 && id.trim() === id;
  if (!validId(temporary_voice_id) || !validId(temporary_character_id)) throw new BookCastError('invalid_anchor', 400);
  return { voiceId: temporary_voice_id, characterId: temporary_character_id };
}

function readAvailableCastInput(ctx: Ctx): Record<string, unknown> {
  const header = ctx.req.headers['x-pbs-cast-range'];
  if (typeof header !== 'string' || ctx.url.search) throw new BookCastError('invalid_anchor', 400);
  let input: unknown;
  try { input = JSON.parse(decodeURIComponent(header)); }
  catch { throw new BookCastError('invalid_anchor', 400); }
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new BookCastError('invalid_anchor', 400);
  const body = input as Record<string, unknown>;
  if (typeof body.plan_revision_id !== 'string' || !body.plan_revision_id ||
      typeof body.manifest_id !== 'string' || !body.manifest_id) {
    throw new BookCastError('invalid_anchor', 400);
  }
  return body;
}

export async function routeBookCast(ctx: Ctx, bookId: string, user: User, mode: 'plan' | 'speak' | 'available-audio') {
  const { req, res, db, ttsSettings, ttsRouter, bookCast, castPlayback, sharedAudio, castAudio } = ctx;
  const availableOnly = mode === 'available-audio';
  const body = availableOnly ? readAvailableCastInput(ctx) : objectBody(ctx);
  const range = readCastRange(body, mode);
  const temporary = readTemporaryCast(body);
  const publicCharacterId = (id: string | null) => id === null ? null : readerCharacterId(bookId, id);
  const { playback_id,plan_revision_id,manifest_id } = body;
  const binding = {bookId,userId:user.id,playbackId:typeof playback_id==='string'?playback_id:'',ordinal:range.chapter_ordinal,mode:'cast' as const};
  const claim = {plan_revision_id,manifest_id};
  const requested = {...range,source:range.source!} as ReadingRange;
  if (mode === 'plan') {
    if (playback_id !== undefined && !validPlaybackId(playback_id)) throw new BookCastError('invalid_anchor', 400);
    const modern = body.plan_protocol===1;
    if (modern && range.cast_revision_id!==undefined && plan_revision_id===undefined) throw new PlanConflict();
    if (body.listening_process_id !== undefined && !modern) throw new BookCastError('invalid_anchor', 400);
    const prepare = () => {
      const process = ctx.playback.compat(req, bookId, user, binding.playbackId, range.chapter_ordinal, body.listening_process_id);
      const plan = bookCast.planReaderChapter(user, bookId, range, binding.playbackId || undefined);
      const analysisId = bookCast.getSharedPlayback(user,bookId).analysis_revision_id;
      const page = ctx.reading.open(binding,requested,claim,modern,{id:plan.cast_revision_id,cacheable:plan.cacheable,analysisId});
      if (binding.playbackId) sharedAudio.touch(bookId, user.id, process?.id ?? binding.playbackId, range.chapter_ordinal, plan);
      return { plan, page, process };
    };
    const { plan, page, process } = body.listening_process_id === undefined ? prepare() : atomic(db, prepare);
    const revisions = modern ? {...(process && {process_generation: process.generation}),plan_protocol:1,plan_revision_id:page.plan.id,manifest_id:page.manifest?.id??null} : {};
    if (page.plan.origin!=='legacy') {
      json(res,200,{...plan,...revisions,parts:page.parts.map(({start,end,character_id,pause_after_ms})=>({start,end,
        character_id:plan.cacheable?publicCharacterId(character_id):null,...(pause_after_ms !== undefined && { pause_after_ms })})),next_offset:page.next_offset});
      return;
    }
    const chapter = getChapter(db, bookId, range.chapter_ordinal)!;
    const text = plan.source === 'heading' ? chapter.title : chapter.text;
    const { book } = requireBook(ctx, bookId);
    const storageChapter = binding.playbackId ? sharedAudio.playbackChapter(plan, user.id, process?.id ?? binding.playbackId) : plan;
    const cached = plan.cacheable ? sharedAudio.cachedRanges({
      ...storageChapter, start: range.start, end: plan.next_offset ?? range.end,
    }) : [];
    const pageEnd = plan.next_offset ?? range.end;
    const audible = /[\p{L}\p{N}\p{S}]/u;
    const parts = cached.length === 0 ? canonicalBoundaries(text, plan, book.language) : plan.parts.flatMap((part) => {
      // Reuse recordings at generation boundaries. A leading or trailing
      // punctuation difference must not require fresh synthesis or repeat speech.
      const result = [];
      let cursor = part.start;
      const gap = (end: number) => canonicalBoundaries(text, {
        source: plan.source, parts: [{ start: cursor, end, character_id: part.character_id }],
      }, book.language);
      for (const clip of cached) {
        if (clip.end <= cursor || clip.start >= part.end) continue;
        if (clip.start < cursor && (cursor !== range.start || audible.test(text.slice(clip.start, cursor)))) continue;
        if (clip.end > part.end && (part.end !== pageEnd || audible.test(text.slice(part.end, clip.end)))) continue;
        if (clip.start > cursor) result.push(...gap(clip.start));
        result.push({ ...clip, character_id: part.character_id });
        cursor = clip.end;
      }
      if (cursor < part.end) result.push(...gap(part.end));
      return result;
    });
    json(res, 200, { ...plan, ...revisions, parts: parts.map(({ character_id, ...part }) => ({
      ...part, character_id: plan.cacheable ? publicCharacterId(character_id) : null,
    })) });
    return;
  }
  const process = ctx.playback.compat(req, bookId, user, binding.playbackId, range.chapter_ordinal);
  const { rate, sentence_start } = body;
  if (!range.cast_revision_id || !validPlaybackId(playback_id) ||
      typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0.5 || rate > 2 ||
      typeof sentence_start !== 'number' || !Number.isSafeInteger(sentence_start) || sentence_start < 0 || sentence_start >= range.end) {
    throw new BookCastError('invalid_anchor', 400);
  }
  const token = { content_version: range.content_version, cast_revision_id: range.cast_revision_id };
  const result = bookCast.resolveReaderSegment(user, bookId, { ...range, ...token }, playback_id);
  const part = result.parts[0];
  if (!part || result.parts.length !== 1 || result.next_offset !== null || !part.text.trim() ||
      (sentence_start > range.start && /[\p{L}\p{N}\p{S}]/u.test(part.text.slice(0, sentence_start - range.start)))) {
    throw new BookCastError('invalid_anchor', 400);
  }
  // Require an existing authorized plan for overrides; implicit legacy resolution can create shared inventory.
  if (temporary) ctx.reading.check(binding, claim, token.cast_revision_id);
  const target = ctx.reading.resolve(binding,requested,claim,{id:token.cast_revision_id,cacheable:result.cacheable,
    analysisId:bookCast.getSharedPlayback(user,bookId).analysis_revision_id});
  const selected=target.part;
  if (selected && result.cacheable && selected.character_id!==part.character_id) throw new BookCastError('invalid_anchor',400);
  if (temporary && (!result.cacheable || publicCharacterId(part.character_id) !== temporary.characterId ||
      (target.plan.origin !== 'legacy' && selected?.character_id !== part.character_id))) {
    throw new BookCastError('invalid_anchor', 400);
  }
  if (!temporary && target.manifest && result.cacheable) bookCast.applyManifestCast(target.manifest.id, result);
  const beforeAttempt = () => {
    const current = requireCurrentUser(ctx, user);
    if (process) ctx.playback.compat(req, bookId, current, playback_id, range.chapter_ordinal);
    bookCast.assertReaderCurrent(current, bookId, token, playback_id, range.chapter_ordinal);
    if (temporary || plan_revision_id!==undefined) ctx.reading.check(binding,claim,token.cast_revision_id);
    if (temporary && !ttsSettings.resolveTarget(temporary.voiceId, { bookId, format: DEFAULT_FORMAT })?.candidates.length) {
      throw new BookCastError('invalid_voice', 400);
    }
  };
  const observeDelivery = () => {
    const delivery = ctx.deliveries?.observe(res, { userId: user.id, bookId, ordinal: range.chapter_ordinal });
    if (!temporary && target.manifest && !target.temporary) delivery?.clip(target.manifest.id, result.source, range.start, range.end);
    return delivery;
  };
  const delivery = availableOnly ? undefined : observeDelivery();
  const text = selected ? part.text : part.text.trim();
  const liveRequest = () => ({
    voiceId: temporary?.voiceId ?? part.voice_id, bookId, userId: user.id, text, rate: 1, format: DEFAULT_FORMAT,
    ...(selected && { reading: { start: selected.start, marks: selected.pronunciations,
      ...(selected.expression && { expression: selected.expression, softenExclamations: selected.softenExclamations }) } }),
    signal: responseSignal(res), beforeAttempt, personalLimit: ctx.config.ttsMonthlyCharLimit, observeDispatch: delivery?.dispatch,
  } satisfies ManagedSpeakRequest);
  const onSynthesis = () => {
    recordAudit(db, { actor_id: user.id, actor_username: user.username, action: AUDIT_ACTIONS.speak,
      target: bookId, outcome: 'success', detail: `chars=${[...text].length}; mode=cast${temporary ? '; temporary_voice=true' : ''}` });
  };
  if (temporary) {
    if (!ttsRouter) throw new HttpError(503, 'managed TTS is not configured');
    beforeAttempt();
    delivery?.queue();
    // Use reader-visible routing only, without shared audio or cast playback affinity.
    const audio = await ttsRouter.speak(liveRequest());
    onSynthesis();
    beforeAttempt();
    res.setHeader('X-PBS-Audio-Rate', 'client');
    res.setHeader('X-PBS-Audio-Source', 'live');
    replyAudio(res, audio);
    return;
  }
  const key: SharedAudioKey = { ...token, ...(target.manifest && physical(target.manifest)), book_id: bookId, chapter_ordinal: range.chapter_ordinal, source: result.source,
    start: range.start, end: range.end };
  const affinity = JSON.stringify([user.id, bookId, result.cast_revision_id, playback_id, range.chapter_ordinal]);
  const role = part.voice_id === result.narration_voice_id ? null : part.character_id;
  const roleKey = JSON.stringify(role);
  const previous = castPlayback.get(affinity, roleKey);
  const origin=selected?.sentence_start??sentence_start;
  const sentence = range.source === 'heading' ? -origin - 1 : origin;
  const retainVoice = !!previous && (result.fallback === 'hold' ||
    (range.start > origin && previous.sentenceStart === sentence));
  const canUseVoice = (voice: string | null) => !retainVoice || previous?.voiceId === voice;
  const send = (audio: SynthesisResult, actualVoiceId: string | null, cacheHit: boolean) => {
    beforeAttempt();
    if (actualVoiceId) castPlayback.put(affinity, roleKey, { voiceId: actualVoiceId, sentenceStart: sentence });
    res.setHeader('X-PBS-Audio-Rate', 'client');
    if (cacheHit) (availableOnly ? observeDelivery() : delivery)?.shared();
    res.setHeader('X-PBS-Audio-Source', cacheHit ? 'shared' : 'live');
    replyAudio(res, audio);
  };
  const storageKey = sharedAudio.playbackChapter(key, user.id, process?.id ?? playback_id);
  let cached: ReturnType<SharedAudio['get']> = null;
  if (result.cacheable && !target.temporary) {
    try { cached = sharedAudio.get(storageKey); }
    catch (error) {
      if (!availableOnly || !(error instanceof Error) || error.message !== 'audio_corrupt') throw error;
    }
  }
  if (cached) {
    const preserveCache = cached.record.inherited || cached.record.voice_independent;
    if (preserveCache || canUseVoice(cached.record.actual_voice_id)) {
      const release = () => { res.off('finish', release); res.off('close', release); cached.release(); };
      res.once('finish', release);
      res.once('close', release);
      try {
        send({ audio: cached.audio, contentType: cached.contentType, provider: cached.record.provider ?? 'shared' },
          preserveCache ? null : cached.record.actual_voice_id, true);
      } catch (error) { release(); throw error; }
      return;
    }
    cached.release();
  }

  if (availableOnly) {
    beforeAttempt();
    res.writeHead(204, { 'cache-control': 'no-store' });
    res.end();
    return;
  }

  if (!ttsRouter) throw new HttpError(503, 'managed TTS is not configured');
  const pinned = result.cacheable === false ? undefined : sharedAudio.chapterVoice(storageKey, roleKey)?.actual_voice_id;
  const request = {
    ...liveRequest(), castAssigned: true,
    ...(part.character_id && { castTarget: { publicationId: result.requirementId ?? token.cast_revision_id, characterId: part.character_id } }),
    preferredVoiceId: previous?.voiceId ?? pinned, keepVoice: retainVoice, recoverClip: () => null,
  } satisfies ManagedSpeakRequest;
  delivery?.queue();
  const candidates = ttsSettings.resolveTarget(part.voice_id, { admin: true })?.candidates
    .filter(({ account }) => ttsSettings.canSendBook(bookId, account.id)) ?? [];
  if (castAudio && !target.temporary && target.manifest?.state==='active' && storageKey.cast_revision_id === key.cast_revision_id && result.cacheable !== false && !cached &&
      (!retainVoice || pinned === previous?.voiceId) &&
      candidates.some(({ account }) => account.allowStorage)) {
    try {
      const { audio, cacheHit } = await castAudio.generateShared(key, role, request, onSynthesis);
      if (!canUseVoice(audio.actualVoiceId)) throw new AudioJobError('voice_pin_mismatch', 409);
      send(audio, audio.actualVoiceId, cacheHit);
      return;
    } catch (error) {
      // Only a pre-dispatch rejection may select a non-storing real-time candidate.
      if (!(error instanceof ManagedTtsRoutingError) || error.code !== 'no_candidate' ||
          !candidates.some(({ account }) => !account.allowStorage)) throw error;
    }
  }
  const audio = await ttsRouter.speak(request);
  onSynthesis();
  send(audio, audio.actualVoiceId, false);
}
