import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { PropsWithChildren } from 'react';
import { eventDispatcher } from '@/utils/event';

const bookKey = 'hash-view';
const state = vi.hoisted(() => {
  // Distinct positions within chapter 0 and chapter 1.
  const first = 'epubcfi(/6/2!/4/2/1:0)';
  const nextPage = 'epubcfi(/6/2!/4/6/1:0)';
  const otherChapter = 'epubcfi(/6/4!/4/2/1:0)';
  const docs = [document.implementation.createHTMLDocument(), document.implementation.createHTMLDocument()];
  const ranges = [first, nextPage, otherChapter].map((cfi, index) => {
    const doc = docs[index === 2 ? 1 : 0]!;
    const text = doc.createTextNode(cfi);
    doc.body.append(text);
    const range = doc.createRange();
    range.selectNodeContents(text);
    return range;
  });
  const getIndex = (cfi: string) => cfi === otherChapter ? 1 : 0;
  const getRange = (cfi: string) => ranges[[first, nextPage, otherChapter].indexOf(cfi)]!;
  const renderer = Object.assign(new EventTarget(), {
    getContents: () => docs.map((doc, index) => ({ doc, index })), primaryIndex: 0,
    scrollToAnchor: vi.fn(), goTo: vi.fn(),
  });
  const view = {
    renderer, lastLocation: { cfi: first, range: ranges[0]! },
    book: { sections: [{}, {}] }, tts: null as { doc: Document; start: () => string } | null,
    resolveCFI: (cfi: string) => ({ index: getIndex(cfi), anchor: () => getRange(cfi) }),
    resolveNavigation: (index: number) => ({ index }),
    getCFI: (_index: number, range: Range) => range.toString(), deselect: vi.fn(),
  };
  const progress = { index: 0, location: first, range: ranges[0] };
  const settings = { ttsLocation: first, ttsRate: 1, ttsHighlightOptions: { style: 'highlight', color: 'gray' } };
  const entry = { active: true, followPlayback: async (navigate: () => unknown) => { await navigate(); },
    relocate: vi.fn(), playbackChanged: vi.fn(), relocateView: vi.fn(), saveBeforeSwitch: vi.fn() };
  const reader = {
    bookKeys: ['hash-view'], getView: () => view, getProgress: () => progress, getViewSettings: () => settings,
    setViewSettings: vi.fn(), setTTSEnabled: vi.fn(),
  };
  return { first, nextPage, otherChapter, docs, getRange, view, settings, progress, reader, entry,
    requestBookSwitch: vi.fn(() => false), controllers: [] as FakeController[],
    active: null as FakeController | null, shutdownGate: null as Promise<void> | null,
    away: false, path: '/readest/reader.html' };
});

class FakeController extends EventTarget {
  state = 'stopped';
  terminated = false;
  cfi = state.first;
  bookKey = '';
  castPreparationStatus = '';
  narrationActive = false;
  sectionChange: (index: number, virtual?: boolean) => Promise<void>;
  constructor(_app: unknown, _view: unknown, _authenticated: boolean, _preprocess: unknown,
    sectionChange: FakeController['sectionChange']) {
    super();
    this.sectionChange = sectionChange;
    state.controllers.push(this);
  }
  init = vi.fn(async () => {});
  initViewTTS = vi.fn(async (index: number) => {
    state.view.tts = { doc: state.docs[index]!, start: () => 'ssml' };
  });
  startFromRange = vi.fn((range: Range) => { this.cfi = range.toString(); return 'ssml'; });
  speak = vi.fn(() => { this.changeState('playing'); });
  start = vi.fn(async () => { this.changeState('playing'); });
  pause = vi.fn(async () => { this.changeState('paused'); });
  shutdown = vi.fn(async () => {
    await state.shutdownGate;
    state.view.tts = null;
  });
  getCurrentPlaybackCfi = () => this.cfi;
  getCurrentHighlightCfi = () => null;
  getPlaybackInfo = () => ({ sessionId: 'test' });
  getSentenceProgress = () => null;
  supportsPlaybackInfo = () => true;
  isSoundingSentenceOnScreen = () => false;
  reapplyCurrentHighlight = vi.fn();
  updateHighlightOptions = vi.fn();
  setHighlightGranularity = vi.fn();
  setLang = vi.fn();
  setRate = vi.fn();
  setSentenceGap = vi.fn();
  setParagraphGap = vi.fn();
  setTargetLang = vi.fn();
  changeState(value: string) {
    this.state = value;
    this.dispatchEvent(new CustomEvent('tts-state-change', { detail: { state: value } }));
  }
}

vi.mock('@/context/EnvContext', () => ({ useEnv: () => ({ appService: null, envConfig: {} }) }));
vi.mock('@/store/themeStore', () => ({ useThemeStore: () => ({ isDarkMode: false }) }));
vi.mock('@/store/bookDataStore', () => ({ useBookDataStore: (select: (store: unknown) => unknown) => select({
  getBookData: () => ({ book: { title: 'Test book', primaryLanguage: 'en' } }),
}) }));
vi.mock('@/store/readerStore', () => ({ useReaderStore: Object.assign(
  (select: (store: typeof state.reader) => unknown) => select(state.reader), { getState: () => state.reader },
) }));
vi.mock('@/store/readerProgressStore', () => ({ useBookProgress: () => state.progress }));
vi.mock('@/store/settingsStore', () => ({ useSettingsStore: {} }));
vi.mock('@/store/proofreadStore', () => ({ useProofreadStore: () => ({ getMergedRules: () => [] }) }));
vi.mock('@/services/transformers/proofread', () => ({ proofreadTransformer: {} }));
vi.mock('@/hooks/useTranslation', () => ({ useTranslation: () => (text: string) => text }));
vi.mock('@/services/tts', () => ({ TTSController: FakeController, ensureSharedAudioContext: vi.fn() }));
vi.mock('@/services/tts/ttsMediaBridge', () => ({
  releaseUnblockAudio: vi.fn(), unblockAudio: vi.fn(), ttsMediaBridge: { unbind: vi.fn() },
}));
vi.mock('@/services/tts/TTSSessionManager', () => {
  const teardowns = new WeakMap<FakeController, Promise<void>>();
  const shutdown = (controller: FakeController) => {
    if (!teardowns.has(controller)) teardowns.set(controller, controller.shutdown());
    return teardowns.get(controller)!;
  };
  const manager = Object.assign(new EventTarget(), {
    getActiveSession: () => state.active && { bookHash: 'hash', controller: state.active },
    getSessionByHash: () => state.active && { bookHash: 'hash', controller: state.active },
    claim: (_key: string, controller: FakeController) => {
      if (state.active) void shutdown(state.active);
      state.active = controller;
    },
    stopController: (_hash: string, controller: FakeController) => {
      if (state.active === controller) state.active = null;
      return shutdown(controller);
    },
    getStopAtChapterEnd: () => false, getSleepTimer: () => null, detach: vi.fn(),
  });
  return { ttsSessionManager: manager, getBookHashFromKey: (key: string) => key.split('-')[0],
    asTTSController: (controller: unknown) => controller, TTS_STOP_AT_CHAPTER_END: -1 };
});
vi.mock('@/services/privateBookshelf/registerTTSClient', () => ({ hasPrivateBookshelfTTSClient: () => true }));
vi.mock('@/services/privateBookshelf/readerHost', () => ({ privateReaderBooks: new Map([['hash', state.entry]]), privateShelfUrl: '/readest/' }));
vi.mock('@/services/privateBookshelf/playbackNavigation', async () => ({
  PlaybackAway: (await import('react')).createContext(false),
  playbackHost: () => ({ location: { pathname: state.path } }), requestBookSwitch: state.requestBookSwitch,
}));
vi.mock('@/utils/image', () => ({ fetchImageAsBase64: vi.fn() }));
vi.mock('@/utils/misc', () => ({ getLocale: () => 'en' }));
vi.mock('@/utils/ttsTime', () => ({ estimateTTSTime: () => ({}) }));
vi.mock('@/utils/ssml', () => ({ parseSSMLLang: () => 'en' }));
vi.mock('@/app/reader/utils/annotatorUtil', () => ({ getAnnotationOverlayColor: () => 'gray' }));

const { useTTSControl } = await import('@/app/reader/hooks/useTTSControl');
const { PlaybackAway } = await import('@/services/privateBookshelf/playbackNavigation');

function relocate(cfi: string, reason = 'navigation') {
  state.view.lastLocation = { cfi, range: state.getRange(cfi) };
  state.view.renderer.dispatchEvent(new CustomEvent('relocate', { detail: { reason } }));
}
const readerToggle = () => eventDispatcher.dispatch('tts-reader-toggle-play', { bookKey });

beforeEach(() => {
  vi.clearAllMocks();
  state.controllers.length = 0;
  state.active = null;
  state.shutdownGate = null;
  state.away = false;
  state.path = '/readest/reader.html';
  state.settings.ttsLocation = state.first;
  state.view.tts = null;
  state.view.lastLocation = { cfi: state.first, range: state.getRange(state.first) };
});
afterEach(cleanup);

it.each(['playing', 'paused'])('starts at a manually selected page from a %s session, after old teardown', async initial => {
  const { result } = renderHook(() => useTTSControl({ bookKey }));
  await act(readerToggle);
  const original = state.controllers[0]!;
  if (initial === 'paused') await act(readerToggle);
  act(() => relocate(state.nextPage, 'page'));
  expect(result.current.showBackToCurrentTTSLocation).toBe(true);
  // The global transport still controls the old audio, even when the reader is away.
  await act(() => result.current.handleTogglePlay());
  expect(original.state).toBe(initial === 'paused' ? 'playing' : 'paused');
  expect(state.controllers).toHaveLength(1);

  const gate = Promise.withResolvers<void>();
  state.shutdownGate = gate.promise;
  let restarting!: Promise<void>;
  act(() => { restarting = readerToggle(); });
  const replacement = state.controllers[1]!;
  expect(original.shutdown).toHaveBeenCalledOnce();
  expect(replacement.init).not.toHaveBeenCalled();
  await act(readerToggle); // Rapid repeat while the previous audio is shutting down.
  expect(state.controllers).toHaveLength(2);
  act(() => {
    original.changeState('paused');
    original.dispatchEvent(new CustomEvent('tts-position', { detail: { cfi: state.first, sectionIndex: 0, kind: 'sentence' } }));
  });
  expect(result.current.isPaused).toBe(false);
  expect(state.entry.relocate).not.toHaveBeenCalled();
  await act(async () => { gate.resolve(); await restarting; });
  expect(replacement.initViewTTS).toHaveBeenCalledWith(0);
  expect(replacement.startFromRange).toHaveBeenCalledWith(state.getRange(state.nextPage));
  expect(replacement.speak).toHaveBeenCalledOnce();
  expect(result.current.showBackToCurrentTTSLocation).toBe(false);
  await act(readerToggle);
  expect(replacement.pause).toHaveBeenCalledOnce();
  await act(readerToggle);
  expect(replacement.start).toHaveBeenCalledOnce();
  expect(state.controllers).toHaveLength(2);
});

it('distinguishes automatic chapter follow from manual navigation and uses the fresh Foliate chapter', async () => {
  const { result } = renderHook(() => useTTSControl({ bookKey }));
  await act(readerToggle);
  const controller = state.controllers[0]!;
  state.view.renderer.goTo.mockImplementationOnce(() => relocate(state.otherChapter));
  await act(() => controller.sectionChange(1, true));
  expect(result.current.showBackToCurrentTTSLocation).toBe(false);
  // Simulate playback reaching that chapter, then manually return to chapter zero.
  controller.cfi = state.otherChapter;
  act(() => relocate(state.nextPage));
  expect(result.current.showBackToCurrentTTSLocation).toBe(true);
  act(() => relocate(state.otherChapter));
  expect(result.current.showBackToCurrentTTSLocation).toBe(false);
  act(() => relocate(state.first));
  await act(readerToggle);
  expect(state.controllers[1]!.initViewTTS).toHaveBeenCalledWith(0);
  // The progress store is deliberately still on chapter 0.
  act(() => relocate(state.otherChapter));
  await act(readerToggle);
  expect(state.controllers[2]!.initViewTTS).toHaveBeenCalledWith(1);
  expect(state.controllers[2]!.startFromRange).toHaveBeenCalledWith(state.getRange(state.otherChapter));
});

it('commits the manually moved cursor when a paused reader returns to the shelf', async () => {
  const wrapper = ({ children }: PropsWithChildren) => <PlaybackAway.Provider value={state.away}>{children}</PlaybackAway.Provider>;
  const { result, rerender } = renderHook(() => useTTSControl({ bookKey }), { wrapper });
  await act(readerToggle);
  await act(readerToggle);
  const original = state.controllers[0]!;
  act(() => relocate(state.otherChapter));
  expect(original.shutdown).not.toHaveBeenCalled();
  expect(result.current.showBackToCurrentTTSLocation).toBe(true);
  state.away = true;
  state.path = '/readest/';
  rerender();
  expect(original.shutdown).toHaveBeenCalledOnce();
  expect(state.entry.relocateView).toHaveBeenCalledWith(state.view, 1, 'navigation', state.otherChapter);
  expect(state.entry.saveBeforeSwitch).toHaveBeenCalledOnce();
  expect(result.current.showIndicator).toBe(false);
});

it('preserves the companion book-switch confirmation before any controller is created', async () => {
  renderHook(() => useTTSControl({ bookKey }));
  state.requestBookSwitch.mockReturnValueOnce(true);
  await act(readerToggle);
  expect(state.requestBookSwitch).toHaveBeenCalledOnce();
  expect(state.controllers).toHaveLength(0);
});
