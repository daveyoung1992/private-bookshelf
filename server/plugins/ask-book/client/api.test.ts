import { expect, it, vi } from 'vitest';
import { PrivateBookshelfApi } from '@/services/privateBookshelf/api';
import { builtins } from '@reader-plugins';
import { createAskBookApi } from './api';
import Panel from './index';

const plugin = builtins.find(item => item.Panel === Panel)!;
const baseUrl = 'https://reader.example.org';
const signal = new AbortController().signal;
const headers = { 'content-type': 'application/x-ndjson; charset=utf-8' };
function plugins(fetchImpl: typeof fetch) {
  const session = { loginId: 'session', accessToken: 'access', refreshToken: 'refresh' };
  const host = new PrivateBookshelfApi({ host: { baseUrl }, fetchImpl, session: () => session });
  return createAskBookApi(host.readerPlugins('a/b').bind(plugin, signal));
}

it('loads history and delivers split UTF-8 deltas before the final line', async () => {
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } });
  const fetchImpl = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ turns: [{ question: '「选文」\n问题', answer: '回答' }] }))
    .mockResolvedValueOnce(new Response(body, { headers }));
  const api = plugins(fetchImpl);
  expect(await api.history(signal)).toEqual([{ question: '「选文」\n问题', answer: '回答' }]);
  const delta = vi.fn();
  const answer = api.ask('问题', '选文', signal, delta);
  const bytes = new TextEncoder().encode('{"delta":"书"}\r\n{"delta":"中"}\n{"do');
  for (const byte of bytes) stream.enqueue(Uint8Array.of(byte));
  await vi.waitFor(() => expect(delta.mock.calls).toEqual([['书'], ['中']]));
  stream.enqueue(new TextEncoder().encode('ne":true}'));
  stream.close();
  await answer;
  const chat = `${baseUrl}/api/plugins/${plugin.id}/books/a%2Fb/chat`;
  expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([chat, chat]);
  const post = fetchImpl.mock.calls[1]![1]!;
  expect(post.method).toBe('POST');
  expect(new Headers(post.headers).get('content-type')).toBe('application/json');
  expect(JSON.parse(String(post.body))).toEqual({ question: '问题', selection: '选文' });
});

it.each(['{"delta":"未完成"}\n', '{"error":"internal detail"}\n', 'bad json\n', '{"done":true,"error":"bad"}\n'])
  ('rejects interrupted or malformed event streams (%s)', async line => {
    const api = plugins(async () => new Response(line, { headers }));
    await expect(api.ask('问题', undefined, signal, vi.fn())).rejects.toThrow();
  });

it('rejects malformed history', async () => {
  const api = plugins(async () => Response.json({ turns: [{ question: '问题' }] }));
  await expect(api.history(signal)).rejects.toThrow();
});

it('validates lengths before sending, and accepts the exact limits', async () => {
  const fetchImpl = vi.fn<typeof fetch>(async () => new Response('{"delta":"答"}\n{"done":true}\n', { headers }));
  const api = plugins(fetchImpl);
  await expect(api.ask('  ', undefined, signal, vi.fn())).rejects.toThrow();
  await expect(api.ask('问'.repeat(2001), undefined, signal, vi.fn())).rejects.toThrow();
  await expect(api.ask('问', '文'.repeat(4001), signal, vi.fn())).rejects.toThrow();
  await api.ask('问'.repeat(2000), '文'.repeat(4000), signal, vi.fn());
  expect(fetchImpl).toHaveBeenCalledOnce();
});
