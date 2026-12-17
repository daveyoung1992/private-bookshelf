import { afterEach, describe, expect, it, vi } from 'vitest';
import { PrivateBookshelfApi, MAX_VIRTUAL_AUDIO_BYTES } from '@/services/privateBookshelf/api';
import { PlaybackSession } from '@/services/privateBookshelf/playbackSession';

const generation = '"generation-7"';
const part = {
  index: 0, source: 'text' as const, start: 0, end: 5, sentence_start: 0, start_sample: 0, end_sample: 24_000,
};

function mockNavigator() {
  vi.stubGlobal('navigator', {
    locks: { request: vi.fn(async (_name: string, callback: () => Promise<unknown>) => callback()) },
  });
}

function audioResponse(length = 4): Response {
  return new Response(new Uint8Array(length), {
    status: 200, headers: { 'content-type': 'audio/wav', 'content-length': String(length) },
  });
}

function setup(options: {
  create?: (body: Record<string, unknown>, signal: AbortSignal) => Promise<Response> | Response;
  durationMs?: number;
  audio?: () => Response;
  activity?: (body: Parameters<PrivateBookshelfApi['postPlaybackActivity']>[1]) => Response | Promise<Response>;
  mode?: string;
} = {}) {
  mockNavigator();
  const calls: { url: URL; init: RequestInit | undefined }[] = [];
  const api = new PrivateBookshelfApi({
    host: { baseUrl: 'https://books.example.test' },
    session: () => ({ accessToken: 'access', refreshToken: 'refresh', loginId: 'login-1' }),
    fetchImpl: async (input, init) => {
      const url = new URL(String(input));
      calls.push({ url, init });
      if (url.pathname === '/api/books/book/playback-sessions') {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return options.create?.(body, init?.signal as AbortSignal) ?? Response.json({
          mode: options.mode ?? 'virtual', sid: 'sid-1', process_generation: generation,
          duration_ms: options.durationMs ?? 1000, start_position_ms: 250, expires_at: Date.now() + 360_000,
          playback_id: body['playback_id'], book_id: 'book', chapter_ordinal: body['chapter_ordinal'],
          content_version: body['content_version'], cast_revision_id: body['cast_revision_id'],
        });
      }
      if (url.pathname === '/api/playback-sessions/sid-1/timeline') {
        if (!url.searchParams.has('cursor')) return Response.json({ parts: [part], next_cursor: 4 });
        return Response.json({ parts: [{ ...part, index: 1, start: 5, end: 10, sentence_start: 5, start_sample: 24_000, end_sample: 48_000 }], next_cursor: null });
      }
      if (url.pathname === '/api/playback-sessions/sid-1/audio') return options.audio?.() ?? audioResponse();
      if (url.pathname === '/api/playback-sessions/sid-1/activity') {
        const body = JSON.parse(String(init?.body));
        return options.activity?.(body) ?? Response.json({ ok: true, sequence: body.sequence, expires_at: Date.now() + 600_000 });
      }
      if (url.pathname === '/api/playback-sessions/sid-1') return new Response(null, { status: 200 });
      if (url.pathname.startsWith('/api/books/book/listening-processes/')) {
        if (init?.method === 'DELETE') return new Response(null, { status: 200 });
        return Response.json({ state: 'open', process_generation: generation });
      }
      if (url.pathname === '/api/books/book/book-cast/plan') {
        return Response.json({ process_generation: generation, parts: [] });
      }
      throw new Error(`unexpected request ${init?.method} ${url.pathname}`);
    },
  });
  return { api, calls };
}

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('PlaybackSession', () => {
  it('creates an authenticated, no-store session, pages the timeline, and returns WAV seconds', async () => {
    const { api, calls } = setup();
    const session = new PlaybackSession(api, 'book', 'v12:content-hash');
    const result = await session.open(3, 'cast-r1', 'text', 17, new AbortController().signal);

    expect(result).toMatchObject({ sid: 'sid-1', duration: 1, start: 0.25, audio: expect.any(Blob) });
    expect(result?.parts.map(({ index }) => index)).toEqual([0, 1]);
    const create = calls.find(({ url }) => url.pathname.endsWith('/playback-sessions'))!;
    expect(JSON.parse(String(create.init?.body))).toMatchObject({
      playback_id: session.processId,
      request_id: expect.any(String),
      chapter_ordinal: 3,
      content_version: 12,
      reader_version: 'v12:content-hash',
      cast_revision_id: 'cast-r1', source: 'text', offset: 17,
    });
    expect(new Headers(create.init?.headers).get('authorization')).toBe('Bearer access');
    expect(create.init).toMatchObject({ method: 'POST', cache: 'no-store', redirect: 'error' });
    expect(calls.filter(({ url }) => url.pathname.endsWith('/timeline'))).toHaveLength(2);
    expect(calls.find(({ url }) => url.pathname.endsWith('/audio'))?.init).toMatchObject({ cache: 'no-store', redirect: 'error' });

    await session.activity('playing', 1200, 500, [[0, 1200]], 1.5);
    const activity = calls.find(({ url }) => url.pathname.endsWith('/activity'))!;
    expect(JSON.parse(String(activity.init?.body))).toEqual({
      sequence: 1, state: 'playing', position_sample: 1200, played_ms: 500, intervals: [[0, 1200]], rate: 1.5,
    });
    await session.close();
    const close = calls.find(({ url, init }) => url.pathname.includes('/listening-processes/') && init?.method === 'DELETE')!;
    expect(new Headers(close.init?.headers).get('if-match')).toBe(generation);
  });

  it('aborts and drops older activity before sending the stopped position', async () => {
    const { api } = setup();
    const session = new PlaybackSession(api, 'book', 'v1:hash');
    await session.open(1, 'cast', 'text', 0, new AbortController().signal);
    const late = Promise.withResolvers<{ ok: true }>();
    const send = vi.spyOn(api, 'postPlaybackActivity').mockResolvedValue({ ok: true }).mockReturnValueOnce(late.promise);
    const start = session.activity('playing', 0, 0, [], 2);
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    const heartbeat = session.activity('playing', 12_000, 250, [[0, 12_000]], 2);
    const end = session.activity('ended', 24_000, 500, [[0, 24_000]], 2);
    await session.close();
    await Promise.all([start, heartbeat, end]);
    expect(send.mock.calls[0]?.[2]?.aborted).toBe(true);
    expect(send.mock.calls.map(([, activity]) => [activity.state, activity.sequence])).toEqual([
      ['playing', 1], ['ended', 3],
    ]);
    late.resolve({ ok: true });
  });

  it.each(['playing', 'paused', 'heartbeat', 'completed'] as const)('handles %s timeout, 429, 5xx and lost receipts without automatic repeats', async phase => {
    vi.useFakeTimers();
    for (const fault of ['timeout', 'lost', 429, 503] as const) {
      const late = Promise.withResolvers<Response>();
      const failAt = phase === 'playing' ? 1 : 2;
      const { api } = setup({ activity: body => {
        if (body.sequence !== failAt) return Response.json({ ok: true, sequence: body.sequence, expires_at: Date.now() + 400_000 });
        if (fault === 'timeout') return late.promise;
        if (fault === 'lost') throw new TypeError('response lost');
        return new Response(null, { status: fault, headers: fault === 429 ? { 'Retry-After': '30' } : {} });
      } });
      const session = new PlaybackSession(api, 'book', 'v1:hash');
      const media = await session.open(1, 'cast', 'text', 0, new AbortController().signal);
      const send = vi.spyOn(api, 'postPlaybackActivity');
      if (failAt === 2) await session.activity('playing', 0, 0, []);
      const expires = media!.expiresAt();
      const report = session.activity(phase === 'heartbeat' ? 'playing' : phase, 100, 10, [[0, 100]]);
      await vi.advanceTimersByTimeAsync(10_001);
      expect(await report).toBeUndefined();
      expect(media!.expiresAt()).toBe(expires);
      late.resolve(Response.json({ ok: true, completed: true, sequence: failAt, expires_at: Date.now() + 900_000 }));
      await vi.advanceTimersByTimeAsync(1);
      expect(media!.expiresAt()).toBe(expires);
      expect(send).toHaveBeenCalledTimes(failAt);
      if (phase === 'completed') {
        await session.activity('completed', 100, 10, [[0, 100]]);
        expect(send).toHaveBeenCalledTimes(2);
        continue;
      }
      if (fault === 429) {
        await session.activity('playing', 100, 10, []);
        expect(send).toHaveBeenCalledTimes(failAt);
        await vi.advanceTimersByTimeAsync(20_000);
        expect(send).toHaveBeenCalledTimes(failAt);
      }
      await session.activity('playing', 300, 15, [[200, 300]]);
      expect(send).toHaveBeenCalledTimes(failAt + 1);
      expect(send.mock.lastCall?.[1]).toMatchObject({ played_ms: 15, intervals: [[0, 100], [200, 300]] });
      expect(media!.expiresAt()).toBe(Date.now() + 400_000);
    }
  });

  it('counts a blocked heartbeat against the terminal deadline and never sends a delayed completion', async () => {
    vi.useFakeTimers();
    const gate = Promise.withResolvers<Response>();
    const { api } = setup({ activity: () => gate.promise });
    const session = new PlaybackSession(api, 'book', 'v1:hash');
    await session.open(1, 'cast', 'text', 0, new AbortController().signal);
    const send = vi.spyOn(api, 'postPlaybackActivity');
    const heartbeat = session.activity('playing', 100, 5, [[0, 100]]);
    await vi.advanceTimersByTimeAsync(0);
    const completion = session.activity('completed', 200, 10, [[100, 200]]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await completion).toBeUndefined();
    expect(await heartbeat).toBeUndefined();
    gate.resolve(Response.json({ ok: true, completed: true }));
    await vi.advanceTimersByTimeAsync(1000);
    expect(send).toHaveBeenCalledOnce();
  });

  it('refreshes a rejected credential once and preserves the activity identity', async () => {
    const payload = { sequence: 7, state: 'completed' as const, position_sample: 10, played_ms: 1, intervals: [[0, 10]], rate: 1 };
    let session = { loginId: 'login', accessToken: 'expired', refreshToken: 'old' };
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ access_token: 'new', refresh_token: 'rotated' }))
      .mockResolvedValueOnce(Response.json({ ok: true, sequence: 7, completed: false }));
    const api = new PrivateBookshelfApi({ host: { baseUrl: 'https://books.example.test' }, session: () => session,
      onSessionRefreshed: updated => { session = { ...session, ...updated }; }, fetchImpl });
    await expect(api.postPlaybackActivity('sid', payload)).resolves.toMatchObject({ completed: false });
    expect(fetchImpl.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
      '/api/playback-sessions/sid/activity', '/api/auth/refresh', '/api/playback-sessions/sid/activity',
    ]);
    expect(fetchImpl.mock.calls[0]?.[1]?.body).toBe(fetchImpl.mock.calls[2]?.[1]?.body);
    expect(new Headers(fetchImpl.mock.calls[2]?.[1]?.headers).get('authorization')).toBe('Bearer new');
  });

  it('coalesces concurrent events and carries the 257th disjoint range to the next report', async () => {
    const { api } = setup();
    const session = new PlaybackSession(api, 'book', 'v1:hash');
    await session.open(1, 'cast', 'text', 0, new AbortController().signal);
    const gate = Promise.withResolvers<{ ok: true; sequence: number; expires_at: number }>();
    const send = vi.spyOn(api, 'postPlaybackActivity').mockReturnValueOnce(gate.promise);
    const first = session.activity('playing', 0, 0, []);
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    const intervals = Array.from({ length: 257 }, (_, i) => [2 * i, 2 * i + 1]);
    const heartbeat = session.activity('playing', 513, 30, intervals);
    const pause = session.activity('paused', 513, 30, [[0, 1]]);
    expect(send).toHaveBeenCalledOnce();
    gate.resolve({ ok: true, sequence: 1, expires_at: Date.now() + 600_000 });
    await Promise.all([first, heartbeat, pause]);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]?.[1]).toMatchObject({ sequence: 3, state: 'paused', intervals: intervals.slice(0, 256) });
    await session.activity('playing', 513, 30, []);
    expect(send.mock.lastCall?.[1].intervals).toEqual([[512, 513]]);
  });

  it.each(['playing', 'completed'] as const)('rejects %s from 409 headers even if the body never finishes', async state => {
    vi.useFakeTimers();
    const cancel = vi.fn();
    const { api } = setup({ activity: () => new Response(new ReadableStream({ cancel }), {
      status: 409, headers: { 'X-Playback-Error': 'content_changed' },
    }) });
    const session = new PlaybackSession(api, 'book', 'v1:hash');
    await session.open(1, 'cast', 'text', 0, new AbortController().signal);
    const refused = vi.fn();
    const result = session.activity(state, 0, 0, []).catch(refused);
    await vi.advanceTimersByTimeAsync(0);
    expect(refused).toHaveBeenCalledWith(expect.objectContaining({ status: 409, code: 'content_changed' }));
    expect(cancel).toHaveBeenCalledOnce();
    await result;
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['playing', 'completed'] as const)('keeps an expired %s lease fatal without a dispatched successor', async state => {
    const { api } = setup({ activity: () => new Response(null, {
      status: 409, headers: { 'X-Playback-Error': 'session_expired' },
    }) });
    const session = new PlaybackSession(api, 'book', 'v1:hash');
    await session.open(1, 'cast', 'text', 0, new AbortController().signal);
    const lock = Promise.withResolvers<void>();
    vi.stubGlobal('navigator', { locks: { request: async (_key: string, work: () => Promise<unknown>) => {
      await lock.promise;
      return work();
    } } });
    const controller = new AbortController();
    const pending = session.open(2, 'cast', 'text', 0, controller.signal);
    await expect(session.activity(state, 0, 0, [])).rejects.toMatchObject({ status: 409, code: 'session_expired' });
    controller.abort();
    lock.resolve();
    expect(await pending).toBeNull();
  });

  it.each([403, 404, 409])('stops on explicit refusal %i without converting it to completion', async status => {
    const { api } = setup({ activity: () => new Response(null, { status }) });
    const session = new PlaybackSession(api, 'book', 'v1:hash');
    await session.open(1, 'cast', 'text', 0, new AbortController().signal);
    const send = vi.spyOn(api, 'postPlaybackActivity');
    await expect(session.activity('playing', 0, 0, [])).rejects.toMatchObject({ status });
    await expect(session.activity('completed', 100, 10, [[0, 100]])).rejects.toMatchObject({ status });
    expect(send).toHaveBeenCalledOnce();
  });

  it('rechecks playback intent after the cross-tab lock is granted', async () => {
    const { api, calls } = setup();
    const gate = Promise.withResolvers<void>();
    vi.stubGlobal('navigator', { locks: { request: async (_key: string, work: () => Promise<unknown>) => {
      await gate.promise;
      return work();
    } } });
    let advancing = true;
    const session = new PlaybackSession(api, 'book', 'v1:hash');
    const pending = session.open(2, 'cast', 'text', 0, new AbortController().signal, true, undefined, false, () => advancing);
    advancing = false;
    gate.resolve();
    expect(await pending).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it('returns null before any request when loginId or Web Locks are missing', async () => {
    vi.stubGlobal('navigator', {});
    const api = new PrivateBookshelfApi({ host: { baseUrl: 'https://books.example.test' },
      session: () => ({ accessToken: 'a', refreshToken: 'r', loginId: 'login-1' }), fetchImpl: vi.fn() });
    const result = await new PlaybackSession(api, 'book', 'v1:hash').open(1, 'cast', 'text', 0, new AbortController().signal);
    expect(result).toBeNull();

    mockNavigator();
    const noLogin = new PrivateBookshelfApi({ host: { baseUrl: 'https://books.example.test' },
      session: () => ({ accessToken: 'a', refreshToken: 'r' }), fetchImpl: vi.fn() });
    expect(await new PlaybackSession(noLogin, 'book', 'v1:hash').open(1, 'cast', 'text', 0, new AbortController().signal)).toBeNull();
  });

  it('closes an overlong virtual lease and falls back without fetching its audio', async () => {
    const { api, calls } = setup({ durationMs: MAX_VIRTUAL_AUDIO_BYTES / 48 + 1 });
    const session = new PlaybackSession(api, 'book', 'v1:hash');
    expect(await session.open(1, 'cast', 'text', 0, new AbortController().signal)).toBeNull();
    expect(calls.some(({ url }) => url.pathname.endsWith('/audio'))).toBe(false);
    expect(calls.some(({ url, init }) => url.pathname.endsWith('/sid-1') && init?.method === 'DELETE')).toBe(true);
    await session.close();
  });

  it('closes and falls back when Content-Length exceeds the hard byte bound', async () => {
    const { api, calls } = setup({ audio: () => new Response(new Uint8Array(), {
      status: 200, headers: { 'content-type': 'audio/wav', 'content-length': String(MAX_VIRTUAL_AUDIO_BYTES + 1) },
    }) });
    const session = new PlaybackSession(api, 'book', 'v1:hash');
    expect(await session.open(1, 'cast', 'text', 0, new AbortController().signal)).toBeNull();
    expect(calls.some(({ url, init }) => url.pathname.endsWith('/sid-1') && init?.method === 'DELETE')).toBe(true);
    await session.close();
  });

  it('does not attempt virtual requests for segmented mode and exposes mode_disabled', async () => {
    const { api, calls } = setup({ mode: 'segmented' });
    const session = new PlaybackSession(api, 'book', 'v1:hash');
    expect(await session.open(1, 'cast', 'text', 0, new AbortController().signal)).toBeNull();
    expect(session.disabled).toBe(false);
    expect(calls.some(({ url }) => url.pathname.endsWith('/timeline') || url.pathname.endsWith('/audio'))).toBe(false);
    await session.close();

    const disabled = setup({ create: () => Response.json({ mode: 'segmented', reason: 'mode_disabled' }) });
    const disabledSession = new PlaybackSession(disabled.api, 'book', 'v1:hash');
    expect(await disabledSession.open(1, 'cast', 'text', 0, new AbortController().signal)).toBeNull();
    expect(disabledSession.disabled).toBe(true);
    await disabledSession.close();
  });

  it('rejects a virtual lease whose book, chapter, version, cast, or process binding is not exact', async () => {
    const { api } = setup({ create: (body) => Response.json({
      mode: 'virtual', sid: 'sid-1', process_generation: generation, duration_ms: 1000, start_position_ms: 0,
      playback_id: body['playback_id'], book_id: 'other-book', chapter_ordinal: body['chapter_ordinal'],
      content_version: body['content_version'], cast_revision_id: body['cast_revision_id'],
    }) });
    const session = new PlaybackSession(api, 'book', 'v1:hash');
    await expect(session.open(1, 'cast', 'text', 0, new AbortController().signal)).rejects.toThrow('binding mismatch');
    await session.close();
  });

  it('waits for a delayed create response, discards its sid, then closes the current generation', async () => {
    let resolveCreate!: (response: Response) => void;
    const createResponse = new Promise<Response>((resolve) => { resolveCreate = resolve; });
    const { api, calls } = setup({ create: () => createResponse });
    const session = new PlaybackSession(api, 'book', 'v1:hash');
    const opening = session.open(1, 'cast', 'text', 0, new AbortController().signal);
    await vi.waitFor(() => expect(calls.some(({ url }) => url.pathname.endsWith('/playback-sessions'))).toBe(true));
    const closing = session.close();
    resolveCreate(Response.json({ mode: 'virtual', sid: 'sid-1', process_generation: '"late-1"', duration_ms: 1000, start_position_ms: 0,
      playback_id: session.processId, book_id: 'book', chapter_ordinal: 1, content_version: 1, cast_revision_id: 'cast' }));
    await expect(opening).resolves.toBeNull();
    await closing;
    expect(calls.some(({ url, init }) => url.pathname.endsWith('/sid-1') && init?.method === 'DELETE')).toBe(false);
    const processDelete = calls.find(({ url, init }) => url.pathname.includes('/listening-processes/') && init?.method === 'DELETE');
    expect(new Headers(processDelete?.init?.headers).get('if-match')).toBe(generation);
  });

  it('passes listening_process_id through compatibility plan requests and accepts process_generation', async () => {
    const { api, calls } = setup();
    const response = await api.planBookCast('book', {
      content_version: 1, chapter_ordinal: 1, source: 'text', start: 0, end: 2,
      listening_process_id: 'process',
    }, new AbortController().signal);
    expect(response.process_generation).toBe(generation);
    const call = calls.find(({ url }) => url.pathname.endsWith('/book-cast/plan'))!;
    expect(JSON.parse(String(call.init?.body))).toMatchObject({ listening_process_id: 'process' });
  });
});
