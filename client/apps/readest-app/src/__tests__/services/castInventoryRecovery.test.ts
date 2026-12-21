import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrivateBookshelfApi } from '@/services/privateBookshelf/api';

const range = { content_version: 3, chapter_ordinal: 55, source: 'text' as const, start: 1143, end: 1186,
  cast_revision_id: 'cast', playback_id: 'session', sentence_start: 1143, rate: 1.3,
  plan_revision_id: 'plan', manifest_id: 'manifest' };
function setup(read: () => Response, code = 'no_candidate', status = 503) {
  const controller = new AbortController();
  const session = { loginId: 'reader', accessToken: 'access', refreshToken: 'refresh' };
  const dispatch = vi.fn();
  const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => init?.method === 'POST'
    ? Response.json({ code }, { status, headers: { 'retry-after': '4' } }) : read());
  const api = new PrivateBookshelfApi({ host: { baseUrl: 'https://books.example.org' }, session: () => ({ ...session }), fetchImpl });
  const start = (input = range) => api.speakBookCast('book', input, controller.signal, dispatch);
  return { start, fetchImpl, dispatch, controller, session };
}
const miss = () => new Response(null, { status: 204 });

describe('read-only recovery while background audio is being published', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('dates the retry deadline at receipt without resending a failed synthesis', async () => {
    const { start, fetchImpl } = setup(miss, 'unavailable');
    const expected = Date.now() + 4000;
    await expect(start({ ...range, manifest_id: '' })).rejects.toMatchObject({ retryAtMs: expected });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it('recovers after the four-second cooldown with only one billable dispatch', async () => {
    const readyAt = Date.now() + 4000;
    const { start, fetchImpl, dispatch } = setup(() => Date.now() < readyAt ? miss() : new Response(new Uint8Array([1, 2]), {
      headers: { 'content-type': 'audio/wav', 'x-pbs-audio-source': 'shared', 'x-pbs-audio-rate': 'client' },
    }));
    const result = start();
    await vi.advanceTimersByTimeAsync(4500);
    expect(await result).toMatchObject({ cacheHit: true, contentType: 'audio/wav', localRate: true });
    expect(dispatch).toHaveBeenCalledOnce();
    const [first, ...reads] = fetchImpl.mock.calls;
    expect(first?.[1]?.method).toBe('POST');
    expect(reads.length).toBeGreaterThan(1);
    for (const [url, init] of reads) {
      expect(String(url)).toBe('https://books.example.org/api/books/book/book-cast/available-audio');
      expect(init).toMatchObject({ method: 'GET', cache: 'no-store', redirect: 'error' });
      expect(JSON.parse(decodeURIComponent(new Headers(init?.headers).get('X-PBS-Cast-Range')!))).toEqual(range);
    }
  });

  it('reads an identical clip published 389 ms after a 429 without repeating synthesis', async () => {
    const readyAt = Date.now() + 389;
    const { start, dispatch, fetchImpl } = setup(() => Date.now() < readyAt ? miss() : new Response(new Uint8Array([1]), {
      headers: { 'x-pbs-audio-source': 'shared' },
    }), 'rate_limit', 429);
    const result = start();
    await vi.advanceTimersByTimeAsync(500);
    expect(await result).toMatchObject({ cacheHit: true });
    expect(dispatch).toHaveBeenCalledOnce();
    expect(fetchImpl.mock.calls.map(([, init]) => init?.method)).toEqual(['POST', 'GET']);
  });

  it('refreshes a denied inventory read and repeats only the identical GET', async () => {
    let session = { loginId: 'reader', accessToken: 'old', refreshToken: 'once' };
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ code: 'capacity' }, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ access_token: 'new', refresh_token: 'rotated' }))
      .mockResolvedValueOnce(new Response('wav', { headers: { 'x-pbs-audio-source': 'shared' } }));
    const api = new PrivateBookshelfApi({ host: { baseUrl: 'https://books.example.org' }, fetchImpl,
      session: () => session, onSessionRefreshed: updated => { session = { ...session, ...updated }; } });
    const dispatch = vi.fn();
    const result = api.speakBookCast('book', range, new AbortController().signal, dispatch);
    await vi.advanceTimersByTimeAsync(500);
    await expect(result).resolves.toMatchObject({ cacheHit: true });
    expect(dispatch).toHaveBeenCalledOnce();
    const calls = fetchImpl.mock.calls;
    expect(calls.map(([url, init]) => [init?.method, new URL(String(url)).pathname])).toEqual([
      ['POST', '/api/books/book/book-cast/speak'],
      ['GET', '/api/books/book/book-cast/available-audio'],
      ['POST', '/api/auth/refresh'],
      ['GET', '/api/books/book/book-cast/available-audio'],
    ]);
    const reads = [1, 3].map(i => new Headers(calls[i]?.[1]?.headers));
    expect(reads.map(headers => headers.get('authorization'))).toEqual(['Bearer old', 'Bearer new']);
    for (const headers of reads) {
      expect(JSON.parse(decodeURIComponent(headers.get('X-PBS-Cast-Range')!))).toEqual(range);
    }
  });

  it('does not mask a 429 quota rejection', async () => {
    const { start, fetchImpl } = setup(miss, 'quota', 429);
    await expect(start()).rejects.toMatchObject({ status: 429, code: 'quota' });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it('stops on cancellation, login replacement, or revocation', async () => {
    for (const cause of ['stop', 'switch', 'forbidden']) {
      const { start, fetchImpl, controller, session } = setup(() => new Response(null, { status: 403 }));
      const result = start();
      const check = expect(result).rejects.toMatchObject(cause === 'stop' ? { name: 'AbortError' } : { status: cause === 'switch' ? 401 : 403 });
      await vi.advanceTimersByTimeAsync(100);
      if (cause === 'stop') controller.abort();
      if (cause === 'switch') session.loginId = 'other';
      await vi.advanceTimersByTimeAsync(5000);
      await check;
      expect(fetchImpl).toHaveBeenCalledTimes(cause === 'forbidden' ? 2 : 1);
    }
  });

  it('bounds the wait and retains the original error without synthesizing again', async () => {
    const { start, dispatch, fetchImpl } = setup(miss);
    const check = expect(start()).rejects.toMatchObject({ status: 503, code: 'no_candidate' });
    await vi.advanceTimersByTimeAsync(24000);
    await check;
    expect(dispatch).toHaveBeenCalledOnce();
    expect(fetchImpl.mock.calls.length).toBeLessThanOrEqual(11);
  });

  it('does not poll if the manifest is absent or the error is permanent', async () => {
    for (const code of ['no_candidate', 'auth']) {
      const { start, fetchImpl } = setup(miss, code);
      await expect(start(code === 'auth' ? range : { ...range, manifest_id: '' })).rejects.toMatchObject({ code });
      expect(fetchImpl).toHaveBeenCalledOnce();
    }
  });
});
