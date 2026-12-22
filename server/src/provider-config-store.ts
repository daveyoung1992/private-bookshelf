import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, linkSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

export type ProviderKind = 'ai' | 'tts';
const configTables = ['provider_configs', 'provider_usage_configs', 'auth_oidc_config'] as const;
const memoryKeys = new WeakMap<DatabaseSync, Buffer>();
type StoredKind = ProviderKind | 'oidc';
type ConfigTable = typeof configTables[number];
type StoredConfig = { id: string; config: string; credential: string | null; credential_cleared: number };
export type ProviderConfig = { id: string; config: unknown; credential: string | null | undefined };

export const providerKeyPath = (dbPath: string) => `${resolve(dbPath)}.providers.key`;

/** Store configuration in the bookshelf database. Keep its encryption key outside SQLite. */
export class ProviderConfigStore {
  readonly #db: DatabaseSync;
  readonly #keyPath: string | null;
  readonly #table: ConfigTable;
  #key?: Buffer;

  constructor(db: DatabaseSync, dbPath: string, purpose: 'connection' | 'usage' | 'oidc' = 'connection') {
    this.#db = db;
    this.#table = purpose === 'oidc' ? 'auth_oidc_config' : purpose === 'usage' ? 'provider_usage_configs' : 'provider_configs';
    this.#keyPath = dbPath === ':memory:' ? null : providerKeyPath(dbPath);
    db.exec(`CREATE TABLE IF NOT EXISTS ${this.#table} (
      kind TEXT NOT NULL CHECK (kind IN (${purpose === 'oidc' ? "'oidc'" : "'ai', 'tts'"})),
      id TEXT NOT NULL,
      config TEXT NOT NULL,
      credential TEXT,
      credential_cleared INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (kind, id)
    )`);
  }

  list(kind: StoredKind): ProviderConfig[] {
    const rows = this.#db.prepare(`SELECT id,config,credential,credential_cleared FROM ${this.#table} WHERE kind=? ORDER BY rowid`)
      .all(kind) as StoredConfig[];
    return rows.map((row) => this.#read(kind, row));
  }

  get(kind: StoredKind, id: string): ProviderConfig | null {
    const row = this.#db.prepare(`SELECT id,config,credential,credential_cleared FROM ${this.#table} WHERE kind=? AND id=?`)
      .get(kind, id) as StoredConfig | undefined;
    return row ? this.#read(kind, row) : null;
  }

  /** Undefined preserves the previous key. Null explicitly clears it. */
  set(kind: StoredKind, id: string, config: unknown, credential?: string | null): void {
    const serialized = JSON.stringify(config);
    if (typeof serialized !== 'string' || Buffer.byteLength(serialized) > 4 * 1024 * 1024) {
      throw new Error('invalid provider configuration size');
    }
    if (typeof credential === 'string' && (!/^[\x21-\x7e]+$/u.test(credential) || credential.length > 4096)) {
      throw new Error('invalid provider credential');
    }
    if (credential === undefined) {
      this.#db.prepare(`INSERT INTO ${this.#table} (kind,id,config) VALUES (?,?,?)
        ON CONFLICT (kind,id) DO UPDATE SET config=excluded.config`).run(kind, id, serialized);
      return;
    }
    const encrypted = credential === null ? null : this.#seal(kind, id, credential);
    this.#db.prepare(`INSERT INTO ${this.#table} (kind,id,config,credential,credential_cleared) VALUES (?,?,?,?,?)
      ON CONFLICT (kind,id) DO UPDATE SET config=excluded.config, credential=excluded.credential,
        credential_cleared=excluded.credential_cleared`).run(kind, id, serialized, encrypted, Number(credential === null));
  }

  #read(kind: StoredKind, row: StoredConfig): ProviderConfig {
    const credential = row.credential !== null ? this.#unseal(kind, row.id, row.credential)
      : row.credential_cleared ? null : undefined;
    return { id: row.id, config: JSON.parse(row.config), credential };
  }

  #seal(kind: StoredKind, id: string, credential: string): string {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#encryptionKey(true), nonce);
    cipher.setAAD(this.#credentialContext(kind, id));
    const ciphertext = Buffer.concat([cipher.update(credential, 'utf8'), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString('base64');
  }

  #unseal(kind: StoredKind, id: string, encrypted: string): string {
    const key = this.#encryptionKey(false);
    try {
      const bytes = Buffer.from(encrypted, 'base64');
      const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
      decipher.setAAD(this.#credentialContext(kind, id));
      decipher.setAuthTag(bytes.subarray(12, 28));
      return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8');
    } catch {
      throw new Error('provider credentials could not be decrypted');
    }
  }

  #credentialContext(kind: StoredKind, id: string): Buffer {
    return Buffer.from(JSON.stringify(this.#table === 'provider_configs' ? [kind, id] : [this.#table, kind, id]));
  }

  #encryptionKey(create: boolean): Buffer {
    if (this.#key) return this.#key;
    if (!this.#keyPath) {
      const key = memoryKeys.get(this.#db);
      if (key) return this.#key = key;
      if (!create) throw new Error('provider credential encryption key is missing');
      this.#key = randomBytes(32);
      memoryKeys.set(this.#db, this.#key);
      return this.#key;
    }
    try { return this.#key = readKey(this.#keyPath); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('provider credential encryption key could not be read');
      if (!create || configTables.some((table) =>
        this.#db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table) &&
        this.#db.prepare(`SELECT 1 FROM ${table} WHERE credential IS NOT NULL LIMIT 1`).get())) {
        throw new Error('provider credential encryption key is missing');
      }
    }
    const temporary = `${this.#keyPath}.${randomUUID()}.key`;
    try {
      writeFileSync(temporary, randomBytes(32), { mode: 0o600, flag: 'wx', flush: true });
      try { linkSync(temporary, this.#keyPath); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
      return this.#key = readKey(this.#keyPath);
    } catch {
      throw new Error('provider credential encryption key could not be initialized');
    } finally {
      try { unlinkSync(temporary); } catch { /* The persistent key has already been installed or was never written. */ }
    }
  }
}

function readKey(path: string): Buffer {
  const file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(file);
    if (!stat.isFile() || stat.size !== 32 || (stat.mode & 0o077) !== 0) throw new Error('invalid provider encryption key');
    const key = readFileSync(file);
    if (key.length !== 32) throw new Error('invalid provider encryption key');
    return key;
  } finally { closeSync(file); }
}
