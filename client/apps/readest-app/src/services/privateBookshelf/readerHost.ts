import type { Book, BookConfig, BookNote } from '@/types/book';
import type { FoliateView } from '@/types/view';
import { eventDispatcher } from '@/utils/event';
import { playbackArtwork } from './playbackArtwork';
import { ApiError, type PrivateBookshelfApi, type ReadingProgress } from './api';
import { bookmarkChapter, bookmarkUpsert, changedReaderPreferences, mergeReaderStatePatches, restoreBookmark } from './readerState';
import type { ReaderBookmark, ReaderPreferences, ReaderStatePatch, ReaderStateSnapshot } from './types';

export const isPrivateReader = process.env['NEXT_PUBLIC_READEST_PROFILE'] === 'private-bookshelf';
const basePath = process.env['NEXT_PUBLIC_EMBEDDED_BASE_PATH'] || '/readest';
export const privateShelfUrl = `${basePath}/`;
export const privateReaderUrl = (id: string) => `${basePath}/reader.html?book=${encodeURIComponent(id)}`;

export const privateReaderBooks = new Map<string, PrivateReaderBook>();

type Location = { chapter: number; position: number; cfi: string };
type ObservedBookmark = Pick<BookNote, 'cfi' | 'text' | 'createdAt'> & { chapter: number };
const observeBookmark = ({ cfi, text, createdAt }: BookNote, chapter: number): ObservedBookmark =>
  ({ cfi, text, createdAt, chapter });

export function isBookContentVersionConflict(error: unknown): boolean {
  return error instanceof ApiError && error.status === 409 &&
    error.message === 'book content version changed';
}

export class PrivateReaderBook {
  private pending?: Location;
  private timer?: ReturnType<typeof setTimeout>;
  private writing?: Promise<void>;
  private needsRevision = false;
  private speechPlaying = false;
  private progressConflict = false;
  private speechWritesFrozen = false;
  private playbackNavigation = 0;
  private virtualNavigation = 0;
  private readerStateLoaded = false;
  private savedVoiceId: string | null = null;
  private restoredTheme?: string;
  private observedPreferences: ReaderPreferences = {};
  private bookmarksToRestore: ReaderBookmark[] = [];
  private observedBookmarks = new Map<string, ObservedBookmark>();
  private readerStateWrites = Promise.resolve();
  private failedReaderStatePatch?: ReaderStatePatch;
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
  ) {}

  // Reuse the cover only for the lifetime of this authorized reader. The
  // Media Session, player and sheet each manage their own image URLs.
  private coverRequest?: Promise<Blob | null>;
  readonly loadCover = async (bookId: string, signal: AbortSignal) => {
    if (!this.hasCover || bookId !== this.bookId || signal.aborted || this.signal.aborted) return null;
    this.coverRequest ??= this.api.bookCover(bookId, this.signal).catch(() => {
      this.coverRequest = undefined;
      return null;
    });
    const cover = await this.coverRequest;
    return signal.aborted || this.signal.aborted ? null : cover;
  };

  readonly loadArtwork = async () => {
    this.signal.throwIfAborted();
    const cover = await this.loadCover(this.bookId, this.signal);
    this.signal.throwIfAborted();
    return playbackArtwork(this.book.title, this.book.author, cover);
  };

  get location() { return this.progress?.cfi; }
  get voiceId() { return this.savedVoiceId; }
  get readerTheme() { return this.restoredTheme; }
  get hasReaderState() { return this.readerStateLoaded; }
  get hasBookmarksToRestore() { return this.bookmarksToRestore.length > 0; }

  restoreReaderState(state: ReaderStateSnapshot | null): void {
    if (!state || this.readerStateLoaded || this.signal.aborted) return;
    this.readerStateLoaded = true;
    this.savedVoiceId = state.voice_id;
    this.restoredTheme = state.preferences.theme;
    this.observedPreferences = changedReaderPreferences(state.preferences);
    this.bookmarksToRestore = state.bookmarks;
  }

  loadReaderConfig(config: BookConfig): BookConfig {
    if (!this.readerStateLoaded) return config;
    const viewSettings = { ...config.viewSettings, ...this.observedPreferences };
    // Inherited defaults become the local baseline, so opening or flipping a
    // page never uploads defaults over a preference another device saved.
    this.observedPreferences = changedReaderPreferences(viewSettings);
    return { ...config, viewSettings };
  }

  takeRestoredBookmarks(view: FoliateView): BookNote[] {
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

  saveReaderConfig(config: BookConfig, view?: FoliateView): Promise<void> {
    if (!this.readerStateLoaded || this.signal.aborted) return Promise.resolve();
    const delta: ReaderStatePatch = {};
    if (config.viewSettings) {
      const preferences = changedReaderPreferences(config.viewSettings, this.observedPreferences);
      if (Object.keys(preferences).length) {
        Object.assign(this.observedPreferences, preferences);
        delta.preferences = preferences;
      }
    }
    const bookmarks: NonNullable<ReaderStatePatch['bookmarks']> = { upsert: [], remove: [] };
    // Readest represents deletions as tombstones. A missing note may still be
    // waiting for the Foliate view or have been created on a different device.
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
    if (bookmarks.upsert.length || bookmarks.remove.length) delta.bookmarks = bookmarks;
    return Object.keys(delta).length ? this.queueReaderState(delta) : this.readerStateWrites;
  }

  saveVoice(voiceId: string | null): Promise<void> {
    if (!this.readerStateLoaded || this.signal.aborted || voiceId === this.savedVoiceId) {
      return this.readerStateWrites;
    }
    this.savedVoiceId = voiceId;
    return this.queueReaderState({ voice_id: voiceId });
  }

  onAbort(callback: () => void): void {
    if (this.signal.aborted) callback();
    else this.signal.addEventListener('abort', callback, { once: true });
  }

  private queueReaderState(delta: ReaderStatePatch): Promise<void> {
    this.readerStateWrites = this.readerStateWrites.then(async () => {
      if (!this.contentVersion || this.signal.aborted || this.contentVersionChanged) return;
      const patch = this.failedReaderStatePatch
        ? mergeReaderStatePatches(this.failedReaderStatePatch, delta) : delta;
      this.failedReaderStatePatch = undefined;
      try {
        // A response can include concurrent changes we have never shown in this
        // session. Keep generating deltas against the observed local values.
        await this.api.saveReaderState(this.bookId, this.contentVersion, patch, this.signal);
      } catch (error) {
        if (this.signal.aborted) return;
        if (isBookContentVersionConflict(error)) {
          this.handleContentVersionConflict();
          return;
        }
        const status = error instanceof ApiError ? error.status : 0;
        if ([401, 403, 404].includes(status)) {
          this.report('登录已失效或书籍已不可读。', true);
          return;
        }
        if (!status || status >= 500) this.failedReaderStatePatch = patch;
        this.report('阅读偏好、音色或书签暂未保存。');
      }
    });
    return this.readerStateWrites;
  }

  chapterStart(view: FoliateView) {
    const index = (this.progress?.chapter ?? 1) - 1;
    return index >= 0 && index < view.book.sections.length ? index : 0;
  }

  playbackChanged(playing: boolean) {
    if (playing && !this.speechPlaying && !this.progressConflict) this.speechWritesFrozen = false;
    this.speechPlaying = playing;
    if (!playing) void this.flush();
  }

  async followPlayback(navigate: () => unknown, virtual = false): Promise<void> {
    this.playbackNavigation++;
    if (virtual) this.virtualNavigation++;
    try {
      await navigate();
    } finally {
      this.playbackNavigation--;
      if (virtual) this.virtualNavigation--;
    }
  }

  relocate(cfi: string | undefined, index: number, reason: string) {
    if (this.signal.aborted || this.contentVersionChanged) return;
    if (!cfi?.startsWith('epubcfi(') || !Number.isInteger(index) || index < 0) return;
    if (!['page', 'scroll', 'snap', 'navigation', 'speech'].includes(reason)) return;
    if (reason === 'speech') {
      if (this.speechWritesFrozen) return;
    } else {
      if (this.virtualNavigation || (this.speechWritesFrozen && this.playbackNavigation)) return;
      if (this.progressConflict) {
        this.progressConflict = false;
      } else if (this.speechPlaying) {
        return;
      }
    }
    if (cfi === this.progress?.cfi && !this.pending && !this.writing && !this.needsRevision) return;
    this.pending = { chapter: index + 1, position: 0, cfi };
    if (!this.timer) this.timer = setTimeout(() => void this.flush(), 400);
  }

  private discardPendingProgress() {
    this.pending = undefined;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private handleContentVersionConflict() {
    if (this.contentVersionChanged) return;
    this.contentVersionChanged = true;
    this.discardPendingProgress();
    this.onContentVersionConflict();
  }

  // A completed flush can also mean the server rejected the write. An
  // explicit change of narrator must not discard that distinction.
  async saveBeforeSwitch(): Promise<boolean> {
    // A stalled read, refresh lock or write must not hold the old document
    // indefinitely. A timeout never grants permission to start another book.
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const complete = await Promise.race([
        this.flush().then(() => true),
        new Promise<boolean>(resolve => { timeout = setTimeout(() => resolve(false), 10_000); }),
      ]);
      if (!complete) return false;
    } finally {
      clearTimeout(timeout);
    }
    return !this.signal.aborted && !this.needsRevision && !this.contentVersionChanged && !this.progressConflict;
  }

  async flush(): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.writing) return this.writing;
    this.writing = this.writePending();
    try {
      await this.writing;
    } finally {
      this.writing = undefined;
    }
  }

  private async writePending() {
    while (this.pending && !this.signal.aborted && !this.contentVersionChanged && !this.progressConflict) {
      const location = this.pending;
      this.pending = undefined;
      try {
        if (this.needsRevision) {
          this.progress = await this.api.getProgress(this.bookId, this.signal, this.contentVersion);
          this.needsRevision = false;
        }
        if (this.signal.aborted || this.contentVersionChanged || location.cfi === this.progress?.cfi) continue;
        const result = await this.api.saveReadingProgress(this.bookId, {
          ...location, revision: this.progress?.revision ?? 0,
          ...(this.contentVersion === null ? {} : { content_version: this.contentVersion }),
        }, this.signal);
        this.progress = { ...location, revision: result.revision };
      } catch (error) {
        const latest = this.pending ?? location;
        this.discardPendingProgress();
        if (this.signal.aborted) return;
        if (isBookContentVersionConflict(error)) {
          this.handleContentVersionConflict();
          return;
        }
        this.needsRevision = true;
        const status = error instanceof ApiError ? error.status : 0;
        // The progress endpoint exposes only content-version and revision conflicts.
        // The API adapter preserves the former and normalizes the latter to status 409.
        if (status === 409) {
          this.progressConflict = true;
          this.speechWritesFrozen = true;
          void eventDispatcher.dispatch('private-reading-progress-conflict', { bookHash: this.book.hash });
          this.report('另一设备已更新进度。继续翻页或跳章后，将保存新的位置。');
        } else if ([401, 403, 404].includes(status)) {
          this.report('登录已失效或书籍已不可读。', true);
        } else {
          // Retain the last position for an explicit retry without arming a retry loop.
          this.pending = latest;
          this.report('阅读进度暂未保存。继续阅读后将重新同步。');
        }
        return;
      }
    }
  }
}
