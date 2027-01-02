import { createElement } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import PrivateBookshelfHome from '@/pages/index.moke';
import { PrivateBookshelfApi } from '@/services/privateBookshelf/api';
import { ApiAuth } from '@/services/privateBookshelf/apiAuth';
import { saveHostConfig } from '@/services/privateBookshelf/config';
import { clearSession, loadCurrentUser, loadSession, saveSession } from '@/services/privateBookshelf/session';

vi.mock('next/router', () => ({ useRouter: () => ({}) }));

const host = { baseUrl: 'https://books.example.org' };
const key = 'private-bookshelf:session-info';
const access = 'private-bookshelf:access-token';
const refresh = 'private-bookshelf:refresh-token';
const login = { loginId: 'first', accessToken: 'old', refreshToken: 'once' };
const next = { loginId: 'first', accessToken: 'new', refreshToken: 'rotated' };
const other = { loginId: 'second', accessToken: 'other', refreshToken: 'another' };
const rotation = () => Response.json({ access_token: next.accessToken, refresh_token: next.refreshToken });
const expired = () => new Response(null, { status: 401 });
const books = () => Response.json({ books: [] });
const auth = (init?: RequestInit) => new Headers(init?.headers).get('authorization');

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
});

it.each([
  ['POST', '/api/admin/tts/audio-storage/cleanup'],
  ['POST', '/api/admin/imports/example/confirm'],
  ['POST', '/api/admin/tts/books/example/cast/regeneration'],
  ['DELETE', '/api/admin/books/example/cover'],
  ['PUT', '/api/admin/books/example'],
] as const)('rotates the session without replaying %s %s', async (method, path) => {
  let session = login;
  const fetchImpl = vi.fn(async (url: RequestInfo | URL) => String(url).endsWith('/auth/refresh') ? rotation() : expired());
  const client = new ApiAuth({ host, fetchImpl, session: () => session,
    onSessionRefreshed: value => { session = { ...session, ...value }; } });
  await expect(client.request(path, { method })).rejects.toMatchObject({ status: 401 });
  expect(fetchImpl.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([path, '/api/auth/refresh']);
  expect(session.accessToken).toBe(next.accessToken);
});

describe('single-entry session storage', () => {
  it('migrates a legacy pair once, with a stable cross-tab login id', () => {
    for (const store of [localStorage, sessionStorage]) {
      store.setItem(access, login.accessToken);
      store.setItem(refresh, login.refreshToken);
    }
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    const migrated = loadSession();
    expect(migrated).toMatchObject({ ...login, loginId: expect.any(String) });
    expect(loadSession()).toEqual(migrated);
    expect(writes).toHaveBeenCalledExactlyOnceWith(key, JSON.stringify(migrated));
    expect(localStorage.length).toBe(1);
    expect(loadSession(sessionStorage)).toEqual(migrated);
  });

  it('prefers the complete entry and drops stale split keys', () => {
    localStorage.setItem(access, login.accessToken);
    localStorage.setItem(refresh, login.refreshToken);
    localStorage.setItem(key, JSON.stringify(next));
    expect(loadSession()).toEqual(next);
    expect(localStorage.length).toBe(1);
  });

  it('never revives split credentials behind a corrupt entry', () => {
    localStorage.setItem(access, login.accessToken);
    localStorage.setItem(refresh, login.refreshToken);
    localStorage.setItem(key, '{');
    expect(loadSession()).toBeNull();
  });

  it('leaves the previous pair intact if a new login cannot be saved', () => {
    saveSession(login);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota'); });
    expect(() => saveSession(other)).toThrow('quota');
    expect(loadSession()).toEqual(login);
  });
});

describe('shared login lifecycle', () => {
  it('binds an API created before login to the first saved session only', async () => {
    saveHostConfig(host.baseUrl);
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({
      access_token: login.accessToken, refresh_token: login.refreshToken, user: { id: 'reader' },
    })).mockResolvedValueOnce(books());
    const api = new PrivateBookshelfApi({ host, session: loadSession, fetchImpl });
    expect(api.playbackLoginId()).toBeNull();
    const result = await api.login('reader', 'fixture');
    const saved = saveSession(result.session);
    await expect(api.books()).resolves.toEqual([]);
    expect(auth(fetchImpl.mock.calls[1]?.[1])).toBe('Bearer old');
    expect(api.playbackLoginId()).toBe(saved.loginId);
    saveSession(other);
    await expect(api.books()).rejects.toMatchObject({ status: 401 });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('shares a single rotation under the host and login Web Lock, even with a stale getter', async () => {
    saveHostConfig(host.baseUrl);
    saveSession(login);
    let tail = Promise.resolve();
    const request = vi.fn((_name: string, run: () => Promise<unknown>) => {
      const result = tail.then(run);
      tail = result.then(() => undefined);
      return result;
    });
    vi.stubGlobal('navigator', { locks: { request } });
    const refreshes: string[] = [];
    const fetchImpl = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      if (String(url).endsWith('/auth/refresh')) {
        refreshes.push(JSON.parse(String(init?.body)).refresh_token);
        return rotation();
      }
      return auth(init) === 'Bearer new' ? books() : expired();
    });
    const shelf = new PrivateBookshelfApi({ host, session: loadSession, fetchImpl });
    const reader = new PrivateBookshelfApi({ host, session: () => login, fetchImpl });
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    await Promise.all([shelf.books(), reader.books()]);
    expect(request.mock.calls.map(([name]) => name)).toEqual(Array(2).fill(`private-bookshelf:refresh:${host.baseUrl}:first`));
    expect(refreshes).toEqual(['once']);
    expect(writes).toHaveBeenCalledOnce();
    expect(loadSession()).toMatchObject(next);
    await reader.books();
    expect(auth(fetchImpl.mock.calls.at(-1)?.[1])).toBe('Bearer new');
    expect(fetchImpl).toHaveBeenCalledTimes(6);
  });

  it('does not refresh or retry rejected playback telemetry', async () => {
    saveSession(login);
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(expired());
    const api = new PrivateBookshelfApi({ host, session: loadSession, fetchImpl });
    await expect(api.reportPlaybackQuality('book/id', {
      quality_session_id: 'session', generation: 1, batch_seq: 1, content_version: 1, chapter_ordinal: 1,
      mode: 'cast', state: 'playing', rate: 1, source: 'shared', played_ms: 1, observed_ms: 1, offset_ms: 0,
      hits: 1, misses: 0, dropped: 0, events: [],
    }, true)).rejects.toMatchObject({ status: 401 });
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(`${host.baseUrl}/api/books/book%2Fid/playback-quality/batches`,
      expect.objectContaining({ method: 'POST', keepalive: true, cache: 'no-store', redirect: 'error' }));
    expect(auth(fetchImpl.mock.calls[0]?.[1])).toBe('Bearer old');
    expect(loadSession()).toEqual(login);
  });

  it('shares one pending rotation across speech, preparation, playback activity and reader requests', async () => {
    saveSession({ ...login, accessExpiresAt: Date.now() - 1 });
    const pending = Promise.withResolvers<Response>();
    const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === '/api/auth/refresh') return pending.promise;
      if (auth(init) === 'Bearer old') return expired();
      if (path === '/api/books') return books();
      if (path.endsWith('/activity')) return Response.json({ ok: true });
      if (path.endsWith('/prepare')) return Response.json({ ready: true, state: 'ready' });
      return new Response('audio');
    });
    const api = new PrivateBookshelfApi({ host, session: loadSession, fetchImpl });
    const dispatch = vi.fn();
    const work = Promise.all([
      api.speak({ text: '试读。', voiceId: 'voice' }, dispatch),
      api.prepareBookCast('book', 1, new AbortController().signal),
      api.postPlaybackActivity('sid', {
        sequence: 1, state: 'playing', position_sample: 0, played_ms: 0, intervals: [], rate: 1,
      }),
      api.books(),
    ]);
    const paths = () => fetchImpl.mock.calls.map(([url]) => new URL(String(url)).pathname);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(paths().sort()).toEqual(['/api/auth/refresh', '/api/books', '/api/playback-sessions/sid/activity']);
    expect(dispatch).not.toHaveBeenCalled();
    pending.resolve(rotation());
    await work;
    expect(paths().slice(3).sort()).toEqual([
      '/api/books', '/api/books/book/cast/prepare', '/api/playback-sessions/sid/activity', '/api/tts/speak',
    ]);
    for (const [, init] of fetchImpl.mock.calls.slice(3)) expect(auth(init)).toBe('Bearer new');
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it('renews a migrated login after a speech 401 and leaves the next POST to the user', async () => {
    saveHostConfig(host.baseUrl);
    localStorage.setItem(access, login.accessToken);
    localStorage.setItem(refresh, login.refreshToken);
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(expired()).mockResolvedValueOnce(rotation())
      .mockResolvedValueOnce(new Response('audio', { headers: { 'content-type': 'audio/wav' } }));
    const api = new PrivateBookshelfApi({ host, session: loadSession, fetchImpl });
    const speech = { text: '试读。', voiceId: 'voice', bookId: 'book' };
    await expect(api.speak(speech)).rejects.toMatchObject({ status: 401 });
    expect(fetchImpl.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
      '/api/tts/speak', '/api/auth/refresh',
    ]);
    expect(loadSession()?.refreshToken).toBe(next.refreshToken);
    await api.speak(speech);
    expect(auth(fetchImpl.mock.calls[2]?.[1])).toBe('Bearer new');
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('persists a completed rotation even when the requesting view has closed', async () => {
    saveHostConfig(host.baseUrl);
    saveSession(login);
    let active = true;
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(expired()).mockImplementationOnce(async () => {
      active = false;
      return rotation();
    });
    const api = new PrivateBookshelfApi({ host, session: () => active ? loadSession() : null, fetchImpl });
    await expect(api.books()).rejects.toMatchObject({ status: 401 });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(loadSession()).toMatchObject(next);
  });

  it('clears consumed credentials and the cached user on failed rotation persistence', async () => {
    saveSession(login);
    localStorage.setItem('private-bookshelf:current-user', JSON.stringify({ id: 'reader', role: 'member' }));
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(expired()).mockResolvedValueOnce(rotation());
    const onSessionRefreshed = vi.fn();
    const api = new PrivateBookshelfApi({ host, session: loadSession, fetchImpl, onSessionRefreshed });
    const stale = new PrivateBookshelfApi({ host, session: () => login, fetchImpl });
    const changed = vi.fn();
    window.addEventListener('pbs:session', changed, { once: true });
    const writes = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota'); });
    await expect(api.books()).rejects.toMatchObject({ status: 401, message: expect.stringContaining('重新登录') });
    expect(writes).toHaveBeenCalledOnce();
    expect(changed).toHaveBeenCalledOnce();
    expect(onSessionRefreshed).not.toHaveBeenCalled();
    expect(loadSession()).toBeNull();
    expect(loadCurrentUser()).toBeNull();
    expect(localStorage.length + sessionStorage.length).toBe(0);
    await expect(stale.books()).rejects.toMatchObject({ status: 401 });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it.each(['logout', 'switch', 'host', 'newer rotation'])('discards a late rotation after %s', async change => {
    saveHostConfig(host.baseUrl);
    saveSession(login);
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(expired()).mockImplementationOnce(async () => {
      if (change === 'logout') clearSession();
      if (change === 'switch') saveSession(other);
      if (change === 'host') saveHostConfig('https://other.example.org');
      if (change === 'newer rotation') saveSession({ ...next, refreshToken: 'latest' });
      return rotation();
    });
    const api = new PrivateBookshelfApi({ host, session: loadSession, fetchImpl });
    await expect(api.books()).rejects.toMatchObject({ status: 401 });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(loadSession()?.refreshToken).toBe(change === 'switch' ? 'another' : change === 'newer rotation' ? 'latest' : undefined);
  });

  it('stops every client before logout completes and preserves a subsequent login', async () => {
    saveSession({ ...login, accessExpiresAt: Date.now() - 1 });
    const pending = Promise.withResolvers<Response>();
    const fetchImpl = vi.fn<typeof fetch>().mockReturnValueOnce(pending.promise);
    const api = new PrivateBookshelfApi({ host, session: loadSession, fetchImpl });
    const reader = new PrivateBookshelfApi({ host, session: () => login, fetchImpl });
    const logout = api.logout();
    expect(loadSession()).toBeNull();
    await expect(reader.books()).rejects.toMatchObject({ status: 401 });
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(auth(fetchImpl.mock.calls[0]?.[1])).toBe('Bearer old');
    expect(fetchImpl).toHaveBeenCalledWith(`${host.baseUrl}/api/auth/logout`, expect.objectContaining({
      method: 'POST', body: JSON.stringify({ refresh_token: login.refreshToken }),
    }));
    saveSession(other);
    pending.resolve(new Response(null, { status: 204 }));
    await logout;
    expect(loadSession()).toEqual(other);
  });

  it('does not revive a snapshot supplied after logout', async () => {
    saveHostConfig(host.baseUrl);
    const stale = saveSession(login);
    clearSession();
    const fetchImpl = vi.fn();
    const api = new PrivateBookshelfApi({ host, session: () => stale, fetchImpl });
    await expect(api.books()).rejects.toMatchObject({ status: 401 });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('refuses a different API origin even when the login id matches', async () => {
    saveHostConfig(host.baseUrl);
    saveSession(login);
    const fetchImpl = vi.fn();
    const api = new PrivateBookshelfApi({ host: { baseUrl: 'https://other.example.org' }, session: loadSession, fetchImpl });
    await expect(api.books()).rejects.toMatchObject({ status: 401 });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

it('rolls back the login and stale user cache if the public user cannot be saved', async () => {
  saveHostConfig(host.baseUrl);
  const userKey = 'private-bookshelf:current-user';
  localStorage.setItem(userKey, JSON.stringify({ id: 'previous', role: 'admin' }));
  const setItem = Storage.prototype.setItem;
  const writes = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, name, value) {
    if (name === userKey) throw new DOMException('quota', 'QuotaExceededError');
    setItem.call(this, name, value);
  });
  vi.stubGlobal('fetch', vi.fn(async (url: string) => url.endsWith('/auth/login')
    ? Response.json({ access_token: 'new', refresh_token: 'fresh', user: { id: 'reader', role: 'member' } })
    : Response.json(url.endsWith('/auth/methods') ? { methods: ['password'] } : { name: 'test' })));
  render(createElement(PrivateBookshelfHome));
  const button = await screen.findByRole('button', { name: '登录' });
  fireEvent.submit(button.closest('form')!);
  expect(await screen.findByText(/无法保存登录信息，请检查浏览器存储/)).toBeTruthy();
  expect(writes.mock.calls.map(([name]) => name)).toEqual([key, userKey]);
  expect(loadSession()).toBeNull();
  expect(loadCurrentUser()).toBeNull();
  expect(screen.getByRole('button', { name: '登录' })).toBeTruthy();
});

it.each([[0, '暂时无法连接书架，请检查网络和后台地址。'], [429, '登录尝试过于频繁，请稍后再试。'], [401, '用户名或密码不正确，请重新输入。'], [503, '暂时无法登录，请稍后重试。']] as const)(
  'shows the shelf login message for HTTP %s', async (status, message) => {
    saveHostConfig(host.baseUrl);
    vi.stubGlobal('fetch', vi.fn(async (url: string) => url.endsWith('/auth/login')
      ? status ? new Response(null, { status }) : Promise.reject(new TypeError('offline')) : Response.json(url.endsWith('/auth/methods') ? { methods: ['password'] } : { name: 'test' })));
    render(createElement(PrivateBookshelfHome));
    const button = await screen.findByRole('button', { name: '登录' });
    fireEvent.submit(button.closest('form')!);
    expect(await screen.findByText(message)).toBeTruthy();
  },
);
