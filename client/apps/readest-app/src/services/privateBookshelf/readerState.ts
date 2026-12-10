import type { BookNote, ViewSettings } from '@/types/book';
import type { FoliateView } from '@/types/view';
import type { ReaderBookmark, ReaderPreferences, ReaderStatePatch } from './types';

const preferenceKeys = [
  'defaultFontSize', 'lineHeight', 'paragraphMargin', 'textIndent',
  'marginTopPx', 'marginBottomPx', 'marginLeftPx', 'marginRightPx',
  'compactMarginTopPx', 'compactMarginBottomPx', 'compactMarginLeftPx', 'compactMarginRightPx',
  'scrolled', 'overrideFont', 'overrideLayout', 'theme',
  'ttsRate', 'ttsSentenceGap', 'ttsParagraphGap',
] as const satisfies readonly (keyof ViewSettings & keyof ReaderPreferences)[];

export function changedReaderPreferences(
  current: ReaderPreferences,
  previous: ReaderPreferences = {},
): ReaderPreferences {
  const changes: ReaderPreferences = {};
  function copyChange<K extends keyof ReaderPreferences>(key: K) {
    const value = current[key];
    if (value !== undefined && value !== previous[key]) changes[key] = value;
  }
  preferenceKeys.forEach(copyChange);
  return changes;
}

export function bookmarkChapter(view: FoliateView, cfi: string): number | undefined {
  if (!/^epubcfi\(\/[0-9].*\)$/u.test(cfi)) return;
  try {
    const { index } = view.resolveCFI(cfi);
    if (Number.isInteger(index) && index >= 0 && index < view.book.sections.length) return index + 1;
  } catch {
    // An anchor may fail to resolve against the current document.
  }
  return undefined;
}

export function restoreBookmark(view: FoliateView, bookmark: ReaderBookmark): BookNote | undefined {
  const { chapter, status } = bookmark;
  const index = chapter - 1;
  if (status === 'stale' || !Number.isInteger(index) || !view.book.sections[index]) return;

  let cfi = bookmark.cfi;
  if (status !== 'exact' || !cfi || bookmarkChapter(view, cfi) !== chapter) {
    cfi = view.getCFI(index);
    if (!cfi || bookmarkChapter(view, cfi) !== chapter) return;
  }
  return {
    id: bookmark.id,
    type: 'bookmark',
    cfi,
    text: bookmark.text || bookmark.title,
    note: '',
    createdAt: bookmark.created_at,
    updatedAt: bookmark.created_at,
  };
}

type BookmarkPatch = NonNullable<ReaderStatePatch['bookmarks']>;
type BookmarkUpsert = BookmarkPatch['upsert'][number];

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function bookmarkUpsert(note: BookNote, chapter: number): BookmarkUpsert {
  const bytes = new Uint8Array(1024);
  // A range of 128 UTF-16 units can end in the middle of a surrogate pair.
  // encodeInto replaces it and clips longer edits at a complete code point.
  const text = note.text?.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/gu, '') ?? '';
  const { written } = textEncoder.encodeInto(text, bytes);
  return { id: note.id, cfi: note.cfi, chapter, text: textDecoder.decode(bytes.subarray(0, written)), created_at: note.createdAt };
}

export function mergeReaderStatePatches(older: ReaderStatePatch, newer: ReaderStatePatch): ReaderStatePatch {
  const merged = { ...older, ...newer };
  if (older.preferences && newer.preferences) {
    merged.preferences = { ...older.preferences, ...newer.preferences };
  }
  if (older.bookmarks && newer.bookmarks) {
    const upsert = new Map(older.bookmarks.upsert.map((bookmark) => [bookmark.id, bookmark]));
    const remove = new Set(older.bookmarks.remove);
    for (const id of newer.bookmarks.remove) {
      upsert.delete(id);
      remove.add(id);
    }
    for (const bookmark of newer.bookmarks.upsert) {
      remove.delete(bookmark.id);
      upsert.set(bookmark.id, bookmark);
    }
    merged.bookmarks = { upsert: [...upsert.values()], remove: [...remove] };
  }
  return merged;
}
