import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import FooterBar from '@/app/reader/components/footerbar/FooterBar';
import { PlaybackAway } from '@/services/privateBookshelf/playbackNavigation';

const mocks = vi.hoisted(() => {
  const entry = { bookId: 'book-a', active: true };
  const view = { isConnected: true, renderer: { getContents: () => [] } };
  const viewState = { inited: true, isPrimary: true };
  const reader = {
    hoveredBookKey: '', bottomBarTab: '',
    setHoveredBookKey: vi.fn(), setBottomBarTab: vi.fn(),
    getView: () => view, getViewState: () => viewState,
    getProgress: () => ({}), getViewSettings: () => ({}),
  };
  const settings = {
    setSettingsDialogBookKey: vi.fn(), setRequestedPanel: vi.fn(), setSettingsDialogOpen: vi.fn(),
  };
  const tts = {
    isTTSActive: false, ttsClientsInited: false, showIndicator: false,
    handleSupportsPlaybackInfo: () => false,
    handleTogglePlay: vi.fn(), refreshTtsLang: vi.fn(),
  };
  return {
    entry, view, viewState, reader, settings, tts,
    search: '', parentSearch: null as string | null,
    dispatch: vi.fn(), expand: vi.fn(),
  };
});

vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(mocks.search) }));
vi.mock('@/context/EnvContext', () => ({ useEnv: () => ({}) }));
vi.mock('@/store/readerStore', () => ({ useReaderStore: () => mocks.reader }));
vi.mock('@/store/sidebarStore', () => ({ useSidebarStore: () => ({}) }));
vi.mock('@/store/bookDataStore', () => ({ useBookDataStore: () => ({ getConfig: () => null, getBookData: () => null }) }));
vi.mock('@/store/deviceStore', () => ({ useDeviceControlStore: () => ({}) }));
vi.mock('@/store/themeStore', () => ({ useThemeStore: () => ({}) }));
vi.mock('@/store/settingsStore', () => ({ useSettingsStore: Object.assign(() => false, { getState: () => mocks.settings }) }));
vi.mock('@/store/readerProgressStore', () => ({ useBookProgress: () => null }));
vi.mock('@/hooks/useTranslation', () => ({ useTranslation: () => (text: string) => text }));
vi.mock('@/app/reader/hooks/useSpatialNavigation', () => ({ useSpatialNavigation: () => {} }));
vi.mock('@/app/reader/hooks/useTTSControl', () => ({ useTTSControl: () => mocks.tts }));
vi.mock('@/app/reader/hooks/useTTSDownloads', () => ({ useTTSDownloads: () => ({}) }));
vi.mock('@/app/reader/components/rsvp', () => ({ RSVPControl: () => null }));
vi.mock('@/app/reader/components/footerbar/MobileFooterBar', () => ({ default: () => null }));
vi.mock('@/app/reader/components/footerbar/DesktopFooterBar', () => ({ default: () => null }));
vi.mock('@/app/reader/components/tts/TTSMiniPlayer', () => ({ default: () => null }));
vi.mock('@/app/reader/components/tts/useMiniPlayerAutoHide', () => ({ useMiniPlayerAutoHide: () => false }));
vi.mock('@/components/privateBookshelf/GlobalPlayback', () => ({ GlobalPlayback: () => null }));
vi.mock('@/app/reader/components/tts/TTSPlayerSheet', () => ({ default: ({ controllerReady, onTogglePlay, onClose }: {
  controllerReady: boolean; onTogglePlay: () => void; onClose: () => void;
}) => <div role='dialog' data-ready={controllerReady}>
  <button onClick={onTogglePlay}>Play</button><button onClick={onClose}>Close</button>
</div> }));
vi.mock('@/services/privateBookshelf/readerHost', () => ({
  isPrivateReader: true, privateReaderBooks: new Map([['hash', mocks.entry]]),
}));
vi.mock('@/services/privateBookshelf/playbackNavigation', async () => {
  const { createContext } = await import('react');
  return {
    PlaybackAway: createContext(false),
    playbackHost: () => mocks.parentSearch === null ? window : { location: { search: mocks.parentSearch } },
    playbackPortal: () => document.body,
    expandNowPlaying: mocks.expand,
    useNowPlaying: () => null,
  };
});
vi.mock('@/services/tts/TTSSessionManager', () => ({ getBookHashFromKey: (key: string) => key.split('-')[0] }));
vi.mock('@/utils/event', () => ({ eventDispatcher: { dispatch: mocks.dispatch, on: vi.fn(), off: vi.fn() } }));

const footer = (away = false) => <PlaybackAway.Provider value={away}>
  <FooterBar bookKey='hash-view' bookFormat='EPUB' isHoveredAnim={false}
    gridInsets={{ top: 0, right: 0, bottom: 0, left: 0 }} />
</PlaybackAway.Provider>;

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('innerWidth', 390);
  mocks.search = '?book=book-a';
  mocks.parentSearch = null;
  mocks.entry.active = true;
  mocks.viewState.inited = true;
  mocks.tts.isTTSActive = false;
  mocks.tts.ttsClientsInited = false;
  mocks.tts.showIndicator = false;
});

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('cancels the delayed back button update when the reader unmounts', () => {
  vi.useFakeTimers();
  try {
    const page = render(footer());
    page.unmount();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it.each(['color', 'font'])('opens the mobile %s panel once after the primary view initializes', (tool) => {
  mocks.search += `&tool=${tool}`;
  mocks.viewState.inited = false;
  const page = render(footer());
  expect(mocks.reader.setBottomBarTab).not.toHaveBeenCalled();
  mocks.viewState.inited = true;
  page.rerender(footer());
  expect(mocks.reader.setBottomBarTab).toHaveBeenCalledExactlyOnceWith(tool);
  expect(mocks.reader.setHoveredBookKey).toHaveBeenCalledExactlyOnceWith('hash-view');
  page.rerender(footer());
  expect(mocks.reader.setBottomBarTab).toHaveBeenCalledOnce();
  expect(mocks.dispatch).not.toHaveBeenCalled();
});

it.each([['color', 'Theme'], ['font', 'Font']])('opens the desktop settings dialog on %s', (tool, panel) => {
  vi.stubGlobal('innerWidth', 1200);
  mocks.search += `&tool=${tool}`;
  render(footer());
  expect(mocks.settings.setSettingsDialogBookKey).toHaveBeenCalledWith('hash-view');
  expect(mocks.settings.setRequestedPanel).toHaveBeenCalledWith(panel);
  expect(mocks.settings.setSettingsDialogOpen).toHaveBeenCalledWith(true);
});

it('opens listening without speaking, allows closing, and starts only from the explicit Play control', () => {
  mocks.search += '&tool=tts';
  const page = render(footer());
  expect(screen.getByRole('dialog').dataset['ready']).toBe('false');
  expect(mocks.dispatch).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  page.rerender(footer());
  expect(screen.queryByRole('dialog')).toBeNull();
  mocks.search = '?book=book-a';
  page.rerender(footer());
  mocks.search += '&tool=tts';
  page.rerender(footer());
  fireEvent.click(screen.getByRole('button', { name: 'Play' }));
  expect(mocks.dispatch).toHaveBeenCalledExactlyOnceWith('tts-speak', { bookKey: 'hash-view' });
  mocks.search = '?book=book-a';
  page.rerender(footer());
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('opens the existing session without toggling its playback', () => {
  mocks.tts.isTTSActive = mocks.tts.ttsClientsInited = mocks.tts.showIndicator = true;
  mocks.search += '&tool=tts';
  render(footer());
  expect(screen.getByRole('dialog').dataset['ready']).toBe('true');
  expect(mocks.dispatch).not.toHaveBeenCalled();
  expect(mocks.tts.handleTogglePlay).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Play' }));
  expect(mocks.tts.handleTogglePlay).toHaveBeenCalledOnce();
  expect(mocks.dispatch).not.toHaveBeenCalled();
});

it('uses the visible companion route, and ignores hidden, wrong-book, unavailable and unsupported requests', () => {
  mocks.parentSearch = '?book=book-b&tool=tts';
  const page = render(footer());
  expect(screen.queryByRole('dialog')).toBeNull();
  mocks.parentSearch = '?book=book-a&tool=tts';
  page.rerender(footer(true));
  expect(screen.queryByRole('dialog')).toBeNull();
  mocks.entry.active = false;
  page.rerender(footer());
  expect(screen.queryByRole('dialog')).toBeNull();
  mocks.entry.active = true;
  mocks.parentSearch = '?book=book-a&tool=external';
  page.rerender(footer());
  expect(screen.queryByRole('dialog')).toBeNull();
  mocks.parentSearch = '?book=book-a&tool=tts';
  page.rerender(footer());
  expect(screen.getByRole('dialog')).toBeTruthy();
  expect(mocks.dispatch).not.toHaveBeenCalled();
});
