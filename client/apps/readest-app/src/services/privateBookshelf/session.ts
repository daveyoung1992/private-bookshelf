/**
 * Session storage for the own-protocol login — NEW CODE, not upstream.
 *
 * Access/refresh tokens are opaque values from OUR server. They are kept out of
 * URLs, out of the reader launch context and out of any reader event payload.
 * No third-party reader token is ever accepted or distributed here.
 */

import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { loadHostConfig } from './config';
import type { PublicUser } from './types';

const ACCESS_KEY = 'private-bookshelf:access-token';
const REFRESH_KEY = 'private-bookshelf:refresh-token';
const USER_KEY = 'private-bookshelf:current-user';
const SESSION_INFO_KEY = 'private-bookshelf:session-info';

export type Session = {
  accessToken: string;
  refreshToken: string;
  loginId?: string;
  baseUrl?: string;
  accessExpiresAt?: number;
};

type StoredSession = Session & { loginId: string };
type SessionStore = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function removeLegacyKeys(storage: Pick<Storage, 'removeItem'>) {
  storage.removeItem(ACCESS_KEY);
  storage.removeItem(REFRESH_KEY);
}

export function loadSession(storage?: SessionStore): StoredSession | null {
  if (!storage && typeof window === 'undefined') return null;
  try {
    const store = storage ?? window.localStorage;
    const raw = store.getItem(SESSION_INFO_KEY);
    // Never fall back to stale split credentials if the authoritative entry is corrupt.
    const session = raw === null ? {
      accessToken: store.getItem(ACCESS_KEY), refreshToken: store.getItem(REFRESH_KEY),
    } : JSON.parse(raw);
    if (typeof session?.accessToken !== 'string' || !session.accessToken ||
        typeof session.refreshToken !== 'string' || !session.refreshToken) return null;
    const baseUrl = loadHostConfig(storage)?.baseUrl;
    if (session.baseUrl && session.baseUrl !== baseUrl) return null;
    if (typeof session.loginId !== 'string' || !session.loginId || session.baseUrl !== baseUrl) {
      return saveSession(session, storage);
    }
    if (store.getItem(ACCESS_KEY) !== null || store.getItem(REFRESH_KEY) !== null) removeLegacyKeys(store);
    return session;
  } catch { return null; }
}

export function saveSession(session: Session, storage?: SessionStore): StoredSession {
  if (!session.accessToken || !session.refreshToken) throw new Error('incomplete session');
  const store = storage ?? window.localStorage;
  const baseUrl = loadHostConfig(storage)?.baseUrl;
  if (session.baseUrl && session.baseUrl !== baseUrl) throw new Error('service changed');
  // Concurrent migrations of one legacy login must agree on its Web Lock name.
  const loginId = typeof session.loginId === 'string' && session.loginId
    ? session.loginId : bytesToHex(sha256(`private-bookshelf:login:${session.refreshToken}`));
  const saved = { ...session, loginId, baseUrl };
  store.setItem(SESSION_INFO_KEY, JSON.stringify(saved));
  removeLegacyKeys(store);
  return saved;
}

export function clearSession(storage?: Pick<Storage, 'removeItem'>): void {
  if (!storage) {
    if (typeof window === 'undefined') return;
    storage = window.localStorage;
  }
  removeLegacyKeys(storage);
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
