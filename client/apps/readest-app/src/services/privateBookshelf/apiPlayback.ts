import type { AuthenticatedApi } from './apiAuth';
import { ApiError, readBoundedWav } from './apiTransport';
import { apiUrl } from './config';
import { openProgressiveAudio } from './progressiveAudio';
import type { QualityBatch, QualityQuery, QualityReport, QualitySection } from './qualityTypes';
import type { Session } from './session';
import type { BookCastActivity, VirtualPart } from './types';

export type PlaybackSessionCreateInput = {
  playback_id: string; request_id: string; chapter_ordinal: number; content_version: number;
  reader_version: string; cast_revision_id: string; source: 'heading' | 'text'; offset: number;
  plan_revision_id?: string; manifest_id?: string;
};
export type PlaybackSessionCreateResponse = {
  delivery_id?: string;
  mode: string; reason?: string; sid?: string; process_generation?: string; duration_ms?: number; start_position_ms?: number;
  media_revision?: string;
  playback_id?: string; book_id?: string; chapter_ordinal?: number; content_version?: number; cast_revision_id?: string;
  plan_revision_id?: string; manifest_id?: string;
};
export type PlaybackProcessState = { state: string; process_generation: string };
export type PlaybackActivityInput = {
  sequence: number; state: 'playing' | 'paused' | 'completed' | 'ended';
  position_sample: number; played_ms: number; intervals: number[][]; rate: number;
};

export class PlaybackApi {
  constructor(private readonly auth: AuthenticatedApi) {}

  /** Run playback work only when this login has a stable cross-tab lock identity. */
  async withPlaybackLock<T>(key: string, work: (loginId: string) => Promise<T>): Promise<T | null> {
    const session = this.auth.getSession();
    const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
    if (!session?.loginId || !locks || typeof locks.request !== 'function') return null;
    const loginId = session.loginId;
    return await locks.request(`private-bookshelf:playback:${this.auth.host.baseUrl}:${loginId}:${key}`, async () => {
      if (this.auth.getSession()?.loginId !== loginId) return null;
      return await work(loginId);
    });
  }

  playbackLoginId(): string | null {
    const id = this.auth.getSession()?.loginId;
    return typeof id === 'string' && id.length > 0 ? id : null;
  }

  /** Telemetry must never refresh a login, retry a POST, or expose a bearer in a URL. */
  async reportPlaybackQuality(bookId: string, batch: QualityBatch, keepalive = false): Promise<void> {
    const session = this.auth.getSession();
    if (!session) return;
    const body = JSON.stringify(batch);
    if (new TextEncoder().encode(body).byteLength > 16 * 1024) throw new Error('quality batch too large');
    const response = await this.auth.fetchImpl(apiUrl(this.auth.host, `/api/books/${encodeURIComponent(bookId)}/playback-quality/batches`), {
      method: 'POST', redirect: 'error', cache: 'no-store', keepalive, signal: AbortSignal.timeout(5000),
      headers: { 'content-type': 'application/json', authorization: `Bearer ${session.accessToken}` }, body,
    });
    if (!response.ok) throw new ApiError(response.status, 'quality report unavailable');
  }

  adminPlaybackQuality(section: QualitySection, query: QualityQuery = {}, id?: string): Promise<QualityReport> {
    const params = Object.fromEntries(Object.entries(query).filter(([, value]) => value !== undefined && value !== '')
      .map(([key, value]) => [key, String(value)]));
    const suffix = id ? '/' + encodeURIComponent(id) : '';
    return this.auth.request(`/api/admin/playback-quality/${section}${suffix}`, { cache: 'no-store' }, true, false, params);
  }

  adminMarkPlaybackIncidentReviewed(id: string): Promise<{ reviewed_at: string }> {
    return this.auth.request(`/api/admin/playback-quality/incidents/${encodeURIComponent(id)}`, {
      method: 'PUT', cache: 'no-store', redirect: 'error', body: JSON.stringify({ reviewed: true }),
    });
  }

  createPlaybackSession(bookId: string, input: PlaybackSessionCreateInput, signal: AbortSignal): Promise<PlaybackSessionCreateResponse> {
    return this.auth.request(`/api/books/${encodeURIComponent(bookId)}/playback-sessions`, {
      method: 'POST', body: JSON.stringify(input), signal, cache: 'no-store', redirect: 'error',
    });
  }

  playbackTimeline(sid: string, cursor: number | undefined, signal: AbortSignal): Promise<{
    parts: VirtualPart[]; next_cursor: number | null;
  }> {
    return this.auth.request(`/api/playback-sessions/${encodeURIComponent(sid)}/timeline`, {
      signal, cache: 'no-store', redirect: 'error',
    }, true, false, { cursor: cursor === undefined ? undefined : String(cursor) });
  }

  // Resolve both methods on the caller so overrides also apply to delayed stream fallback.
  async playbackSource(
    sid: string, size: number, signal: AbortSignal,
    playback: Pick<PlaybackApi, 'playbackLoginId' | 'playbackAudio'>,
  ) {
    const login = playback.playbackLoginId();
    const fetchBlob = async (request: AbortSignal) => {
      if (login !== playback.playbackLoginId()) throw new Error('登录状态已变化。');
      const audio = await playback.playbackAudio(sid, request);
      if (login !== playback.playbackLoginId() || audio.size !== size) throw new Error('章节音频长度与时间轴不一致。');
      return audio;
    };
    if (login && typeof location !== 'undefined' && this.auth.host.baseUrl === location.origin) {
      const stream = await openProgressiveAudio(sid, size, signal, async refresh => {
        if (login !== playback.playbackLoginId()) return;
        if (refresh) {
          // Only the page's normal API client can refresh a login. A stale chapter cannot bind another login.
          await this.auth.request(`/api/playback-sessions/${encodeURIComponent(sid)}`, {
            cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(4500),
          });
        }
        const current = this.auth.getSession();
        return current?.loginId === login ? current.accessToken : undefined;
      }, fetchBlob);
      if (stream) return stream;
    }
    return fetchBlob(signal);
  }

  playbackAudio(sid: string, signal: AbortSignal): Promise<Blob> {
    return this.auth.request(`/api/playback-sessions/${encodeURIComponent(sid)}/audio`, {
      signal, cache: 'no-store', redirect: 'error',
    }, true, false, {}, readBoundedWav);
  }

  nextChapterAudio(sid: string, signal: AbortSignal): Promise<{ revision: string; audio: Blob } | null> {
    return this.auth.request(`/api/playback-sessions/${encodeURIComponent(sid)}/next-audio`, {
      signal, cache: 'no-store', redirect: 'error',
    }, true, false, {}, async response => {
      if (response.status === 204) return null;
      const revision = response.headers.get('X-Playback-Revision');
      if (!revision) {
        await response.body?.cancel();
        return null;
      }
      return { revision, audio: await readBoundedWav(response) };
    });
  }

  async postPlaybackActivity(sid: string, input: PlaybackActivityInput, signal?: AbortSignal): Promise<{
    ok: true; sequence?: number; expires_at?: number; completed?: boolean;
  }> {
    // The generic request helper discards Retry-After on errors. Only a rejected
    // credential can be refreshed here, never replay an uncertain delivery.
    const path = `/api/playback-sessions/${encodeURIComponent(sid)}/activity`;
    const session = this.auth.getSession();
    if (!session) throw new ApiError(401, 'authentication required');
    const send = (current: Session) => {
      signal?.throwIfAborted();
      if (current.loginId !== session.loginId || this.auth.getSession()?.loginId !== session.loginId) {
        throw new ApiError(401, 'login changed');
      }
      return this.auth.fetchImpl(apiUrl(this.auth.host, path), {
        method: 'POST', body: JSON.stringify(input), signal, cache: 'no-store', redirect: 'error',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${current.accessToken}` },
      });
    };
    let response = await send(session);
    if (response.status === 401) {
      const refreshed = await this.auth.refresh(session);
      if (refreshed) response = await send(refreshed);
    }
    if (!response.ok) {
      // A stalled error body must not turn a known denial into an ambiguous timeout.
      const code = response.status === 409 ? response.headers.get('X-Playback-Error') : null;
      const error = new ApiError(response.status, 'activity failed', code && /^[a-z_]{1,40}$/.test(code) ? code : undefined);
      void response.body?.cancel().catch(() => undefined);
      const retry = response.headers.get('retry-after')?.trim();
      if (retry) {
        const at = /^\d+$/.test(retry) ? Date.now() + Number(retry) * 1000 : Date.parse(retry);
        if (Number.isSafeInteger(at)) error.retryAtMs = at;
      }
      throw error;
    }
    return response.json();
  }

  async deletePlaybackSession(sid: string, signal?: AbortSignal): Promise<void> {
    await this.auth.request(`/api/playback-sessions/${encodeURIComponent(sid)}`, {
      method: 'DELETE', signal, cache: 'no-store', redirect: 'error',
    });
  }

  playbackProcessState(bookId: string, playbackId: string, signal?: AbortSignal): Promise<PlaybackProcessState> {
    return this.auth.request(`/api/books/${encodeURIComponent(bookId)}/listening-processes/${encodeURIComponent(playbackId)}`, {
      signal, cache: 'no-store', redirect: 'error',
    });
  }

  async closePlaybackProcess(bookId: string, playbackId: string, generation: string, signal?: AbortSignal): Promise<void> {
    await this.auth.request(`/api/books/${encodeURIComponent(bookId)}/listening-processes/${encodeURIComponent(playbackId)}`, {
      method: 'DELETE', headers: { 'if-match': generation }, signal, cache: 'no-store', redirect: 'error',
    });
  }

  async updateBookCastActivity(bookId: string, input: BookCastActivity, signal: AbortSignal): Promise<void> {
    await this.auth.request(`/api/books/${encodeURIComponent(bookId)}/book-cast/activity`, {
      method: 'POST', body: JSON.stringify(input), signal,
    });
  }
}
