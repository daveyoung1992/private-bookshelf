import type { DatabaseSync } from 'node:sqlite';

/** Shared authentication tables. This module has no dependencies on authentication services. */
export function ensureAuthSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS auth_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      version INTEGER NOT NULL DEFAULT 1,
      methods TEXT NOT NULL DEFAULT '["password"]',
      target TEXT,
      started_at INTEGER,
      started_by TEXT,
      auto_redirect INTEGER NOT NULL DEFAULT 0 CHECK (auto_redirect IN (0, 1)),
      auto_approve INTEGER NOT NULL DEFAULT 0 CHECK (auto_approve IN (0, 1))
    );
    INSERT OR IGNORE INTO auth_settings (id) VALUES (1);
    CREATE TABLE IF NOT EXISTS user_passkeys (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      public_key BLOB NOT NULL,
      counter INTEGER NOT NULL,
      transports TEXT NOT NULL,
      device_type TEXT NOT NULL,
      backed_up INTEGER NOT NULL CHECK (backed_up IN (0, 1)),
      name TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      last_used_at INTEGER,
      rp_id TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS user_passkeys_user_idx ON user_passkeys(user_id);
    CREATE TABLE IF NOT EXISTS user_oidc_identities (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      issuer TEXT NOT NULL,
      subject TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      last_used_at INTEGER,
      UNIQUE (issuer, subject)
    );
    CREATE INDEX IF NOT EXISTS user_oidc_identities_user_idx ON user_oidc_identities(user_id);
    CREATE TABLE IF NOT EXISTS session_consumed_refresh (
      token_hash TEXT PRIMARY KEY,
      family TEXT NOT NULL,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL,
      consumed_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS session_consumed_refresh_family_idx ON session_consumed_refresh(family);
    CREATE INDEX IF NOT EXISTS session_consumed_refresh_expires_idx ON session_consumed_refresh(expires_at);
    CREATE TABLE IF NOT EXISTS session_families (
      family TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL,
      method TEXT NOT NULL CHECK (method IN ('password', 'passkey', 'oidc')),
      credential_id TEXT NOT NULL,
      authenticated_at INTEGER NOT NULL,
      absolute_expires_at INTEGER,
      public_id TEXT NOT NULL UNIQUE
    );
    CREATE INDEX IF NOT EXISTS session_families_user_idx ON session_families(user_id);
    CREATE INDEX IF NOT EXISTS session_families_credential_idx ON session_families(method, credential_id);
  `);
}
