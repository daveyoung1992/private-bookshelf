import { EventEmitter } from 'node:events';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import type { AppProps } from 'next/app';
import { afterEach, expect, it, vi } from 'vitest';
import BookshelfShell from '@/components/privateBookshelf/BookshelfShell';
import { nowPlaying, publishPlayback, returnToReading } from '@/services/privateBookshelf/playbackNavigation';
import { useReaderStore } from '@/store/readerStore';

vi.mock('@/services/privateBookshelf/readerHost', () => ({
  privateReaderBooks: new Map([['hash', { bookId: 'narration', flush: async () => {} }]]),
  privateReaderUrl: (id: string) => `/readest/reader.html?book=${id}`,
  privateShelfUrl: '/readest/',
}));
vi.mock('@/store/readerStore', async () => {
  const { create } = await import('zustand');
  return { useReaderStore: create(() => ({ viewStates: {} })) };
});

const Reader = () => <div data-testid='reader-view' />;
const OtherPage = () => <main />;
const narrationPath = '/reader.html?book=narration';

function mountShell() {
  const events = new EventEmitter();
  const navigation = Promise.withResolvers<boolean>();
  const push = vi.fn((_route: string, as: string) => {
    events.emit('routeChangeStart', `/readest${as}`);
    return navigation.promise;
  });
  const beforePopState = vi.fn();
  const renderRoute = (pathname: string, asPath: string, isReady = true) => (
    <BookshelfShell Component={pathname === '/reader' ? Reader : OtherPage} pageProps={{}}
      router={{ pathname, asPath, isReady, events, beforePopState, push } as unknown as AppProps['router']} />
  );
  const { container, rerender } = render(renderRoute('/reader', narrationPath));
  const route = (pathname: string, asPath: string, isReady?: boolean) =>
    rerender(renderRoute(pathname, asPath, isReady));
  return { container, events, navigation, push, route };
}

function initView(view: HTMLElement) {
  const state = { key: 'hash-view', isPrimary: true, inited: true, view };
  useReaderStore.setState({ viewStates: { 'hash-view': state as unknown as ReturnType<typeof useReaderStore.getState>['viewStates'][string] } });
}

function mockCompanionSave(container: HTMLElement) {
  const companion = container.querySelector('iframe')!.contentWindow!;
  const saving = Promise.withResolvers<boolean>();
  const save = vi.fn((event: Event) => { (event as CustomEvent).detail.saved = saving.promise; });
  companion.addEventListener('pbs:save-position', save, { once: true });
  return { save, saving };
}

afterEach(() => {
  cleanup();
  publishPlayback(null);
  useReaderStore.setState({ viewStates: {} });
});

it.each([
  { from: '/', as: '/', playing: true, toc: false },
  { from: '/admin', as: '/admin.html', playing: true, toc: true },
  { from: '/reader', as: '/reader.html?book=companion', playing: false, toc: false },
])('returns from $as after saving and after the original reader is visible', async ({ from, as, playing, toc }) => {
  const snapshot = { bookId: 'narration', chapter: '第 2 章', title: '原书', playing };
  publishPlayback(snapshot);
  const { container, navigation, push, route } = mountShell();
  const view = screen.getByTestId('reader-view');
  route(from, as);
  const companion = from === '/reader' ? mockCompanionSave(container) : null;
  const focused = vi.fn((event: Event) => ({
    detail: (event as CustomEvent).detail,
    hidden: view.closest('[data-pbs-host]')?.hasAttribute('inert'),
    companionOpen: Boolean(container.querySelector('iframe')),
    playback: nowPlaying(),
  }));
  window.addEventListener('pbs:focus-reading', focused);
  try {
    act(() => returnToReading(toc));
    if (companion) {
      expect(companion.save).toHaveBeenCalledTimes(1);
      expect(push).not.toHaveBeenCalled();
      await act(async () => companion.saving.resolve(true));
    }
    expect(push).toHaveBeenCalledExactlyOnceWith('/reader?book=narration', narrationPath);
    expect(focused).not.toHaveBeenCalled();
    await act(async () => navigation.resolve(true));
    expect(focused).not.toHaveBeenCalled();
    route('/reader', narrationPath, false);
    expect(screen.getByTestId('reader-view')).toBe(view);
    expect(focused).not.toHaveBeenCalled();
    route('/reader', narrationPath);
    await act(async () => new Promise(requestAnimationFrame));
    expect(focused).not.toHaveBeenCalled();
    act(() => initView(view));
    await waitFor(() => expect(focused).toHaveBeenCalledTimes(1));
    expect(focused).toHaveReturnedWith({ detail: { toc }, hidden: false, companionOpen: false, playback: snapshot });
  } finally {
    window.removeEventListener('pbs:focus-reading', focused);
  }
});

it.each(['failed save', 'new route'])('keeps a return from replacing navigation after a %s', async (reason) => {
  publishPlayback({ bookId: 'narration', chapter: '', title: '原书', playing: false });
  const { container, events, push, route } = mountShell();
  route('/reader', '/reader.html?book=companion');
  const companion = mockCompanionSave(container);
  act(() => returnToReading());
  if (reason === 'new route') act(() => { events.emit('routeChangeStart', '/readest/admin.html'); });
  await act(async () => companion.saving.resolve(reason === 'new route'));
  expect(companion.save).toHaveBeenCalledTimes(1);
  expect(push).not.toHaveBeenCalled();
  expect(container.querySelector('iframe')).toBeTruthy();
});
