import type { PropsWithChildren } from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import ReaderHost from '@/components/privateBookshelf/ReaderHost';
import { saveHostConfig } from '@/services/privateBookshelf/config';
import { privateReaderBooks } from '@/services/privateBookshelf/readerHost';
import { createPrivateBookshelfTTSClient, getPrivateBookshelfTTSClient } from '@/services/privateBookshelf/registerTTSClient';
import { saveSession } from '@/services/privateBookshelf/session';
import { eventDispatcher } from '@/utils/event';

const readerView = vi.hoisted(() => ({ close: vi.fn() }));
vi.mock('@/app/reader/components/Reader', () => ({
  default: () => <div>Reader ready</div>,
}));
vi.mock('@/components/Providers', () => ({ default: ({ children }: PropsWithChildren) => children }));
vi.mock('@/context/EnvContext', () => ({ EnvProvider: ({ children }: PropsWithChildren) => children }));
vi.mock('@/store/bookDataStore', () => ({
  useBookDataStore: { getState: () => ({ clearBookData: vi.fn() }) },
}));
vi.mock('@/store/libraryStore', () => ({
  useLibraryStore: { getState: () => ({ setLibrary: vi.fn() }) },
}));
vi.mock('@/store/readerStore', () => ({
  useReaderStore: { getState: () => ({
    bookKeys: Array.from(privateReaderBooks.keys(), (hash) => `${hash}-view`),
    getView: () => readerView,
    clearViewState: vi.fn(),
    setBookKeys: vi.fn(),
  }) },
}));

const version = 'a'.repeat(64);
const oldCfi = 'epubcfi(/6/2)';
const newCfi = 'epubcfi(/6/4)';
const progressPath = '/api/me/books/book-a/progress';
const contentChanged = () => Response.json({ error: 'book content version changed' }, { status: 409 });
const progressAt = (revision: number) => ({ progress: { chapter: 1, position: 0, cfi: oldCfi, revision } });

function mockApi({
  contentVersion = version as string | null,
  anchorSpeech = false,
  getProgress = () => Response.json(progressAt(2)),
  saveProgress = () => Response.json({ ok: true, revision: 3 }),
  speak = () => new Response(new Uint8Array([1]), { headers: { 'content-type': 'audio/wav' } }),
} = {}) {
  const fetchImpl = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname } = new URL(String(input));
    if (pathname === '/api/books/book-a') return Response.json({ book: { title: 'A', author: 'B' } });
    if (pathname === '/api/books/book-a/file') {
      return new Response('file', { headers: contentVersion ? { 'X-PBS-Content-Version': contentVersion } : {} });
    }
    if (pathname === progressPath) return init?.method === 'PUT' ? saveProgress() : getProgress();
    if (pathname === '/api/capabilities') return Response.json({ capabilities: anchorSpeech ? { anchor_speech: true } : {} });
    if (pathname === '/api/books/book-a/chapters/1') {
      return Response.json({ chapter: { ordinal: 1, title: '第一章', text: '正文', content_version: contentVersion } });
    }
    if (pathname === '/api/voices') {
      return Response.json({ voices: [{ id: 'voice', enabled: true, language: 'zh-CN' }] });
    }
    if (pathname === '/api/tts/speak') return speak();
    throw new Error(`Unexpected request ${pathname}`);
  });
  vi.stubGlobal('fetch', fetchImpl);
  return fetchImpl;
}

async function waitForBook() {
  await screen.findByText('Reader ready');
  const [entry] = privateReaderBooks.values();
  if (!entry) throw new Error('Missing book entry');
  return entry;
}

beforeEach(() => {
  window.history.replaceState(null, '', '/readest/reader.html?book=book-a');
  saveHostConfig('https://books.example');
  saveSession({ accessToken: 'access', refreshToken: 'refresh' });
  readerView.close.mockClear();
});

afterEach(() => {
  cleanup();
  document.getElementById('private-reader-policy')?.remove();
  window.history.replaceState(null, '', '/');
  localStorage.clear();
  vi.unstubAllGlobals();
});

it('rejects mismatched file and progress versions and reads the new progress on reopen', async () => {
  const fetchImpl = mockApi({ getProgress: contentChanged });
  const previous = render(<ReaderHost />);
  await screen.findByRole('button', { name: '重新打开书籍' });
  expect(screen.getAllByRole('status')).toHaveLength(1);
  expect(screen.getByRole('status').textContent).toContain('书籍正文已更新');
  expect(privateReaderBooks.size).toBe(0);
  expect(fetchImpl.mock.calls.map(([url]) => String(url).replace('https://books.example', ''))).toEqual([
    '/api/books/book-a', '/api/books/book-a/file', `${progressPath}?content_version=${version}`,
  ]);

  previous.unmount();
  const updatedVersion = 'b'.repeat(64);
  const reopened = mockApi({
    contentVersion: updatedVersion,
    getProgress: () => Response.json({ progress: { chapter: 2, position: 0, cfi: newCfi, revision: 5 } }),
  });
  render(<ReaderHost />);
  const entry = await waitForBook();
  expect(entry.contentVersion).toBe(updatedVersion);
  expect(entry.location).toBe(newCfi);
  expect(new URL(String(reopened.mock.calls[2]?.[0])).search).toBe(`?content_version=${updatedVersion}`);
  expect(screen.queryByRole('button', { name: '重新打开书籍' })).toBeNull();
});

it('blocks a book switch on failed progress and retries only on explicit confirmation', async () => {
  const saveProgress = vi.fn().mockReturnValueOnce(new Response(null, { status: 503 }))
    .mockReturnValueOnce(Response.json({ ok: true, revision: 3 }));
  mockApi({ saveProgress });
  render(<ReaderHost />);
  const entry = await waitForBook();
  await act(async () => {
    entry.relocate(newCfi, 1, 'navigation');
    expect(await entry.saveBeforeSwitch()).toBe(false);
    expect(saveProgress).toHaveBeenCalledTimes(1);
    expect(await entry.saveBeforeSwitch()).toBe(true);
  });
  expect(entry.location).toBe(newCfi);
});

it('keeps revision-conflict recovery versioned and discards old CFI writes after a version conflict', async () => {
  const fetchImpl = mockApi({
    getProgress: vi.fn().mockReturnValueOnce(Response.json(progressAt(2))).mockReturnValueOnce(Response.json(progressAt(3))),
    saveProgress: vi.fn()
      .mockReturnValueOnce(Response.json({ error: 'reading progress changed' }, { status: 409 }))
      .mockImplementationOnce(contentChanged),
  });
  render(<ReaderHost />);
  const entry = await waitForBook();
  await act(async () => {
    entry.relocate(newCfi, 1, 'navigation');
    await entry.flush();
  });
  expect(screen.getByRole('status').textContent).toContain('另一设备已更新进度');
  expect(privateReaderBooks.get(entry.book.hash)).toBe(entry);

  const requestCountBeforeLateMarks = fetchImpl.mock.calls.length;
  await act(async () => {
    entry.relocate('epubcfi(/6/8)', 2, 'speech');
    await entry.followPlayback(() => entry.relocate('epubcfi(/6/10)', 3, 'navigation'));
    entry.relocate('epubcfi(/6/12)', 3, 'speech');
    await entry.flush();
  });
  expect(fetchImpl).toHaveBeenCalledTimes(requestCountBeforeLateMarks);

  await act(async () => {
    entry.relocate(newCfi, 1, 'navigation');
    await entry.flush();
  });
  await screen.findByRole('button', { name: '重新打开书籍' });
  expect(readerView.close).toHaveBeenCalledOnce();
  expect(privateReaderBooks.size).toBe(0);
  const sent = fetchImpl.mock.calls.filter(([url]) => new URL(String(url)).pathname === progressPath);
  expect(sent.map(([url, init]) => init?.body ? JSON.parse(init.body as string) : new URL(String(url)).search)).toEqual([
    `?content_version=${version}`,
    { chapter: 2, position: 0, cfi: newCfi, revision: 2, content_version: version },
    `?content_version=${version}`,
    { chapter: 2, position: 0, cfi: newCfi, revision: 3, content_version: version },
  ]);
  const requestCount = fetchImpl.mock.calls.length;
  entry.relocate('epubcfi(/6/6)', 2, 'navigation');
  await entry.flush();
  expect(fetchImpl).toHaveBeenCalledTimes(requestCount);
});

it('stops the current Reader when versioned speech gets 409 and blocks subsequent synthesis', async () => {
  const fetchImpl = mockApi({ speak: contentChanged, anchorSpeech: true });
  const stop = vi.fn();
  eventDispatcher.on('tts-stop', stop);
  try {
    render(<ReaderHost />);
    const entry = await waitForBook();
    const bookKey = `${entry.book.hash}-view`;
    const registered = await createPrivateBookshelfTTSClient({ bookKey });
    const client = registered && getPrivateBookshelfTTSClient(registered);
    expect(client).not.toBeNull();
    const doc = new DOMParser().parseFromString('<p>正文</p>', 'text/html');
    const range = doc.createRange();
    range.selectNodeContents(doc.querySelector('p')!);
    const speak = () => client!.speakAnchored([{ chapter: 1, mark: '0', range }], new AbortController().signal, vi.fn()).next();
    await act(async () => {
      expect((await speak()).value).toMatchObject({ code: 'error' });
    });
    expect((await speak()).value).toMatchObject({ code: 'error' });
    expect(stop).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ detail: { bookKey } }));
    expect(screen.getAllByRole('status')).toHaveLength(1);
    expect(screen.getByRole('button', { name: '重新打开书籍' })).toBeTruthy();
    expect(privateReaderBooks.size).toBe(0);
    const requests = fetchImpl.mock.calls.filter(([url]) => String(url).endsWith('/api/tts/speak'));
    expect(requests).toHaveLength(1);
    expect(JSON.parse(requests[0]![1]!.body as string)).toEqual({
      book_id: 'book-a', content_version: version, voice_id: 'voice', rate: 1,
      chapter_ordinal: 1, source: 'text', start: 0, end: 2,
    });
  } finally {
    eventDispatcher.off('tts-stop', stop);
  }
});

it('omits the version from progress and speech requests when the server does not supply the header', async () => {
  const fetchImpl = mockApi({ contentVersion: null });
  render(<ReaderHost />);
  const entry = await waitForBook();
  entry.relocate(newCfi, 1, 'navigation');
  await entry.flush();
  const client = await createPrivateBookshelfTTSClient({ bookHash: entry.book.hash });
  const speech = client!.speak('<speak>正文</speak>', new AbortController().signal, true);
  expect((await speech[Symbol.asyncIterator]().next()).value).toMatchObject({ code: 'end' });

  expect(fetchImpl.mock.calls.filter(([url]) => String(url).includes(progressPath)).map(([url]) => new URL(String(url)).search))
    .toEqual(['', '']);
  const writeBodies = fetchImpl.mock.calls.flatMap(([, init]) => init?.body ? [JSON.parse(init.body as string)] : []);
  expect(writeBodies).toHaveLength(2);
  for (const body of writeBodies) expect(body).not.toHaveProperty('content_version');
});
