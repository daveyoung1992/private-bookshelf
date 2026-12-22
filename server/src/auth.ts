import { createHash, randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { findUserById, findUserByUsername, legacyAccessScope, legacyAgeLimit, verifyPassword, withImmediateTransaction } from "./db.ts";
import type { PublicUser, User } from "./types.ts";
import { enabled, methods, requireMethod, version, type Method } from './auth/common.ts';
import { ensureAuthSchema } from './auth/schema.ts';
import { HttpError } from './routes/io.ts';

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
 * so replay detection still works after multiple rotations. All authenticated
 * endpoints share the same login family and revocation checks.
 */
export type LoginSession = {
  accessToken: string;
  refreshToken: string;
  accessExpiresInMs: number;
  user: PublicUser;
};

type AuthenticatedSession = {
  user: User;
  family: string;
};

type SessionFamily = {
  user_id: string;
  family: string;
  method: Method;
  credential_id: string;
  absolute_expires_at: number | null;
};

type StoredSession = SessionFamily & { expires_at: number };

type SessionMatch = { userId?: string; method?: Method; credentialId?: string; family?: string };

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
    ensureAuthSchema(this.db);
    sessionsByDb.set(this.db, this);
    this.prune();
  }

  async login(username: string, password: string): Promise<LoginSession | null> {
    if (!enabled(this.db, 'password')) return null;
    const policyVersion = version(this.db);
    const user = findUserByUsername(this.db, username);
    const passwordOk = await verifyPassword(password, user?.passwordHash);
    if (!user || user.disabled || user.pending || !passwordOk) return null;
    return inImmediateTransaction(this.db, () => {
      const current = findUserById(this.db, user.id);
      if (!current || current.disabled || current.pending || current.passwordHash !== user.passwordHash ||
          current.username !== username || policyVersion !== version(this.db) || !enabled(this.db, 'password')) {
        return null;
      }
      return this.issueVerified(current.id, 'password', 'password');
    });
  }

  /** Called after verifying the credential, in the same transaction as its final state check. */
  issueVerified(userId: string, method: Method, credentialId: string, absoluteExpiresAt?: number): LoginSession {
    return inImmediateTransaction(this.db, () => {
      requireMethod(this.db, method);
      const user = findUserById(this.db, userId);
      const now = Date.now();
      if (!user || user.disabled || user.pending || !this.hasCredential(user, method, credentialId) ||
          (absoluteExpiresAt !== undefined && (!Number.isSafeInteger(absoluteExpiresAt) || absoluteExpiresAt <= now))) {
        throw new HttpError(401, 'invalid credentials');
      }
      if (method === 'password') {
        this.db.prepare('UPDATE users SET password_verified_at = ? WHERE id = ?').run(now, userId);
      }
      return this.issue(user, { method, credentialId, absoluteExpiresAt }, now);
    });
  }

  private issue(
    user: User,
    source: { method: Method; credentialId: string; absoluteExpiresAt?: number } |
      { rotatedFrom: string; family: string; absoluteExpiresAt?: number },
    now: number,
  ): LoginSession {
    const accessToken = randomBytes(32).toString("base64url");
    const refreshToken = randomBytes(32).toString("base64url");
    const timestamp = new Date(now).toISOString();
    const rotation = 'rotatedFrom' in source;
    // A token family is the chain of refresh rotations derived from one login.
    // Replaying any consumed refresh token revokes the entire family.
    const family = rotation ? source.family : hash(refreshToken);
    const absolute = source.absoluteExpiresAt ?? Infinity;
    const accessExpiresAt = Math.min(now + this.accessTtlMs, absolute);
    const refreshExpiresAt = Math.min(now + this.refreshTtlMs, absolute);
    if (!rotation) {
      this.db.prepare(`INSERT INTO session_families
        (family, user_id, created_at, method, credential_id, authenticated_at, absolute_expires_at, public_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(family, user.id, timestamp, source.method, source.credentialId, now,
          source.absoluteExpiresAt ?? null, randomBytes(16).toString('base64url'));
    }
    const insert = this.db.prepare(`INSERT INTO sessions
      (token_hash, user_id, kind, expires_at, created_at, rotated_from, family)
      VALUES (?, ?, ?, ?, ?, ?, ?)`);
    insert.run(hash(accessToken), user.id, "access", accessExpiresAt, timestamp, null, family);
    insert.run(hash(refreshToken), user.id, "refresh", refreshExpiresAt, timestamp,
      rotation ? source.rotatedFrom : null, family);
    return { accessToken, refreshToken, accessExpiresInMs: accessExpiresAt - now, user: publicUser(user) };
  }

  private hasCredential(user: User, method: Method, credentialId: string): boolean {
    if (method === 'password') return credentialId === 'password' && Boolean(user.passwordHash);
    const table = method === 'passkey' ? 'user_passkeys' : 'user_oidc_identities';
    return Boolean(this.db.prepare(`SELECT 1 FROM ${table} WHERE id = ? AND user_id = ?`).get(credentialId, user.id));
  }

  private familyUser(row: SessionFamily, now: number): User | null {
    if (!enabled(this.db, row.method) || (row.absolute_expires_at !== null && row.absolute_expires_at <= now)) return null;
    const user = findUserById(this.db, row.user_id);
    return user && !user.disabled && !user.pending && this.hasCredential(user, row.method, row.credential_id) ? user : null;
  }

  authenticate(token: string | undefined): User | null {
    return this.authenticateSession(token)?.user ?? null;
  }

  /** Media resources use the same identity as the shelf, with the family retained for ownership checks. */
  authenticateSession(token: string | undefined): AuthenticatedSession | null {
    if (!token) return null;
    const tokenHash = hash(token);
    const row = this.db.prepare(`SELECT f.*, s.expires_at FROM sessions s
      JOIN session_families f ON f.family=s.family AND f.user_id=s.user_id
      WHERE s.token_hash = ? AND s.kind = 'access'`).get(tokenHash) as StoredSession | undefined;
    if (!row) return null;
    const now = Date.now();
    if (row.expires_at <= now) {
      this.db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(tokenHash);
      return null;
    }
    const user = this.familyUser(row, now);
    return user ? { user, family: row.family } : null;
  }

  /**
   * Single-use refresh rotation. If a consumed refresh token is replayed,
   * revoke every session in its family (including all later successors).
   */
  rotate(refreshToken: string): LoginSession | null {
    const tokenHash = hash(refreshToken);
    return inImmediateTransaction(this.db, () => {
      const row = this.db.prepare(`SELECT f.*, s.expires_at FROM sessions s
        JOIN session_families f ON f.family=s.family AND f.user_id=s.user_id
        WHERE s.token_hash = ? AND s.kind = 'refresh'`).get(tokenHash) as StoredSession | undefined;
      if (!row) {
        this.revokeFamily(tokenHash);
        return null;
      }
      const now = Date.now();
      const user = this.familyUser(row, now);
      if (row.expires_at <= now || !user) {
        this.revokeFamilyById(row.family);
        return null;
      }
      const familyExpiresAt = Math.min(now + this.refreshTtlMs, row.absolute_expires_at ?? Infinity);
      this.db.prepare(`INSERT INTO session_consumed_refresh
        (token_hash, family, user_id, expires_at, consumed_at)
        VALUES (?, ?, ?, ?, ?)`).run(
          tokenHash, row.family, row.user_id, familyExpiresAt, new Date(now).toISOString(),
        );
      this.db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(tokenHash);
      const issued = this.issue(user, {
        rotatedFrom: tokenHash, family: row.family, absoluteExpiresAt: row.absolute_expires_at ?? undefined,
      }, now);
      // Keep every consumed token in this family detectable for as long as the
      // family itself can still be refreshed.
      this.db.prepare("UPDATE session_consumed_refresh SET expires_at = ? WHERE family = ?")
        .run(familyExpiresAt, row.family);
      return issued;
    });
  }

  logout(accessToken: string | undefined, refreshToken?: string): void {
    if (!accessToken && !refreshToken) return;
    inImmediateTransaction(this.db, () => {
      // Preserve access-based logout even if the access token has expired.
      const access = accessToken ? this.db.prepare("SELECT family FROM sessions WHERE token_hash = ?")
        .get(hash(accessToken)) as { family: string } | undefined : undefined;
      // Access rows may already have been pruned. A refresh token (including
      // one consumed by a concurrent rotation) still identifies the login.
      const refreshHash = refreshToken ? hash(refreshToken) : undefined;
      const refresh = refreshHash ? this.db.prepare(`SELECT family FROM sessions WHERE token_hash = ? AND kind = 'refresh'
        UNION ALL SELECT family FROM session_consumed_refresh WHERE token_hash = ?`)
        .get(refreshHash, refreshHash) as { family: string } | undefined : undefined;
      // Conflicting credentials must not revoke either family: retrying the
      // same request after revoking one could otherwise revoke the other.
      if (access && refresh && access.family !== refresh.family) return;
      const family = access?.family ?? refresh?.family;
      if (family) this.revokeFamilyById(family);
    });
  }

  private revokeFamily(consumedHash: string): void {
    const consumed = this.db.prepare("SELECT family FROM session_consumed_refresh WHERE token_hash = ?")
      .get(consumedHash) as { family: string } | undefined;
    if (consumed) this.revokeFamilyById(consumed.family);
  }

  private revokeFamilyById(family: string): number {
    const removedSessions = Number(this.db.prepare("DELETE FROM sessions WHERE family = ?").run(family).changes);
    this.db.prepare("DELETE FROM session_consumed_refresh WHERE family = ?").run(family);
    this.db.prepare("DELETE FROM session_families WHERE family = ?").run(family);
    this.onFamilyRevoked?.(family);
    return removedSessions;
  }

  /** Revoke all families matching the supplied scope, including their rotated tokens and media sessions. */
  revokeMatching({ userId, method, credentialId, family }: SessionMatch): void {
    inImmediateTransaction(this.db, () => {
      const conditions = [];
      const values: string[] = [];
      for (const [column, value] of [
        ['user_id', userId], ['method', method], ['credential_id', credentialId], ['family', family],
      ] as const) {
        if (value === undefined) continue;
        conditions.push(`${column} = ?`);
        values.push(value);
      }
      const where = conditions.length ? ` WHERE ${conditions.join(' AND ')}` : '';
      const families = this.db.prepare(`SELECT family FROM session_families${where}`).all(...values) as Array<{ family: string }>;
      for (const row of families) this.revokeFamilyById(row.family);
    });
  }

  /** Count each login once while it can still authenticate or refresh. */
  activeSessionCounts(now = Date.now()): Map<string, number> {
    const rows = this.db.prepare(`SELECT f.user_id, COUNT(*) AS count
      FROM session_families f JOIN users u ON u.id = f.user_id AND u.disabled = 0 AND u.pending = 0
      WHERE (f.absolute_expires_at IS NULL OR f.absolute_expires_at > ?)
      AND f.method IN (SELECT value FROM json_each(?))
      AND (
        (f.method = 'password' AND f.credential_id = 'password' AND u.password_hash IS NOT NULL AND u.password_hash <> '')
        OR (f.method = 'passkey' AND EXISTS (SELECT 1 FROM user_passkeys k WHERE k.id = f.credential_id AND k.user_id = u.id))
        OR (f.method = 'oidc' AND EXISTS (SELECT 1 FROM user_oidc_identities i WHERE i.id = f.credential_id AND i.user_id = u.id))
      )
      AND EXISTS (
        SELECT 1 FROM sessions s WHERE s.family = f.family AND s.user_id = f.user_id
          AND s.kind IN ('access', 'refresh') AND s.expires_at > ?
      ) GROUP BY f.user_id`).all(now, JSON.stringify(methods(this.db)), now) as Array<{ user_id: string; count: number }>;
    return new Map(rows.map(({ user_id, count }) => [user_id, count]));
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
          SELECT family FROM session_families
        ) AS known
        WHERE NOT EXISTS (
          SELECT 1 FROM sessions live JOIN session_families f ON f.family = live.family AND f.user_id = live.user_id
          WHERE live.family = known.family AND live.expires_at > ?
            AND (f.absolute_expires_at IS NULL OR f.absolute_expires_at > ?)
        )`).all(now, now) as Array<{ family: string }>;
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

function inImmediateTransaction<T>(db: DatabaseSync, work: () => T): T {
  return db.isTransaction ? work() : withImmediateTransaction(db, work);
}

function hash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** Called in the same transaction as a credential reset or account suspension. */
export function revokeUserSessions(db: DatabaseSync, userId: string): void {
  inImmediateTransaction(db, () => {
    const families = db.prepare(`
      SELECT family FROM sessions WHERE user_id = ?
      UNION
      SELECT family FROM session_consumed_refresh WHERE user_id = ?
      UNION
      SELECT family FROM session_families WHERE user_id = ?
    `).all(userId, userId, userId) as Array<{ family: string }>;
    db.prepare("DELETE FROM sessions WHERE user_id = ?").run(userId);
    db.prepare("DELETE FROM session_consumed_refresh WHERE user_id = ?").run(userId);
    db.prepare("DELETE FROM session_families WHERE user_id = ?").run(userId);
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
