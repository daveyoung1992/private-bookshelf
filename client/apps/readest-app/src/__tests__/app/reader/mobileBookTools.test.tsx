import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import FooterBar from '@/app/reader/components/footerbar/FooterBar';
import { clearBookProgress, setBookProgress } from '@/store/readerProgressStore';

const state = vi.hoisted(() => {
  const progress = { index: 1, fraction: 0.5, sectionLabel: '山路', sectionHref: 'two', timeinfo: { section: 3.2 } };
  const view = {
    isConnected: true, renderer: { getContents: () => [] }, history: {},
    getSectionFractions: () => [0, 0.25, 0.75, 1], goToFraction: vi.fn(), goTo: vi.fn(),
  };
  const reader = {
    bottomBarTab: '', hoveredBookKey: 'hash-view',
    setBottomBarTab: vi.fn(), setHoveredBookKey: vi.fn(),
    getView: () => view, getProgress: () => progress,
    getViewSettings: () => ({ defaultFontSize: 19, lineHeight: 1.8 }),
    getViewState: () => ({ ttsEnabled: state.tts, inited: true, isPrimary: true }),
  };
  const book = { book: { title: '远行' }, bookDoc: { toc: [{ label: '小城', href: 'one' }, { label: '山路', href: 'two' }] } };
  const entry = { bookId: 'real-id', active: true };
  return { reader, progress, view, book, entry, tts: false, playing: '', dispatch: vi.fn(), on: vi.fn(), off: vi.fn(), save: vi.fn(), sidebar: vi.fn() };
});

vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams() }));
vi.mock('@/context/EnvContext', () => ({ useEnv: () => ({ envConfig: {} }) }));
vi.mock('@/store/readerStore', () => ({ useReaderStore: () => state.reader }));
vi.mock('@/store/sidebarStore', () => ({ useSidebarStore: () => ({ setSideBarVisible: state.sidebar }) }));
vi.mock('@/store/notebookStore', () => ({ useNotebookStore: () => ({}) }));
vi.mock('@/store/bookDataStore', () => ({ useBookDataStore: (select?: (store: unknown) => unknown) => {
  const store = { getConfig: () => null, getBookData: () => state.book };
  return select ? select(store) : store;
} }));
vi.mock('@/store/settingsStore', () => ({ useSettingsStore: () => ({}) }));
vi.mock('@/store/deviceStore', () => ({ useDeviceControlStore: () => ({}) }));
vi.mock('@/store/themeStore', () => ({ useThemeStore: () => ({ themeColor: 'sepia', themeMode: 'light', isDarkMode: false }) }));
vi.mock('@/hooks/useTranslation', () => ({ useTranslation: () => (label: string) => label }));
vi.mock('@/hooks/useResponsiveSize', () => ({ useResponsiveSize: (size: number) => size }));
vi.mock('@/app/reader/hooks/useTextTranslation', () => ({ useTextTranslation: () => {} }));
vi.mock('@/app/reader/components/rsvp', () => ({ RSVPControl: () => null }));
vi.mock('@/app/reader/components/tts/TTSControl', () => ({ default: () => null }));
vi.mock('@/components/privateBookshelf/ReaderPlugins', () => ({ ReaderPluginButtons: () => null, useToolbarPlugins: () => ({ plugins: [] }) }));
vi.mock('@/services/privateBookshelf/readerHost', () => ({
  isPrivateReader: true, privateReaderBooks: new Map([['hash', state.entry]]),
}));
vi.mock('@/services/privateBookshelf/playbackNavigation', async () => ({
  PlaybackAway: (await import('react')).createContext(false), playbackHost: () => window,
  useNowPlaying: () => ({ bookId: state.playing, playing: !!state.playing }),
  nowPlaying: () => ({ bookId: state.playing, playing: !!state.playing }),
}));
vi.mock('@/services/tts/TTSSessionManager', () => ({ getBookHashFromKey: (key: string) => key.split('-')[0] }));
vi.mock('@/helpers/settings', () => ({ saveViewSettings: state.save }));
vi.mock('@/utils/event', () => ({ eventDispatcher: { dispatch: state.dispatch, on: state.on, off: state.off } }));
vi.mock('react-virtuoso', () => ({ Virtuoso: ({ totalCount, itemContent }: {
  totalCount: number; itemContent: (index: number) => React.ReactNode;
}) => Array.from({ length: totalCount }, (_, index) => <div key={index}>{itemContent(index)}</div>) }));

function footer(tab = '') {
  state.reader.bottomBarTab = tab;
  return <FooterBar bookKey='hash-view' bookFormat='EPUB' isHoveredAnim={false}
    gridInsets={{ top: 0, right: 0, bottom: 0, left: 0 }} />;
}

function setChapter(index: number | undefined) {
  setBookProgress('hash-view', index === undefined ? null : {
    ...state.progress, index, location: 'location', page: 0, range: document.createRange(),
    section: { current: index, total: 2 }, pageinfo: { current: 0, total: 3 },
    timeinfo: { section: 3.2, total: 6.4 },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('innerWidth', 390);
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  setChapter(1);
  state.entry.active = true;
  state.playing = '';
  state.tts = false;
});
afterEach(() => { cleanup(); clearBookProgress('hash-view'); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it.each([390, 768, 1280])('opens only the current valid chapter from the %i px reader toolbar', width => {
  vi.stubGlobal('innerWidth', width);
  const page = render(footer());
  const dock = screen.queryByRole('navigation', { name: '书内工具' });
  if (width === 390) {
    expect(within(dock!).getAllByRole('button').map(button => button.textContent)).toEqual(['目录', '人物', '配色', '排版', '听书']);
  } else {
    expect(dock).toBeNull();
  }
  const button = () => (dock ? within(dock) : screen).getByRole('button', { name: '人物' });
  const events = vi.spyOn(window, 'dispatchEvent');
  const characterEvents = () => events.mock.calls.flatMap(([event]) =>
    event.type === 'pbs:characters' ? [(event as CustomEvent).detail] : []);
  for (const [chapterIndex, playing] of [[1, ''], [0, 'real-id']] as const) {
    state.playing = playing;
    page.rerender(footer());
    act(() => setChapter(chapterIndex));
    fireEvent.click(button());
    expect(state.reader.setBottomBarTab).toHaveBeenLastCalledWith('people');
  }
  expect(characterEvents()).toEqual([{ bookId: 'real-id', chapterIndex: 1 }, { bookId: 'real-id', chapterIndex: 0 }]);
  expect(state.dispatch).not.toHaveBeenCalled();

  if (width >= 640) {
    page.rerender(footer('people'));
    fireEvent.mouseLeave(screen.getByRole('contentinfo'));
    expect(state.reader.setHoveredBookKey).not.toHaveBeenCalledWith('');
  }
  state.reader.setBottomBarTab.mockClear();
  for (const chapterIndex of [undefined, -1, 0.5]) {
    act(() => setChapter(chapterIndex));
    expect(button().hasAttribute('disabled')).toBe(true);
    fireEvent.click(button());
  }
  act(() => setChapter(0));
  state.entry.active = false;
  page.rerender(footer());
  expect(button().hasAttribute('disabled')).toBe(true);
  fireEvent.click(button());
  expect(characterEvents()).toHaveLength(2);
  expect(state.reader.setBottomBarTab).not.toHaveBeenCalled();
});

it('folds native tools without plugins, and restores them when the dock grows', () => {
  let resize = () => {};
  vi.stubGlobal('ResizeObserver', class {
    constructor(private update: () => void) {}
    observe(target: Element) { if (target.matches('.pbs-reading-tools')) resize = this.update; }
    disconnect() {} unobserve() {}
  });
  render(footer());
  const dock = screen.getByRole('navigation', { name: '书内工具' });
  dock.style.cssText = 'padding: 0 10px; font-size: 12.5px';
  const size = (width: number) => {
    Object.defineProperty(dock, 'clientWidth', { value: width, configurable: true });
    act(resize);
    return within(dock).getAllByRole('button').map(button => button.textContent);
  };
  expect(size(280)).toEqual(['目录', '人物', '配色', '排版', '听书']);
  expect(size(279)).toEqual(['目录', '排版', '听书', '更多']);
  fireEvent.click(within(dock).getByText('更多'));
  expect(within(dock).getByText('人物')).toBeTruthy();
  fireEvent.click(within(dock).getByText('配色'));
  expect(state.reader.setBottomBarTab).toHaveBeenCalledWith('color');
  expect(within(dock).queryByText('更多工具')).toBeNull();
  expect(size(210)).toEqual(['目录', '听书', '更多']);
  expect(size(390)).toEqual(['目录', '人物', '配色', '排版', '听书']);
});

it.each([390, 1280])('uses the reader transport and shows the current-page action at %i px', width => {
  vi.stubGlobal('innerWidth', width);
  state.playing = 'other';
  const page = render(footer());
  const toolbar = width === 390 ? within(screen.getByRole('navigation', { name: '书内工具' })) : screen;
  const tap = (name: string) => fireEvent.click(toolbar.getByRole('button', { name }));
  tap('Speak');
  expect(state.dispatch).toHaveBeenCalledExactlyOnceWith('tts-reader-toggle-play', { bookKey: 'hash-view' });
  state.playing = 'real-id';
  for (const ready of [false, true]) {
    state.tts = ready;
    page.rerender(footer());
    tap('暂停');
    expect(state.dispatch).toHaveBeenLastCalledWith('tts-reader-toggle-play', { bookKey: 'hash-view' });
  }
  const update = state.on.mock.calls.find(([name]) => name === 'tts-reader-away-change')![1];
  act(() => update(new CustomEvent('tts-reader-away-change', { detail: { bookKey: 'other', away: true } })));
  expect(toolbar.queryByRole('button', { name: '从这里听' })).toBeNull();
  act(() => update(new CustomEvent('tts-reader-away-change', { detail: { bookKey: 'hash-view', away: true } })));
  if (width === 390) expect(screen.getByText('此处听')).toBeTruthy();
  tap('从这里听');
  expect(state.dispatch).toHaveBeenLastCalledWith('tts-reader-toggle-play', { bookKey: 'hash-view' });
  act(() => update(new CustomEvent('tts-reader-away-change', { detail: { bookKey: 'hash-view', away: false } })));
  expect(toolbar.getByRole('button', { name: '暂停' })).toBeTruthy();
});

it('keeps the dock visible, seeks within the current chapter, and returns to text on chapter selection', () => {
  const page = render(footer());
  fireEvent.click(screen.getByText('目录'));
  expect(state.reader.setBottomBarTab).toHaveBeenCalledWith('toc');
  expect(state.sidebar).not.toHaveBeenCalled();
  page.rerender(footer('toc'));
  expect(screen.getByRole('navigation')).toBeTruthy();
  const range = screen.getByRole('slider', { name: '本章进度，拖动跳转' });
  expect(range.getAttribute('aria-valuetext')).toBe('50%');
  range.setPointerCapture = vi.fn();
  fireEvent.pointerDown(range);
  fireEvent.change(range, { target: { value: '10' } });
  fireEvent.change(range, { target: { value: '25' } });
  expect(state.view.goToFraction).not.toHaveBeenCalled();
  fireEvent.pointerUp(range);
  expect(state.view.goToFraction).toHaveBeenCalledExactlyOnceWith(0.375);
  fireEvent.change(range, { target: { value: '100' } });
  expect(state.view.goToFraction.mock.lastCall?.[0]).toBeLessThan(0.75);
  expect(screen.getByRole('treeitem', { name: '山路' }).getAttribute('aria-current')).toBe('page');
  fireEvent.click(screen.getByRole('treeitem', { name: '小城' }));
  expect(state.view.goTo).toHaveBeenCalledWith('one');
  expect(state.reader.setHoveredBookKey).toHaveBeenCalledWith('');
});

it('saves font steps through reader settings and keeps spacing and margin controls available', () => {
  render(footer('font'));
  expect(screen.getByText('19 px')).toBeTruthy();
  const size = screen.getByRole('slider', { name: 'Font Size' });
  fireEvent.change(size, { target: { value: '24' } });
  expect(state.save).toHaveBeenCalledWith({}, 'hash-view', 'defaultFontSize', 24);
  fireEvent.click(screen.getByLabelText('增大字号'));
  expect(state.save).toHaveBeenCalledWith({}, 'hash-view', 'defaultFontSize', 20);
  fireEvent.click(screen.getByLabelText('减小字号'));
  expect(state.save).toHaveBeenCalledWith({}, 'hash-view', 'defaultFontSize', 18);
  fireEvent.click(screen.getByText('进阶排版'));
  const spacing = screen.getByRole('slider', { name: '行距' });
  expect(spacing.getAttribute('aria-valuetext')).toBe('1.8');
  expect(screen.getByText('页边距')).toBeTruthy();
  expect(screen.getByRole('slider', { name: '页边距' }).getAttribute('aria-valuetext')).toMatch(/ px$/);
  for (const [position, value] of [[0, 0.8], [50, 1.6], [100, 2.4]]) {
    fireEvent.change(spacing, { target: { value: String(position) } });
    expect(spacing.getAttribute('aria-valuetext')).toBe(String(value));
    expect(state.save).toHaveBeenCalledWith({}, 'hash-view', 'lineHeight', value);
  }
});

it.each([390, 1280])('opens the shared ten-scheme dialog from the %i px toolbar', width => {
  vi.stubGlobal('innerWidth', width);
  // jsdom does not implement the native top layer.
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  const page = render(footer());
  if (width === 1280) {
    expect(screen.queryByRole('navigation')).toBeNull();
    expect(screen.getByRole('slider', { name: 'Jump to Location' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '配色' }));
  } else {
    fireEvent.click(screen.getByText('配色'));
  }
  expect(state.reader.setBottomBarTab).toHaveBeenCalledWith('color');
  page.rerender(footer('color'));
  fireEvent.mouseLeave(screen.getByRole('contentinfo'));
  expect(state.reader.setHoveredBookKey).not.toHaveBeenCalledWith('');
  const sheet = within(screen.getByTestId('color-scheme-sheet'));
  expect(sheet.getAllByRole('radio')).toHaveLength(10);
  expect(sheet.getByRole('radio', { name: '米黄' }).getAttribute('aria-checked')).toBe('true');
  fireEvent.click(sheet.getByRole('button', { name: '关闭' }));
  expect(state.reader.setBottomBarTab).toHaveBeenCalledWith('');
});

it('removes the offscreen mobile tools from focus order and restores them with the toolbar', () => {
  const page = render(footer());
  const footerBar = screen.getByRole('contentinfo');
  expect(footerBar.hasAttribute('inert')).toBe(false);
  state.reader.hoveredBookKey = '';
  page.rerender(footer());
  expect(footerBar.hasAttribute('inert')).toBe(true);
  state.reader.hoveredBookKey = 'hash-view';
  page.rerender(footer());
  expect(footerBar.hasAttribute('inert')).toBe(false);
});
