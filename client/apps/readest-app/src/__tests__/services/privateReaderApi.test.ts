import { expect, it, vi } from 'vitest';
import { PrivateBookshelfApi } from '@/services/privateBookshelf/api';

const signal = new AbortController().signal;
const digest = 'ac'.repeat(32);
function client(fetchImpl: typeof fetch, baseUrl = 'https://reader.example.org') {
  return new PrivateBookshelfApi({ host: { baseUrl }, session: () => null, fetchImpl });
}

it('parses the administrator preview member label from both preview routes', async () => {
  const fetchImpl = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response('voice-audio', {
      headers: { 'content-type': 'audio/wav', 'X-PBS-Preview-Voice-Label': encodeURIComponent('替补女声') },
    }))
    .mockResolvedValueOnce(new Response('cast-audio', {
      headers: { 'content-type': 'audio/wav', 'X-PBS-Preview-Voice-Label': encodeURIComponent('暖声成员') },
    }));
  const api = new PrivateBookshelfApi({ host: { baseUrl: 'https://reader.example.org' }, fetchImpl,
    session: () => ({ accessToken: 'access', refreshToken: 'refresh' }) });
  const voice = await api.adminTtsPreview('group-1', signal);
  const cast = await api.adminPreviewBookCast('book-1', { voice_id: 'group-1' }, signal);
  expect(voice.type).toBe('audio/wav');
  expect(voice.actualVoiceLabel).toBe('替补女声');
  expect(cast.actualVoiceLabel).toBe('暖声成员');
  expect(fetchImpl).toHaveBeenCalledTimes(2);
});

it.each(['voice', 'cast'])('never resends a %s preview after an authentication failure', async kind => {
  const fetchImpl = vi.fn<typeof fetch>(async url => String(url).endsWith('/auth/refresh')
    ? Response.json({ access_token: 'renewed', refresh_token: 'rotated' })
    : new Response(null, { status: 401 }));
  let session = { accessToken: 'access', refreshToken: 'refresh', accessExpiresAt: Date.now() + 60_000 };
  const api = new PrivateBookshelfApi({ host: { baseUrl: 'https://reader.example.org' }, fetchImpl,
    session: () => session, onSessionRefreshed: updated => { session = { ...session, ...updated }; } });
  const preview = kind === 'voice' ? api.adminTtsPreview('voice', signal)
    : api.adminPreviewBookCast('book', { voice_id: 'voice' }, signal);
  await expect(preview).rejects.toMatchObject({ status: 401 });
  expect(fetchImpl.mock.calls.filter(([url]) => String(url).endsWith('/preview'))).toHaveLength(1);
});

it('posts the chapter once and reads its preparation status from the same path', async () => {
  const fetchImpl = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ ready: false, state: 'preparing' }))
    .mockResolvedValueOnce(Response.json({ ready: true, state: 'ready' }));
  const api = new PrivateBookshelfApi({ host: { baseUrl: 'https://reader.example.org' }, fetchImpl,
    session: () => ({ accessToken: 'access', refreshToken: 'refresh' }) });
  await expect(api.prepareBookCast('book/id', 42, signal)).resolves.toEqual({ ready: false, state: 'preparing' });
  await expect(api.bookCastPreparationStatus('book/id', 42, signal)).resolves.toEqual({ ready: true, state: 'ready' });
  const [postUrl, post] = fetchImpl.mock.calls[0]!;
  const [getUrl, get] = fetchImpl.mock.calls[1]!;
  expect(String(postUrl)).toBe('https://reader.example.org/api/books/book%2Fid/cast/prepare');
  expect(post).toMatchObject({ method: 'POST', body: '{"chapter_ordinal":42}', cache: 'no-store', redirect: 'error', signal });
  expect(String(getUrl)).toBe(`${postUrl}?chapter_ordinal=42`);
  expect(get).toMatchObject({ method: 'GET', cache: 'no-store', redirect: 'error', signal });
  expect(get?.body).toBeUndefined();
});

it.each([401, 429, 503, 'network'] as const)('does not resend a preparation POST after %s', async (failure) => {
  const fetchImpl = vi.fn<typeof fetch>(async () => {
    if (failure === 'network') throw new TypeError('failed to fetch');
    return new Response(null, { status: failure });
  });
  const api = new PrivateBookshelfApi({ host: { baseUrl: 'https://reader.example.org' }, fetchImpl,
    session: () => ({ accessToken: 'access', refreshToken: 'refresh' }) });
  await expect(api.prepareBookCast('book', 1, signal)).rejects.toThrow();
  expect(fetchImpl).toHaveBeenCalledOnce();
});

it('accepts only a complete file and a trusted, well-formed digest from the file response', async () => {
  const get = (hash: string, length = '4', baseUrl?: string) => client(async () => new Response('epub', {
    headers: { 'Content-Length': length, 'X-PBS-File-SHA256': hash, 'X-PBS-Content-Version': 'v1:file' },
  }), baseUrl).bookFileWithVersion('book', signal);
  expect(await get(digest)).toMatchObject({ contentVersion: 'v1:file', fileHash: digest, file: { size: 4 } });
  expect((await get('broken')).fileHash).toBeNull();
  expect((await get(digest, '4', 'http://reader.example.org')).fileHash).toBeNull();
  await expect(get(digest, '5')).rejects.toMatchObject({ status: 422 });
  await expect(client(async () => new Response('data', { status: 206 })).bookFileWithVersion('book', signal))
    .rejects.toMatchObject({ status: 422 });
});

it('uses no-store for private reads and sends the content guard only for bookmarks', async () => {
  const fetchImpl = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => Response.json({ ok: true }));
  const api = client(fetchImpl);
  await api.openBook('book', signal);
  await api.resumeBook('book', signal);
  await api.saveReadingProgress('book', { chapter: 3, position: 0, cfi: null }, signal);
  await api.saveReaderState('book', null, { preferences: { defaultFontSize: 24 } });
  await api.saveReaderState('book', 'v1:file', { bookmarks: { upsert: [], remove: ['b'] } });
  const calls = fetchImpl.mock.calls;
  for (const [url, init] of calls.slice(0, 2)) {
    expect(String(url)).toMatch(/\/me\/books\/book\/(open|resume)$/);
    expect(init).toMatchObject({ cache: 'no-store', redirect: 'error' });
  }
  expect(calls.slice(2).map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
    { chapter: 3, position: 0, cfi: null },
    { preferences: { defaultFontSize: 24 } },
    { bookmarks: { upsert: [], remove: ['b'] }, content_version: 'v1:file' },
  ]);
});

it('keeps extracted API methods on the compatibility prototype', async () => {
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(Response.json({}));
  const api = client(fetchImpl);
  for (const name of [
    'openBook', 'adminBooks', 'login', 'logout', 'withPlaybackLock', 'playbackLoginId',
    'createPlaybackSession', 'playbackTimeline', 'playbackSource', 'playbackAudio', 'nextChapterAudio',
    'postPlaybackActivity', 'deletePlaybackSession', 'playbackProcessState', 'closePlaybackProcess',
    'reportPlaybackQuality', 'adminPlaybackQuality', 'adminMarkPlaybackIncidentReviewed',
    'voices', 'speak', 'planSpeech', 'streamSpeech', 'bookCast', 'prepareBookCast',
    'bookCastPreparationStatus', 'planBookCast', 'updateBookCastActivity', 'speakBookCast', 'readingPlanAudition',
  ] as const) {
    expect(Object.hasOwn(api, name), name).toBe(false);
    expect(Object.getOwnPropertyDescriptor(PrivateBookshelfApi.prototype, name), name).toMatchObject({
      value: expect.any(Function), enumerable: false, configurable: true, writable: true,
    });
  }
  const spy = vi.spyOn(PrivateBookshelfApi.prototype, 'openBook');
  await api.openBook('book', signal);
  expect(spy).toHaveBeenCalledWith('book', signal);
  spy.mockRestore();
});

it('rechecks the original login after the playback audio override resolves', async () => {
  let loginId = 'original';
  const fetchImpl = vi.fn<typeof fetch>();
  const api = new PrivateBookshelfApi({ host: { baseUrl: 'https://reader.example.org' }, fetchImpl,
    session: () => ({ loginId, accessToken: 'access', refreshToken: 'refresh' }) });
  const audio = vi.spyOn(api, 'playbackAudio').mockImplementation(async () => {
    loginId = 'replacement';
    return new Blob(['wav']);
  });
  await expect(api.playbackSource('sid', 3, signal)).rejects.toThrow();
  expect(audio).toHaveBeenCalledExactlyOnceWith('sid', signal);
  expect(fetchImpl).not.toHaveBeenCalled();
});

it('passes audio storage mode through structured query parameters', async () => {
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ usage: {} }));
  const api = new PrivateBookshelfApi({ host: { baseUrl: 'https://reader.example.org' }, fetchImpl,
    session: () => ({ accessToken: 'access', refreshToken: 'refresh' }) });
  await api.adminAudioStorage({ selection: true });
  expect(String(fetchImpl.mock.calls[0]?.[0])).toBe('https://reader.example.org/api/admin/tts/audio-storage?mode=selection');
});

it('preserves machine-readable error codes across API paths', async () => {
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(Response.json(
    { error: 'book_changed', code: 'book_changed' }, { status: 409 },
  ));
  const api = new PrivateBookshelfApi({ host: { baseUrl: 'https://reader.example.org' }, fetchImpl,
    session: () => ({ accessToken: 'access', refreshToken: 'refresh' }) });
  await expect(api.adminDeleteBookPermanently('book', {
    title: 'Book', expected_current_version: 1, expected_content_hash: 'ab'.repeat(16),
  })).rejects.toMatchObject({ status: 409, code: 'book_changed' });
});

it('reads Retry-After from login throttling responses', async () => {
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, {
    status: 429, headers: { 'Retry-After': '7' },
  }));
  const api = client(fetchImpl);
  await expect(api.login('user', 'password')).rejects.toMatchObject({ status: 429, retryAfterSeconds: 7 });
});
