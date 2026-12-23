import { afterEach, expect, it, vi } from 'vitest';
import { ApiError, type PrivateBookshelfApi, type ReadingProgress } from '@/services/privateBookshelf/api';
import { PrivateReaderAppService } from '@/services/privateBookshelf/readerAppService';
import { PrivateReaderBook, privateReaderBooks, resumeChapter } from '@/services/privateBookshelf/readerHost';
import type { ReaderBookmark, ReaderStatePatch, ReaderStateSnapshot } from '@/services/privateBookshelf/types';
import type { Book, BookConfig, BookNote, ViewSettings } from '@/types/book';
import type { SystemSettings } from '@/types/settings';
import type { FoliateView } from '@/types/view';

const stores = vi.hoisted(() => ({
  config: null as BookConfig | null,
  view: undefined as FoliateView | undefined,
  openView: undefined as (() => void) | undefined,
  changeViewSettings: undefined as ((viewSettings: ViewSettings) => void) | undefined,
  changeTheme: undefined as ((theme: { themeColor: string; themeMode: string }, previous: { themeColor: string; themeMode: string }) => void) | undefined,
  theme: { themeColor: 'default', themeMode: 'auto' },
}));

vi.mock('@/services/webAppService', () => ({
  WebAppService: class { async saveSettings() {} },
}));
vi.mock('@/store/bookDataStore', () => ({
  useBookDataStore: { getState: () => ({
    getConfig: () => stores.config,
    setConfig: (_hash: string, update: Partial<BookConfig>) => {
      stores.config = { ...stores.config!, ...update };
    },
  }) },
}));
vi.mock('@/store/readerStore', () => {
  const key = 'book-hash-view';
  const reader = {
    getViewsById: () => [stores.view], bookKeys: [key],
    viewStates: { [key]: { inited: true } },
    getViewState: () => ({ isPrimary: true }),
    getViewSettings: (): ViewSettings | undefined => undefined,
  };
  return { useReaderStore: {
    getState: () => reader,
    subscribe: (callback: (state: typeof reader, previous: typeof reader) => void) => {
      stores.openView = () => callback(reader, reader);
      stores.changeViewSettings = (viewSettings) => callback({
        ...reader,
        viewStates: { [key]: { inited: true } },
        getViewSettings: () => viewSettings,
      }, reader);
      return () => { stores.openView = undefined; stores.changeViewSettings = undefined; };
    },
  } };
});
vi.mock('@/store/themeStore', () => ({
  useThemeStore: {
    getState: () => ({
      ...stores.theme,
      setThemeColor: (themeColor: string) => { stores.theme = { ...stores.theme, themeColor }; },
      setThemeMode: (themeMode: string) => { stores.theme = { ...stores.theme, themeMode }; },
    }),
    subscribe: (callback: typeof stores.changeTheme) => {
      stores.changeTheme = callback;
      return () => { stores.changeTheme = undefined; };
    },
  },
}));

const session = new Set<AbortController>();
afterEach(() => {
  for (const controller of session) controller.abort();
  session.clear();
  privateReaderBooks.clear();
  stores.config = null;
  stores.view = undefined;
});

const book: Book = { hash: 'book-hash', title: 'Book', author: 'Author', format: 'EPUB', createdAt: 1, updatedAt: 1 };
const contentVersion = 'a'.repeat(64);
const cfi = 'epubcfi(/12/2[chapter-new]!/4/2)';
const chapterStart = 'epubcfi(/12/2[chapter-new])';
const oldCfi = 'epubcfi(/6/2[chapter-old]!/4/2)';
const bookmark: BookNote = { id: 'first', type: 'bookmark', cfi, text: '标记', note: '', createdAt: 1, updatedAt: 1 };
const first: ReaderBookmark = { id: 'first', status: 'exact', chapter: 1, cfi, title: '第一章', text: '标记', created_at: 1 };
const empty: ReaderStateSnapshot = { preferences: {}, voice_id: null, bookmarks: [] };
const settings = { globalViewSettings: { defaultFontSize: 16, lineHeight: 1.6, overrideFont: false } } as SystemSettings;

function create(state: ReaderStateSnapshot | null = empty, progress: ReadingProgress | null = null) {
  const controller = new AbortController();
  session.add(controller);
  const saveReaderState = vi.fn(async (_id: string, _version: string | null, _patch: ReaderStatePatch, _signal?: AbortSignal) => empty);
  const saveReadingProgress = vi.fn<PrivateBookshelfApi['saveReadingProgress']>().mockResolvedValue({ ok: true });
  const api = { saveReaderState, saveReadingProgress } as unknown as PrivateBookshelfApi;
  const report = vi.fn();
  const contentConflict = vi.fn();
  const entry = new PrivateReaderBook(book, 'book', new File([], 'book.epub'), contentVersion, api, progress,
    controller.signal, report, contentConflict, false);
  entry.restoreReaderState(state);
  privateReaderBooks.set(book.hash, entry);
  const view = {
    book: { sections: [{}] },
    getCFI: vi.fn(() => chapterStart),
    resolveCFI: vi.fn((value: string) => ({ index: [chapterStart, cfi].includes(value) ? 0 : -1 })),
  } as unknown as FoliateView;
  const service = new PrivateReaderAppService();
  return { entry, saveReaderState, saveReadingProgress, view, report, contentConflict, service };
}

it.each([503, 403])('keeps newer progress only while still authorized after a %i', async status => {
  const { entry, saveReadingProgress } = create();
  const slow = Promise.withResolvers<{ ok: true }>();
  saveReadingProgress.mockReturnValueOnce(slow.promise);
  entry.relocate(cfi, 0, 'page');
  const saved = entry.flush();
  entry.relocate(oldCfi, 1, 'speech');
  slow.reject(new ApiError(status, 'failed'));
  await saved;
  expect(saveReadingProgress.mock.calls.map(([, position]) => position.chapter)).toEqual(status === 503 ? [1, 2] : [1]);
  if (status === 503) expect(saveReadingProgress.mock.calls[1]![1].listening_version).toBe(contentVersion);
});

it.each(['suspended', 'unmounted', 'denied'])('serializes the final relocation during teardown (%s)', async outcome => {
  const { entry, saveReadingProgress } = create();
  const first = Promise.withResolvers<{ ok: true }>();
  saveReadingProgress.mockReturnValueOnce(first.promise);
  entry.relocate(cfi, 0, 'page');
  const flushed = entry.flush();
  entry.relocate(oldCfi, 1, 'speech');
  entry.saveBeforeSwitch();
  if (outcome === 'suspended') entry.suspend();
  else session.forEach(controller => controller.abort());
  expect(saveReadingProgress).toHaveBeenCalledTimes(1);
  if (outcome === 'denied') first.reject(new ApiError(403, 'denied'));
  else first.resolve({ ok: true });
  await flushed;
  expect(saveReadingProgress.mock.calls.map(([, progress]) => progress.chapter)).toEqual(outcome === 'denied' ? [1] : [1, 2]);
});

it('preserves a return to the previously saved position while leaving during a slow write', async () => {
  const { entry, saveReadingProgress } = create(empty, { chapter: 1, cfi, position: 0 });
  const first = Promise.withResolvers<{ ok: true }>();
  saveReadingProgress.mockReturnValueOnce(first.promise);
  entry.relocate(oldCfi, 1, 'page');
  const saved = entry.flush();
  entry.relocate(cfi, 0, 'page');
  entry.suspend();
  first.resolve({ ok: true });
  await saved;
  expect(saveReadingProgress.mock.calls.map(([, progress]) => progress.chapter)).toEqual([2, 1]);
});

it('discards a queued old anchor after a speech version conflict', async () => {
  const { entry, saveReadingProgress, contentConflict } = create();
  const first = Promise.withResolvers<{ ok: true }>();
  saveReadingProgress.mockReturnValueOnce(first.promise);
  entry.relocate(cfi, 0, 'speech');
  const saved = entry.flush();
  entry.relocate(oldCfi, 1, 'navigation');
  first.reject(new ApiError(409, 'book content version changed'));
  await saved;
  expect(saveReadingProgress).toHaveBeenCalledTimes(1);
  expect(contentConflict).toHaveBeenCalledOnce();
  expect(entry.readingPosition?.cfi).toBeNull();
});

it('uses the live config to save native bookmarks and allowed preference changes immediately', async () => {
  const { service, saveReaderState, view } = create({ ...empty, preferences: { defaultFontSize: 21 } });
  const initial = await service.loadBookConfig(book, settings);
  expect(initial.viewSettings).toMatchObject({ defaultFontSize: 21, lineHeight: 1.6, overrideFont: false });
  stores.config = initial;
  stores.view = view;
  await service.saveBookConfig(book, initial);
  expect(saveReaderState).not.toHaveBeenCalled();

  const annotation = { ...bookmark, id: 'annotation', type: 'annotation' } as const;
  const excerpt = { ...bookmark, id: 'excerpt', type: 'excerpt' } as const;
  stores.config = {
    ...initial,
    booknotes: [annotation, bookmark, excerpt],
    viewSettings: { ...initial.viewSettings, overrideFont: true, defaultFont: 'device-only' },
  };
  await service.saveBookConfig(book, initial);
  expect(saveReaderState).toHaveBeenNthCalledWith(1, 'book', null, {
    preferences: { overrideFont: true },
  }, expect.any(AbortSignal));
  expect(saveReaderState).toHaveBeenNthCalledWith(2, 'book', contentVersion, {
    bookmarks: { upsert: [{ id: bookmark.id, cfi, chapter: 1, created_at: 1, text: bookmark.text }], remove: [] },
  }, expect.any(AbortSignal));
  expect((await service.loadBookConfig(book, settings)).booknotes).toEqual([annotation, bookmark, excerpt]);
});

it('serializes bookmark writes and lets a separate voice write complete while a bookmark is pending', async () => {
  const { entry, saveReaderState, view } = create({ ...empty, bookmarks: [first], voice_id: 'initial' });
  const [restored] = entry.takeRestoredBookmarks(view);
  expect(entry.voiceId).toBe('initial');
  let finish!: (value: ReaderStateSnapshot) => void;
  saveReaderState.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  const pending = entry.saveReaderConfig({ updatedAt: 1, booknotes: [{ ...restored!, text: '编辑' }] }, view);
  await Promise.resolve();
  const voice = entry.saveVoice('other');
  const deletion = entry.saveReaderConfig({ updatedAt: 2, booknotes: [{ ...restored!, deletedAt: 2 }] }, view);
  await voice;
  expect(saveReaderState).toHaveBeenCalledTimes(2);
  finish({ ...empty, bookmarks: [{ ...first, id: 'added-from-another-device' }] });
  await Promise.all([pending, deletion]);
  await entry.saveReaderConfig({ updatedAt: 3, booknotes: [] }, view);
  expect(saveReaderState.mock.calls.map(([, , patch]) => patch)).toEqual([
    { bookmarks: { upsert: [{ id: 'first', cfi, chapter: 1, text: '编辑', created_at: 1 }], remove: [] } },
    { voice_id: 'other' },
    { bookmarks: { upsert: [], remove: ['first'] } },
  ]);
});

it('uses the opened view to anchor chapter bookmarks and reports unresolved old bookmarks', async () => {
  const { service, saveReaderState, view, report } = create({ ...empty, bookmarks: [
    { ...first, status: 'chapter', cfi: oldCfi },
    { ...first, id: 'stale', status: 'stale', cfi: oldCfi },
  ] });
  const loaded = await service.loadBookConfig(book, settings);
  stores.config = loaded;
  expect(loaded.booknotes).toBeUndefined();
  stores.view = view;
  stores.openView?.();
  expect(view.getCFI).toHaveBeenCalledExactlyOnceWith(0);
  expect(stores.config.booknotes).toEqual([{ ...bookmark, cfi: chapterStart }]);
  expect(report).toHaveBeenCalledExactlyOnceWith('有 1 条旧书签无法定位。');
  await service.saveBookConfig(book, loaded);
  expect(saveReaderState).not.toHaveBeenCalled();
});

it('produces a navigable chapter bookmark with the actual EPUB spine CFI', async () => {
  const { EPUB } = await import('foliate-js/epub.js');
  await import('foliate-js/view.js');
  const files = {
    'META-INF/container.xml': '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
    'book.opf': '<package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata/><manifest><item id="new" href="new.xhtml" media-type="application/xhtml+xml"/></manifest><guide/><spine><itemref id="current" idref="new"/></spine></package>',
  };
  const epub = await new EPUB({
    entries: [],
    loadText: (uri: keyof typeof files) => files[uri] ?? null,
    loadBlob: () => new Blob(),
    getSize: () => 0,
    sha1: vi.fn(),
  }).init();
  const view = document.createElement('foliate-view') as FoliateView;
  Object.assign(view, { book: epub });
  const { entry } = create({ ...empty, bookmarks: [{ ...first, status: 'chapter', cfi: oldCfi }] });
  const [note] = entry.takeRestoredBookmarks(view);
  expect(note?.cfi).toBe('epubcfi(/8/2[current])');
  expect(view.resolveNavigation(note!.cfi)?.index).toBe(0);
});

it('ignores config snapshots when reader state is unavailable and saves explicit single-field edits', async () => {
  const { entry, service, saveReaderState } = create(null);
  const loaded = await service.loadBookConfig(book, settings);
  expect(entry.voiceId).toBeNull();
  expect(loaded.viewSettings?.defaultFontSize).toBe(16);
  const visible = loaded.viewSettings as ViewSettings;
  entry.baselinePreferences(visible);
  await service.saveBookConfig(book, { ...loaded, viewSettings: { defaultFontSize: 23 } });
  stores.changeViewSettings?.(visible);
  expect(saveReaderState).not.toHaveBeenCalled();

  stores.changeViewSettings?.({ ...visible, defaultFontSize: 23 });
  await entry.saveVoice('voice');
  expect(saveReaderState.mock.calls.map(([, version, patch]) => [version, patch])).toEqual([
    [null, { preferences: { defaultFontSize: 23 } }],
    [null, { voice_id: 'voice' }],
  ]);
});

it('applies the saved native theme and captures native theme and TTS changes', async () => {
  const { service, saveReaderState } = create({ ...empty, preferences: { theme: 'sepia-dark' } });
  const loaded = await service.loadBookConfig(book, settings);
  stores.config = loaded;
  expect(stores.theme).toEqual({ themeColor: 'sepia', themeMode: 'dark' });
  const previous = stores.theme;
  stores.theme = { themeColor: 'default', themeMode: 'dark' };
  stores.changeTheme?.(stores.theme, previous);
  stores.config = { ...stores.config, viewSettings: { ...stores.config.viewSettings, ttsRate: 1.25, ttsSentenceGap: 0.7 } };
  await service.saveSettings(settings);
  expect(saveReaderState.mock.calls.map(([, , patch]) => patch)).toEqual([
    { preferences: { theme: 'dark' } },
    { preferences: { ttsRate: 1.25, ttsSentenceGap: 0.7 } },
  ]);
});

it('keeps a conflicted bookmark marked locally while saving preferences independently', async () => {
  const { entry, saveReaderState, contentConflict, view } = create();
  saveReaderState.mockImplementation(async (_id, _version, patch) => {
    if (patch.bookmarks) throw new ApiError(409, 'book content version changed');
    return empty;
  });
  await entry.saveReaderConfig({ updatedAt: 2, booknotes: [bookmark], viewSettings: { scrolled: true } }, view);
  expect(entry.hasUnsavedBookmarks).toBe(true);
  expect(contentConflict).toHaveBeenCalledOnce();
  await entry.saveVoice('latest');
  expect(saveReaderState.mock.calls.map(([, version, patch]) => [version, patch])).toEqual([
    [null, { preferences: { scrolled: true } }],
    [contentVersion, { bookmarks: { upsert: [{ id: bookmark.id, cfi, chapter: 1, text: bookmark.text, created_at: 1 }], remove: [] } }],
    [null, { voice_id: 'latest' }],
  ]);
});

it('accepts a resolved precise anchor in a different chapter and falls back to the closest matching title', async () => {
  const { entry } = create(empty, { chapter: 3, position: 0, cfi, chapter_title: ' 重名 ' });
  const doc = document.implementation.createHTMLDocument();
  const init = vi.fn();
  const current = {
    book: {
      sections: Array.from({ length: 5 }, () => ({})),
      toc: [{ label: '重名', href: 'first' }, { label: '重名 ', href: 'fourth' }],
    },
    resolveNavigation: vi.fn((target: string) => ({
      index: target === 'fourth' ? 3 : 0,
      anchor: () => target === cfi ? doc.createRange() : null,
    })),
    renderer: { getContents: () => [{ index: 0, doc }] },
    init,
  } as unknown as FoliateView;
  expect(await entry.restoreLocation(current, cfi)).toBe(true);
  expect(init).toHaveBeenCalledExactlyOnceWith({ lastLocation: cfi });
  expect(await entry.restoreLocation(current, oldCfi)).toBe(false);
  expect(entry.chapterStart(current)).toBe(3);
  entry.requestListeningChapter('60', 'cast');
  expect(await entry.restoreLocation(current, cfi)).toBe(true);
  expect(entry.voiceId).not.toBe('cast');
  entry.requestListeningChapter('2', 'cast');
  expect(await entry.restoreLocation(current, cfi)).toBe(false);
  expect(entry.chapterStart(current)).toBe(1);
  expect(entry.voiceId).toBe('cast');
  expect(await entry.restoreLocation(current, cfi)).toBe(true);
});

it('uses a legal chapter before the fraction and clamps an obsolete chapter or unavailable hint', () => {
  expect(resumeChapter({ chapter: 2, position: 872, cfi: null, book_fraction: 0.89 }, 4, [])).toBe(2);
  expect(resumeChapter({ chapter: 20, position: 872, cfi: null, book_fraction: 0.4 }, 4, [])).toBe(2);
  expect(resumeChapter({ chapter: 20, position: 872, cfi: null }, 4, [])).toBe(4);
  expect(resumeChapter(null, 4, [])).toBe(1);
});
