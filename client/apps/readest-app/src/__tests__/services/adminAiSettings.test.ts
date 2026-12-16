import { expect, test, vi } from 'vitest';
import { PrivateBookshelfApi } from '@/services/privateBookshelf/api';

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
