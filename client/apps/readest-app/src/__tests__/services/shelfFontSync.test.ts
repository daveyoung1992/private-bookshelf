import { afterEach, expect, it, vi } from 'vitest';
import { PrivateReaderAppService } from '@/services/privateBookshelf/readerAppService';
import { PrivateReaderBook, privateReaderBooks } from '@/services/privateBookshelf/readerHost';
import { saveHostConfig } from '@/services/privateBookshelf/config';
import { saveCurrentUser, saveSession } from '@/services/privateBookshelf/session';
import { getShelfPreferences, setShelfPreferences } from '@/services/privateBookshelf/shelfPreferences';
import type { PrivateBookshelfApi, PublicUser, ReaderStateSnapshot } from '@/services/privateBookshelf';
import type { Book, BookConfig, ViewSettings } from '@/types/book';
import type { SystemSettings } from '@/types/settings';

const store = vi.hoisted(() => ({
  config: null as BookConfig | null,
  viewSettings: null as ViewSettings | null,
  setStyles: vi.fn(),
  notify: undefined as (() => void) | undefined,
  inited: false,
}));
vi.mock('@/services/webAppService', () => ({ WebAppService: class {} }));
vi.mock('@/utils/style', () => ({ getStyles: (settings: ViewSettings) => settings }));
vi.mock('@/store/customFontStore', () => ({ useCustomFontStore: { getState: () => ({ getLoadedFonts: () => [] }) } }));
vi.mock('@/store/bookDataStore', () => ({ useBookDataStore: { getState: () => ({ getConfig: () => store.config }) } }));
vi.mock('@/store/themeStore', () => ({ useThemeStore: {
  getState: () => ({ themeColor: 'default', themeMode: 'auto' }), subscribe: () => () => {},
} }));
vi.mock('@/store/readerStore', () => {
  const reader = {
    bookKeys: ['book-hash-view'],
    getViewState: () => ({ isPrimary: true, inited: store.inited }),
    getViewsById: () => [],
    getView: () => ({ renderer: { setStyles: store.setStyles } }),
    getViewSettings: () => store.viewSettings,
    setViewSettings: (_key: string, value: ViewSettings) => {
      store.viewSettings = value;
      store.notify?.();
    },
  };
  return { useReaderStore: {
    getState: () => reader,
    subscribe: (callback: (current: typeof reader, previous: typeof reader) => void) => {
      store.notify = () => callback(reader, reader);
      return () => { store.notify = undefined; };
    },
  } };
});

const book: Book = { hash: 'book-hash', title: 'Book', author: 'Author', format: 'EPUB', createdAt: 1, updatedAt: 1 };
const snapshot: ReaderStateSnapshot = { preferences: { defaultFontSize: 21 }, voice_id: null, bookmarks: [] };
const settings = { globalViewSettings: { defaultFontSize: 16 } } as SystemSettings;
const member: PublicUser = {
  id: 'user', username: 'reader', display_name: '', role: 'member', policy: 'all', age_limit: null, include_unknown: false,
};
let abort: AbortController;
afterEach(() => {
  abort?.abort();
  privateReaderBooks.clear();
  localStorage.clear();
  store.config = null;
  store.viewSettings = null;
  store.inited = false;
  store.setStyles.mockClear();
});

const preferenceKey = () => `private-bookshelf:preferences:${JSON.stringify(['https://example.test', member.id])}`;

/** Writes the raw stored preference, bypassing validation, like a poisoned device does. */
function storeRawPreference(fontSize: unknown) {
  localStorage.setItem(preferenceKey(), JSON.stringify({ fontSize }));
}

async function open(localFontSize?: unknown, serverFontSize: number | null = 21) {
  saveHostConfig('https://example.test');
  saveCurrentUser(member);
  saveSession({ accessToken: 'fixture', refreshToken: 'fixture', loginId: 'fixture' });
  if (localFontSize !== undefined) storeRawPreference(localFontSize);
  abort = new AbortController();
  const saveReaderState = vi.fn(async () => snapshot);
  const entry = new PrivateReaderBook(book, 'book', new File([], 'book.epub'), 'a'.repeat(64),
    { saveReaderState } as unknown as PrivateBookshelfApi, null, abort.signal, vi.fn(), vi.fn(), false);
  entry.restoreReaderState({
    preferences: serverFontSize === null ? {} : { defaultFontSize: serverFontSize },
    voice_id: null, bookmarks: [],
  });
  privateReaderBooks.set(book.hash, entry);
  const service = new PrivateReaderAppService();
  store.config = await service.loadBookConfig(book, settings);
  store.viewSettings = store.config.viewSettings as ViewSettings;
  store.inited = true;
  store.notify?.();
  return { entry, saveReaderState };
}

it('keeps the restored server value when the stored preference is out of range', async () => {
  const { saveReaderState } = await open(1, 21);
  expect(store.viewSettings!.defaultFontSize).toBe(21);
  // Opening a book repairs nothing: the poisoned entry stays untouched.
  expect(localStorage.getItem(preferenceKey())).toBe(JSON.stringify({ fontSize: 1 }));
  expect(getShelfPreferences().fontSize).toBeUndefined();
  expect(saveReaderState).not.toHaveBeenCalled();
});

it('falls back to the default when both the stored preference and the server value are out of range', async () => {
  const { saveReaderState } = await open(1, 1);
  expect(store.viewSettings!.defaultFontSize).toBe(16);
  expect(saveReaderState).not.toHaveBeenCalled();
});

it('prefers a valid stored preference over the restored server value', async () => {
  const { saveReaderState } = await open(18, 21);
  expect(store.viewSettings!.defaultFontSize).toBe(18);
  expect(saveReaderState).not.toHaveBeenCalled();
});

it('uses the default when neither source has a usable size', async () => {
  const { saveReaderState } = await open(undefined, null);
  expect(store.viewSettings!.defaultFontSize).toBe(16);
  expect(getShelfPreferences().fontSize).toBeUndefined();
  expect(saveReaderState).not.toHaveBeenCalled();
});

it('mirrors later reader edits and applies shelf changes to the current reader and its saved preferences', async () => {
  const { entry, saveReaderState } = await open();
  expect(getShelfPreferences().fontSize).toBeUndefined();
  expect(saveReaderState).not.toHaveBeenCalled();
  // The existing reader helper mutates the view settings in place before notifying the store.
  store.viewSettings!.defaultFontSize = 25;
  store.notify?.();
  expect(getShelfPreferences().fontSize).toBe(25);
  setShelfPreferences({ fontSize: 33 });
  await entry.saveVoice(null);
  expect(store.viewSettings!.defaultFontSize).toBe(33);
  expect(store.setStyles).toHaveBeenCalledWith(expect.objectContaining({ defaultFontSize: 33 }));
  expect(saveReaderState).toHaveBeenLastCalledWith('book', null, { preferences: { defaultFontSize: 33 } }, abort.signal);
});

it('never mirrors an out-of-range reader value into the preference', async () => {
  const { saveReaderState } = await open(18, 21);
  store.viewSettings!.defaultFontSize = 4;
  store.notify?.();
  expect(getShelfPreferences().fontSize).toBe(18);
  store.viewSettings!.defaultFontSize = Number.NaN;
  store.notify?.();
  expect(getShelfPreferences().fontSize).toBe(18);
  expect(saveReaderState).not.toHaveBeenCalled();
});
