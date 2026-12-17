import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PrivateBookshelfApi } from '@/services/privateBookshelf/api';
import { loadSession, saveSession, type Session } from '@/services/privateBookshelf/session';

const SESSION_INFO_KEY = 'private-bookshelf:session-info';
const ACCESS_KEY = 'private-bookshelf:access-token';
const REFRESH_KEY = 'private-bookshelf:refresh-token';

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: vi.fn((key: string, value: string) => { data.set(key, value); }),
    removeItem: vi.fn((key: string) => { data.delete(key); }),
  };
}

beforeEach(() => { localStorage.clear(); });

describe('session storage atomicity', () => {
  it('persists a rotated session as a single key write and removes legacy keys', () => {
    const storage = memoryStorage({ [ACCESS_KEY]: 'old-access', [REFRESH_KEY]: 'old-refresh' });
    const saved = saveSession(
      { accessToken: 'new-access', refreshToken: 'new-refresh', loginId: 'login-1' },
      storage,
    );
    // One write only: there is no intermediate state mixing old and new tokens.
    expect(storage.setItem).toHaveBeenCalledTimes(1);
    expect(storage.setItem).toHaveBeenCalledWith(SESSION_INFO_KEY, expect.any(String));
    expect(storage.data.has(ACCESS_KEY)).toBe(false);
    expect(storage.data.has(REFRESH_KEY)).toBe(false);
    expect(loadSession(storage)).toEqual(saved);
  });

  it('a failed save leaves the previous stored session completely untouched', () => {
    const previous: Session = { accessToken: 'a1', refreshToken: 'r1', loginId: 'login-1' };
    const storage = memoryStorage({ [SESSION_INFO_KEY]: JSON.stringify(previous) });
    storage.setItem.mockImplementation(() => { throw new Error('quota exceeded'); });
    expect(() => saveSession(
      { accessToken: 'a2', refreshToken: 'r2', loginId: 'login-1' }, storage,
    )).toThrow('quota exceeded');
    expect(loadSession(storage)).toEqual(previous);
  });

  it('migrates legacy split keys to the single key with a stable loginId', () => {
    const storage = memoryStorage({ [ACCESS_KEY]: 'legacy-access', [REFRESH_KEY]: 'legacy-refresh' });
    const first = loadSession(storage);
    expect(first?.accessToken).toBe('legacy-access');
    expect(first?.refreshToken).toBe('legacy-refresh');
    expect(first?.loginId).toBeTruthy();
    expect(storage.data.has(ACCESS_KEY)).toBe(false);
    expect(storage.data.has(REFRESH_KEY)).toBe(false);
    expect(JSON.parse(storage.data.get(SESSION_INFO_KEY)!)).toEqual(first);
    expect(loadSession(storage)).toEqual(first);
  });

  it('derives the same loginId in every tab for a legacy session without one', () => {
    // Two tabs reading the same pre-loginId stored session must agree on the
    // loginId, otherwise their refresh Web Locks differ and both could
    // rotate the same single-use refresh token.
    const stored = JSON.stringify({ accessToken: 'a', refreshToken: 'r' });
    const tabA = loadSession(memoryStorage({ [SESSION_INFO_KEY]: stored }));
    const tabB = loadSession(memoryStorage({ [SESSION_INFO_KEY]: stored }));
    expect(tabA?.loginId).toBeTruthy();
    expect(tabA?.loginId).toBe(tabB?.loginId);
    const other = loadSession(memoryStorage({
      [SESSION_INFO_KEY]: JSON.stringify({ accessToken: 'a', refreshToken: 'different' }),
    }));
    expect(other?.loginId).not.toBe(tabA?.loginId);
  });

  it('fills in a loginId when saving a legacy session', () => {
    const storage = memoryStorage();
    const saved = saveSession({ accessToken: 'a', refreshToken: 'r' }, storage);
    expect(saved.loginId).toBeTruthy();
    expect(loadSession(storage)?.loginId).toBe(saved.loginId);
  });
});

describe('refresh rotation when persisting fails', () => {
  it('keeps the rotated session in memory and never replays the consumed token', async () => {
    const stored: Session = { accessToken: 'a1', refreshToken: 'r1', loginId: 'login-1' };
    const refreshBodies: string[] = [];
    let generation = 2; // a1 is already expired server-side
    const fetchImpl = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      if (String(url).endsWith('/api/auth/refresh')) {
        refreshBodies.push(JSON.parse(String(init?.body)).refresh_token);
        generation += 1;
        return Response.json({
          access_token: `a${generation}`,
          refresh_token: `r${generation}`,
          access_expires_in_ms: 60_000,
        });
      }
      const authorization = new Headers(init?.headers).get('authorization');
      // Only the newest access token is accepted; older ones force a refresh.
      return authorization === `Bearer a${generation}`
        ? Response.json({ books: [] })
        : new Response(null, { status: 401 });
    });
    const api = new PrivateBookshelfApi({
      host: { baseUrl: 'https://books.example.org' },
      // Storage keeps returning the pre-rotation session: the save failed.
      session: () => ({ ...stored }),
      onSessionRefreshed: () => { throw new Error('quota exceeded'); },
      fetchImpl,
    });

    await expect(api.books()).resolves.toEqual([]);
    // Force another rotation: it must present r3 (the rotated token kept in
    // memory), never r1 again — replaying r1 would revoke the whole family.
    generation = 4;
    await expect(api.books()).resolves.toEqual([]);
    expect(refreshBodies).toEqual(['r1', 'r3']);
  });
});
