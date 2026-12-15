import { createHash, randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { findUserById, findUserByUsername, legacyAccessScope, legacyAgeLimit, verifyPassword, withImmediateTransaction } from "./db.ts";
import type { PublicUser, User } from "./types.ts";

/**
 * Persistent session store backed by SQLite.
 *
 * Only SHA-256 hashes of opaque random tokens are stored, so a database
 * backup cannot be used to impersonate a session. Refresh tokens are
 * single-use with rotation and reuse detection: presenting a consumed token
 * revokes the whole token family. Tokens are never returned in any response
 * other than login/refresh.
 *
 * Consumed refresh token hashes are retained with their family id in SQLite
 * so replay detection still works after multiple rotations. Families created
 * before that tracking existed remain valid for ordinary authentication but
 * are not eligible for media authentication until the user logs in again.
 */
type LoginSession = {
  accessToken: string;
  refreshToken: string;
  accessExpiresInMs: number;
  user: PublicUser;
};

type MediaAuthentication = {
  user: User;
  family: string;
};

const sessionsByDb = new WeakMap<DatabaseSync, Sessions>();

export class Sessions {
  private readonly db: DatabaseSync;
  private readonly accessTtlMs: number;
  private readonly refreshTtlMs: number;

  /**
   * Optional hook invoked synchronously inside the same transaction that
   * revokes a token family (logout, replay revocation, expiry cleanup, or
   * account-wide session revocation). Callers may use it to delete media
   * sessions bound to the family; throwing rolls the revocation back.
   */
  onFamilyRevoked?: (family: string) => void;

  constructor(db: DatabaseSync, accessTtlMs = 60 * 60 * 1000, refreshTtlMs = 7 * 24 * 60 * 60 * 1000) {
    this.db = db;
    this.accessTtlMs = accessTtlMs;
    this.refreshTtlMs = refreshTtlMs;
    ensureSessionSchema(this.db);
    sessionsByDb.set(this.db, this);
    this.prune();
  }

  login(username: string, password: string): LoginSession | null {
    const user = findUserByUsername(this.db, username);
    if (!user || user.disabled || !verifyPassword(password, user.passwordHash)) return null;
    return withImmediateTransaction(this.db, () => {
      const current = findUserById(this.db, user.id);
      if (!current || current.disabled || current.passwordHash !== user.passwordHash || current.username !== username) {
        return null;
      }
      return this.issue(current);
    });
  }

  private issue(
    user: User,
    context?: { rotatedFrom: string; family: string },
    now = Date.now(),
  ): LoginSession {
    const accessToken = randomBytes(32).toString("base64url");
    const refreshToken = randomBytes(32).toString("base64url");
    const timestamp = new Date(now).toISOString();
    // A token family is the chain of refresh rotations derived from one login.
    // Replaying any consumed refresh token revokes the entire family.
    const family = context?.family ?? hash(refreshToken);
    const insert = this.db.prepare(`INSERT INTO sessions
      (token_hash, user_id, kind, expires_at, created_at, rotated_from, family)
      VALUES (?, ?, ?, ?, ?, ?, ?)`);
    insert.run(hash(accessToken), user.id, "access", now + this.accessTtlMs, timestamp, null, family);
    insert.run(hash(refreshToken), user.id, "refresh", now + this.refreshTtlMs, timestamp,
      context?.rotatedFrom ?? null, family);
    if (!context) {
      // Only families born after consumed-token tracking exists are eligible
      // for media authentication. Rotating a historical family keeps it
      // historical because its earlier consumed tokens cannot be recovered.
      this.db.prepare(`INSERT OR IGNORE INTO session_media_families
        (family, user_id, created_at) VALUES (?, ?, ?)`).run(family, user.id, timestamp);
    }
    return { accessToken, refreshToken, accessExpiresInMs: this.accessTtlMs, user: publicUser(user) };
  }

  authenticate(token: string | undefined): User | null {
    if (!token) return null;
    const row = this.db.prepare(`SELECT user_id, expires_at FROM sessions
      WHERE token_hash = ? AND kind = 'access'`).get(hash(token)) as
      | { user_id: string; expires_at: number } | undefined;
    if (!row) return null;
    if (row.expires_at <= Date.now()) {
      this.db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(hash(token));
      return null;
    }
    const user = findUserById(this.db, row.user_id);
    return user && !user.disabled ? user : null;
  }

  /**
   * Internal-only authentication for media resources. Returns the verified
   * login family so callers can bind media sessions to it. Historical families
   * without reliable consumed-token tracking are deliberately rejected.
   */
  authenticateMedia(token: string | undefined): MediaAuthentication | null {
    if (!token) return null;
    const tokenHash = hash(token);
    const row = this.db.prepare(`SELECT user_id, expires_at, family FROM sessions
      WHERE token_hash = ? AND kind = 'access'`).get(tokenHash) as
      | { user_id: string; expires_at: number; family: string } | undefined;
    if (!row) return null;
    if (row.expires_at <= Date.now()) {
      this.db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(tokenHash);
      return null;
    }
    const tracked = this.db.prepare(`SELECT 1 AS present FROM session_media_families
      WHERE family = ? AND user_id = ?`).get(row.family, row.user_id);
    if (!tracked) return null;
    const user = findUserById(this.db, row.user_id);
    return user && !user.disabled ? { user, family: row.family } : null;
  }

  /**
   * Single-use refresh rotation. If a consumed refresh token is replayed,
   * revoke every session in its family (including all later successors).
   */
  rotate(refreshToken: string): LoginSession | null {
    const tokenHash = hash(refreshToken);
    return inImmediateTransaction(this.db, () => {
      const row = this.db.prepare(`SELECT user_id, expires_at, family FROM sessions
        WHERE token_hash = ? AND kind = 'refresh'`).get(tokenHash) as
        | { user_id: string; expires_at: number; family: string } | undefined;
      if (!row) {
        this.revokeFamily(tokenHash);
        return null;
      }
      const now = Date.now();
      if (row.expires_at <= now) {
        this.revokeFamilyById(row.family);
        return null;
      }
      const user = findUserById(this.db, row.user_id);
      if (!user || user.disabled) return null;
      const familyExpiresAt = now + this.refreshTtlMs;
      this.db.prepare(`INSERT INTO session_consumed_refresh
        (token_hash, family, user_id, expires_at, consumed_at)
        VALUES (?, ?, ?, ?, ?)`).run(
          tokenHash, row.family, row.user_id, familyExpiresAt, new Date(now).toISOString(),
        );
      this.db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(tokenHash);
      const issued = this.issue(user, { rotatedFrom: tokenHash, family: row.family }, now);
      // Keep every consumed token in this family detectable for as long as the
      // family itself can still be refreshed.
      this.db.prepare("UPDATE session_consumed_refresh SET expires_at = ? WHERE family = ?")
        .run(familyExpiresAt, row.family);
      return issued;
    });
  }

  logout(accessToken: string | undefined): void {
    if (!accessToken) return;
    const tokenHash = hash(accessToken);
    inImmediateTransaction(this.db, () => {
      const row = this.db.prepare("SELECT family FROM sessions WHERE token_hash = ?")
        .get(tokenHash) as { family: string } | undefined;
      if (row) this.revokeFamilyById(row.family);
    });
  }

  private revokeFamily(consumedHash: string): void {
    // Prefer the persistent consumed-token mapping, which covers any number of
    // rotations. Retain the legacy rotated_from lookup so a single-hop chain
    // created before the mapping existed can still be revoked.
    const families = new Set<string>();
    const consumed = this.db.prepare("SELECT family FROM session_consumed_refresh WHERE token_hash = ?")
      .get(consumedHash) as { family: string } | undefined;
    if (consumed) families.add(consumed.family);
    const rows = this.db.prepare("SELECT DISTINCT family FROM sessions WHERE rotated_from = ?")
      .all(consumedHash) as Array<{ family: string }>;
    for (const { family } of rows) families.add(family);
    for (const family of families) this.revokeFamilyById(family);
  }

  private revokeFamilyById(family: string): number {
    const removedSessions = Number(this.db.prepare("DELETE FROM sessions WHERE family = ?").run(family).changes);
    this.db.prepare("DELETE FROM session_consumed_refresh WHERE family = ?").run(family);
    this.db.prepare("DELETE FROM session_media_families WHERE family = ?").run(family);
    this.onFamilyRevoked?.(family);
    return removedSessions;
  }

  /** Removes expired rows and families that can no longer authenticate. */
  prune(now = Date.now()): number {
    return inImmediateTransaction(this.db, () => {
      const families = this.db.prepare(`
        SELECT DISTINCT known.family AS family FROM (
          SELECT family FROM sessions
          UNION
          SELECT family FROM session_consumed_refresh
          UNION
          SELECT family FROM session_media_families
        ) AS known
        WHERE NOT EXISTS (
          SELECT 1 FROM sessions live
          WHERE live.family = known.family AND live.expires_at > ?
        )`).all(now) as Array<{ family: string }>;
      let removed = 0;
      for (const { family } of families) {
        removed += this.revokeFamilyById(family);
      }
      removed += Number(this.db.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(now).changes);
      this.db.prepare("DELETE FROM session_consumed_refresh WHERE expires_at <= ?").run(now);
      return removed;
    });
  }
}

function ensureSessionSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_consumed_refresh (
      token_hash TEXT PRIMARY KEY,
      family TEXT NOT NULL,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL,
      consumed_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS session_consumed_refresh_family_idx ON session_consumed_refresh(family);
    CREATE INDEX IF NOT EXISTS session_consumed_refresh_expires_idx ON session_consumed_refresh(expires_at);
    CREATE TABLE IF NOT EXISTS session_media_families (
      family TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS session_media_families_user_idx ON session_media_families(user_id);
  `);
}

function inImmediateTransaction<T>(db: DatabaseSync, work: () => T): T {
  const active = (db as DatabaseSync & { isTransaction?: boolean }).isTransaction;
  return active ? work() : withImmediateTransaction(db, work);
}

function hash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** Called in the same transaction as a credential reset or account suspension. */
export function revokeUserSessions(db: DatabaseSync, userId: string): void {
  inImmediateTransaction(db, () => {
    ensureSessionSchema(db);
    const families = db.prepare(`
      SELECT family FROM sessions WHERE user_id = ?
      UNION
      SELECT family FROM session_consumed_refresh WHERE user_id = ?
      UNION
      SELECT family FROM session_media_families WHERE user_id = ?
    `).all(userId, userId, userId) as Array<{ family: string }>;
    db.prepare("DELETE FROM sessions WHERE user_id = ?").run(userId);
    db.prepare("DELETE FROM session_consumed_refresh WHERE user_id = ?").run(userId);
    db.prepare("DELETE FROM session_media_families WHERE user_id = ?").run(userId);
    const callback = sessionsByDb.get(db)?.onFamilyRevoked;
    if (callback) {
      for (const { family } of families) callback(family);
    }
  });
}

export function publicUser(user: User): PublicUser {
  return {
    id: user.id,
    username: user.username,
    display_name: user.displayName,
    role: user.role,
    policy: user.policy,
    access_scope: user.accessScope ?? legacyAccessScope(user.policy) ?? "selected",
    age_limit: user.accessScope === undefined ? legacyAgeLimit(user.policy, user.ageLimit) : user.ageLimit,
    include_unknown: user.includeUnknown,
  };
}

export function bearerToken(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const match = /^Bearer\s+([A-Za-z0-9_-]+)$/i.exec(header);
  return match?.[1];
}
