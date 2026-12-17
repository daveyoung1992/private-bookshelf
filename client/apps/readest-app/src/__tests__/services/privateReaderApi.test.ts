import { expect, it, vi } from 'vitest';
import { PrivateBookshelfApi } from '@/services/privateBookshelf/api';

const signal = new AbortController().signal;
const digest = 'ac'.repeat(32);
function client(fetchImpl: typeof fetch, baseUrl = 'https://reader.example.org') {
  return new PrivateBookshelfApi({ host: { baseUrl }, session: () => null, fetchImpl });
}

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
