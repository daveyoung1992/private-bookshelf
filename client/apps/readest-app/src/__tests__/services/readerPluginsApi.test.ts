import { expect, it, vi } from 'vitest';
import { PrivateBookshelfApi } from '@/services/privateBookshelf/api';
import { loadSession, saveSession } from '@/services/privateBookshelf/session';
import { saveHostConfig } from '@/services/privateBookshelf/config';

const baseUrl = 'https://reader.example.org';
const signal = new AbortController().signal;
const headers = { 'content-type': 'application/x-ndjson; charset=utf-8' };
const plugin = { id: 'sample', routes: ['GET items', 'POST entry'] };
function plugins(fetchImpl: typeof fetch) {
  let session = { loginId: 'session', accessToken: 'access', refreshToken: 'refresh' };
  return new PrivateBookshelfApi({ host: { baseUrl }, fetchImpl,
    session: () => session, onSessionRefreshed: next => { session = { ...session, ...next }; },
  }).readerPlugins('a/b');
}

it('binds JSON operations to the enabled panel, login and book without passing request options through', async () => {
  const fetchImpl = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ plugins: [plugin.id] }))
    .mockResolvedValueOnce(Response.json([1]))
    .mockResolvedValueOnce(Response.json({ saved: true }));
  const host = plugins(fetchImpl);
  expect(await host.list(signal)).toEqual([plugin.id]);
  const api = host.bind(plugin, signal);
  expect(Object.keys(api).sort()).toEqual(['json', 'stream']);
  expect(await api.json('GET items')).toEqual([1]);
  const options = { body: { item: 2 }, url: '/api/admin', method: 'GET', headers: { authorization: 'other' } };
  expect(await api.json('POST entry', options)).toEqual({ saved: true });
  const path = `${baseUrl}/api/plugins/sample/books/a%2Fb`;
  expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([`${baseUrl}/api/plugins`, `${path}/items`, `${path}/entry`]);
  for (const [, init] of fetchImpl.mock.calls) {
    expect(init).toMatchObject({ signal, redirect: 'error', cache: 'no-store' });
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer access');
  }
  expect(fetchImpl.mock.calls[2]?.[1]).toMatchObject({ method: 'POST', body: '{"item":2}' });
});

it('rejects undeclared methods, cross-plugin paths, URLs and GET bodies before fetch', async () => {
  const fetchImpl = vi.fn<typeof fetch>();
  const host = plugins(fetchImpl);
  const api = host.bind(plugin, signal);
  for (const operation of ['POST items', 'GET entry', 'GET https://other.example', 'GET /api/plugins/other',
    'GET ../other', 'GET items?x', 'GET items#x', 'GET items%2Fother', 'DELETE items', 'GET unknown']) {
    await expect(api.json(operation)).rejects.toThrow();
    await expect(api.stream(operation, vi.fn())).rejects.toThrow();
  }
  await expect(api.json('GET items', { body: {} })).rejects.toThrow();
  expect(() => host.bind({ ...plugin, id: '../other' }, signal)).toThrow();
  expect(fetchImpl).not.toHaveBeenCalled();
});

it.each([401, 429, 503, 'network'] as const)('never replays a POST after %s, even after token rotation', async status => {
  const fetchImpl = vi.fn<typeof fetch>(async url => {
    if (String(url).endsWith('/auth/refresh')) return Response.json({ access_token: 'new', refresh_token: 'rotated' });
    if (status === 'network') throw new TypeError('failed to fetch');
    return new Response(null, { status });
  });
  const api = plugins(fetchImpl).bind(plugin, signal);
  await expect(api.stream('POST entry', vi.fn(), { body: {} })).rejects.toThrow();
  expect(fetchImpl.mock.calls.filter(([url]) => String(url).endsWith('/entry'))).toHaveLength(1);
  if (status === 401) expect(fetchImpl).toHaveBeenCalledTimes(2);
});

it.each(['panel', 'request'])('cancels the stream while waiting for the next event on %s abort', async reason => {
  const panel = new AbortController();
  const request = new AbortController();
  const cancel = vi.fn();
  const stream = new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode('{"count":2}\n')); }, cancel,
  });
  const api = plugins(async () => new Response(stream, { headers })).bind(plugin, panel.signal);
  const event = vi.fn();
  const pending = api.stream('GET items', event, { signal: request.signal });
  await vi.waitFor(() => expect(event).toHaveBeenCalledWith({ count: 2 }));
  (reason === 'panel' ? panel : request).abort();
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  expect(cancel).toHaveBeenCalledOnce();
  expect(stream.locked).toBe(false);
  if (reason === 'panel') await expect(api.json('GET items')).rejects.toMatchObject({ name: 'AbortError' });
});

it('blocks plugin requests before login', async () => {
  const fetchImpl = vi.fn<typeof fetch>();
  const host = new PrivateBookshelfApi({ host: { baseUrl }, session: () => null, fetchImpl }).readerPlugins('same');
  const api = host.bind(plugin, signal);
  await expect(host.list(signal)).rejects.toMatchObject({ status: 401 });
  await expect(api.json('GET items')).rejects.toMatchObject({ status: 401 });
  await expect(api.stream('POST entry', vi.fn())).rejects.toMatchObject({ status: 401 });
  expect(fetchImpl).not.toHaveBeenCalled();
});

it('never uses a replacement login for an old book client or delivers an old response', async () => {
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json([]));
  const client = () => new PrivateBookshelfApi({ host: { baseUrl }, session: loadSession, fetchImpl })
    .readerPlugins('same').bind(plugin, signal);
  try {
    saveHostConfig(baseUrl);
    saveSession({ loginId: 'one', accessToken: 'first', refreshToken: 'one' });
    const original = client();
    const pending = original.json('GET items');
    saveSession({ loginId: 'two', accessToken: 'second', refreshToken: 'two' });
    await expect(pending).rejects.toMatchObject({ status: 401 });
    await expect(original.json('GET items')).rejects.toMatchObject({ status: 401 });
    await expect(original.stream('POST entry', vi.fn())).rejects.toMatchObject({ status: 401 });
    await client().json('GET items');
    expect(fetchImpl.mock.calls.map(([, init]) => new Headers(init?.headers).get('authorization')))
      .toEqual(['Bearer first', 'Bearer second']);
  } finally {
    localStorage.clear();
  }
});
