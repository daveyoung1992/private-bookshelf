import { afterEach, expect, it, vi } from 'vitest';
import { ApiError, type PrivateBookshelfApi } from '@/services/privateBookshelf/api';
import { PrivateReaderAppService } from '@/services/privateBookshelf/readerAppService';
import { PrivateReaderBook, privateReaderBooks } from '@/services/privateBookshelf/readerHost';
import type { ReaderBookmark, ReaderStatePatch, ReaderStateSnapshot } from '@/services/privateBookshelf/types';
import type { Book, BookConfig, BookNote } from '@/types/book';
import type { SystemSettings } from '@/types/settings';
import type { FoliateView } from '@/types/view';

const stores = vi.hoisted(() => ({
  config: null as BookConfig | null,
  view: undefined as FoliateView | undefined,
  openView: undefined as (() => void) | undefined,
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
  const reader = { getViewsById: () => [stores.view], bookKeys: [] };
  return { useReaderStore: {
    getState: () => reader,
    subscribe: (callback: (state: typeof reader) => void) => {
      stores.openView = () => callback(reader);
      return () => { stores.openView = undefined; };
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

function create(state: ReaderStateSnapshot | null = empty) {
  const controller = new AbortController();
  session.add(controller);
  const saveReaderState = vi.fn(async (_id: string, _version: string, _patch: ReaderStatePatch, _signal?: AbortSignal) => empty);
  const api = { saveReaderState } as unknown as PrivateBookshelfApi;
  const report = vi.fn();
  const revisionConflict = vi.fn();
  const entry = new PrivateReaderBook(book, 'book', new File([], 'book.epub'), contentVersion, api, null,
    controller.signal, report, revisionConflict, false);
  entry.restoreReaderState(state);
  privateReaderBooks.set(book.hash, entry);
  const view = {
    book: { sections: [{}] },
    getCFI: vi.fn(() => chapterStart),
    resolveCFI: vi.fn((value: string) => ({ index: [chapterStart, cfi].includes(value) ? 0 : -1 })),
  } as unknown as FoliateView;
  const service = new PrivateReaderAppService();
  return { entry, saveReaderState, view, report, revisionConflict, service };
}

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
  expect(saveReaderState).toHaveBeenCalledExactlyOnceWith('book', contentVersion, {
    preferences: { overrideFont: true },
    bookmarks: { upsert: [{ id: bookmark.id, cfi, chapter: 1, created_at: 1, text: bookmark.text }], remove: [] },
  }, expect.any(AbortSignal));
  expect((await service.loadBookConfig(book, settings)).booknotes).toEqual([annotation, bookmark, excerpt]);
});

it('serializes writes and removes only explicitly deleted bookmarks from this session', async () => {
  const { entry, saveReaderState, view } = create({ ...empty, bookmarks: [first], voice_id: 'initial' });
  const [restored] = entry.takeRestoredBookmarks(view);
  expect(entry.voiceId).toBe('initial');
  let finish!: (value: ReaderStateSnapshot) => void;
  saveReaderState.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  const pending = entry.saveReaderConfig({ updatedAt: 1, booknotes: [{ ...restored!, text: '编辑' }] }, view);
  await Promise.resolve();
  const voice = entry.saveVoice('other');
  const deletion = entry.saveReaderConfig({ updatedAt: 2, booknotes: [{ ...restored!, deletedAt: 2 }] }, view);
  expect(saveReaderState).toHaveBeenCalledTimes(1);
  finish({ ...empty, bookmarks: [{ ...first, id: 'added-from-another-device' }] });
  await Promise.all([pending, voice, deletion]);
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

it('leaves config and voice in memory when personal reader state is unavailable', async () => {
  const { entry, service, saveReaderState } = create(null);
  const loaded = await service.loadBookConfig(book, settings);
  expect(loaded.viewSettings?.defaultFontSize).toBe(16);
  expect(entry.voiceId).toBeNull();
  await entry.saveVoice('voice');
  await service.saveBookConfig(book, { ...loaded, viewSettings: { defaultFontSize: 23 } });
  expect(saveReaderState).not.toHaveBeenCalled();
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

it('merges a failed transport write into the next edit and stops queued writes on a content conflict', async () => {
  const { entry, saveReaderState, revisionConflict, report } = create();
  saveReaderState.mockRejectedValueOnce(new TypeError('Failed to fetch'));
  saveReaderState.mockRejectedValueOnce(new ApiError(409, 'book content version changed'));
  await entry.saveVoice('other');
  expect(report).toHaveBeenCalledOnce();
  await Promise.all([
    entry.saveReaderConfig({ updatedAt: 2, viewSettings: { scrolled: true } }),
    entry.saveVoice('latest'),
  ]);
  expect(saveReaderState.mock.calls.map(([, , patch]) => patch)).toEqual([
    { voice_id: 'other' },
    { voice_id: 'other', preferences: { scrolled: true } },
  ]);
  expect(revisionConflict).toHaveBeenCalledOnce();
});
