import type { TOCItem } from '@/libs/document';
import type { Book, BookConfig, BookNote } from '@/types/book';
import type { FoliateView } from '@/types/view';
import { playbackArtwork } from './playbackArtwork';
import { ApiError, type PrivateBookshelfApi, type ReadingProgress } from './api';
import { hasThemeChoice } from './themeChoice';
import { bookmarkChapter, bookmarkUpsert, changedReaderPreferences, mergeReaderStatePatches, restoreBookmark } from './readerState';
import type { ReaderBookmark, ReaderPreferences, ReaderStatePatch, ReaderStateSnapshot } from './types';

export const isPrivateReader = process.env['NEXT_PUBLIC_READEST_PROFILE'] === 'private-bookshelf';
const basePath = process.env['NEXT_PUBLIC_EMBEDDED_BASE_PATH'] || '/readest';
export const privateShelfUrl = `${basePath}/`;
export const privateReaderUrl = (id: string) => `${basePath}/reader.html?book=${encodeURIComponent(id)}`;

export const privateReaderBooks = new Map<string, PrivateReaderBook>();

const isChapter = (chapter: unknown): chapter is number =>
  typeof chapter === 'number' && Number.isSafeInteger(chapter) && chapter > 0;
const bookFraction = (value: unknown): number | null =>
  typeof value === 'number' && value >= 0 && value <= 1 ? value : null;
const approximateChapter = (fraction: number, count: number) => Math.min(count, 1 + Math.floor(fraction * count));
const textEncoder = new TextEncoder();
const controlCharacters = /[\u0000-\u001f\u007f]/u;
const isProgressHint = (value: string, maxBytes: number) =>
  value.length <= maxBytes && !controlCharacters.test(value) && textEncoder.encode(value).byteLength <= maxBytes;
const cfiOrNull = (value: string | null | undefined) =>
  value && /^epubcfi\(\/[0-9].*\)$/u.test(value) && isProgressHint(value, 4096) ? value : null;

export function progressChapterTitle(title: string | null | undefined): string | null {
  const trimmed = title?.trim();
  return trimmed && isProgressHint(trimmed, 1024) ? trimmed : null;
}

export function resumeChapter(progress: ReadingProgress | null, count: number, titleMatches: number[]): number {
  const previous = isChapter(progress?.chapter) ? progress.chapter : null;
  if (titleMatches.length) {
    const distanceFrom = previous ?? 1;
    return titleMatches.reduce((best, chapter) =>
      Math.abs(chapter - distanceFrom) < Math.abs(best - distanceFrom) ? chapter : best);
  }
  if (previous !== null && previous <= count) return previous;
  const fraction = bookFraction(progress?.book_fraction);
  if (fraction !== null) return approximateChapter(fraction, count);
  return previous === null ? 1 : Math.min(previous, count);
}

export type ReaderRelocation = { count: number; fraction?: number; title?: string };

type ObservedBookmark = Pick<BookNote, 'cfi' | 'text' | 'createdAt'> & { chapter: number };
const observeBookmark = ({ cfi, text, createdAt }: BookNote, chapter: number): ObservedBookmark =>
  ({ cfi, text, createdAt, chapter });

export function isBookContentVersionConflict(error: unknown): boolean {
  return error instanceof ApiError && error.status === 409 &&
    error.message === 'book content version changed';
}

export function isReaderAccessDenied(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 401 || error.status === 403 ||
    (error.status === 404 && error.message === 'book not found'));
}

function sameLocation(a: ReadingProgress, b: ReadingProgress | null | undefined) {
  return a.chapter === b?.chapter && a.position === b.position && a.cfi === b.cfi && a.listening_version === b.listening_version &&
    (a.chapter_title ?? null) === (b.chapter_title ?? null) && (a.book_fraction ?? null) === (b.book_fraction ?? null);
}

export class PrivateReaderBook {
  private latestPosition?: ReadingProgress;
  private pending?: ReadingProgress;
  private timer?: ReturnType<typeof setTimeout>;
  private writing?: Promise<void>;
  private suspended = false;
  private writeGeneration = 0;
  private speechPlaying = false;
  private playbackNavigation = 0;
  private readerStateLoaded = false;
  private savedVoiceId: string | null = null;
  private requestedChapter?: number;
  get explicitChapter() { return this.requestedChapter; }
  private sessionVoice?: string;

  // Explicit chapter links take precedence over a saved CFI only on the first open.
  requestChapter(raw: string | null, voiceId?: string) {
    if (!this.contentFeaturesAvailable || !raw || !/^[1-9]\d{0,6}$/.test(raw)) return;
    this.requestedChapter = Number(raw);
    this.sessionVoice = voiceId;
  }
  requestListeningChapter(raw: string | null, voiceId: string) {
    this.requestChapter(raw, voiceId);
  }
  private restoredTheme?: string;
  private observedPreferences: ReaderPreferences = {};
  private configLoaded = false;
  private preferencesReady = false;
  private bookmarksToRestore: ReaderBookmark[] = [];
  private readonly bookmarkListeners = new Set<() => void>();
  private observedBookmarks = new Map<string, ObservedBookmark>();
  private preferenceWrites = Promise.resolve();
  private bookmarkWrites = Promise.resolve();
  private failedPreferences?: ReaderStatePatch;
  private failedBookmarks?: ReaderStatePatch;
  private bookmarksUnsaved = false;
  private contentVersionChanged = false;

  constructor(
    readonly book: Book,
    readonly bookId: string,
    readonly file: File,
    readonly contentVersion: string | null,
    private readonly api: PrivateBookshelfApi,
    private progress: ReadingProgress | null,
    private readonly signal: AbortSignal,
    private readonly report: (message: string, locked?: boolean) => void,
    private readonly onContentVersionConflict: () => void,
    private readonly hasCover: boolean,
    private contentMatched = Boolean(contentVersion),
  ) {
    this.onAbort(() => { if (!this.drainOnLeave) this.discardPendingProgress(); });
  }

  // Each authorized reader shares one in-memory cover with its playback UI.
  private coverRequest?: Promise<Blob | null>;
  readonly loadCover = async (bookId: string, signal: AbortSignal) => {
    if (!this.hasCover || bookId !== this.bookId || signal.aborted || this.signal.aborted || this.suspended) return null;
    this.coverRequest ??= this.api.bookCover(bookId, this.signal).catch(() => {
      this.coverRequest = undefined;
      return null;
    });
    const cover = await this.coverRequest;
    return signal.aborted || this.signal.aborted || this.suspended ? null : cover;
  };

  readonly loadArtwork = async () => {
    this.signal.throwIfAborted();
    const cover = await this.loadCover(this.bookId, this.signal);
    this.signal.throwIfAborted();
    return playbackArtwork(this.book.title, this.book.author, cover);
  };

  get location() { return cfiOrNull(this.progress?.cfi); }
  get readingPosition() { return this.latestPosition ?? this.progress; }
  get voiceId() { return this.sessionVoice ?? this.savedVoiceId; }
  get readerTheme() { return this.restoredTheme; }
  get hasReaderState() { return this.readerStateLoaded; }
  get hasBookmarksToRestore() { return this.bookmarksToRestore.length > 0; }
  get hasUnsavedBookmarks() { return this.bookmarksUnsaved; }
  get active() { return !this.signal.aborted && !this.suspended; }
  get contentFeaturesAvailable() { return this.contentMatched && !this.contentVersionChanged; }

  restoreReaderState(state: ReaderStateSnapshot | null): void {
    if (!state || this.readerStateLoaded || this.signal.aborted) return;
    this.readerStateLoaded = true;
    this.savedVoiceId = state.voice_id;
    this.observedPreferences = changedReaderPreferences(state.preferences);
    if (hasThemeChoice()) delete this.observedPreferences.theme;
    this.restoredTheme = this.observedPreferences.theme;
    if (this.contentFeaturesAvailable) this.bookmarksToRestore = state.bookmarks;
  }

  matchContent(state: ReaderStateSnapshot | null): void {
    if (this.signal.aborted || this.contentVersionChanged || this.contentMatched) return;
    this.contentMatched = Boolean(this.contentVersion);
    if (!this.contentMatched || !state) return;
    if (!this.configLoaded) this.restoreReaderState(state);
    this.bookmarksToRestore = state.bookmarks;
    for (const listener of this.bookmarkListeners) listener();
  }

  onBookmarksAvailable(listener: () => void): void {
    this.bookmarkListeners.add(listener);
    this.onAbort(() => this.bookmarkListeners.delete(listener));
  }

  loadReaderConfig(config: BookConfig): BookConfig {
    this.configLoaded = true;
    const viewSettings = { ...config.viewSettings, ...this.observedPreferences };
    this.observedPreferences = changedReaderPreferences(viewSettings);
    return { ...config, viewSettings };
  }

  takeRestoredBookmarks(view: FoliateView): BookNote[] {
    if (!this.active || !this.contentFeaturesAvailable) return [];
    const bookmarks = this.bookmarksToRestore;
    this.bookmarksToRestore = [];
    const notes: BookNote[] = [];
    for (const bookmark of bookmarks) {
      const note = restoreBookmark(view, bookmark);
      if (!note) continue;
      this.observedBookmarks.set(note.id, observeBookmark(note, bookmark.chapter));
      notes.push(note);
    }
    const unavailable = bookmarks.length - notes.length;
    if (unavailable) this.report(`有 ${unavailable} 条旧书签无法定位。`);
    return notes;
  }

  saveReaderConfig(config: BookConfig, view?: FoliateView, explicitPreference = false): Promise<void> {
    if (!this.active) return Promise.resolve();
    let preferencesSaved = this.preferenceWrites;
    if (config.viewSettings && (this.readerStateLoaded || explicitPreference)) {
      const changed = changedReaderPreferences(config.viewSettings, this.observedPreferences);
      Object.assign(this.observedPreferences, changed);
      if (Object.keys(changed).length) preferencesSaved = this.queueReaderState({ preferences: changed }, false);
    }

    const bookmarks: NonNullable<ReaderStatePatch['bookmarks']> = { upsert: [], remove: [] };
    // A missing note can still be loading or have been created on another device.
    for (const note of config.booknotes ?? []) {
      if (note.type !== 'bookmark') continue;
      const previous = this.observedBookmarks.get(note.id);
      if (note.deletedAt) {
        if (this.observedBookmarks.delete(note.id)) bookmarks.remove.push(note.id);
        continue;
      }
      if (previous && note.cfi === previous.cfi && note.text === previous.text &&
          note.createdAt === previous.createdAt) continue;
      const chapter = previous && note.cfi === previous.cfi ? previous.chapter
        : view && bookmarkChapter(view, note.cfi);
      if (chapter === undefined) continue;
      this.observedBookmarks.set(note.id, observeBookmark(note, chapter));
      bookmarks.upsert.push(bookmarkUpsert(note, chapter));
    }
    if (!bookmarks.upsert.length && !bookmarks.remove.length) return preferencesSaved;
    const bookmarksSaved = this.queueReaderState({ bookmarks }, true);
    return Promise.all([preferencesSaved, bookmarksSaved]).then(() => undefined);
  }

  baselinePreferences(preferences: ReaderPreferences): void {
    this.observedPreferences = changedReaderPreferences(preferences);
    this.preferencesReady = true;
  }

  saveVisiblePreferenceChange(preferences: ReaderPreferences): void {
    if (!this.active || this.readerStateLoaded || !this.preferencesReady) return;
    const changed = changedReaderPreferences(preferences, this.observedPreferences);
    const [key, ...others] = Object.keys(changed) as (keyof ReaderPreferences)[];
    if (key && !others.length && this.observedPreferences[key] !== undefined) {
      void this.queueReaderState({ preferences: changed }, false);
    }
    Object.assign(this.observedPreferences, changed);
  }

  saveVoice(voiceId: string | null): Promise<void> {
    this.sessionVoice = undefined;
    if (!this.active || voiceId === this.savedVoiceId) return this.preferenceWrites;
    this.savedVoiceId = voiceId;
    return this.queueReaderState({ voice_id: voiceId }, false);
  }

  onAbort(callback: () => void): void {
    if (this.signal.aborted) callback();
    else this.signal.addEventListener('abort', callback, { once: true });
  }

  private queueReaderState(delta: ReaderStatePatch, bookmarks: boolean): Promise<void> {
    const generation = this.writeGeneration;
    const write = async () => {
      if (!this.active || generation !== this.writeGeneration) return;
      const failed = bookmarks ? this.failedBookmarks : this.failedPreferences;
      const patch = failed ? mergeReaderStatePatches(failed, delta) : delta;
      if (bookmarks && !this.contentFeaturesAvailable) {
        this.bookmarksUnsaved = true;
        this.report('书签暂未保存。请重新打开书籍后定位并添加书签。');
        return;
      }
      if (bookmarks) this.failedBookmarks = undefined;
      else this.failedPreferences = undefined;
      try {
        await this.api.saveReaderState(this.bookId, bookmarks ? this.contentVersion : null, patch, this.signal);
        if (bookmarks && failed && this.contentFeaturesAvailable) this.bookmarksUnsaved = false;
      } catch (error) {
        if (!this.active || generation !== this.writeGeneration) return;
        if (isReaderAccessDenied(error)) {
          this.report('登录已失效或书籍已不可读。', true);
          return;
        }
        if (bookmarks) {
          this.bookmarksUnsaved = true;
          if (isBookContentVersionConflict(error)) this.markContentChanged();
          else if (this.contentFeaturesAvailable && (!(error instanceof ApiError) || error.status >= 500)) this.failedBookmarks = patch;
          this.report('书签暂未保存。请重新定位后重试。');
        } else {
          if (!(error instanceof ApiError) || error.status >= 500) this.failedPreferences = patch;
          this.report('阅读偏好或音色暂未保存。');
        }
      }
    };
    if (bookmarks) return this.bookmarkWrites = this.bookmarkWrites.then(write);
    return this.preferenceWrites = this.preferenceWrites.then(write);
  }

  chapterStart(view: FoliateView): number {
    if (this.requestedChapter !== undefined) {
      const index = this.requestedChapter - 1;
      this.requestedChapter = undefined;
      if (view.book.sections[index]) return index;
    }
    const matches: number[] = [];
    const title = this.progress?.chapter_title?.trim();
    const count = view.book.sections.length;
    const findTitle = (items: TOCItem[]) => {
      for (const item of items) {
        if (item.label?.trim() === title && item.href) {
          const target = view.resolveNavigation(item.href);
          if (target && target.index >= 0 && target.index < count) matches.push(target.index + 1);
        }
        if (item.subitems) findTitle(item.subitems);
      }
    };
    if (title && view.book.toc) findTitle(view.book.toc);
    if (!matches.length && !isChapter(this.progress?.chapter) && bookFraction(this.progress?.book_fraction) === null) {
      return this.firstChapter(view);
    }
    return resumeChapter(this.progress, count, matches) - 1;
  }

  firstChapter(view: FoliateView): number {
    const index = view.book.sections.findIndex(section => section.linear !== 'no');
    return index < 0 && view.book.sections.length ? 0 : index;
  }

  playbackChanged(playing: boolean) {
    this.speechPlaying = playing && this.active && this.contentFeaturesAvailable;
    if (!playing) void this.flush();
  }

  async restoreLocation(view: FoliateView, cfi: string | null | undefined): Promise<boolean> {
    if (this.requestedChapter !== undefined) {
      if (view.book.sections[this.requestedChapter - 1]) return false;
      this.requestedChapter = undefined;
      this.sessionVoice = undefined;
    }
    const anchor = cfiOrNull(cfi);
    if (!anchor || !this.active) return false;
    try {
      const target = view.resolveNavigation(anchor);
      if (!target || !view.book.sections[target.index]) return false;
      await view.init({ lastLocation: anchor });
      const doc = view.renderer.getContents().find(content => content.index === target.index)?.doc;
      return Boolean(doc && (!target.anchor || target.anchor(doc)));
    } catch {
      return false;
    }
  }

  async followPlayback(navigate: () => unknown, _virtual = false): Promise<void> {
    this.playbackNavigation++;
    try {
      await navigate();
    } finally {
      this.playbackNavigation--;
    }
  }

  relocateView(view: FoliateView, index: number, reason: string, cfi = view.lastLocation?.cfi): void {
    const count = view.book.sections.length;
    const last = view.lastLocation as (typeof view.lastLocation & {
      section?: { current: number }; fraction?: number; tocItem?: TOCItem;
    });
    const visible = last?.section?.current === index ? last : undefined;
    const item = visible?.tocItem;
    const title = item?.href && view.resolveNavigation(item.href)?.index === index ? item.label : undefined;
    const anchor = cfi && bookmarkChapter(view, cfi) === index + 1 ? cfi : null;
    this.relocate(anchor, index, reason, { count, fraction: visible?.fraction, title });
  }

  relocate(cfi: string | null | undefined, index: number, reason: string, details?: ReaderRelocation) {
    if (!this.active || !['page', 'scroll', 'snap', 'navigation', 'speech'].includes(reason)) return;
    if (reason === 'speech' ? !this.contentFeaturesAvailable : this.playbackNavigation || this.speechPlaying) return;
    const fraction = bookFraction(details?.fraction);
    const count = details?.count ?? 0;
    const hasIndex = isChapter(index + 1) && (!count || index < count);
    if (!hasIndex && (fraction === null || !isChapter(count))) return;
    const title = hasIndex ? progressChapterTitle(details?.title) : null;
    const location: ReadingProgress = {
      chapter: hasIndex ? index + 1 : approximateChapter(fraction!, count),
      position: 0,
      cfi: hasIndex && this.contentFeaturesAvailable ? cfiOrNull(cfi) : null,
      ...(reason === 'speech' && hasIndex && this.contentVersion && { listening_version: this.contentVersion }),
      ...(title ? { chapter_title: title } : {}),
      ...(fraction !== null ? { book_fraction: fraction } : {}),
    };
    this.latestPosition = location;
    if (!this.pending && !this.writing && sameLocation(location, this.progress)) return;
    this.pending = location;
    if (!this.timer) this.timer = setTimeout(() => void this.flush(), 400);
  }

  private discardPendingProgress() {
    this.pending = undefined;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  markContentChanged() {
    if (this.contentVersionChanged) return;
    this.contentVersionChanged = true;
    this.speechPlaying = false;
    this.bookmarksToRestore = [];
    this.failedBookmarks = undefined;
    if (this.pending) this.pending = { ...this.pending, cfi: null };
    if (this.latestPosition) this.latestPosition = { ...this.latestPosition, cfi: null };
    this.onContentVersionConflict();
  }

  private drainOnLeave = false;
  saveBeforeSwitch(): void {
    // Preserve the latest move behind an in-flight PUT. A late first response must
    // not arrive after a second, newer write and undo it.
    if (this.writing && this.pending) this.drainOnLeave = true;
    void this.flush();
  }

  suspend(): void {
    this.saveBeforeSwitch();
    this.suspended = true;
    this.speechPlaying = false;
    this.writeGeneration++;
    if (!this.drainOnLeave) this.discardPendingProgress();
  }

  resume(): void {
    this.suspended = false;
    for (const listener of this.bookmarkListeners) listener();
  }

  async flush(): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.writing) return this.writing;
    if (!this.active || !this.pending) return;
    this.writing = this.writePending();
    try {
      await this.writing;
    } finally {
      this.writing = undefined;
      this.drainOnLeave = false;
    }
  }

  private async writePending() {
    while (this.pending && (this.active || this.drainOnLeave)) {
      const location = this.pending;
      this.pending = undefined;
      if (sameLocation(location, this.progress)) continue;
      try {
        const signal = this.active ? this.signal : AbortSignal.timeout(10_000);
        await this.api.saveReadingProgress(this.bookId, location, signal);
        // Even while leaving, compare a queued return to A with the acknowledged B.
        this.progress = location;
      } catch (error) {
        if (isBookContentVersionConflict(error)) {
          this.discardPendingProgress();
          if (this.active) this.markContentChanged();
          return;
        }
        if (isReaderAccessDenied(error)) {
          this.discardPendingProgress();
          if (this.active) this.report('登录已失效或书籍已不可读。', true);
          return;
        }
        // Only drain a newer relocation. Never retry the failed write itself.
        if (this.pending && !sameLocation(this.pending, location)) continue;
        this.discardPendingProgress();
        if (this.active) this.report('阅读进度暂未保存。继续阅读后将重新同步。');
        return;
      }
    }
  }
}
