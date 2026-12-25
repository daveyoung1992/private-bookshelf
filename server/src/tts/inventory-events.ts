import type { DatabaseSync } from 'node:sqlite';
import type { AudioInventory } from './audio-inventory.ts';
import { atomic } from './reading-plan-store.ts';

type Event = Parameters<AudioInventory['activity']>[0];
const TTL = 6 * 60_000;
const PROGRESS_RETENTION = 24 * 60 * 60_000;
type Consumer = (event: Event, pausedAt?: number) => void;

/** Transactional outbox. Producers never read inventory or wait for an audio worker. */
export class InventoryEvents {
  private readonly db: DatabaseSync;
  private readonly consume: Consumer;
  private timer?: NodeJS.Timeout;
  private closed = false;

  constructor(db: DatabaseSync, consume: Consumer) {
    this.db = db;
    this.consume = consume;
    db.exec(`CREATE TABLE IF NOT EXISTS audio_inventory_events (
      id INTEGER PRIMARY KEY, book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, session_id TEXT NOT NULL,
      sequence INTEGER NOT NULL, payload TEXT NOT NULL, observed_at INTEGER NOT NULL,
      UNIQUE(book_id,user_id,session_id,sequence)
    )`);
  }

  /** Rebuild missing demand only from recent, authorized playback reports. An opened lease alone is insufficient. */
  recoverPlayback() {
    const now = Date.now();
    atomic(this.db, () => {
      const rows = this.db.prepare(`WITH heard AS (
        SELECT book_id,user_id,session_id,ordinal,content_version,cast_revision_id,revision AS sequence,touched,state
          FROM listening_progress WHERE touched BETWEEN ? AND ?
        UNION ALL
        SELECT p.book_id,p.user_id,p.id,c.chapter_ordinal,c.content_version,c.cast_revision_id,0,p.touched,c.state
          FROM media_processes p JOIN media_chapters c ON c.process_id=p.id AND p.current_key='media:'||c.sid
          WHERE p.closed=0 AND c.expires>? AND c.state='playing' AND c.played_ms>0 AND p.touched>?
            AND NOT EXISTS (SELECT 1 FROM listening_progress l WHERE l.book_id=p.book_id AND l.user_id=p.user_id AND l.session_id=p.id)
      ), latest AS (
        SELECT *,row_number() OVER (PARTITION BY book_id,user_id ORDER BY touched DESC,sequence DESC) AS rank FROM heard
      ) SELECT h.book_id,h.user_id,h.session_id,h.ordinal,h.content_version,h.cast_revision_id,h.sequence,h.touched,h.state
        FROM latest h JOIN book_cast_revisions r ON r.book_id=h.book_id AND r.state='published'
          AND r.id=h.cast_revision_id AND r.content_version=h.content_version
        WHERE h.rank=1 AND ((h.state='playing' AND h.touched>?) OR (h.state='paused' AND (h.sequence>1
          OR EXISTS (SELECT 1 FROM listening_clips c JOIN tts_audio_manifests m ON m.id=c.manifest_id
            WHERE c.book_id=h.book_id AND c.user_id=h.user_id AND c.session_id=h.session_id
              AND m.cast_revision_id=h.cast_revision_id AND m.chapter_ordinal=h.ordinal)
          OR EXISTS (SELECT 1 FROM media_chapters c WHERE c.process_id=h.session_id AND c.played_ms>0
            AND c.cast_revision_id=h.cast_revision_id AND c.chapter_ordinal=h.ordinal))))
          AND NOT EXISTS (SELECT 1 FROM audio_inventory_books i WHERE i.book_id=h.book_id
            AND i.content_version=h.content_version AND i.cast_revision_id=h.cast_revision_id)
        ORDER BY h.touched`).all(now - PROGRESS_RETENTION, now, now, now - TTL, now - TTL);
      for (const { touched, ...row } of rows) {
        const event = { ...row, rate: 1, played_ms: 0 } as Event;
        // Pauses are historical positions, never fresh activity or a reason to extend a lease.
        if (event.state === 'paused') this.consume(event, Number(touched));
        else this.publish(event, Number(touched));
      }
    });
  }

  publish(event: Event, observedAt = Date.now()) {
    this.db.prepare(`INSERT INTO audio_inventory_events(book_id,user_id,session_id,sequence,payload,observed_at)
      VALUES(?,?,?,?,?,?) ON CONFLICT(book_id,user_id,session_id,sequence) DO NOTHING`)
      .run(event.book_id, event.user_id, event.session_id, event.sequence, JSON.stringify(event), observedAt);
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
