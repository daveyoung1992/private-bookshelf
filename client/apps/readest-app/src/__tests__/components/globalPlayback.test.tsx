import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GlobalPlayback } from '@/components/privateBookshelf/GlobalPlayback';
import { nowPlaying, PlaybackAway } from '@/services/privateBookshelf/playbackNavigation';
import * as navigation from '@/services/privateBookshelf/playbackNavigation';
import { eventDispatcher } from '@/utils/event';

const { entry } = vi.hoisted(() => ({ entry: {
  bookId: 'book', book: { title: '海风来信' }, active: true,
  saveBeforeSwitch: vi.fn(), loadCover: vi.fn().mockResolvedValue(null),
} }));
vi.mock('@/services/privateBookshelf/readerHost', () => ({ privateReaderBooks: new Map([['book', entry]]) }));
vi.mock('@/services/tts/TTSSessionManager', () => ({ getBookHashFromKey: () => 'book' }));
vi.mock('@/store/readerProgressStore', () => ({ useBookProgress: () => ({ index: 1, sectionLabel: '灯塔' }) }));
vi.mock('@/store/readerStore', () => ({ useReaderStore: () => ({ isEink: true }) }));
vi.mock('@/store/bookDataStore', () => ({ useBookDataStore: {} }));
vi.mock('@/store/sidebarStore', () => ({ useSidebarStore: {} }));
vi.mock('@/app/reader/components/tts/useMiniPlayerPosition', () => ({ useMiniPlayerPosition: () => ({ bottomOffset: 74, safeAreaMargin: 0 }) }));
vi.mock('@/hooks/useTranslation', () => ({ useTranslation: () => (key: string) => key }));

type Props = ComponentProps<typeof GlobalPlayback>;
function transport(overrides: Partial<Props['tts']> = {}) {
  return {
    showIndicator: true, isPlaying: true, isWaiting: false, ttsClientsInited: true,
    chapterRemainingSec: 120, timeoutTimestamp: 0, handleTogglePlay: vi.fn(),
    getController: () => null, handleGetPlaybackInfo: () => null, handleSupportsPlaybackInfo: () => false,
    ...overrides,
  } as unknown as Props['tts'];
}
function player(tts: Props['tts'], mounted = true, away = false, layout: Partial<Props> = {}) {
  return (<PlaybackAway.Provider value={away}>
    <GlobalPlayback bookKey='book-view' tts={tts} mounted={mounted}
      visible gridInsets={{ top: 0, right: 0, bottom: 0, left: 0 }} expand={vi.fn()} stop={vi.fn()} {...layout} />
  </PlaybackAway.Provider>);
}
function mount(tts: Props['tts'], mounted = true, away = false) {
  return render(player(tts, mounted, away));
}
beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('keeps a live toggle scoped to the active book even while the full player is open', async () => {
  const tts = transport();
  const { unmount } = mount(tts, false);
  expect(nowPlaying()?.chapterOrdinal).toBeUndefined();
  await act(() => eventDispatcher.dispatch('tts-position', { bookKey: 'other-view', sectionIndex: 3, kind: 'sentence' }));
  expect(nowPlaying()?.chapterOrdinal).toBeUndefined();
  await act(() => eventDispatcher.dispatch('tts-position', { bookKey: 'book-view', sectionIndex: 1, kind: 'sentence' }));
  expect(nowPlaying()).toMatchObject({ bookId: 'book', chapter: '灯塔', chapterOrdinal: 2, playing: true });
  const toggle = (bookId: string) => window.dispatchEvent(new CustomEvent('pbs:toggle-playback', { detail: bookId }));
  toggle('other');
  expect(tts.handleTogglePlay).not.toHaveBeenCalled();
  toggle('book');
  expect(tts.handleTogglePlay).toHaveBeenCalledTimes(1);
  unmount();
  toggle('book');
  expect(tts.handleTogglePlay).toHaveBeenCalledTimes(1);
  expect(nowPlaying()).toBeNull();
});

it('shows estimated remaining time without a made-up timeline and toggles from the floating ball', () => {
  const tts = transport();
  mount(tts);
  const player = screen.getByTestId('global-player');
  expect(player.textContent).toContain('约剩');
  expect(player.querySelector('.pbs-timeline')?.childElementCount).toBe(0);
  fireEvent.click(within(player).getByRole('button', { name: '收起播放器' }));
  const ball = screen.getByTestId('pbs-floating-ball');
  expect(ball.getAttribute('data-edge')).toBe('right');
  fireEvent.click(ball);
  expect(tts.handleTogglePlay).toHaveBeenCalledTimes(1);
  expect(screen.queryByTestId('global-player')).toBeNull();
  fireEvent.keyDown(ball, { key: 'Escape' });
  expect(screen.getByTestId('global-player')).toBeTruthy();
});

it('fills the divider from the actual chapter clock when supported', () => {
  mount(transport({
    handleSupportsPlaybackInfo: () => true,
    handleGetPlaybackInfo: () => ({ sessionId: 'chapter', duration: 100, position: 25, measuredFraction: 0.5 }),
  }));
  const player = screen.getByTestId('global-player');
  expect(player.textContent).toContain('本章 25%');
  expect(player.querySelector('.pbs-timeline > span:last-child')?.getAttribute('style')).toContain('25%');
  fireEvent.click(within(player).getByRole('button', { name: '收起播放器' }));
  const ball = screen.getByTestId('pbs-floating-ball');
  const ring = ball.querySelector('circle + circle')!;
  const angle = Math.acos((28 - 32) / 25);
  expect(parseFloat(ring.getAttribute('stroke-dasharray')!)).toBeCloseTo(angle / Math.PI / 4);
  expect(ring.getAttribute('transform')).toBe(`rotate(${-angle * 180 / Math.PI} 28 28)`);
  expect(ball.getAttribute('aria-description')).toContain('本章25%');
});

it('tracks audible sentence positions without a clock and clears progress on chapter change', async () => {
  mount(transport());
  fireEvent.click(screen.getByRole('button', { name: '收起播放器' }));
  const ball = screen.getByTestId('pbs-floating-ball');
  const position = (sectionIndex: number, chapterFraction?: number) => act(() => eventDispatcher.dispatch('tts-position', {
    bookKey: 'book-view', kind: 'sentence', sectionIndex, chapterFraction,
  }));
  expect(ball.querySelector('circle + circle')).toBeNull();
  await position(0, 0.4);
  expect(ball.getAttribute('aria-description')).toContain('本章约40%');
  await position(0, 0.6);
  expect(parseFloat(ball.querySelector('circle + circle')!.getAttribute('stroke-dasharray')!))
    .toBeCloseTo(0.6 * Math.acos((28 - 32) / 25) / Math.PI);
  await position(1);
  expect(ball.querySelector('circle + circle')).toBeNull();
});

function startDrag(ball: HTMLElement, pointerType = 'mouse') {
  const x = parseFloat(ball.style.left);
  const y = parseFloat(ball.style.top);
  vi.spyOn(ball, 'getBoundingClientRect').mockImplementation(() =>
    new DOMRect(parseFloat(ball.style.left), parseFloat(ball.style.top), 56, 56));
  ball.setPointerCapture = vi.fn();
  // Match the edge touch fixture even when more of the snapped ball is visible.
  const pointer = { pointerType, pointerId: 1, isPrimary: true, button: 0,
    clientX: pointerType === 'touch' && x < 0 ? finger.clientX : x + 28, clientY: y + 28 };
  fireEvent.pointerDown(ball, pointer);
  return {
    move: (clientX: number, clientY: number) => fireEvent.pointerMove(ball, { ...pointer, clientX, clientY }),
    release: (clientX: number, clientY: number) => fireEvent.pointerUp(ball, { ...pointer, clientX, clientY }),
    cancel: () => fireEvent.pointerCancel(ball, pointer),
    lost: () => fireEvent.lostPointerCapture(ball, pointer),
  };
}

const finger = { identifier: 0, clientX: 4, clientY: 430 };
const secondFinger = { identifier: 2, clientX: 220, clientY: 510 };
function touchStart(target: HTMLElement, touches = [finger], cancelable = true) {
  return fireEvent.touchStart(target, { touches, changedTouches: touches.slice(-1), cancelable });
}
function leftBall(root = document.body) {
  mockDockLayout();
  const tts = transport();
  mount(tts);
  const portal = within(root);
  fireEvent.click(portal.getByRole('button', { name: '收起播放器' }));
  const ball = portal.getByTestId('pbs-floating-ball');
  expect(touchStart(ball)).toBe(true);
  const drag = startDrag(ball);
  drag.move(4, 430);
  drag.release(4, 430);
  expect(ball.getAttribute('data-edge')).toBe('left');
  return { ball, tts, portal };
}

it('blocks only a cancellable single touch on the left hemisphere and toggles once with or without a compatibility click', () => {
  const { ball, tts } = leftBall();
  expect(touchStart(document.body)).toBe(true);
  const multi = startDrag(ball, 'touch');
  expect(touchStart(ball, [finger, secondFinger])).toBe(true);
  multi.move(180, 510);
  multi.release(180, 510);
  expect(ball.getAttribute('data-edge')).toBe('left');
  const normal = startDrag(ball, 'touch');
  expect(touchStart(ball, [finger], false)).toBe(true);
  normal.release(4, 430);
  expect(tts.handleTogglePlay).not.toHaveBeenCalled();
  fireEvent.click(ball, { detail: 1 });
  expect(tts.handleTogglePlay).toHaveBeenCalledTimes(1);

  const tap = startDrag(ball, 'touch');
  expect(touchStart(ball.querySelector('span')!)).toBe(false);
  tap.move(8, 432);
  tap.release(8, 432);
  tap.lost();
  fireEvent.touchEnd(ball, { changedTouches: [finger] });
  expect(tts.handleTogglePlay).toHaveBeenCalledTimes(2);
  fireEvent.click(ball, { detail: 1 });
  expect(tts.handleTogglePlay).toHaveBeenCalledTimes(2);
  expect(touchStart(ball)).toBe(false);
  fireEvent.touchEnd(ball, { changedTouches: [finger] });
  expect(tts.handleTogglePlay).toHaveBeenCalledTimes(3);
  fireEvent.click(ball, { detail: 0 });
  expect(tts.handleTogglePlay).toHaveBeenCalledTimes(4);
});

it('keeps pointer capture while leaving the left edge and restores normal touch handling on the full ball', () => {
  const { ball, tts, portal } = leftBall();
  const drag = startDrag(ball, 'touch');
  expect(touchStart(ball)).toBe(false);
  expect(ball.setPointerCapture).toHaveBeenCalledWith(1);
  drag.move(120, 430);
  expect(ball.hasAttribute('data-edge')).toBe(false);
  drag.move(180, 510);
  // A touch at x=4 grabs 28px inside the ball at x=-24. Preserve that offset.
  expect(ball.style.left).toBe('152px');
  drag.release(180, 510);
  fireEvent.touchEnd(ball, { changedTouches: [finger] });
  fireEvent.click(ball, { detail: 1 });
  expect(portal.queryByTestId('pbs-dock-preview')).toBeNull();
  expect(tts.handleTogglePlay).not.toHaveBeenCalled();
  expect(touchStart(ball)).toBe(true);
});

it('can drag from the left with touch events alone and restores the player only on release', () => {
  const { ball, tts, portal } = leftBall();
  expect(touchStart(ball)).toBe(false);
  const drop = { ...finger, clientX: 180, clientY: 760 };
  fireEvent.touchMove(ball, { touches: [drop], changedTouches: [drop] });
  expect(portal.getByTestId('pbs-dock-preview').hasAttribute('data-armed')).toBe(true);
  expect(portal.queryByTestId('global-player')).toBeNull();
  fireEvent.touchEnd(ball, { changedTouches: [drop] });
  expect(portal.getByTestId('global-player')).toBeTruthy();
  expect(tts.handleTogglePlay).not.toHaveBeenCalled();
});

it.each(['cancel', 'lost', 'touchcancel', 'resize'] as const)('abandons a protected left drag on %s without toggling or docking', end => {
  const { ball, tts, portal } = leftBall();
  const drag = startDrag(ball, 'touch');
  expect(touchStart(ball)).toBe(false);
  drag.move(180, 760);
  if (end === 'touchcancel') fireEvent.touchCancel(ball, { changedTouches: [finger] });
  else if (end === 'resize') fireEvent.resize(window);
  else drag[end]();
  drag.release(180, 760);
  fireEvent.touchEnd(ball, { changedTouches: [finger] });
  fireEvent.click(ball, { detail: 1 });
  expect(ball.getAttribute('data-edge')).toBe('left');
  expect(ball.style.top).toBe('402px');
  expect(portal.queryByTestId('pbs-dock-preview')).toBeNull();
  expect(tts.handleTogglePlay).not.toHaveBeenCalled();
});

it('cancels on a second finger outside the ball in its own iframe without intercepting that finger', () => {
  const frame = document.createElement('iframe');
  document.body.append(frame);
  try {
    const doc = frame.contentDocument!;
    vi.spyOn(navigation, 'playbackPortal').mockReturnValue(doc.body);
    const { ball, tts, portal } = leftBall(doc.body);
    const drag = startDrag(ball, 'touch');
    expect(touchStart(ball)).toBe(false);
    drag.move(180, 510);
    expect(touchStart(document.body)).toBe(true);
    expect(portal.getByTestId('pbs-dock-preview')).toBeTruthy();
    expect(touchStart(doc.body, [finger, secondFinger])).toBe(true);
    expect(portal.queryByTestId('pbs-dock-preview')).toBeNull();
    drag.release(180, 510);
    fireEvent.touchEnd(ball, { changedTouches: [finger] });
    expect(ball.getAttribute('data-edge')).toBe('left');
    expect(tts.handleTogglePlay).not.toHaveBeenCalled();
    expect(touchStart(ball)).toBe(false);
    fireEvent.touchEnd(ball, { changedTouches: [finger] });
    expect(tts.handleTogglePlay).toHaveBeenCalledTimes(1);
  } finally {
    cleanup();
    frame.remove();
  }
});

function shelfDock(doc: Document, top: number, width: number, height: number) {
  const nav = doc.createElement('nav');
  nav.className = 'pbs-dockbar';
  vi.spyOn(nav, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, top, width, height));
  doc.body.append(nav);
  return nav;
}

function mockDockLayout(width = 390, height = 844) {
  vi.stubGlobal('innerWidth', width);
  vi.stubGlobal('innerHeight', height);
}

it('shows a passive dock guide only while dragging, accepts a drop inside the dashed target and docks without toggling playback', () => {
  mockDockLayout();
  const dock = shelfDock(document, 750, 390, 94);
  try {
    const tts = transport({ isPlaying: false });
    mount(tts, true, true);
    fireEvent.click(screen.getByRole('button', { name: '收起播放器' }));
    const ball = screen.getByTestId('pbs-floating-ball');
    const preview = () => screen.getByTestId('pbs-dock-preview');
    const drag = startDrag(ball);
    expect(screen.queryByTestId('pbs-dock-preview')).toBeNull();
    drag.move(180, 430);
    expect(preview().parentElement?.getAttribute('aria-hidden')).toBe('true');
    expect(preview().style.top).toBe('678px');
    expect(preview().hasAttribute('data-armed')).toBe(false);
    expect(ball.style.getPropertyValue('--dock-proximity')).toBe('0');
    drag.move(180, 662);
    expect(preview().hasAttribute('data-near')).toBe(true);
    expect(preview().hasAttribute('data-armed')).toBe(false);
    expect(ball.style.getPropertyValue('--dock-proximity')).toBe('0.5');
    drag.move(180, 678);
    expect(preview().hasAttribute('data-armed')).toBe(true);
    drag.move(180, 430);
    expect(preview().hasAttribute('data-near')).toBe(false);
    drag.release(180, 430);
    fireEvent.click(ball, { detail: 1 });
    expect(screen.queryByTestId('pbs-dock-preview')).toBeNull();
    expect(ball.hasAttribute('data-edge')).toBe(false);
    expect(tts.handleTogglePlay).not.toHaveBeenCalled();
    const dockDrag = startDrag(ball);
    dockDrag.move(180, 710);
    expect(preview().hasAttribute('data-armed')).toBe(true);
    dockDrag.release(180, 710);
    expect(screen.queryByTestId('pbs-dock-preview')).toBeNull();
    expect(screen.queryByTestId('pbs-floating-ball')).toBeNull();
    expect(screen.getByTestId('global-player').hasAttribute('data-docking')).toBe(true);
    expect(screen.getByRole('button', { name: '收起播放器' })).toBe(document.activeElement);
    expect(tts.handleTogglePlay).not.toHaveBeenCalled();
  } finally {
    dock.remove();
  }
});

it.each(['cancel', 'lost'] as const)('clears the guide and restores the original hemisphere on %s', end => {
  mockDockLayout();
  const tts = transport();
  mount(tts);
  fireEvent.click(screen.getByRole('button', { name: '收起播放器' }));
  const ball = screen.getByTestId('pbs-floating-ball');
  const original = ball.style.top;
  const drag = startDrag(ball);
  drag.move(180, 800);
  expect(screen.getByTestId('pbs-dock-preview').hasAttribute('data-armed')).toBe(true);
  drag[end]();
  expect(screen.queryByTestId('pbs-dock-preview')).toBeNull();
  expect(ball.getAttribute('data-edge')).toBe('right');
  expect(ball.style.top).toBe(original);
  expect(ball.style.getPropertyValue('--dock-proximity')).toBe('0');
  fireEvent.click(ball, { detail: 1 });
  expect(tts.handleTogglePlay).not.toHaveBeenCalled();
  fireEvent.click(ball, { detail: 1 });
  expect(tts.handleTogglePlay).toHaveBeenCalledTimes(1);
});

it('can dock without a tab bar in a safe-area-constrained landscape portal', () => {
  mockDockLayout();
  const frame = document.createElement('iframe');
  document.body.append(frame);
  try {
    const doc = frame.contentDocument!;
    const host = frame.contentWindow!;
    Object.defineProperties(host, { innerWidth: { value: 844 }, innerHeight: { value: 390 } });
    vi.spyOn(navigation, 'playbackPortal').mockReturnValue(doc.body);
    // A bar in the owner document must not affect the portal's target.
    const unrelated = shelfDock(document, 200, 390, 644);
    try {
      const tts = transport();
      mount(tts, true, true);
      const portal = within(doc.body);
      fireEvent.click(portal.getByRole('button', { name: '收起播放器' }));
      const ball = portal.getByTestId('pbs-floating-ball');
      const safeBounds = ball.previousElementSibling as HTMLElement;
      vi.spyOn(safeBounds, 'getBoundingClientRect').mockReturnValue(new DOMRect(44, 10, 756, 360));
      act(() => host.dispatchEvent(new Event('resize')));
      expect(ball.style.left).toBe('744px');
      expect(ball.hasAttribute('data-edge')).toBe(false);
      const drag = startDrag(ball);
      drag.move(400, 275);
      const preview = portal.getByTestId('pbs-dock-preview');
      expect(preview.style.top).toBe('288px');
      expect(preview.hasAttribute('data-armed')).toBe(false);
      drag.move(400, 334);
      expect(preview.hasAttribute('data-armed')).toBe(true);
      drag.release(400, 334);
      expect(portal.queryByTestId('pbs-dock-preview')).toBeNull();
      expect(portal.getByTestId('global-player')).toBeTruthy();
      expect(tts.handleTogglePlay).not.toHaveBeenCalled();
    } finally {
      cleanup();
      unrelated.remove();
    }
  } finally {
    frame.remove();
  }
});

it('docks and floats the same mobile transport without waiting for the desktop timer', () => {
  const tts = transport();
  const draw = (mobileToolbarVisible: boolean, overrides: Partial<Props['tts']> = {}) =>
    player({ ...tts, ...overrides }, true, false, { mobileToolbarVisible, visible: false });
  const { rerender } = render(draw(true));
  const bar = screen.getByTestId('global-player');
  const toggle = screen.getByRole('button', { name: '暂停朗读' });
  toggle.focus();
  expect(bar.dataset['readingMobile']).toBe('docked');
  rerender(draw(false));
  expect(bar.dataset['readingMobile']).toBe('floating');
  expect(bar.hasAttribute('inert')).toBe(false);
  expect(document.activeElement).toBe(toggle);
  rerender(draw(false, { isPlaying: false }));
  expect(screen.queryByTestId('global-player')).toBeNull();
  rerender(draw(true, { isPlaying: false }));
  expect(screen.getByRole('button', { name: '继续朗读' })).toBeTruthy();
  expect(tts.handleTogglePlay).not.toHaveBeenCalled();
});

it.each([
  { isWaiting: true, caption: '缓冲中', action: '暂停朗读' },
  { castPreparationStatus: '准备角色朗读', caption: '准备角色朗读', action: '取消准备' },
  { playbackFailure: '本章朗读失败', caption: '本章朗读失败', action: '继续朗读' },
])('keeps $caption available over the book, including the transport action', ({ caption, action, ...state }) => {
  const tts = transport({ isPlaying: false, ...state });
  render(player(tts, true, false, { mobileToolbarVisible: false, visible: false }));
  expect(screen.getByTestId('global-player').textContent).toContain(caption);
  fireEvent.click(screen.getByRole('button', { name: action }));
  expect(tts.handleTogglePlay).toHaveBeenCalledOnce();
});

it('closes a portaled menu even with focus inside, then restores a single player after panel dismissal', async () => {
  const tts = transport();
  const draw = (readerPanelOpen: boolean) => player(tts, true, false, { mobileToolbarVisible: true, readerPanelOpen });
  const { rerender } = render(draw(false));
  fireEvent.click(screen.getByRole('button', { name: '更多播放操作' }));
  await screen.findByRole('menu');
  rerender(draw(true));
  expect(screen.queryByTestId('global-player')).toBeNull();
  expect(screen.queryByRole('menu')).toBeNull();
  rerender(draw(false));
  expect(screen.getAllByTestId('global-player')).toHaveLength(1);
  expect(screen.queryByRole('menu')).toBeNull();
  expect(tts.handleTogglePlay).not.toHaveBeenCalled();
});

it('hides the floating ball and restore action behind characters and keeps the same ball on return', async () => {
  const tts = transport();
  const draw = (people: boolean) => <>
    {player(tts, true, false, { mobileToolbarVisible: true })}
    {people && <div className='pbs-people-page' />}
  </>;
  const { rerender } = render(draw(false));
  fireEvent.click(screen.getByRole('button', { name: '收起播放器' }));
  const ball = screen.getByTestId('pbs-floating-ball');
  rerender(draw(true));
  await vi.waitFor(() => expect(ball.closest('[hidden][inert]')).toBeTruthy());
  expect(screen.queryByRole('button', { name: '恢复播放器' })).toBeNull();
  rerender(draw(false));
  await vi.waitFor(() => expect(ball.closest('[hidden]')).toBeNull());
  expect(screen.getByTestId('pbs-floating-ball')).toBe(ball);
  expect(screen.queryByTestId('global-player')).toBeNull();
  expect(tts.handleTogglePlay).not.toHaveBeenCalled();
});

it('leaves desktop linger and shelf visibility under their original controls', () => {
  mockDockLayout();
  const tts = transport();
  const { rerender } = render(player(tts, true, false, { visible: false }));
  expect(screen.getByTestId('global-player').hasAttribute('inert')).toBe(true);
  rerender(player(tts, true, true, { mobileToolbarVisible: false, readerPanelOpen: true }));
  const bar = screen.getByTestId('global-player');
  expect(bar.hasAttribute('inert')).toBe(false);
  expect(bar.hasAttribute('data-reading-mobile')).toBe(false);
});
