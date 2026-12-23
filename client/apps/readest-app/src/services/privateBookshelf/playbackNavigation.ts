import { createContext, useSyncExternalStore } from 'react';
import { loadHostConfig } from './config';
import { loadCurrentUser, loadSession } from './session';

// The snapshot deliberately carries no credentials, text, or reader DOM references.
export type NowPlaying = { bookId: string; chapter: string; chapterOrdinal?: number; chapterFraction?: number; playing: boolean; title: string };
export const PlaybackAway = createContext(false);
let current: NowPlaying | null = null;
// An embedded Reader can become the playback owner without reloading its document.
export function playbackHost(): Window {
  if (typeof window === 'undefined') throw new Error('Browser required');
  try {
    if (window.frameElement?.hasAttribute('data-pbs-reader-frame')) return window.parent;
  } catch { /* Ignore unrelated embedding origins. */ }
  return window;
}

export function playbackPortal(away: boolean) {
  if (away && playbackHost() !== window) {
    return window.parent.document.querySelector<HTMLElement>('[data-pbs-controls]') ?? document.body;
  }
  return document.body;
}

export type FramePlayback = { source: Window; value: NowPlaying | null };
const listeners = new Set<() => void>();
const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
export const nowPlaying = () => current;
export const useNowPlaying = () => useSyncExternalStore(subscribe, nowPlaying, () => null);
export function publishPlayback(value: NowPlaying | null) {
  current = value;
  if (typeof window !== 'undefined' && playbackHost() !== window) {
    window.parent.dispatchEvent(new CustomEvent<FramePlayback>('pbs:frame-playback', { detail: { source: window, value } }));
  }
  for (const notify of listeners) notify();
}

export function notifyPositionSave(notify: () => unknown) {
  try {
    // Older reader hosts may still return a promise through the notification.
    void Promise.resolve(notify()).catch(() => {});
  } catch { /* A departing reader may already be unavailable. */ }
}

export function saveCompanion(companion: Window | null | undefined) {
  if (!companion) return;
  notifyPositionSave(() => {
    const detail: { saved?: unknown } = {};
    companion.dispatchEvent(new CustomEvent('pbs:save-position', { detail }));
    return detail.saved;
  });
}

export function readingSessionGuard() {
  const host = loadHostConfig()?.baseUrl;
  const session = loadSession();
  const accountId = loadCurrentUser()?.id ?? null;
  return () => {
    if (!host || !session || loadHostConfig()?.baseUrl !== host || (loadCurrentUser()?.id ?? null) !== accountId) return false;
    const current = loadSession();
    return !!current && (session.loginId ? current.loginId === session.loginId : current.refreshToken === session.refreshToken);
  };
}

export type FrameHandoff = { bookId: string; start?: () => void };

export type ReadingReturnOptions = { toc: boolean; tool?: string | null; chapter?: number };

export function expandNowPlaying() { window.dispatchEvent(new Event('pbs:expand')); }
export function returnToReading(toc = false, tool?: string | null, chapter?: number) {
  playbackHost().dispatchEvent(new CustomEvent<ReadingReturnOptions>('pbs:read', { detail: { toc, tool, chapter } }));
}
export function focusReading(detail: ReadingReturnOptions) {
  window.dispatchEvent(new CustomEvent<ReadingReturnOptions>('pbs:focus-reading', { detail }));
}
export function returnToShelf() {
  playbackHost().dispatchEvent(new Event('pbs:shelf'));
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
