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
 */
type LoginSession = {
  accessToken: string;
  refreshToken: string;
  accessExpiresInMs: number;
  user: PublicUser;
};

export class Sessions {
  private readonly db: DatabaseSync;
  private readonly accessTtlMs: number;
  private readonly refreshTtlMs: number;

  constructor(db: DatabaseSync, accessTtlMs = 60 * 60 * 1000, refreshTtlMs = 7 * 24 * 60 * 60 * 1000) {
    this.db = db;
    this.accessTtlMs = accessTtlMs;
    this.refreshTtlMs = refreshTtlMs;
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
  ): LoginSession {
    const accessToken = randomBytes(32).toString("base64url");
    const refreshToken = randomBytes(32).toString("base64url");
    const now = Date.now();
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
   * Single-use refresh rotation. If a consumed refresh token is replayed,
   * revoke every session descended from it (including the new access token).
   */
  rotate(refreshToken: string): LoginSession | null {
    const tokenHash = hash(refreshToken);
    return withImmediateTransaction(this.db, () => {
      const row = this.db.prepare(`SELECT user_id, expires_at, family FROM sessions
        WHERE token_hash = ? AND kind = 'refresh'`).get(tokenHash) as
        | { user_id: string; expires_at: number; family: string } | undefined;
      if (!row) {
        this.revokeFamily(tokenHash);
        return null;
      }
      if (row.expires_at <= Date.now()) {
        this.db.prepare("DELETE FROM sessions WHERE family = ?").run(row.family);
        return null;
      }
      const user = findUserById(this.db, row.user_id);
      if (!user || user.disabled) return null;
      this.db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(tokenHash);
      return this.issue(user, { rotatedFrom: tokenHash, family: row.family });
    });
  }

  logout(accessToken: string | undefined): void {
    if (!accessToken) return;
    // Also revoke refresh tokens created alongside this access token.
    const row = this.db.prepare("SELECT created_at, user_id FROM sessions WHERE token_hash = ?")
      .get(hash(accessToken)) as { created_at: string; user_id: string } | undefined;
    if (row) {
      this.db.prepare(`DELETE FROM sessions WHERE user_id = ? AND kind = 'refresh' AND created_at = ?`)
        .run(row.user_id, row.created_at);
    }
    this.db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(hash(accessToken));
  }

  private revokeFamily(consumedHash: string): void {
    // The consumed token was deleted on rotation, but the replacement refresh
    // token records it in `rotated_from`; from that row we get the family id
    // shared by every access/refresh token in the chain.
    const rows = this.db.prepare("SELECT DISTINCT family FROM sessions WHERE rotated_from = ?")
      .all(consumedHash) as Array<{ family: string }>;
    for (const { family } of rows) {
      this.db.prepare("DELETE FROM sessions WHERE family = ?").run(family);
    }
  }

  /** Removes expired rows; called on startup and available for maintenance. */
  prune(now = Date.now()): number {
    const result = this.db.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(now);
    return Number(result.changes);
  }
}

function hash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** Called in the same transaction as a credential reset or account suspension. */
export function revokeUserSessions(db: DatabaseSync, userId: string): void {
  db.prepare("DELETE FROM sessions WHERE user_id = ?").run(userId);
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
