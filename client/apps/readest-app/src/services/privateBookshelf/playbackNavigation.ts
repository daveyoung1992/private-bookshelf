import { createContext, useSyncExternalStore } from 'react';

// The snapshot deliberately carries no credentials, text, or reader DOM references.
export type NowPlaying = { bookId: string; chapter: string; playing: boolean; title: string };
export const PlaybackAway = createContext(false);
let current: NowPlaying | null = null;
let requested: string | null = null;
export function requestNarration(id: string | null) { requested = id; }
export function takeNarrationRequest(id: string) {
  if (id !== requested) return false;
  requested = null;
  return true;
}
const listeners = new Set<() => void>();
const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
export const nowPlaying = () => current;
export const useNowPlaying = () => useSyncExternalStore(subscribe, nowPlaying, () => null);
export function publishPlayback(value: NowPlaying | null) {
  current = value;
  for (const notify of listeners) notify();
}

export async function saveCompanion(companion: Window | null | undefined) {
  if (!companion) return true;
  const detail: { saved?: Promise<boolean> } = {};
  companion.dispatchEvent(new CustomEvent('pbs:save-position', { detail }));
  return (await detail.saved) === true;
}

export type ReadingReturnOptions = { toc: boolean };

export function expandNowPlaying() { window.dispatchEvent(new Event('pbs:expand')); }
export function returnToReading(toc = false) {
  window.dispatchEvent(new CustomEvent<ReadingReturnOptions>('pbs:read', { detail: { toc } }));
}
export function focusReading(detail: ReadingReturnOptions) {
  window.dispatchEvent(new CustomEvent<ReadingReturnOptions>('pbs:focus-reading', { detail }));
}
export function returnToShelf() {
  if (isCompanion()) window.parent.dispatchEvent(new Event('pbs:shelf'));
  else window.dispatchEvent(new Event('pbs:shelf'));
}
// The companion is a second, read-only-with-respect-to-playback Reader. Its
// module stores, Foliate document and keyboard listeners are independent.
export function isCompanion() {
  if (typeof window === 'undefined' || window.parent === window) return false;
  try {
    return window.frameElement?.getAttribute('data-pbs-companion') === 'true';
  } catch { return false; }
}
export function requestBookSwitch() {
  if (!isCompanion()) return false;
  window.parent.dispatchEvent(new CustomEvent('pbs:request-switch', { detail: window }));
  return true;
}
