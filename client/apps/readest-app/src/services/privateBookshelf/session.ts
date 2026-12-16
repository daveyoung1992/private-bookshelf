/**
 * Session storage for the own-protocol login — NEW CODE, not upstream.
 *
 * Access/refresh tokens are opaque values from OUR server. They are kept out of
 * URLs, out of the reader launch context and out of any reader event payload.
 * No third-party reader token is ever accepted or distributed here.
 */

import type { PublicUser } from './types';

const ACCESS_KEY = 'private-bookshelf:access-token';
const REFRESH_KEY = 'private-bookshelf:refresh-token';
const USER_KEY = 'private-bookshelf:current-user';
const SESSION_INFO_KEY = 'private-bookshelf:session-info';

export type Session = {
  accessToken: string;
  refreshToken: string;
  loginId?: string;
  accessExpiresAt?: number;
};

export function loadSession(storage?: Pick<Storage, 'getItem'>): Session | null {
  if (!storage) {
    if (typeof window === 'undefined') return null;
    storage = window.localStorage;
  }
  try {
    const raw = storage.getItem(SESSION_INFO_KEY);
    if (raw) {
      const session = JSON.parse(raw);
      if (typeof session?.accessToken === 'string' && typeof session?.refreshToken === 'string') {
        return session as Session;
      }
    }
  } catch { /* legacy cached credentials can still be renewed on demand */ }
  const accessToken = storage.getItem(ACCESS_KEY);
  const refreshToken = storage.getItem(REFRESH_KEY);
  return accessToken && refreshToken ? { accessToken, refreshToken } : null;
}

export function saveSession(
  session: Session,
  storage?: Pick<Storage, 'setItem'>,
): void {
  if (!storage) {
    if (typeof window === 'undefined') throw new Error('no storage available');
    storage = window.localStorage;
  }
  storage.setItem(ACCESS_KEY, session.accessToken);
  storage.setItem(REFRESH_KEY, session.refreshToken);
  storage.setItem(SESSION_INFO_KEY, JSON.stringify(session));
}

export function clearSession(storage?: Pick<Storage, 'removeItem'>): void {
  if (!storage) {
    if (typeof window === 'undefined') return;
    storage = window.localStorage;
  }
  storage.removeItem(ACCESS_KEY);
  storage.removeItem(REFRESH_KEY);
  storage.removeItem(SESSION_INFO_KEY);
  storage.removeItem(USER_KEY);
  if (typeof window !== 'undefined' && storage === window.localStorage) window.dispatchEvent(new Event('pbs:session'));
}

/**
 * Cached PUBLIC user shape for UI only (e.g. showing the admin entry after a
 * page reload). It is never an authorization decision: every /api/admin/*
 * call is still checked server-side. Stored separately from tokens.
 */
export type CachedUser = PublicUser;

export function saveCurrentUser(
  user: CachedUser,
  storage?: Pick<Storage, 'setItem'>,
): void {
  if (!storage) {
    if (typeof window === 'undefined') return;
    storage = window.localStorage;
  }
  storage.setItem(USER_KEY, JSON.stringify(user));
}

export function loadCurrentUser(storage?: Pick<Storage, 'getItem'>): CachedUser | null {
  if (!storage) {
    if (typeof window === 'undefined') return null;
    storage = window.localStorage;
  }
  const raw = storage.getItem(USER_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as CachedUser;
    if (parsed && typeof parsed.id === 'string' &&
        (parsed.role === 'admin' || parsed.role === 'member')) return parsed;
  } catch { /* ignore corrupt cache */ }
  return null;
}
