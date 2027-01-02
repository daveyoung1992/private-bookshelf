import type { ApiAuth, AuthenticatedApi } from './apiAuth';
import { apiError, ApiError, PCM_STREAM_PATH, readAdminPreviewAudio, withRetryAfter } from './apiTransport';
import { apiUrl } from './config';
import { capturePlaybackDiagnosticEmitter } from './playbackQuality';
import {
  PCM_STREAM_FORMAT, type BookCastAvailability, type BookCastPlan, type BookCastPlanInput,
  type BookCastRangeInput, type SpeakOptions, type SpeechPlan, type SpeechPlanInput, type Voice,
} from './types';

export type BookCastPreparation = { ready: boolean; state: 'ready' | 'preparing' | 'unavailable' };
export type SpeakBookCastInput = BookCastRangeInput & {
  temporary_voice_id?: string; temporary_character_id?: string;
  cast_revision_id: string; playback_id: string; sentence_start: number; rate: number;
};

export function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const onAbort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function readBookCastPreparation(response: Response): Promise<BookCastPreparation> {
  const result: BookCastPreparation | null = await response.json().catch(() => null);
  if (!result || !['ready', 'preparing', 'unavailable'].includes(result.state) ||
      result.ready !== (result.state === 'ready')) {
    throw new ApiError(502, 'invalid cast preparation response');
  }
  return result;
}

function speechBody(options: SpeakOptions): Record<string, unknown> {
  const body: Record<string, unknown> = {
    ...(options.anchor ? {
      chapter_ordinal: options.anchor.chapter_ordinal,
      source: options.anchor.source,
      start: options.anchor.start,
      end: options.anchor.end,
      ...(options.anchor.playback_id !== undefined ? {
        playback_id: options.anchor.playback_id,
        plan_revision_id: options.anchor.plan_revision_id,
      } : {}),
    } : { text: options.text }),
    voice_id: options.voiceId,
    rate: options.rate ?? 1,
  };
  if (options.bookId) body['book_id'] = options.bookId;
  if (options.contentVersion) body['content_version'] = options.contentVersion;
  return body;
}

export class TtsApi {
  constructor(private readonly auth: AuthenticatedApi & Pick<ApiAuth, 'usesStorage'>) {}

  async voices(filters: { lang?: string; gender?: string; provider?: string } = {}): Promise<Voice[]> {
    // Query values are explicit filter fields only; no endpoint, key or token
    // can enter a request through this path.
    return (await this.auth.request<{ voices: Voice[] }>('/api/voices', {}, true, false, filters)).voices;
  }

  /** Returns audio bytes + content type. Never returns provider internals. */
  speak(options: SpeakOptions, onDispatch?: () => void): Promise<{ audio: ArrayBuffer; contentType: string; provider?: string }> {
    const body = speechBody(options);
    if (options.segmentId) body['segment_id'] = options.segmentId;
    return this.synthesize('/api/tts/speak', body, options.signal, onDispatch);
  }

  planSpeech(bookId: string, input: SpeechPlanInput, signal: AbortSignal): Promise<SpeechPlan> {
    const { content_version, playback_id, chapter_ordinal, source, start, end, voice_id, mode, plan_revision_id } = input;
    return this.auth.request(`/api/books/${encodeURIComponent(bookId)}/speech-plan`, {
      method: 'POST', signal, body: JSON.stringify({
        content_version, playback_id, chapter_ordinal, source, start, end, voice_id, mode, plan_revision_id,
      }),
    });
  }

  async streamSpeech(options: SpeakOptions): Promise<ReadableStream<Uint8Array> & { deliveryId?: string }> {
    const response = await this.synthesisResponse(PCM_STREAM_PATH, speechBody(options), options.signal);
    const contentType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
    if (!response.body || contentType !== 'application/octet-stream' ||
      response.headers.get('x-pbs-audio-format') !== PCM_STREAM_FORMAT) {
      void response.body?.cancel().catch(() => undefined);
      throw new Error('invalid PCM stream response');
    }
    const deliveryId = response.headers.get('x-pbs-delivery-id');
    if (deliveryId && Object.isExtensible(response.body)) Object.assign(response.body, { deliveryId });
    return response.body;
  }

  async preview(path: string, body: Record<string, unknown>, signal?: AbortSignal) {
    return readAdminPreviewAudio(await this.synthesisResponse(path, body, signal));
  }

  private async synthesisResponse(path: string, body: Record<string, unknown>, signal?: AbortSignal, onDispatch?: () => void) {
    let session = this.auth.getSession();
    if (session?.accessExpiresAt && session.accessExpiresAt - Date.now() < 5000) {
      session = await this.auth.refresh(session);
    }
    if (!session) throw new ApiError(401, 'authentication required');
    signal?.throwIfAborted();
    onDispatch?.();
    const response = await this.auth.fetchImpl(apiUrl(this.auth.host, path), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${session.accessToken}`,
      },
      body: JSON.stringify(body),
      signal,
      redirect: 'error',
    });
    if (!response.ok) {
      const error = withRetryAfter(await apiError(response, 'synthesis failed', path), response);
      // Legacy sessions lack an expiry. Renew for the next manual attempt only.
      if (response.status === 401 && this.auth.usesStorage && session.accessExpiresAt === undefined) {
        await this.auth.refresh(session).catch(() => null);
      }
      error.deliveryId = response.headers.get('x-pbs-delivery-id') ?? undefined;
      throw error;
    }
    return response;
  }

  private async synthesize(path: string, body: Record<string, unknown>, signal?: AbortSignal, onDispatch?: () => void) {
    return this.audioResult(await this.synthesisResponse(path, body, signal, onDispatch));
  }

  private async audioResult(response: Response) {
    const provider = response.headers.get('x-tts-provider');
    const localRate = response.headers.get('x-pbs-audio-rate') === 'client';
    const audioSource = response.headers.get('x-pbs-audio-source');
    const deliveryId = response.headers.get('x-pbs-delivery-id');
    return {
      ...(deliveryId ? { deliveryId } : {}),
      audio: await response.arrayBuffer(),
      contentType: response.headers.get('content-type') ?? 'application/octet-stream',
      ...(provider ? { provider } : {}),
      ...(localRate ? { localRate } : {}),
      ...(audioSource === 'shared' || audioSource === 'live' ? { cacheHit: audioSource === 'shared' } : {}),
    };
  }

  bookCast(bookId: string, signal?: AbortSignal): Promise<BookCastAvailability> {
    return this.auth.request(`/api/books/${encodeURIComponent(bookId)}/book-cast`, { signal, cache: 'no-store' });
  }

  async prepareBookCast(bookId: string, chapter: number, signal: AbortSignal): Promise<BookCastPreparation> {
    // Renew before dispatch if needed. An ambiguous POST must never be resent,
    // including after an authentication error.
    signal.throwIfAborted();
    let session = this.auth.getSession();
    if (session?.accessExpiresAt && session.accessExpiresAt - Date.now() < 5000) session = await this.auth.refresh(session);
    if (!session) throw new ApiError(401, 'authentication required');
    signal.throwIfAborted();
    return this.auth.request(`/api/books/${encodeURIComponent(bookId)}/cast/prepare`, {
      method: 'POST', body: JSON.stringify({ chapter_ordinal: chapter }), signal, cache: 'no-store', redirect: 'error',
    }, true, true, {}, readBookCastPreparation);
  }

  async bookCastPreparationStatus(bookId: string, chapter: number, signal: AbortSignal): Promise<BookCastPreparation> {
    signal.throwIfAborted();
    if (!this.auth.getSession()) throw new ApiError(401, 'authentication required');
    return this.auth.request(`/api/books/${encodeURIComponent(bookId)}/cast/prepare`, {
      method: 'GET', signal, cache: 'no-store', redirect: 'error',
    }, true, false, { chapter_ordinal: String(chapter) }, readBookCastPreparation);
  }

  planBookCast(bookId: string, input: BookCastPlanInput, signal: AbortSignal): Promise<BookCastPlan> {
    return this.auth.request(`/api/books/${encodeURIComponent(bookId)}/book-cast/plan`, {
      method: 'POST', body: JSON.stringify(input), signal,
    });
  }

  async speakBookCast(bookId: string, input: SpeakBookCastInput, signal: AbortSignal, onDispatch?: () => void) {
    const { content_version, chapter_ordinal, source, start, end, cast_revision_id, playback_id,
      sentence_start, rate, plan_revision_id, manifest_id } = input;
    const path = `/api/books/${encodeURIComponent(bookId)}/book-cast`;
    const body = { content_version, chapter_ordinal, source, start, end, cast_revision_id, playback_id,
      sentence_start, rate, plan_revision_id, manifest_id,
      temporary_voice_id: input.temporary_voice_id, temporary_character_id: input.temporary_character_id };
    const login = this.auth.getSession();
    const diagnostic = capturePlaybackDiagnosticEmitter();
    try {
      return await this.synthesize(`${path}/speak`, body, signal, onDispatch);
    } catch (error) {
      if (input.temporary_voice_id || !login || !plan_revision_id || !manifest_id || !(error instanceof ApiError)) throw error;
      const limited = error.status === 429 && error.code === 'rate_limit';
      const unavailable = error.status === 503 &&
        ['no_candidate', 'unavailable', 'capacity', 'provider_unavailable', 'timeout'].includes(error.code ?? '');
      if (!limited && !unavailable) throw error;
      // A background job may publish this exact clip while the provider cools down.
      // No second synthesis POST, including when the first dispatch was uncertain.
      signal.throwIfAborted();
      diagnostic?.('prefetch_failure');
      const deadline = Date.now() + 24_000;
      const retryAt = Date.now() + Math.min(18, error.retryAfterSeconds ?? 0) * 1000;
      const range = encodeURIComponent(JSON.stringify(body));
      for (const backoff of [500, 1000, 2000, 3000, 3000, 3000, 3000, 3000, 3000, 2000]) {
        signal.throwIfAborted();
        const untilReady = retryAt - Date.now();
        const delay = untilReady > 0 ? Math.min(backoff, untilReady + 150) : backoff;
        if (Date.now() + delay >= deadline) break;
        await abortableDelay(delay, signal);
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        const current = this.auth.getSession();
        if (!current || (login.loginId ? current.loginId !== login.loginId : current.refreshToken !== login.refreshToken)) {
          throw new ApiError(401, 'authentication required');
        }
        const readSignal = AbortSignal.any([signal, AbortSignal.timeout(Math.min(remaining, 5000))]);
        try {
          const result = await this.auth.request(`${path}/available-audio`, {
            method: 'GET', cache: 'no-store', redirect: 'error', signal: readSignal,
            headers: { 'X-PBS-Cast-Range': range },
          }, true, false, {}, async response => {
            if (response.status === 204) return null;
            if (response.status !== 200 || response.headers.get('x-pbs-audio-source') !== 'shared') throw error;
            return this.audioResult(response);
          });
          signal.throwIfAborted();
          if (result?.audio.byteLength) {
            diagnostic?.('inventory_recovery');
            // The GET found a recording, but the original playback request had to wait for it.
            return { ...result, cacheHit: false };
          }
        } catch (readError) {
          signal.throwIfAborted();
          if (readError instanceof ApiError && [401, 403, 409].includes(readError.status)) throw readError;
          if (!readSignal.aborted) break;
        }
      }
      throw error;
    }
  }

  async readingPlanAudition(bookId: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<{
    audio: Blob; expressionHeader: string | null; expressionReasonHeader: string | null;
  }> {
    const response = await this.synthesisResponse(`/api/admin/tts/books/${encodeURIComponent(bookId)}/reading-plan/audition`, body, signal);
    return { audio: await response.blob(), expressionHeader: response.headers.get('X-PBS-Expression'),
      expressionReasonHeader: response.headers.get('X-PBS-Expression-Reason') };
  }
}
