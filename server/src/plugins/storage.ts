import type { DatabaseSync } from 'node:sqlite';
import { withImmediateTransaction } from '../db.ts';
import { HttpError } from '../routes/io.ts';
import type { LegacyRecords, PluginStorage } from './sdk.ts';

export function prepareStorage(db: DatabaseSync, plugin: string, legacy?: LegacyRecords) {
  db.exec(`CREATE TABLE IF NOT EXISTS plugin_records (
    id INTEGER PRIMARY KEY, plugin TEXT NOT NULL,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    data TEXT NOT NULL CHECK(json_valid(data))
  );
  CREATE INDEX IF NOT EXISTS plugin_records_scope ON plugin_records(plugin,user_id,book_id,id);`);
  if (!legacy) return;
  // A package may import its own rows once. It supplies identifiers only, never SQL.
  const { table, fields } = legacy;
  if (!/^plugin_[a-z0-9_]+$/.test(table) || table === 'plugin_records' || !fields.length ||
      fields.some(key => !/^[a-z][a-z0-9_]*$/.test(key))) throw new Error('Invalid legacy record schema');
  withImmediateTransaction(db, () => {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table)) return;
    db.exec(`CREATE TABLE IF NOT EXISTS plugin_imports (
      plugin TEXT NOT NULL, source TEXT NOT NULL, PRIMARY KEY(plugin,source)
    )`);
    if (!db.prepare('INSERT OR IGNORE INTO plugin_imports VALUES(?,?)').run(plugin, table).changes) return;
    const columns = fields.map(key => `'${key}', "${key}"`).join(',');
    db.prepare(`INSERT INTO plugin_records(plugin,user_id,book_id,data)
      SELECT plugin,user_id,book_id,json_object(${columns}) FROM "${table}" WHERE plugin=? ORDER BY id`).run(plugin);
  });
}

export function scopedStorage(db: DatabaseSync, scope: readonly [string, string, string], check: () => void,
  writing: boolean): { api: PluginStorage; commit(): void } {
  const pending: string[] = [];
  return {
    api: {
      recent(limit) {
        check();
        if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new RangeError('Invalid record count');
        return db.prepare(`SELECT data FROM plugin_records WHERE plugin=? AND user_id=? AND book_id=?
          ORDER BY id DESC LIMIT ?`).all(...scope, limit).reverse().map(row => JSON.parse(String(row.data)));
      },
      append(value) {
        check();
        if (!writing) throw new HttpError(403, 'read only');
        const data = JSON.stringify(value);
        if (pending.length >= 16 || Buffer.byteLength(data) > 128 * 1024) throw new HttpError(413, 'record too large');
        pending.push(data);
      },
    },
    commit() {
      if (!pending.length) return;
      withImmediateTransaction(db, () => {
        check();
        const insert = db.prepare('INSERT INTO plugin_records(plugin,user_id,book_id,data) VALUES(?,?,?,?)');
        for (const data of pending) insert.run(...scope, data);
      });
    },
  };
}
