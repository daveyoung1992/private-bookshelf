import type { DatabaseSync } from 'node:sqlite';
import { getBookContentIdentity, withImmediateTransaction } from './db.ts';
import type { Book } from './types.ts';

const MAX_BOOKMARKS = 200;
const MAX_BOOKMARK_BYTES = 512 * 1024;
const MAX_ID_LENGTH = 128;
const MAX_CFI_BYTES = 4096;
const MAX_TEXT_BYTES = 1024;
const MAX_TIMESTAMP = 8.64e15;

const preferenceRanges = {
  defaultFontSize: [1, 120],
  lineHeight: [0.8, 3],
  paragraphMargin: [0, 4],
  textIndent: [-2, 4],
  marginTopPx: [-144, 144],
  marginBottomPx: [-144, 144],
  marginLeftPx: [0, 144],
  marginRightPx: [0, 144],
  compactMarginTopPx: [-144, 144],
  compactMarginBottomPx: [-144, 144],
  compactMarginLeftPx: [0, 144],
  compactMarginRightPx: [0, 144],
  ttsRate: [0.5, 3],
  ttsSentenceGap: [0, 5],
  ttsParagraphGap: [0, 5],
} as const;

type NumericPreference = keyof typeof preferenceRanges;
export type ReaderPreferences = Partial<Record<NumericPreference, number> & {
  scrolled: boolean;
  overrideFont: boolean;
  overrideLayout: boolean;
  theme: string;
}>;

export type ReaderBookmark = {
  id: string;
  cfi: string | null;
  chapter: number;
  title: string;
  text: string;
  created_at: number;
  status: 'exact' | 'chapter' | 'stale';
};

export type ReaderStateSnapshot = {
  preferences: ReaderPreferences;
  voice_id: string | null;
  bookmarks: ReaderBookmark[];
};

type StoredBookmark = Omit<ReaderBookmark, 'status'> & {
  chapter_hash: string;
  content_version: number;
  content_hash: string;
};
type StoredState = Omit<ReaderStateSnapshot, 'bookmarks'> & { bookmarks: StoredBookmark[] };
type BookmarkUpsert = Pick<ReaderBookmark, 'id' | 'cfi' | 'chapter'> &
  Partial<Pick<ReaderBookmark, 'text' | 'created_at'>>;
type ChapterIdentity = { ordinal: number; title: string; content_hash: string };

const errorStatuses = { invalid_reader_state: 400, book_not_found: 404, content_changed: 409 } as const;
type ReaderStateErrorCode = keyof typeof errorStatuses;

export class ReaderStateError extends Error {
  readonly status: 400 | 404 | 409;
  readonly code: ReaderStateErrorCode;

  constructor(code: ReaderStateErrorCode, message: string) {
    super(message);
    this.code = code;
    this.status = errorStatuses[code];
  }
}

function invalid(message: string): never {
  throw new ReaderStateError('invalid_reader_state', message);
}

function record(value: unknown, fields?: readonly string[]): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value) ||
      (fields && Object.keys(value).some((key) => !fields.includes(key)))) {
    invalid('invalid reader state fields');
  }
  return value as Record<string, unknown>;
}

function readPreferences(value: unknown): ReaderPreferences {
  const result: ReaderPreferences = {};
  for (const [key, entry] of Object.entries(record(value))) {
    if (Object.hasOwn(preferenceRanges, key)) {
      const field = key as NumericPreference;
      const [min, max] = preferenceRanges[field];
      if (typeof entry !== 'number' || !Number.isFinite(entry) || entry < min || entry > max) {
        invalid('reader preference out of range');
      }
      result[field] = entry;
    } else if (key === 'scrolled' || key === 'overrideFont' || key === 'overrideLayout') {
      if (typeof entry !== 'boolean') invalid('invalid reader preference');
      result[key] = entry;
    } else if (key === 'theme') {
      if (typeof entry !== 'string' || !entry || entry.length > 64 || /[^a-zA-Z0-9_-]/u.test(entry)) {
        invalid('invalid reader theme');
      }
      result.theme = entry;
    } else {
      invalid('unknown reader preference');
    }
  }
  return result;
}

function readBookmarkId(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > MAX_ID_LENGTH || /[^a-zA-Z0-9_.:-]/u.test(value)) {
    invalid('invalid bookmark id');
  }
  return value;
}

function readUpsert(value: unknown): BookmarkUpsert {
  const { id, cfi, chapter, text, created_at } = record(value, ['id', 'cfi', 'chapter', 'text', 'created_at']);
  if (cfi !== null && (typeof cfi !== 'string' || Buffer.byteLength(cfi) > MAX_CFI_BYTES ||
      !cfi.isWellFormed() || !/^epubcfi\(\/[0-9]/u.test(cfi) || !cfi.endsWith(')') || /[\x00-\x1f\x7f]/u.test(cfi))) {
    invalid('invalid bookmark CFI');
  }
  if (typeof chapter !== 'number' || !Number.isSafeInteger(chapter) || chapter < 1) {
    invalid('invalid bookmark chapter');
  }
  if (text !== undefined && (typeof text !== 'string' || !text.isWellFormed() ||
      Buffer.byteLength(text) > MAX_TEXT_BYTES || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(text))) {
    invalid('invalid bookmark text');
  }
  if (created_at !== undefined && (typeof created_at !== 'number' || !Number.isSafeInteger(created_at) ||
      created_at < 0 || created_at > MAX_TIMESTAMP)) {
    invalid('invalid bookmark timestamp');
  }
  return { id: readBookmarkId(id), cfi, chapter, text, created_at };
}

function readBookmarkPatch(value: unknown) {
  const { upsert, remove } = record(value, ['upsert', 'remove']);
  if (!Array.isArray(upsert) || upsert.length > MAX_BOOKMARKS ||
      !Array.isArray(remove) || remove.length > MAX_BOOKMARKS) {
    invalid('invalid bookmark patch');
  }
  const patch = { upsert: Array.from(upsert, readUpsert), remove: Array.from(remove, readBookmarkId) };
  const ids = [...patch.remove, ...patch.upsert.map(({ id }) => id)];
  if (new Set(ids).size !== ids.length) invalid('duplicate bookmark patch id');
  return patch;
}

function readPatch(body: Record<string, unknown>) {
  const { preferences, voice_id, bookmarks } = record(body, ['preferences', 'voice_id', 'bookmarks']);
  if (voice_id !== undefined && voice_id !== null && (typeof voice_id !== 'string' || !voice_id ||
      voice_id.length > MAX_ID_LENGTH || !voice_id.isWellFormed() || /[\s\x00-\x1f\x7f]/u.test(voice_id))) {
    invalid('invalid reader voice id');
  }
  return {
    preferences: preferences === undefined ? undefined : readPreferences(preferences),
    voice_id,
    bookmarks: bookmarks === undefined ? undefined : readBookmarkPatch(bookmarks),
  };
}

/** Call with the authenticated user and authorized book. HTTP validates the public voice ID and version token. */
export class ReaderState {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
    db.exec(`CREATE TABLE IF NOT EXISTS reader_state (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      preferences_json TEXT NOT NULL CHECK (json_valid(preferences_json) AND json_type(preferences_json) = 'object'),
      voice_id TEXT,
      bookmarks_json TEXT NOT NULL CHECK (length(CAST(bookmarks_json AS BLOB)) <= ${MAX_BOOKMARK_BYTES}
        AND json_valid(bookmarks_json) AND json_type(bookmarks_json) = 'array'
        AND json_array_length(bookmarks_json) <= ${MAX_BOOKMARKS}),
      PRIMARY KEY (user_id, book_id)
    );
    CREATE INDEX IF NOT EXISTS reader_state_book_idx ON reader_state(book_id);`);
  }

  get(userId: string, book: Book): ReaderStateSnapshot {
    // Keep the version check, saved state, and chapter lookup on one read snapshot.
    this.#db.exec('BEGIN');
    try {
      this.#checkBook(book);
      const snapshot = this.#snapshot(book, this.#read(userId, book.id));
      this.#db.exec('COMMIT');
      return snapshot;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  update(userId: string, book: Book, body: Record<string, unknown>): ReaderStateSnapshot {
    const patch = readPatch(body);
    return withImmediateTransaction(this.#db, () => {
      this.#checkBook(book);
      const state = this.#read(userId, book.id);
      Object.assign(state.preferences, patch.preferences);
      if (patch.voice_id !== undefined) state.voice_id = patch.voice_id;
      if (patch.bookmarks) this.#applyBookmarks(book, state, patch.bookmarks);
      const bookmarksJson = JSON.stringify(state.bookmarks);
      if (Buffer.byteLength(bookmarksJson) > MAX_BOOKMARK_BYTES) invalid('saved bookmarks exceed storage limit');
      this.#db.prepare(`INSERT INTO reader_state (user_id, book_id, preferences_json, voice_id, bookmarks_json)
        VALUES (?, ?, ?, ?, ?) ON CONFLICT (user_id, book_id) DO UPDATE SET
          preferences_json = excluded.preferences_json, voice_id = excluded.voice_id, bookmarks_json = excluded.bookmarks_json`)
        .run(userId, book.id, JSON.stringify(state.preferences), state.voice_id, bookmarksJson);
      return this.#snapshot(book, state);
    });
  }

  #checkBook(book: Book): void {
    const current = getBookContentIdentity(this.#db, book.id);
    if (!current) throw new ReaderStateError('book_not_found', 'book not found');
    if (current.content_version !== (book.contentVersion ?? 1) || current.content_hash !== book.contentHash) {
      throw new ReaderStateError('content_changed', 'book content version changed');
    }
  }

  #read(userId: string, bookId: string): StoredState {
    const row = this.#db.prepare(`SELECT preferences_json, voice_id, bookmarks_json FROM reader_state
      WHERE user_id = ? AND book_id = ?`).get(userId, bookId) as {
        preferences_json: string; voice_id: string | null; bookmarks_json: string;
      } | undefined;
    return row ? {
      preferences: JSON.parse(row.preferences_json),
      voice_id: row.voice_id,
      bookmarks: JSON.parse(row.bookmarks_json),
    } : { preferences: {}, voice_id: null, bookmarks: [] };
  }

  #applyBookmarks(book: Book, state: StoredState, patch: ReturnType<typeof readBookmarkPatch>): void {
    const bookmarks = new Map(state.bookmarks.map((entry) => [entry.id, entry]));
    for (const id of patch.remove) bookmarks.delete(id);
    const findChapter = this.#db.prepare('SELECT title, content_hash FROM chapters WHERE book_id = ? AND ordinal = ?');
    const now = Date.now();
    for (const entry of patch.upsert) {
      const chapter = findChapter.get(book.id, entry.chapter) as Omit<ChapterIdentity, 'ordinal'> | undefined;
      if (!chapter) invalid('bookmark chapter not found');
      const prior = bookmarks.get(entry.id);
      bookmarks.set(entry.id, {
        id: entry.id, cfi: entry.cfi, chapter: entry.chapter, title: chapter.title,
        text: entry.text ?? prior?.text ?? '', created_at: prior?.created_at ?? entry.created_at ?? now,
        chapter_hash: chapter.content_hash, content_version: book.contentVersion ?? 1, content_hash: book.contentHash,
      });
    }
    if (bookmarks.size > MAX_BOOKMARKS) invalid('too many saved bookmarks');
    state.bookmarks = [...bookmarks.values()];
  }

  #snapshot(book: Book, state: StoredState): ReaderStateSnapshot {
    const byOrdinal = new Map<number, ChapterIdentity>();
    const byTitle = new Map<string, ChapterIdentity | null>();
    if (state.bookmarks.some((entry) => !sameContent(entry, book))) {
      const chapters = this.#db.prepare('SELECT ordinal, title, content_hash FROM chapters WHERE book_id = ?')
        .iterate(book.id) as Iterable<ChapterIdentity>;
      for (const chapter of chapters) {
        byOrdinal.set(chapter.ordinal, chapter);
        if (chapter.title) byTitle.set(chapter.title, byTitle.has(chapter.title) ? null : chapter);
      }
    }
    const bookmarks = state.bookmarks.map((entry): ReaderBookmark => {
      const { id, chapter, title, cfi, text, created_at } = entry;
      const common = { id, chapter, title, text, created_at };
      if (sameContent(entry, book)) return { ...common, cfi, status: cfi === null ? 'chapter' : 'exact' };
      const previousOrdinal = byOrdinal.get(chapter);
      const target = previousOrdinal?.content_hash === entry.chapter_hash ? previousOrdinal : byTitle.get(title);
      // Chapter text alone cannot establish that an older EPUB CFI still resolves to the same DOM position.
      if (target) return { ...common, chapter: target.ordinal, title: target.title, cfi: null, status: 'chapter' };
      return { ...common, cfi: null, status: 'stale' };
    });
    return { preferences: state.preferences, voice_id: state.voice_id, bookmarks };
  }
}

function sameContent(entry: StoredBookmark, book: Book): boolean {
  return entry.content_version === (book.contentVersion ?? 1) && entry.content_hash === book.contentHash;
}
