import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import TTSPlayerSheet from '@/app/reader/components/tts/TTSPlayerSheet';
import type { ShelfCoverLoader } from '@/components/privateBookshelf/ShelfBookCover';
import playbackStyles from '@/components/privateBookshelf/Playback.module.css';
import { shelfSchemeVars } from '@/components/privateBookshelf/colorSchemes';
import { PrivateBookshelfApi } from '@/services/privateBookshelf/api';
import { bindNarration, cancelPreview } from '@/services/privateBookshelf/previewAudio';
import { BOOK_CAST_VOICE } from '@/services/privateBookshelf/PrivateBookshelfTTSClient';
import { hasPrivateBookshelfTTSClient } from '@/services/privateBookshelf/registerTTSClient';
import { eventDispatcher } from '@/utils/event';

const { readerBooks } = vi.hoisted(() => ({
  readerBooks: new Map<string, { bookId: string; loadCover: ShelfCoverLoader }>(),
}));

vi.mock('next/navigation', () => ({ useRouter: () => ({}) }));
vi.mock('@/services/privateBookshelf/registerTTSClient', () => ({ hasPrivateBookshelfTTSClient: vi.fn(() => true) }));
vi.mock('@/services/privateBookshelf/PrivateBookshelfTTSClient', () => ({ BOOK_CAST_VOICE: '@private-bookshelf/book-cast' }));
vi.mock('@/services/privateBookshelf/readerHost', () => ({ privateReaderBooks: readerBooks }));
vi.mock('@/services/privateBookshelf/config', () => ({ loadHostConfig: () => ({ baseUrl: 'https://test.invalid' }) }));
vi.mock('@/services/privateBookshelf/session', () => ({ loadSession: () => ({ loginId: 'unit' }) }));
vi.mock('@/services/tts/mediaOverlay', () => ({ MEDIA_OVERLAY_VOICE_ID: 'overlay' }));
vi.mock('@/services/tts/TTSSessionManager', () => ({ getBookHashFromKey: () => 'book', TTS_STOP_AT_CHAPTER_END: -1 }));
vi.mock('@/context/EnvContext', () => ({ useEnv: () => ({}) }));
vi.mock('@/context/AuthContext', () => ({ useAuth: () => ({}) }));
vi.mock('@/store/themeStore', () => ({ useThemeStore: () => ({ themeColor: 'grass', themeMode: 'dark', isDarkMode: true }) }));
vi.mock('@/store/deviceStore', () => ({ useDeviceControlStore: () => ({}) }));
vi.mock('@/store/readerStore', () => ({ useReaderStore: () => ({ getViewSettings: () => ({ isEink: true }), setViewSettings: vi.fn() }) }));
vi.mock('@/store/readerProgressStore', () => ({ useBookProgress: () => ({ sectionLabel: '灯塔', section: { current: 2, total: 4 } }) }));
vi.mock('@/store/bookDataStore', () => ({ useBookDataStore: () => ({ getBookData: () => ({ book: { title: '海风来信' } }) }) }));
vi.mock('@/store/settingsStore', () => ({
  useSettingsStore: {
    getState: () => ({ settings: { globalViewSettings: {} }, setSettings: vi.fn(), saveSettings: vi.fn() }),
  },
}));
vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (key: string, values: Record<string, string | number> = {}) =>
    key.replace(/{{(\w+)}}/g, (match, name: string) => String(values[name] ?? match)),
}));
vi.mock('@/hooks/useResponsiveSize', () => ({ useResponsiveSize: (size: number) => size }));
vi.mock('@/hooks/useQuotaStats', () => ({ useQuotaStats: () => ({}) }));
vi.mock('@/utils/access', () => ({ isTTSCacheAllowed: () => false }));
vi.mock('@/utils/nav', () => ({}));
vi.mock('@/utils/rtl', () => ({ getDirFromUILanguage: () => 'ltr' }));
vi.mock('@/app/reader/components/tts/TTSChaptersView', () => ({ default: () => null }));

type Props = ComponentProps<typeof TTSPlayerSheet>;
const button = (name: string) => screen.getByRole('button', { name });
const groups = [
  { id: 'azure:zh-CN', name: 'Azure', voices: Array.from({ length: 34 }, (_, i) => ({
    id: `id-${i}`, name: `云${i}`, lang: 'zh-CN',
  })) },
  { id: 'qwen:en-US', name: 'Qwen', voices: [{ id: 'wind', name: 'Wind', lang: 'en-US' }] },
  { id: 'book-cast:zh', name: '听书模式', voices: [{ id: BOOK_CAST_VOICE, name: '分角色朗读（书籍配音）', lang: 'zh' }] },
];

async function mount(overrides: Partial<Props> = {}) {
  const props: Props = {
    bookKey: 'book-view', isOpen: true, isPlaying: true, hasTimeline: false, ttsLang: 'zh-CN',
    activeSectionIndex: 2, timeoutOption: 0, timeoutTimestamp: 0, chapterRemainingSec: 90,
    onClose: vi.fn(), onTogglePlay: vi.fn(), onBackward: vi.fn(), onForward: vi.fn(),
    onSetRate: vi.fn(), onSeek: vi.fn(), onSeekPreview: vi.fn(), onGetPlaybackInfo: () => null,
    onGetVoices: vi.fn(async () => groups), onSetVoice: vi.fn(), onGetVoiceId: () => 'id-0',
    onSelectTimeout: vi.fn(), downloads: { supported: false } as Props['downloads'], ...overrides,
  };
  await act(async () => { render(<TTSPlayerSheet {...props} />); });
  return props;
}

async function findWind() {
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'Wind' } });
  return screen.findByRole('button', { name: '试听候选 · Wind' });
}

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(390);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(360);
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(72);
  vi.mocked(hasPrivateBookshelfTTSClient).mockReturnValue(true);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(PrivateBookshelfApi.prototype, 'speak').mockResolvedValue({ audio: new ArrayBuffer(8), contentType: 'audio/wav' });
});

afterEach(() => {
  cleanup();
  readerBooks.clear();
  cancelPreview();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('opens an idle player without playback or controller requests, and leaves Play available', async () => {
  const props = await mount({ controllerReady: false, isPlaying: false, chapterRemainingSec: null });
  expect(screen.getByText('尚未开始朗读')).toBeTruthy();
  expect(props.onGetVoices).not.toHaveBeenCalled();
  expect(props.onTogglePlay).not.toHaveBeenCalled();
  for (const name of ['Previous Paragraph', 'Next Sentence', 'Voice', 'Sleep Timer', 'Stop']) {
    expect((button(name) as HTMLButtonElement).disabled).toBe(true);
  }
  expect((button('Play') as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(button('Play'));
  expect(props.onTogglePlay).toHaveBeenCalledOnce();
});

it('shows chapter preparation with a cancel control in the player sheet', async () => {
  const message = '正在准备第 42 章的人物分析与配音，准备好后会继续播放。';
  const props = await mount({ isPlaying: false, isWaiting: true, castPreparationStatus: message });
  expect(screen.getByText(message).getAttribute('role')).toBe('status');
  fireEvent.click(button('取消准备'));
  expect(props.onTogglePlay).toHaveBeenCalledOnce();
});

it('keeps a drag started before the dialog initial focus timer commits', async () => {
  vi.useFakeTimers();
  const seek = vi.fn().mockResolvedValue(undefined);
  await mount({ hasTimeline: true, onSeek: seek, onGetPlaybackInfo: () => ({
    sessionId: 'chapter', duration: 33, position: 1, measuredFraction: 1,
  }) });
  const slider = screen.getByRole('slider', { name: 'Chapter progress' });
  fireEvent.pointerDown(slider);
  slider.focus();
  fireEvent.change(slider, { target: { value: '10' } });
  act(() => vi.advanceTimersByTime(100));
  fireEvent.change(slider, { target: { value: '19.8' } });
  await act(async () => { fireEvent.pointerUp(slider); });
  expect(seek).toHaveBeenCalledExactlyOnceWith(19.8);
});

it('browses all languages continuously, keeps focus on desktop search, and waits for a verified switch', async () => {
  let current = 'id-0';
  const change = Promise.withResolvers<void>();
  const props = await mount({ onGetVoiceId: () => current, onSetVoice: vi.fn(() => change.promise) });
  fireEvent.click(button('Voice'));
  expect(props.onGetVoices).toHaveBeenCalledExactlyOnceWith('');
  expect(document.activeElement).toBe(screen.getByRole('combobox'));
  expect(screen.getAllByRole('option')[0]?.getAttribute('aria-setsize')).toBe('35');
  await findWind();
  fireEvent.mouseDown(screen.getByText('Wind'), { button: 0 });
  expect(props.onSetVoice).not.toHaveBeenCalled();
  expect(screen.getByText('待选 · Wind')).toBeTruthy();
  fireEvent.click(button('应用音色'));
  expect(props.onSetVoice).toHaveBeenCalledExactlyOnceWith('wind', 'en-US', false);
  expect(screen.getByText('正在切换音色…')).toBeTruthy();
  current = 'wind';
  await act(async () => change.resolve());
  expect(document.activeElement).toBe(button('Voice'));
  expect(screen.getByText('Wind')).toBeTruthy();
  expect(PrivateBookshelfApi.prototype.speak).not.toHaveBeenCalled();
});

it('keeps the portaled voice catalog, filters and actions inside the player palette', async () => {
  const props = await mount();
  const dialog = screen.getByRole('dialog', { name: 'Read Aloud' });
  fireEvent.click(button('Voice'));
  const picker = dialog.querySelector(`.${playbackStyles['voicePicker']}`)!;
  for (const control of [screen.getByRole('heading', { name: '切换朗读音色' }),
    button('Pause'), button('应用音色'), button('分角色朗读（书籍配音）'),
    screen.getByRole('combobox'), button('试听候选 · 云0')]) {
    expect(picker.contains(control)).toBe(true);
  }
  const trigger = button('筛选');
  fireEvent.click(trigger);
  // The same Headless UI filter sheet is portaled above both reader pickers.
  const filter = screen.getByRole('dialog', { name: '筛选音色' });
  const language = screen.getByRole('combobox', { name: '语言' });
  expect(filter.contains(language)).toBe(true);
  const palette = shelfSchemeVars('grass', 'dark', true);
  for (const [name, color] of Object.entries(palette)) {
    if (name.startsWith('--')) expect(filter.style.getPropertyValue(name)).toBe(color);
  }
  fireEvent.change(language, { target: { value: '普通话' } });
  fireEvent.click(button('取消筛选'));
  await waitFor(() => expect(document.activeElement).toBe(trigger));
  expect(screen.getByText('云0').closest('[role=option]')?.getAttribute('aria-selected')).toBe('true');
  expect(screen.queryByRole('button', { name: '移除语言筛选' })).toBeNull();
  expect(PrivateBookshelfApi.prototype.speak).not.toHaveBeenCalled();
  fireEvent.click(button('Go Back'));
  expect(dialog.querySelector(`.${playbackStyles['voicePicker']}`)).toBeNull();
  expect(props.onSetVoice).not.toHaveBeenCalled();
});

it('focuses the title on touch, keeps cast available and leaves failed or ignored choices open', async () => {
  const media = window.matchMedia('(pointer: coarse)');
  vi.spyOn(window, 'matchMedia').mockReturnValue({ ...media, matches: true });
  const failed = vi.fn().mockRejectedValueOnce(new Error()).mockResolvedValueOnce(undefined);
  await mount({ onSetVoice: failed });
  fireEvent.click(button('Voice'));
  expect(document.activeElement).toBe(screen.getByRole('heading', { name: '切换朗读音色' }));
  const cast = button('分角色朗读（书籍配音）');
  for (let i = 0; i < 2; i++) {
    fireEvent.click(cast);
    expect(failed).toHaveBeenCalledTimes(i);
    expect(cast.getAttribute('aria-pressed')).toBe('true');
    await act(async () => fireEvent.click(button('应用音色')));
    expect(screen.getByRole('alert').textContent).toContain('已保留本次选择');
    expect(cast.getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByText('云0').closest('[role=option]')?.getAttribute('aria-selected')).toBe('false');
  }
  expect(failed).toHaveBeenCalledWith(BOOK_CAST_VOICE, 'zh', false);
  fireEvent.click(cast);
  fireEvent.click(button('Go Back'));
  expect(failed).toHaveBeenCalledTimes(2);
  expect(document.activeElement).toBe(button('Voice'));
});

it('previews only on demand, releases audio on exit and never retries a failed synthesis', async () => {
  const props = await mount();
  const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  const revoke = vi.fn();
  vi.stubGlobal('URL', class extends URL { static override createObjectURL = () => 'blob:sample'; static override revokeObjectURL = revoke; });
  fireEvent.click(button('Voice'));
  const sample = await findWind();
  vi.mocked(PrivateBookshelfApi.prototype.speak).mockRejectedValueOnce(new Error());
  await act(async () => fireEvent.click(sample));
  expect(screen.getByRole('alert').textContent).toContain('试听失败');
  expect(PrivateBookshelfApi.prototype.speak).toHaveBeenCalledTimes(1);
  await act(async () => fireEvent.click(sample));
  expect(PrivateBookshelfApi.prototype.speak).toHaveBeenLastCalledWith({
    voiceId: 'wind', text: '这是私有书架的语音试听。', signal: expect.any(AbortSignal),
  });
  expect(play).toHaveBeenCalledTimes(1);
  expect(sample.getAttribute('aria-pressed')).toBe('true');
  expect(document.querySelector('audio[controls]')).toBeNull();
  fireEvent.click(button('Go Back'));
  expect(pause).toHaveBeenCalled();
  expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:sample');
  expect(props.onSetVoice).not.toHaveBeenCalled();
});

it.each([true, false])('revokes automatic preview resume before applying, manual pause = %s', async (pause) => {
  let current = 'id-0';
  let active = true;
  const toggle = vi.fn(async () => { active = !active; });
  const detach = bindNarration({ playing: () => active, toggle });
  vi.stubGlobal('URL', class extends URL { static override createObjectURL = () => 'blob:sample'; static override revokeObjectURL = vi.fn(); });
  const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(function (this: HTMLMediaElement) {
    this.dispatchEvent(new Event('pause'));
  });
  try {
    const props = await mount({ onGetVoiceId: () => current, onSetVoice: vi.fn((id: string) => { current = id; }) });
    fireEvent.click(button('Voice'));
    fireEvent.click(button('分角色朗读（书籍配音）'));
    const sample = await findWind();
    await act(async () => fireEvent.click(sample));
    expect(screen.getByText('待选 · 分角色朗读（书籍配音）')).toBeTruthy();
    expect(play).toHaveBeenCalledTimes(1);
    expect(active).toBe(false);
    if (pause) fireEvent.click(button('Pause'));
    await act(async () => fireEvent.click(button('应用音色')));
    expect(props.onSetVoice).toHaveBeenCalledExactlyOnceWith(BOOK_CAST_VOICE, 'zh', !pause);
    expect(toggle).toHaveBeenCalledTimes(1);
  } finally {
    detach();
  }
});

it('keeps controls available without inventing a timeline and separates close, original contents and stop', async () => {
  const props = await mount();
  expect(screen.queryByRole('slider')).toBeNull();
  expect(screen.getByText('逐段播放')).toBeTruthy();
  fireEvent.click(button('Previous Paragraph'));
  fireEvent.click(button('Next Sentence'));
  expect(props.onBackward).toHaveBeenCalledWith(false);
  expect(props.onForward).toHaveBeenCalledWith(true);
  fireEvent.click(button('Speed'));
  expect(screen.getByRole('slider', { name: 'Speed' })).toBeTruthy();
  expect(document.activeElement).toBe(button('Go Back'));
  fireEvent.click(button('Go Back'));
  expect(document.activeElement).toBe(button('Speed'));
  fireEvent.click(button('Sleep Timer'));
  expect(screen.getByRole('heading', { name: '睡眠定时' })).toBeTruthy();
  expect(button('No Timeout').getAttribute('aria-pressed')).toBe('true');
  expect(button('8 hours')).toBeTruthy();
  fireEvent.click(button('End of Chapter'));
  expect(props.onSelectTimeout).toHaveBeenCalledWith('book-view', -1);
  expect(document.activeElement).toBe(button('Sleep Timer'));
  const dispatch = vi.spyOn(eventDispatcher, 'dispatch');
  const read = vi.fn();
  window.addEventListener('pbs:read', read);
  try {
    fireEvent.click(button('Close'));
    expect(read).not.toHaveBeenCalled();
    const back = button('回到原文');
    expect(screen.getByRole('heading', { name: '海风来信' }).parentElement?.contains(back)).toBe(true);
    expect(screen.getByText('灯塔')).toBeTruthy();
    fireEvent.click(back);
    fireEvent.click(button('原文目录'));
    expect(read.mock.calls.map(([event]) => event.detail)).toEqual([{ toc: false }, { toc: true }]);
    expect(props.onTogglePlay).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    fireEvent.click(button('Stop'));
    expect(dispatch).toHaveBeenCalledWith('tts-stop', { bookKey: 'book-view' });
    expect(props.onClose).toHaveBeenCalledTimes(4);
  } finally {
    window.removeEventListener('pbs:read', read);
  }
});

it('shows a multiline playback failure in place of the paused status', async () => {
  const failure = '朗读服务暂时不可用。\n请稍后重试。';
  await mount({ isPlaying: false, playbackFailure: failure });
  const alert = screen.getByRole('alert');
  expect(alert.textContent).toBe(failure);
  expect(alert.classList.contains('whitespace-pre-wrap')).toBe(true);
  expect(screen.queryByText('朗读已暂停')).toBeNull();
  expect(button('回到原文')).toBeTruthy();
});

it('loads the shelf cover through the reader entry once across subpage visits', async () => {
  vi.stubGlobal('IntersectionObserver', undefined);
  const cover = new Blob(['cover'], { type: 'image/webp' });
  const loadCover = vi.fn<ShelfCoverLoader>().mockResolvedValue(cover);
  const createObjectURL = vi.fn(() => 'blob:shelf-cover');
  const revokeObjectURL = vi.fn();
  vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL, revokeObjectURL }));
  readerBooks.set('book', { bookId: 'server-book', loadCover });

  await mount();
  const dialog = screen.getByRole('dialog', { name: 'Read Aloud' });
  const image = dialog.querySelector('img');
  expect(image?.getAttribute('src')).toBe('blob:shelf-cover');
  expect(createObjectURL).toHaveBeenCalledExactlyOnceWith(cover);
  for (const page of ['Speed', 'Sleep Timer', 'Voice']) {
    fireEvent.click(button(page));
    expect(image?.closest('[hidden]')).toBeTruthy();
    fireEvent.click(button('Go Back'));
    expect(dialog.querySelector('img')).toBe(image);
  }
  expect(loadCover).toHaveBeenCalledExactlyOnceWith('server-book', expect.any(AbortSignal));
  cleanup();
  expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:shelf-cover');
});

it('applies a speed preset and still allows fine adjustment with the ruler', async () => {
  const props = await mount();
  fireEvent.click(button('Speed'));
  expect(button('1×').getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(button('1.25×'));
  expect(button('1.25×').getAttribute('aria-pressed')).toBe('true');
  const slider = screen.getByRole<HTMLInputElement>('slider', { name: 'Speed' });
  expect(slider.valueAsNumber).toBe(1.25);
  fireEvent.change(slider, { target: { value: '1.3' } });
  fireEvent.pointerUp(slider);
  expect(props.onSetRate).toHaveBeenNthCalledWith(1, 1.25);
  expect(props.onSetRate).toHaveBeenNthCalledWith(2, 1.3);
  fireEvent.click(button('Go Back'));
  expect(button('Speed').textContent).toBe('1.3×');
});

it('uses the chapter timeline even while playback is waiting', async () => {
  const props = await mount({ isPlaying: false, isWaiting: true, hasTimeline: true,
    onGetPlaybackInfo: () => ({ position: 16, duration: 80, measuredFraction: 1, sessionId: 'chapter' }),
  });
  expect(screen.getByText('整章播放')).toBeTruthy();
  expect(screen.getByRole<HTMLInputElement>('slider').valueAsNumber).toBe(16);
  fireEvent.click(button('Pause'));
  expect(props.onTogglePlay).toHaveBeenCalledTimes(1);
});

it('retains upstream language filtering and immediate voice selection', async () => {
  vi.mocked(hasPrivateBookshelfTTSClient).mockReturnValue(false);
  const props = await mount();
  expect(props.onGetVoices).toHaveBeenCalledExactlyOnceWith('zh-CN');
  fireEvent.click(button('Voice'));
  fireEvent.click(button('云1'));
  expect(props.onSetVoice).toHaveBeenCalledWith('id-1', 'zh-CN');
  await waitFor(() => expect(button('Voice')).toBeTruthy());
});
