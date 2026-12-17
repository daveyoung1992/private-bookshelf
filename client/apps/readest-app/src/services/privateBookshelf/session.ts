/**
 * Session storage for the own-protocol login — NEW CODE, not upstream.
 *
 * Access/refresh tokens are opaque values from OUR server. They are kept out of
 * URLs, out of the reader launch context and out of any reader event payload.
 * No third-party reader token is ever accepted or distributed here.
 *
 * The whole session lives under ONE storage key. Refresh tokens are
 * single-use with family revocation on replay, so persisting a rotated
 * session must never be a multi-key sequence: if a later write failed
 * (quota, privacy mode, process killed) the stored refresh token would be
 * the already-consumed one, and the next refresh would replay it and revoke
 * the whole login family. A single setItem either lands completely or
 * leaves the previous session untouched. The pre-single-key ACCESS/REFRESH
 * keys are read once for migration and then removed.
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

/**
 * Stable cross-tab identity for a legacy session that predates loginId.
 * Derived deterministically from the refresh token so every tab migrating
 * the same stored session agrees on the same loginId (and therefore the
 * same Web Lock name for refresh) without any coordination. This is not a
 * credential: it is stored next to the tokens themselves, and once the
 * migrated session is persisted the loginId is carried across rotations
 * like any other. Two independent cyrb53 hashes keep collisions negligible.
 */
function legacyLoginId(refreshToken: string): string {
  const hash = (seed: number): string => {
    let h1 = 0xdeadbeef ^ seed;
    let h2 = 0x41c6ce57 ^ seed;
    for (let i = 0; i < refreshToken.length; i++) {
      const ch = refreshToken.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0');
  };
  return `legacy-${hash(0)}${hash(0x9e3779b9)}`;
}

function withLoginId(session: Session): Session {
  return typeof session.loginId === 'string' && session.loginId.length > 0
    ? session
    : { ...session, loginId: legacyLoginId(session.refreshToken) };
}

type ReadableStorage = Pick<Storage, 'getItem'> & Partial<Pick<Storage, 'setItem' | 'removeItem'>>;
type WritableStorage = Pick<Storage, 'setItem'> & Partial<Pick<Storage, 'removeItem'>>;

function removeLegacyKeys(storage: Partial<Pick<Storage, 'removeItem'>>): void {
  // Best effort: a stale legacy key is ignored on load (SESSION_INFO wins)
  // and retried on the next save/load, so a failure here must not fail the
  // session write that already landed.
  try { storage.removeItem?.(ACCESS_KEY); } catch { /* retried later */ }
  try { storage.removeItem?.(REFRESH_KEY); } catch { /* retried later */ }
}

export function loadSession(storage?: ReadableStorage): Session | null {
  if (!storage) {
    if (typeof window === 'undefined') return null;
    storage = window.localStorage;
  }
  let session: Session | null = null;
  let migrated = false;
  try {
    const raw = storage.getItem(SESSION_INFO_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (typeof parsed?.accessToken === 'string' && typeof parsed?.refreshToken === 'string') {
        session = parsed as Session;
      }
    }
  } catch { /* legacy cached credentials can still be renewed on demand */ }
  if (!session) {
    const accessToken = storage.getItem(ACCESS_KEY);
    const refreshToken = storage.getItem(REFRESH_KEY);
    if (!accessToken || !refreshToken) return null;
    session = { accessToken, refreshToken };
    migrated = true;
  }
  const identified = withLoginId(session);
  if (identified !== session) migrated = true;
  if (migrated) {
    // Persist the single-key form (with loginId) so later loads and other
    // tabs see it. Best effort: if the write fails the deterministic
    // loginId still matches across tabs and migration retries next load.
    try {
      storage.setItem?.(SESSION_INFO_KEY, JSON.stringify(identified));
      removeLegacyKeys(storage);
    } catch { /* in-memory session is still usable */ }
  } else if (storage.getItem(ACCESS_KEY) !== null || storage.getItem(REFRESH_KEY) !== null) {
    removeLegacyKeys(storage);
  }
  return identified;
}

/**
 * Persist a session as ONE atomic key write. Returns the session as stored
 * (loginId filled in for legacy sessions). Throws only if that single write
 * fails, in which case the previously stored session is left untouched;
 * callers handling a rotated session must keep the new tokens in memory
 * instead of letting the consumed refresh token be presented again.
 */
export function saveSession(session: Session, storage?: WritableStorage): Session {
  if (!storage) {
    if (typeof window === 'undefined') throw new Error('no storage available');
    storage = window.localStorage;
  }
  const identified = withLoginId(session);
  storage.setItem(SESSION_INFO_KEY, JSON.stringify(identified));
  removeLegacyKeys(storage);
  return identified;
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
