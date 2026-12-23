import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import type { PropsWithChildren } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import ReaderHost from '@/components/privateBookshelf/ReaderHost';
import { saveHostConfig } from '@/services/privateBookshelf/config';
import { privateReaderBooks } from '@/services/privateBookshelf/readerHost';
import { PlaybackAway } from '@/services/privateBookshelf/playbackNavigation';
import { createPrivateBookshelfTTSClient, getPrivateBookshelfTTSClient } from '@/services/privateBookshelf/registerTTSClient';
import { saveSession } from '@/services/privateBookshelf/session';
import { eventDispatcher } from '@/utils/event';

const readerView = vi.hoisted(() => ({ close: vi.fn(), isConnected: true }));
vi.mock('@/app/reader/components/Reader', () => ({ default: () => <div>Reader ready</div> }));
vi.mock('@/components/Providers', () => ({ default: ({ children }: PropsWithChildren) => children }));
vi.mock('@/context/EnvContext', () => ({ EnvProvider: ({ children }: PropsWithChildren) => children }));
vi.mock('@/store/bookDataStore', () => ({
  useBookDataStore: { getState: () => ({ clearBookData: vi.fn() }) },
}));
vi.mock('@/store/libraryStore', () => ({
  useLibraryStore: { getState: () => ({ setLibrary: vi.fn() }) },
}));
vi.mock('@/store/readerStore', () => ({
  useReaderStore: {
    subscribe: () => () => undefined,
    getState: () => ({
      bookKeys: Array.from(privateReaderBooks.keys(), (hash) => `${hash}-view`),
      getView: () => readerView,
      getViewState: () => ({ inited: true }),
      clearViewState: vi.fn(),
      setBookKeys: vi.fn(),
    }),
  },
}));

const origin = 'https://books.example';
const version = 'a'.repeat(64);
const updatedVersion = 'b'.repeat(64);
const fileHash = bytesToHex(sha256('file'));
const readerHash = bytesToHex(sha256(JSON.stringify([origin, 'book-a', fileHash])));
const oldCfi = 'epubcfi(/6/2)';
const newCfi = 'epubcfi(/6/4)';
const bookPath = '/api/books/book-a';
const openPath = '/api/me/books/book-a/open';
const progressPath = '/api/me/books/book-a/progress';
const emptyState = { preferences: {}, voice_id: null, bookmarks: [] };
const contentChanged = () => Response.json({ error: 'book content version changed' }, { status: 409 });
const opened = (contentVersion = version, stateAvailable = true) => Response.json({
  book: { title: 'A', author: 'B' }, content_version: contentVersion,
  progress: { chapter: 1, position: 0, cfi: oldCfi },
  state: stateAvailable ? emptyState : null, state_available: stateAvailable,
});
const details = (contentVersion = version) => Response.json({ book: { title: 'A' } }, {
  headers: { 'X-PBS-Content-Version': contentVersion },
});

function mockApi({
  open = () => opened(), detail = () => details(),
  file = () => new Response('file', { headers: { 'X-PBS-Content-Version': version, 'X-PBS-File-SHA256': fileHash } }),
  saveProgress = () => Response.json({ ok: true }),
  speak = () => new Response(new Uint8Array([1]), { headers: { 'content-type': 'audio/wav' } }),
} : {
  open?: () => Response | Promise<Response>;
  detail?: () => Response | Promise<Response>;
  file?: () => Response | Promise<Response>;
  saveProgress?: () => Response | Promise<Response>;
  speak?: () => Response | Promise<Response>;
} = {}) {
  const fetchImpl = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname } = new URL(String(input));
    if (pathname === openPath) return open();
    if (pathname === bookPath) return detail();
    if (pathname === `${bookPath}/file`) return file();
    if (pathname === progressPath && init?.method === 'PUT') return saveProgress();
    if (pathname === '/api/capabilities') return Response.json({ capabilities: { anchor_speech: true } });
    if (pathname === `${bookPath}/chapters/1`) {
      return Response.json({ chapter: { ordinal: 1, title: '第一章', text: '正文', content_version: version } });
    }
    if (pathname === '/api/voices') return Response.json({ voices: [{ id: 'voice', enabled: true, language: 'zh-CN' }] });
    if (pathname === '/api/tts/speak') return speak();
    throw new Error(`Unexpected request ${pathname}`);
  });
  vi.stubGlobal('fetch', fetchImpl);
  return {
    paths: () => fetchImpl.mock.calls.map(([url]) => new URL(String(url)).pathname),
    writes: () => fetchImpl.mock.calls.filter(([url]) => String(url).endsWith(progressPath)).map(([, init]) => init),
  };
}

async function waitForBook() {
  await screen.findByText('Reader ready');
  const [entry] = privateReaderBooks.values();
  if (!entry) throw new Error('Missing book entry');
  return entry;
}

function transition(type: 'pagehide' | 'pageshow', persisted: boolean) {
  fireEvent(window, new PageTransitionEvent(type, { persisted }));
}

const concealed = () => document.documentElement.hasAttribute('data-pbs-history-hidden');

beforeEach(() => {
  window.history.replaceState(null, '', '/readest/reader.html?book=book-a');
  saveHostConfig(origin);
  saveSession({ accessToken: 'access', refreshToken: 'refresh', loginId: 'login' });
  readerView.close.mockClear();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  document.getElementById('private-reader-policy')?.remove();
  window.history.replaceState(null, '', '/');
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('opens in two reads, reuses a trusted file digest and tolerates unavailable reader state', async () => {
  const { paths } = mockApi({ open: () => opened(version, false) });
  const digest = vi.fn();
  vi.stubGlobal('crypto', { subtle: { digest } });
  render(<ReaderHost />);
  const entry = await waitForBook();
  expect(paths()).toEqual([openPath, `${bookPath}/file`]);
  expect(entry.contentVersion).toBe(version);
  expect(entry.location).toBe(oldCfi);
  expect(entry.book.hash).toBe(readerHash);
  expect(digest).not.toHaveBeenCalled();
  const notice = screen.getByRole('status');
  expect(notice.textContent).toContain('暂时无法读取');
  expect(notice.closest('.toast.toast-center.toast-middle.pointer-events-none')).toBeTruthy();
});

it('computes the same reader identity with Web Crypto when the file digest is missing', async () => {
  mockApi({ file: () => new Response('file', { headers: { 'X-PBS-Content-Version': version } }) });
  const digest = vi.fn(async (_algorithm: string, input: ArrayBuffer) => sha256(new Uint8Array(input)).buffer);
  vi.stubGlobal('crypto', { subtle: { digest } });
  vi.stubGlobal('File', class extends File {
    override async arrayBuffer() { return new Uint8Array([102, 105, 108, 101]).buffer; }
  });
  render(<ReaderHost />);
  const entry = await waitForBook();
  expect(entry.book.hash).toBe(readerHash);
  expect(digest).toHaveBeenCalledExactlyOnceWith('SHA-256', expect.any(ArrayBuffer));
});

it.each([
  () => new Response('file', { headers: { 'Content-Length': '10', 'X-PBS-File-SHA256': fileHash } }),
  () => Promise.reject(new TypeError('download interrupted')),
])('refuses to mount an incomplete or interrupted file', async (file) => {
  mockApi({ file });
  render(<ReaderHost />);
  await screen.findByRole('button', { name: '重新打开书籍' });
  expect(privateReaderBooks.size).toBe(0);
  expect(screen.queryByText('Reader ready')).toBeNull();
});

it.each([true, false])('shows the file at chapter precision while refreshing a mismatched snapshot once (matches=%s)', async (matches) => {
  let finish!: (value: Response) => void;
  const open = vi.fn().mockImplementationOnce(() => opened()).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const { paths } = mockApi({ open, file: () => new Response('file', {
    headers: { 'X-PBS-Content-Version': updatedVersion, 'X-PBS-File-SHA256': fileHash },
  }) });
  render(<ReaderHost />);
  const entry = await waitForBook();
  expect(entry.location).toBeNull();
  expect(entry.readingPosition?.chapter).toBe(1);
  expect(entry.contentFeaturesAvailable).toBe(false);
  expect(screen.getByRole('status').textContent).toBe('正在核对书签和朗读所用的正文。');
  await act(async () => finish(opened(matches ? updatedVersion : version)));
  expect(entry.contentFeaturesAvailable).toBe(matches);
  expect(paths()).toEqual([openPath, `${bookPath}/file`, openPath]);
  expect(readerView.close).not.toHaveBeenCalled();
  if (matches) {
    expect(screen.queryByRole('status')).toBeNull();
  } else {
    expect(screen.getByRole('status').textContent).toContain('书籍正文已更新');
    const reopen = screen.getByRole('button', { name: '重新打开书籍' });
    expect(reopen.classList.contains('pointer-events-auto')).toBe(true);
    open.mockImplementation(() => opened(updatedVersion));
    fireEvent.click(reopen);
    await waitFor(() => expect(privateReaderBooks.get(entry.book.hash)).not.toBe(entry));
    await screen.findByText('Reader ready');
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.queryByRole('button', { name: '重新打开书籍' })).toBeNull();
  }
});

it.each(['canceled', 'failed', 'stopped', 'closed'] as const)('keeps preparation notices local to the visible reader and clears stale messages (%s)', async outcome => {
  let finish!: (value: Response) => void;
  let requestStarted!: () => void;
  const started = new Promise<void>(resolve => { requestStarted = resolve; });
  mockApi({ speak: () => new Promise(resolve => { finish = resolve; requestStarted(); }) });
  const host = (away: boolean) => <PlaybackAway.Provider value={away}><ReaderHost /></PlaybackAway.Provider>;
  const { rerender, unmount } = render(host(false));
  const entry = await waitForBook();
  const bookKey = `${entry.book.hash}-view`;
  const registered = await createPrivateBookshelfTTSClient({ bookKey, bookHash: entry.book.hash });
  const client = registered && getPrivateBookshelfTTSClient(registered);
  expect(client).toBeTruthy();
  const doc = new DOMParser().parseFromString('<p>正文</p>', 'text/html');
  const range = doc.createRange();
  range.selectNodeContents(doc.querySelector('p')!);
  const controller = new AbortController();
  vi.useFakeTimers();
  let pending!: Promise<unknown>;
  await act(async () => {
    pending = client!.speakAnchored([{ chapter: 1, mark: '0', range }], controller.signal, vi.fn()).next();
    await started;
    await vi.advanceTimersByTimeAsync(2_000);
  });
  const message = '正在准备朗读音频，请稍候。准备好后会继续播放。';
  expect(screen.getByRole('status').textContent).toBe(message);
  expect(screen.getByRole('status').closest('.toast.toast-center.toast-middle.pointer-events-none')).toBeTruthy();
  rerender(host(true));
  expect(screen.queryByRole('status')).toBeNull();
  rerender(host(false));
  expect(screen.getByRole('status').textContent).toBe(message);

  if (outcome === 'closed') {
    unmount();
    await act(async () => {
      finish(Response.json({ error: 'unavailable' }, { status: 503 }));
      await pending;
    });
    vi.useRealTimers();
    render(host(false));
    await waitForBook();
    expect(screen.queryByRole('status')).toBeNull();
    return;
  }

  rerender(host(true));
  await act(async () => {
    if (outcome === 'stopped') await eventDispatcher.dispatch('tts-playback-state', { bookKey, state: 'stopped' });
    if (outcome === 'canceled') controller.abort();
    finish(Response.json({ error: 'unavailable' }, { status: 503 }));
    await pending;
  });
  expect(screen.queryByRole('status')).toBeNull();
  rerender(host(false));
  if (outcome === 'failed') {
    expect(screen.getByRole('status').textContent).toBe('朗读服务暂时异常。请稍等片刻，再按播放重试。');
    await act(async () => { await eventDispatcher.dispatch('tts-playback-state', { bookKey, state: 'stopped' }); });
  }
  expect(screen.queryByRole('status')).toBeNull();
  unmount();
  expect(document.querySelector('.toast')).toBeNull();
});

it.each([false, true])('drains only the newer position after unmount, login changed=%s', async changed => {
  let finish!: (value: Response) => void;
  const saveProgress = vi.fn().mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }))
    .mockImplementation(() => Response.json({ ok: true }));
  const { writes } = mockApi({ saveProgress });
  const { unmount } = render(<ReaderHost />);
  const entry = await waitForBook();
  act(() => {
    entry.relocate(newCfi, 1, 'navigation');
    expect(entry.saveBeforeSwitch()).toBeUndefined();
    entry.relocate(null, 2, 'navigation');
  });
  expect(writes()).toHaveLength(1);
  expect(writes()[0]?.keepalive).toBe(true);
  expect(JSON.parse(String(writes()[0]?.body))).toEqual({ chapter: 2, position: 0, cfi: newCfi });
  unmount();
  if (changed) saveSession({ accessToken: 'other', refreshToken: 'other', loginId: 'other' });
  await act(async () => finish(Response.json({ ok: true })));
  expect(writes()).toHaveLength(changed ? 1 : 2);
  if (!changed) {
    expect(writes()[1]?.keepalive).toBe(true);
    expect(JSON.parse(String(writes()[1]?.body))).toEqual({ chapter: 3, position: 0, cfi: null });
  }
});

it('saves distinct chapters with no CFI and only retries failed progress on another reading action', async () => {
  const saveProgress = vi.fn().mockImplementationOnce(() => new Response(null, { status: 503 }))
    .mockImplementation(() => Response.json({ ok: true }));
  const { writes } = mockApi({ saveProgress });
  render(<ReaderHost />);
  const entry = await waitForBook();
  await act(async () => { entry.relocate('bad cfi', 1, 'navigation'); await entry.flush(); });
  await entry.flush();
  expect(saveProgress).toHaveBeenCalledTimes(1);
  await act(async () => {
    entry.relocate(null, 1, 'page');
    await entry.flush();
    entry.relocate(null, 2, 'page');
    await entry.flush();
    entry.relocate(null, 2, 'page');
    await entry.flush();
  });
  expect(writes().map(request => JSON.parse(String(request?.body)))).toEqual([
    { chapter: 2, position: 0, cfi: null },
    { chapter: 2, position: 0, cfi: null },
    { chapter: 3, position: 0, cfi: null },
  ]);
});

it.each(['chapter not found', 'book not found'])('limits a 404 to the affected resource: %s', async error => {
  mockApi({ saveProgress: () => Response.json({ error }, { status: 404 }) });
  render(<ReaderHost />);
  const entry = await waitForBook();
  await act(async () => { entry.relocate(null, 1, 'page'); await entry.flush(); });
  expect(privateReaderBooks.has(entry.book.hash)).toBe(error === 'chapter not found');
});

it('stops mismatched speech and keeps the authorized reader and chapter progress active', async () => {
  const { paths, writes } = mockApi({ speak: contentChanged });
  const stop = vi.fn();
  eventDispatcher.on('tts-stop', stop);
  try {
    render(<ReaderHost />);
    const entry = await waitForBook();
    const bookKey = `${entry.book.hash}-view`;
    const options = { bookKey, bookHash: entry.book.hash };
    const registered = await createPrivateBookshelfTTSClient(options);
    const client = registered && getPrivateBookshelfTTSClient(registered);
    expect(client).toBeTruthy();
    const doc = new DOMParser().parseFromString('<p>正文</p>', 'text/html');
    const range = doc.createRange();
    range.selectNodeContents(doc.querySelector('p')!);
    const speak = () => client!.speakAnchored([{ chapter: 1, mark: '0', range }], new AbortController().signal, vi.fn()).next();
    await act(async () => { expect((await speak()).value).toMatchObject({ code: 'error' }); });
    await speak();
    expect(stop).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ detail: { bookKey } }));
    expect(screen.getByRole('button', { name: '重新打开书籍' })).toBeTruthy();
    expect(privateReaderBooks.get(entry.book.hash)).toBe(entry);
    expect(await createPrivateBookshelfTTSClient(options)).toBeNull();
    await act(async () => { entry.relocate(newCfi, 1, 'page'); await entry.flush(); });
    expect(JSON.parse(String(writes()[0]?.body))).toEqual({ chapter: 2, position: 0, cfi: null });
    expect(paths().filter(path => path === '/api/tts/speak')).toHaveLength(1);
  } finally {
    eventDispatcher.off('tts-stop', stop);
  }
});

it('does not recheck normal history events, conceals cached content and reuses the same view after an online ACL check', async () => {
  let finish!: (value: Response) => void;
  const { paths, writes } = mockApi({ detail: () => new Promise(resolve => { finish = resolve; }) });
  const { container } = render(<ReaderHost />);
  const entry = await waitForBook();
  transition('pageshow', false);
  expect(paths()).toEqual([openPath, `${bookPath}/file`]);
  transition('pagehide', true);
  expect(concealed()).toBe(true);
  expect(container.inert).toBe(true);
  transition('pageshow', true);
  expect(concealed()).toBe(true);
  expect(paths().at(-1)).toBe(bookPath);
  entry.relocate(newCfi, 1, 'page');
  await entry.flush();
  expect(writes()).toHaveLength(0);
  await act(async () => finish(details()));
  expect(concealed()).toBe(false);
  expect(container.inert).toBe(false);
  expect(privateReaderBooks.get(entry.book.hash)).toBe(entry);
  expect(paths()).toEqual([openPath, `${bookPath}/file`, bookPath]);
  expect(readerView.close).not.toHaveBeenCalled();
});

it('reopens normally when the online check returns no content identifier', async () => {
  const { paths } = mockApi({ detail: () => Response.json({ book: { title: 'A' } }) });
  render(<ReaderHost />);
  const first = await waitForBook();
  transition('pagehide', true);
  transition('pageshow', true);
  await waitFor(() => {
    const reopened = privateReaderBooks.get(first.book.hash);
    expect(reopened).toBeDefined();
    expect(reopened).not.toBe(first);
  });
  expect(paths()).toEqual([openPath, `${bookPath}/file`, bookPath, openPath, `${bookPath}/file`]);
  expect(concealed()).toBe(false);
  expect(readerView.close).toHaveBeenCalledOnce();
});

it('keeps cached content concealed after a failed check, then shows an authorized older view in chapter mode', async () => {
  let online = false;
  const detail = vi.fn(async () => {
    if (!online) throw new TypeError('offline');
    return details(updatedVersion);
  });
  mockApi({ detail });
  render(<ReaderHost />);
  const entry = await waitForBook();
  transition('pagehide', true);
  transition('pageshow', true);
  const retry = await screen.findByRole('button', { name: '重试' }, { timeout: 4000 });
  expect(concealed()).toBe(true);
  online = true;
  fireEvent.click(retry);
  await waitFor(() => expect(concealed()).toBe(false));
  expect(entry.contentFeaturesAvailable).toBe(false);
  expect(screen.getByRole('button', { name: '重新打开书籍' })).toBeTruthy();
});

it('discards an outdated authorization result during rapid history traversal', async () => {
  let finishOld!: (value: Response) => void;
  let finishLatest!: (value: Response) => void;
  const detail = vi.fn().mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve; }))
    .mockImplementationOnce(() => new Promise(resolve => { finishLatest = resolve; }));
  mockApi({ detail });
  render(<ReaderHost />);
  const entry = await waitForBook();
  transition('pagehide', true);
  transition('pageshow', true);
  transition('pagehide', true);
  transition('pageshow', true);
  await act(async () => finishOld(Response.json({ error: 'book not found' }, { status: 404 })));
  expect(concealed()).toBe(true);
  expect(privateReaderBooks.get(entry.book.hash)).toBe(entry);
  await act(async () => finishLatest(details()));
  expect(concealed()).toBe(false);
});

it.each([true, false])('clears cached content when the login changes or access is revoked (login=%s)', async (loginChanged) => {
  const detail = vi.fn(() => Response.json({ error: 'book not found' }, { status: 404 }));
  mockApi({ detail });
  render(<ReaderHost />);
  await waitForBook();
  transition('pagehide', true);
  if (loginChanged) saveSession({ accessToken: 'new', refreshToken: 'new-refresh', loginId: 'new-login' });
  transition('pageshow', true);
  await waitFor(() => expect(privateReaderBooks.size).toBe(0));
  expect(concealed()).toBe(true);
  expect(screen.queryByText('Reader ready')).toBeNull();
  expect(detail).toHaveBeenCalledTimes(loginChanged ? 0 : 1);
});
