import type { Book, BookConfig } from '@/types/book';
import type { SystemSettings } from '@/types/settings';
import { deserializeConfig } from '@/utils/serializer';
import { DEFAULT_BOOK_SEARCH_CONFIG } from '@/services/constants';
import { WebAppService } from '@/services/webAppService';
import { useBookDataStore } from '@/store/bookDataStore';
import { useReaderStore } from '@/store/readerStore';
import { useThemeStore } from '@/store/themeStore';
import type { ThemeMode } from '@/styles/themes';
import { hasThemeChoice, markThemeChoice } from './themeChoice';
import { privateReaderBooks, type PrivateReaderBook } from './readerHost';
import {
  getShelfPreferences, normalizeReadingFontSize, resolveReadingFontSize,
  setShelfPreferences, subscribeShelfPreferences,
} from './shelfPreferences';
import { readingSessionGuard } from './playbackNavigation';
import { getStyles } from '@/utils/style';
import { useCustomFontStore } from '@/store/customFontStore';

const themeModes = ['auto', 'light', 'dark', 'ambient'] as const;

function restoreTheme(theme: string) {
  const mode = themeModes.find((mode) => mode === theme || theme.endsWith(`-${mode}`));
  const color = mode === theme ? 'default' : mode ? theme.slice(0, -mode.length - 1) : theme;
  const store = useThemeStore.getState();
  if (color && color !== store.themeColor) store.setThemeColor(color);
  if (mode && mode !== store.themeMode) store.setThemeMode(mode);
}

function readerTheme(color: string, mode: ThemeMode): string {
  return color === 'default' ? mode : `${color}-${mode}`;
}

export class PrivateReaderAppService extends WebAppService {
  private readonly boundBooks = new WeakSet<PrivateReaderBook>();
  override async init() {
    await this.loadSettings();
  }

  override async loadLibraryBooks() {
    return Array.from(privateReaderBooks.values(), ({ book }) => book);
  }

  override async loadBookContent(book: Book) {
    const entry = privateReaderBooks.get(book.hash);
    if (!entry) throw new Error('Book session ended');
    return { book, file: entry.file };
  }

  override async loadBookConfig(book: Book, settings: SystemSettings) {
    const current = useBookDataStore.getState().getConfig(book.hash);
    if (current) return { ...current };
    const config = deserializeConfig('{}', settings.globalViewSettings, DEFAULT_BOOK_SEARCH_CONFIG);
    const entry = privateReaderBooks.get(book.hash);
    if (!entry) return config;

    config.location = entry.location ?? undefined;
    const { themeColor, themeMode } = useThemeStore.getState();
    config.viewSettings = { ...config.viewSettings, theme: readerTheme(themeColor, themeMode) };
    const readerConfig = entry.loadReaderConfig(config);
    // The local preference wins only while it is inside the safe range; an
    // out-of-range value (e.g. a stale 1px entry) falls back to the restored
    // server value and then to the default, so a poisoned source never renders
    // an unreadable chapter. Read-only: nothing is written back here.
    const resolvedFontSize = readerConfig.viewSettings
      ? resolveReadingFontSize(getShelfPreferences().fontSize, readerConfig.viewSettings.defaultFontSize)
      : undefined;
    if (readerConfig.viewSettings && resolvedFontSize !== undefined) {
      readerConfig.viewSettings.defaultFontSize = resolvedFontSize;
    }
    if (!this.boundBooks.has(entry)) {
      this.boundBooks.add(entry);
      this.bindReaderState(entry, resolvedFontSize);
    }
    return readerConfig;
  }

  override async loadBookNav() { return null; }
  override async saveBookNav() {}
  override async saveLibraryBooks() {}

  override async saveBookConfig(book: Book, config: BookConfig) {
    const entry = privateReaderBooks.get(book.hash);
    if (!entry) return;
    const current = useBookDataStore.getState().getConfig(book.hash);
    const view = useReaderStore.getState().getViewsById(book.hash).find(Boolean);
    // Delayed progress and annotation saves can pass an older config. Native
    // bookmark and view settings edits update the store before saving.
    await entry.saveReaderConfig(current ?? config, view);
  }

  override async saveSettings(settings: SystemSettings) {
    // Native TTS rate and gap controls update the book config in memory and
    // call saveSettings. Read only the live per-book settings for the API.
    const writes = [super.saveSettings(settings)];
    for (const [hash, entry] of privateReaderBooks) {
      const config = useBookDataStore.getState().getConfig(hash);
      if (config?.viewSettings) {
        writes.push(entry.saveReaderConfig({ updatedAt: config.updatedAt, viewSettings: config.viewSettings }));
      }
    }
    await Promise.all(writes);
  }

  private bindShelfFont(entry: PrivateReaderBook, initialSize?: number) {
    const { hash } = entry.book;
    const isCurrent = readingSessionGuard();
    // Seeded with the size resolved at load so merely opening a book mirrors
    // nothing; only a later in-book edit is mirrored back to the preference.
    let observedSize: number | undefined = initialSize;
    const apply = () => {
      if (!entry.active || !isCurrent()) return;
      const reader = useReaderStore.getState();
      const key = reader.bookKeys.find(key => key.startsWith(`${hash}-`) && reader.getViewState(key)?.isPrimary);
      const settings = key ? reader.getViewSettings(key) : null;
      if (!key || !settings) return;
      const fontSize = getShelfPreferences().fontSize;
      if (fontSize === undefined || settings.defaultFontSize === fontSize) return;
      observedSize = fontSize;
      const next = { ...settings, defaultFontSize: fontSize };
      reader.setViewSettings(key, next);
      reader.getView(key)?.renderer?.setStyles?.(getStyles(next, undefined, useCustomFontStore.getState().getLoadedFonts()));
      void entry.saveReaderConfig({ updatedAt: Date.now(), viewSettings: { defaultFontSize: fontSize } }, undefined, true);
    };
    entry.onAbort(subscribeShelfPreferences(apply));
    return (reader: ReturnType<typeof useReaderStore.getState>) => {
      if (!entry.active || !isCurrent()) return;
      const key = reader.bookKeys.find(key => key.startsWith(`${hash}-`) && reader.getViewState(key)?.isPrimary);
      if (!key || !reader.getViewState(key)?.inited) return;
      const fontSize = normalizeReadingFontSize(reader.getViewSettings(key)?.defaultFontSize);
      if (fontSize === undefined || fontSize === observedSize) return;
      observedSize = fontSize;
      setShelfPreferences({ fontSize });
    };
  }

  private bindReaderState(entry: PrivateReaderBook, initialFontSize?: number) {
    const { hash } = entry.book;
    const observeShelfFont = this.bindShelfFont(entry, initialFontSize);
    const restoreBookmarks = () => {
      if (!entry.hasBookmarksToRestore) return;
      const view = useReaderStore.getState().getViewsById(hash).find(Boolean);
      const store = useBookDataStore.getState();
      const config = store.getConfig(hash);
      if (!view || !config) return;
      const notes = entry.takeRestoredBookmarks(view);
      if (notes.length) store.setConfig(hash, { booknotes: [...(config.booknotes ?? []), ...notes] });
    };
    entry.onAbort(useReaderStore.subscribe((reader, previous) => {
      restoreBookmarks();
      observeShelfFont(reader);
      if (entry.hasReaderState) return;
      const key = reader.bookKeys.find(key => key.startsWith(`${hash}-`) && reader.getViewState(key)?.isPrimary);
      if (!key || !previous.viewStates[key]?.inited || previous.viewStates[key] === reader.viewStates[key]) return;
      const settings = reader.getViewSettings(key);
      if (settings) entry.saveVisiblePreferenceChange(settings);
    }));
    entry.onBookmarksAvailable(restoreBookmarks);

    const initialTheme = useThemeStore.getState();
    if (entry.readerTheme) restoreTheme(entry.readerTheme);
    const unsubscribe = useThemeStore.subscribe(({ themeColor, themeMode }, previous) => {
      if (themeColor === previous.themeColor && themeMode === previous.themeMode) return;
      markThemeChoice();
      const theme = readerTheme(themeColor, themeMode);
      const store = useBookDataStore.getState();
      const config = store.getConfig(hash);
      if (!config) return;
      const reader = useReaderStore.getState();
      const key = reader.bookKeys.find((key) => key.split('-')[0] === hash && reader.getViewState(key)?.isPrimary);
      const liveSettings = key ? reader.getViewSettings(key) : null;
      if (key && liveSettings) reader.setViewSettings(key, { ...liveSettings, theme });
      else store.setConfig(hash, { viewSettings: { ...config.viewSettings, theme } });
      void entry.saveReaderConfig({ updatedAt: config.updatedAt, viewSettings: { theme } }, undefined, true);
    });
    entry.onAbort(() => {
      unsubscribe();
      if (hasThemeChoice()) return;
      const theme = useThemeStore.getState();
      if (theme.themeColor !== initialTheme.themeColor) theme.setThemeColor(initialTheme.themeColor);
      if (theme.themeMode !== initialTheme.themeMode) theme.setThemeMode(initialTheme.themeMode);
    });
  }
}
