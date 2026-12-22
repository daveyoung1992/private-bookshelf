import { describe, it, expect, vi } from 'vitest';
import { ApiAuth } from '@/services/privateBookshelf/apiAuth';
import { createBooksPilotApi } from '@/services/privateBookshelf/apiBooksPilot';
import { ApiError } from '@/services/privateBookshelf/apiTransport';
import type { Session } from '@/services/privateBookshelf/session';

const book = {
  id: 'b1', title: 'T', author: 'A', summary: '', language: 'zh', tags: [],
  age_min: null, has_cover: false, category_id: null, category_name: null,
  created_at: '2026-01-01', updated_at: '2026-01-01',
};

const host = { baseUrl: 'https://books.example.test' };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json' },
});

// Real ApiAuth (not a stub) so the pilot is exercised through the shared
// authenticated transport: session binding, local 401, refresh replay
// and bounded retry all come from ApiAuth.request.
function pilot(fetchImpl: typeof fetch, initial: Session | null = {
  loginId: 'first', accessToken: 'tok', refreshToken: 'ref',
}) {
  let current = initial;
  const auth = new ApiAuth({
    host,
    session: () => current,
    onSessionRefreshed: (session) => { current = session; },
    fetchImpl,
  });
  return { api: createBooksPilotApi(auth), setSession: (s: Session | null) => { current = s; } };
}

const bearer = (init?: RequestInit) => new Headers(init?.headers).get('authorization');

describe('openapi-fetch books pilot', () => {
  it('GETs /api/books with the bearer token and returns the list', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(json({ books: [book] }));
    const { api } = pilot(fetchImpl);
    await expect(api.books()).resolves.toEqual([book]);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe('https://books.example.test/api/books');
    expect(bearer(init)).toBe('Bearer tok');
  });

  it('accepts an empty shelf', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(json({ books: [] }));
    const { api } = pilot(fetchImpl);
    await expect(api.books()).resolves.toEqual([]);
  });

  it('refreshes once on 401 and replays with the new token', async () => {
    let booksCalls = 0;
    const fetchImpl = vi.fn<typeof fetch>(async (url): Promise<Response> => {
      if (String(url).endsWith('/api/auth/refresh')) {
        return json({ access_token: 'tok2', refresh_token: 'ref2' });
      }
      booksCalls += 1;
      return booksCalls === 1 ? json({ error: 'unauthorized' }, 401) : json({ books: [] });
    });
    const { api } = pilot(fetchImpl);
    await expect(api.books()).resolves.toEqual([]);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(bearer(fetchImpl.mock.calls[2]?.[1])).toBe('Bearer tok2');
  });

  it('keeps the bounded GET retry after a refresh replay', async () => {
    let booksCalls = 0;
    const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url).endsWith('/api/auth/refresh')) {
        return json({ access_token: 'tok2', refresh_token: 'ref2' });
      }
      booksCalls += 1;
      if (bearer(init) !== 'Bearer tok2') return json({ error: 'unauthorized' }, 401);
      // First replay hits a retryable 503; the shared transport retries it.
      return booksCalls === 2 ? json({ error: 'unavailable' }, 503) : json({ books: [book] });
    });
    const { api } = pilot(fetchImpl);
    await expect(api.books()).resolves.toEqual([book]);
    expect(booksCalls).toBe(3);
  });

  it('shares one refresh across parallel 401s and replays both', async () => {
    let refreshCalls = 0;
    const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url).endsWith('/api/auth/refresh')) {
        refreshCalls += 1;
        return json({ access_token: 'tok2', refresh_token: 'ref2' });
      }
      return bearer(init) === 'Bearer tok2'
        ? json({ books: [book] })
        : json({ error: 'unauthorized' }, 401);
    });
    const { api } = pilot(fetchImpl);
    const [first, second] = await Promise.all([api.books(), api.books()]);
    expect(first).toEqual([book]);
    expect(second).toEqual([book]);
    expect(refreshCalls).toBe(1);
  });

  it('rejects a bound-but-invalid session locally without sending a request', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const { api, setSession } = pilot(fetchImpl);
    setSession(null);
    await expect(api.books()).rejects.toMatchObject({ status: 401 });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('surfaces non-2xx as ApiError like the existing request path', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockImplementation(async () => json({ error: 'unauthorized' }, 401));
    const { api } = pilot(fetchImpl);
    await expect(api.books()).rejects.toBeInstanceOf(ApiError);
    await expect(api.books()).rejects.toMatchObject({ status: 401 });
  });
});
