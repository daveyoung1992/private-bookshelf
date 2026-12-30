import { EventEmitter } from 'node:events';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { AppProps } from 'next/app';
import { afterEach, expect, it, vi } from 'vitest';
import BookshelfShell from '@/components/privateBookshelf/BookshelfShell';
import {
  nowPlaying, publishPlayback, returnToReading, type FrameHandoff,
} from '@/services/privateBookshelf/playbackNavigation';
import { saveHostConfig } from '@/services/privateBookshelf/config';
import { clearSession, saveSession } from '@/services/privateBookshelf/session';
import { useReaderStore } from '@/store/readerStore';

const { saveBeforeSwitch } = vi.hoisted(() => ({ saveBeforeSwitch: vi.fn() }));
vi.mock('@/services/privateBookshelf/readerHost', () => ({
  privateReaderBooks: new Map([['hash', { bookId: 'narration', book: { hash: 'hash' }, saveBeforeSwitch }]]),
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
  return { beforePopState, container, events, navigation, push, route };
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
  clearSession();
  localStorage.clear();
  saveBeforeSwitch.mockReset();
  useReaderStore.setState({ viewStates: {} });
});

it.each([
  { from: '/', as: '/', playing: true, toc: false },
  { from: '/admin', as: '/admin.html', playing: true, toc: true },
  { from: '/reader', as: '/reader.html?book=companion', playing: false, toc: false },
])('returns from $as immediately and focuses when the original reader is visible', async ({ from, as, playing, toc }) => {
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
    if (companion) expect(companion.save).toHaveBeenCalledTimes(1);
    expect(push).toHaveBeenCalledExactlyOnceWith('/reader?book=narration', narrationPath);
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
    await act(async () => navigation.resolve(true));
    expect(focused).toHaveBeenCalledTimes(1);
  } finally {
    window.removeEventListener('pbs:focus-reading', focused);
  }
});

it('handles a rejected save and drops a return when the user starts a newer navigation', async () => {
  publishPlayback({ bookId: 'narration', chapter: '', title: '原书', playing: false });
  const { container, events, navigation, push, route } = mountShell();
  route('/reader', '/reader.html?book=companion');
  const companion = mockCompanionSave(container);
  const focused = vi.fn();
  window.addEventListener('pbs:focus-reading', focused);
  try {
    act(() => returnToReading());
    expect(companion.save).toHaveBeenCalledTimes(1);
    expect(push).toHaveBeenCalledExactlyOnceWith('/reader?book=narration', narrationPath);
    act(() => { events.emit('routeChangeStart', '/readest/admin.html'); });
    await act(async () => {
      companion.saving.reject(new Error('save failed'));
      navigation.resolve(true);
    });
    route('/reader', narrationPath);
    act(() => initView(screen.getByTestId('reader-view')));
    await act(async () => new Promise(requestAnimationFrame));
    expect(focused).not.toHaveBeenCalled();
  } finally {
    window.removeEventListener('pbs:focus-reading', focused);
  }
});

it('lets Next handle browser history immediately while notifying the companion', () => {
  publishPlayback({ bookId: 'narration', chapter: '', title: '原书', playing: false });
  const { beforePopState, container, push, route } = mountShell();
  route('/reader', '/reader.html?book=companion');
  const companion = mockCompanionSave(container);
  const handlePopState = beforePopState.mock.lastCall?.[0];
  expect(handlePopState()).toBe(true);
  expect(companion.save).toHaveBeenCalledTimes(1);
  expect(push).not.toHaveBeenCalled();
});

it('keeps tool traversal in the companion and lets Next handle a different book', () => {
  publishPlayback({ bookId: 'narration', chapter: '', title: '原书', playing: false });
  const { beforePopState, container, route } = mountShell();
  route('/reader', '/reader.html?book=companion');
  const companion = mockCompanionSave(container);
  const handlePopState = beforePopState.mock.lastCall?.[0];
  const original = location.href;
  try {
    history.replaceState({}, '', '/readest/reader.html?book=companion');
    expect(handlePopState({ options: { pbsLayers: [] } })).toBe(false);
    expect(companion.save).not.toHaveBeenCalled();
    history.replaceState({}, '', '/readest/reader.html?book=narration');
    expect(handlePopState({ options: { pbsLayers: [] } })).toBe(true);
    expect(companion.save).toHaveBeenCalledOnce();
  } finally {
    history.replaceState(null, '', original);
  }
});

it('keeps the visible reader when the other book stops without requesting narration', () => {
  publishPlayback({ bookId: 'narration', chapter: '', title: '原书', playing: true });
  const { container, route } = mountShell();
  route('/reader', '/reader.html?book=companion');
  const frame = container.querySelector('iframe')!;
  const original = frame.contentWindow!;
  const start = vi.fn();
  original.addEventListener('pbs:prepare-handoff', start);
  act(() => publishPlayback(null));
  expect(container.querySelector('iframe')?.contentWindow).toBe(original);
  expect(frame.hasAttribute('data-pbs-companion')).toBe(false);
  expect(start).not.toHaveBeenCalled();
});

function login(loginId: string) {
  saveHostConfig('https://test.invalid');
  saveSession({ loginId, accessToken: 'access-fixture', refreshToken: 'refresh-fixture' });
}

it.each([true, false])('promotes the same reader only for the original login (current=%s)', async current => {
  login('first');
  publishPlayback({ bookId: 'narration', chapter: '', title: '原书', playing: true });
  const { container, route } = mountShell();
  route('/reader', '/reader.html?book=companion');
  const element = container.querySelector('iframe')!;
  const companion = element.contentWindow!;
  const start = vi.fn();
  companion.addEventListener('pbs:prepare-handoff', event => {
    const detail = (event as CustomEvent<FrameHandoff>).detail;
    if (detail.bookId === 'companion') detail.start = start;
  });
  const replace = vi.fn();
  window.addEventListener('pbs:replace', replace);
  try {
    act(() => window.dispatchEvent(new CustomEvent('pbs:request-switch', { detail: companion })));
    if (!current) login('second');
    fireEvent.click(await screen.findByRole('button', { name: '切换朗读' }));
    expect(replace).toHaveBeenCalledTimes(current ? 1 : 0);
    expect(start).toHaveBeenCalledTimes(current ? 1 : 0);
    expect(container.querySelector('iframe')).toBe(element);
    expect(element.contentWindow).toBe(companion);
    expect(element.hasAttribute('data-pbs-companion')).toBe(!current);
  } finally {
    window.removeEventListener('pbs:replace', replace);
  }
});
