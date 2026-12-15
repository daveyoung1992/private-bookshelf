import type { DatabaseSync } from 'node:sqlite';
import type { AudioInventory } from './audio-inventory.ts';
import { atomic } from './reading-plan-store.ts';

type Event = Parameters<AudioInventory['activity']>[0];
const TTL = 6 * 60_000;

/** Transactional outbox. Producers never read inventory or wait for an audio worker. */
export class InventoryEvents {
  private readonly db: DatabaseSync;
  private readonly consume: (event: Event) => void;
  private timer?: NodeJS.Timeout;
  private closed = false;

  constructor(db: DatabaseSync, consume: (event: Event) => void) {
    this.db = db;
    this.consume = consume;
    db.exec(`CREATE TABLE IF NOT EXISTS audio_inventory_events (
      id INTEGER PRIMARY KEY, book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, session_id TEXT NOT NULL,
      sequence INTEGER NOT NULL, payload TEXT NOT NULL, observed_at INTEGER NOT NULL,
      UNIQUE(book_id,user_id,session_id,sequence)
    )`);
  }

  publish(event: Event) {
    this.db.prepare(`INSERT INTO audio_inventory_events(book_id,user_id,session_id,sequence,payload,observed_at)
      VALUES(?,?,?,?,?,?) ON CONFLICT(book_id,user_id,session_id,sequence) DO NOTHING`)
      .run(event.book_id, event.user_id, event.session_id, event.sequence, JSON.stringify(event), Date.now());
    this.wake();
  }

  private wake(delay = 0) {
    if (this.timer || this.closed) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.drain();
    }, delay);
    this.timer.unref();
  }

  /** Consume and acknowledge together. Another book can progress even if one consumer fails. */
  drain() {
    if (this.closed) return;
    try {
      const rows = this.db.prepare('SELECT id FROM audio_inventory_events ORDER BY id LIMIT 32').all();
      const failed = new Set<string>();
      for (const { id } of rows) {
        let book = '';
        try {
          atomic(this.db, () => {
            const row = this.db.prepare('SELECT book_id,payload,observed_at FROM audio_inventory_events WHERE id=?').get(id);
            if (!row) return;
            book = String(row.book_id);
            if (failed.has(book)) return;
            if (Number(row.observed_at) > Date.now() - TTL) this.consume(JSON.parse(String(row.payload)));
            this.db.prepare('DELETE FROM audio_inventory_events WHERE id=?').run(id);
          });
        } catch { failed.add(book); }
      }
      if (failed.size || rows.length === 32) this.wake(failed.size ? 1000 : 0);
    } catch { this.wake(1000); }
  }

  close() {
    this.closed = true;
    clearTimeout(this.timer);
  }
}
