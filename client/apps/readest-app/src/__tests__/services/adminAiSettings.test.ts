import { expect, test, vi } from 'vitest';
import { PrivateBookshelfApi } from '@/services/privateBookshelf/api';

test.each([401, 503])('targeted analysis sends the confirmed ranges and request ID once on %i', async (status) => {
  const fetchImpl = vi.fn(async (url: RequestInfo | URL, _init?: RequestInit) => String(url).endsWith('/auth/refresh')
    ? Response.json({ access_token: 'rotated', refresh_token: 'next' })
    : Response.json({ error: 'unavailable' }, { status }));
  const onSessionRefreshed = vi.fn();
  const api = new PrivateBookshelfApi({
    host: { baseUrl: 'https://books.example.org' }, fetchImpl, onSessionRefreshed,
    session: () => ({ loginId: 'admin', accessToken: 'access', refreshToken: 'refresh' }),
  });
  const body = { target: { book_id: 'book/1', analysis_base: 'snapshot', ranges: [{ start: 5, end: 6 }, { start: 500, end: 500 }] },
    mode: 'rebuild' as const, request_id: crypto.randomUUID() };
  await expect(api.adminStartAiJob(body)).rejects.toMatchObject({ status });
  expect(onSessionRefreshed).toHaveBeenCalledTimes(status === 401 ? 1 : 0);
  expect(fetchImpl.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual(status === 401
    ? ['/api/admin/ai/jobs', '/api/auth/refresh'] : ['/api/admin/ai/jobs']);
  const [, init] = fetchImpl.mock.calls[0]!;
  expect(init?.method).toBe('POST');
  expect(JSON.parse(String(init?.body))).toEqual(body);
});

test.each(['adopt', 'discard'] as const)('review %s never replays a decision after a 401', async action => {
  const fetchImpl = vi.fn(async (url: RequestInfo | URL, _init?: RequestInit) => String(url).endsWith('/auth/refresh')
    ? Response.json({ access_token: 'rotated', refresh_token: 'next' }) : Response.json({}, { status: 401 }));
  const api = new PrivateBookshelfApi({ host: { baseUrl: 'https://books.example.org' }, fetchImpl,
    session: () => ({ loginId: 'admin', accessToken: 'access', refreshToken: 'refresh' }) });
  const input = { action, resultId: 8, revisionId: 'r' };
  await expect(api.adminAiJobAction('task/1', input)).rejects.toMatchObject({ status: 401 });
  expect(fetchImpl.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual(['/api/admin/ai/jobs/task%2F1/action', '/api/auth/refresh']);
  expect(JSON.parse(String(fetchImpl.mock.calls[0]![1]?.body))).toEqual(input);
});

test('reads full AI settings and sends only ordered account/model IDs and enabled flags', async () => {
  const selection = { account_id: 'first', model_id: 'group/story' };
  const models = [
    { ...selection, enabled: true, active: false, reason: 'quota', cooldown_until: '2030-02-01T00:00:00Z' },
    { ...selection, account_id: 'second', enabled: true, active: true, reason: null, cooldown_until: null },
    { ...selection, model_id: 'other', enabled: false, active: false, reason: null, cooldown_until: null },
  ];
  const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) =>
    Response.json(init?.body === '{"models":[]}' ? { selection: null, models: [] } : { selection, models }));
  const api = new PrivateBookshelfApi({
    host: { baseUrl: 'https://books.example.org' }, fetchImpl,
    session: () => ({ loginId: 'admin', accessToken: 'access', refreshToken: 'refresh' }),
  });
  expect(await api.adminAiSettings()).toEqual({ selection, models });
  expect(fetchImpl.mock.calls[0]?.[1]?.cache).toBe('no-store');
  expect(await api.adminSaveAiSettings({ models })).toEqual({ selection, models });
  const [url, init] = fetchImpl.mock.calls[1]!;
  expect(String(url)).toBe('https://books.example.org/api/admin/ai/settings');
  expect(init?.method).toBe('PUT');
  expect(JSON.parse(String(init?.body))).toEqual({ models: [
    { ...selection, enabled: true },
    { ...selection, account_id: 'second', enabled: true },
    { ...selection, model_id: 'other', enabled: false },
  ] });
  expect(await api.adminSaveAiSettings({ models: [] })).toEqual({ selection: null, models: [] });
});
