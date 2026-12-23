import { useSyncExternalStore } from 'react';
import { loadHostConfig } from './config';
import { loadCurrentUser } from './session';

export type ListeningHighlight = 'sentence' | 'paragraph' | 'off';
export type LockScreenTitle = 'chapter' | 'sentence';
export type ShelfPreferences = {
  fontSize?: number;
  highlight: ListeningHighlight;
  lockScreenTitle: LockScreenTitle;
};

export const DEFAULT_READING_FONT_SIZE = 16;
// The safe range for a body font size. Anything outside it (a stale 1px entry,
// a browser-restored form value, a non-finite number) is treated as absent so
// the other source — the server preference, then the default — can win instead
// of rendering an unreadable chapter. The upper bound matches the reader's own
// font panel and the server's accepted range.
export const MIN_READING_FONT_SIZE = 10;
export const MAX_READING_FONT_SIZE = 120;
const prefix = 'private-bookshelf:preferences:';
const changeEvent = 'pbs:preferences';
const defaults: ShelfPreferences = { highlight: 'sentence', lockScreenTitle: 'chapter' };
const memory = new Map<string, string>();

function storageKey() {
  if (typeof window === 'undefined') return null;
  try {
    const host = loadHostConfig()?.baseUrl;
    const user = loadCurrentUser()?.id;
    return host && user ? prefix + JSON.stringify([host, user]) : null;
  } catch { return null; }
}

function snapshot(): string {
  const key = storageKey();
  if (!key) return '';
  try { return memory.get(key) ?? localStorage.getItem(key) ?? ''; }
  catch { return memory.get(key) ?? ''; }
}

export function validReadingFontSize(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) &&
    value >= MIN_READING_FONT_SIZE && value <= MAX_READING_FONT_SIZE;
}

/** The value when it is inside the safe range, otherwise `undefined` (never a clamped number). */
export function normalizeReadingFontSize(value: unknown): number | undefined {
  return validReadingFontSize(value) ? value : undefined;
}

/** For UI inputs: a finite value moved into the safe range, `undefined` when it is not a number. */
export function clampReadingFontSize(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return Math.min(MAX_READING_FONT_SIZE, Math.max(MIN_READING_FONT_SIZE, value));
}

/**
 * Pick the first source inside the safe range, falling back to the default.
 * Callers pass the local preference first and the restored server value next,
 * so one poisoned source never hides a healthy one.
 */
export function resolveReadingFontSize(...sources: unknown[]): number {
  for (const source of sources) {
    const size = normalizeReadingFontSize(source);
    if (size !== undefined) return size;
  }
  return DEFAULT_READING_FONT_SIZE;
}

function parsePreferences(raw: string): ShelfPreferences {
  try {
    const value = JSON.parse(raw) as Partial<ShelfPreferences> | null;
    return {
      fontSize: validReadingFontSize(value?.fontSize) ? value.fontSize : undefined,
      highlight: value?.highlight === 'paragraph' || value?.highlight === 'off' ? value.highlight : 'sentence',
      lockScreenTitle: value?.lockScreenTitle === 'sentence' ? 'sentence' : 'chapter',
    };
  } catch { return defaults; }
}

export const getShelfPreferences = () => parsePreferences(snapshot());

export function setShelfPreferences(patch: Partial<ShelfPreferences>) {
  const key = storageKey();
  if (!key) return;
  const previous = getShelfPreferences();
  const merged: ShelfPreferences = { ...previous, ...patch };
  // Never persist an out-of-range size: keep the previous value instead of
  // storing (or silently dropping) an unreadable one.
  if (patch.fontSize !== undefined && !validReadingFontSize(patch.fontSize)) {
    merged.fontSize = previous.fontSize;
  }
  const next = JSON.stringify(parsePreferences(JSON.stringify(merged)));
  if (next === JSON.stringify(previous)) return;
  try {
    localStorage.setItem(key, next);
    memory.delete(key);
  } catch { memory.set(key, next); }
  window.dispatchEvent(new Event(changeEvent));
}

export function subscribeShelfPreferences(notify: () => void) {
  if (typeof window === 'undefined') return () => {};
  const storageChanged = (event: StorageEvent) => {
    if (event.key?.startsWith(prefix)) memory.delete(event.key);
    if (event.key === null) memory.clear();
    notify();
  };
  window.addEventListener(changeEvent, notify);
  window.addEventListener('storage', storageChanged);
  window.addEventListener('pbs:session', notify);
  return () => {
    window.removeEventListener(changeEvent, notify);
    window.removeEventListener('storage', storageChanged);
    window.removeEventListener('pbs:session', notify);
  };
}

export function useShelfPreferences() {
  return parsePreferences(useSyncExternalStore(subscribeShelfPreferences, snapshot, () => ''));
}
