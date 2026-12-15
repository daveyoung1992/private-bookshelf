import { randomUUID } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { withImmediateTransaction } from '../db.ts';

type Binding = { userId: string; bookId: string; ordinal: number };
type Observation = Binding & {
  id: string; source: 'shared' | 'live'; at: number; serverMs: number; attempts: string[];
  buffer: number | null; queueMs: number | null; manifest?: string; range?: {source: string; start: number; end: number};
};

/** Records metadata off the response path. A delivery ID grants no ability to read media. */
export class QualityDeliveries {
  private db: DatabaseSync;
  private pending: Observation[] = [];
  private timer?: NodeJS.Timeout;
  private closed = false;
  constructor(db: DatabaseSync) {
    this.db = db;
    db.exec(`CREATE TABLE IF NOT EXISTS playback_quality_deliveries (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE, chapter_ordinal INTEGER NOT NULL,
      created_at INTEGER NOT NULL, server_ms INTEGER NOT NULL, queue_ms INTEGER, synthesis_ms INTEGER,
      server_buffer_ms INTEGER, attempt_ids TEXT, account_id TEXT, source TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS quality_delivery_age ON playback_quality_deliveries(created_at);
    CREATE INDEX IF NOT EXISTS quality_delivery_book ON playback_quality_deliveries(book_id,user_id,chapter_ordinal,created_at);`);
  }

  observe(res: ServerResponse, target: Binding, start = performance.now()) {
    const id = randomUUID();
    res.setHeader('X-PBS-Delivery-Id', id);
    const item: Observation = { ...target, id, source: 'live', at: Date.now(), attempts: [],
      serverMs: 0, queueMs: null, buffer: null };
    let captured = false;
    let queuedAt: number | undefined;
    const capture = () => {
      if (captured || this.closed || this.pending.length >= 512) return;
      captured = true;
      item.serverMs = Math.max(0, Math.round(performance.now() - start));
      this.pending.push(item);
      if (!this.timer) this.timer = setTimeout(() => this.flush(), 50).unref();
    };
    res.once('finish', capture);
    res.once('close', capture);
    return {
      id,
      queue: () => { queuedAt = performance.now(); },
      dispatch: (attempt: string) => {
        if (item.attempts.length >= 3 || item.attempts.includes(attempt)) return;
        if (queuedAt !== undefined && !item.attempts.length) item.queueMs = Math.max(0, Math.round(performance.now() - queuedAt));
        item.attempts.push(attempt);
      },
      shared: () => { item.source = 'shared'; },
      chapter: (ms: number) => { item.source = 'shared'; item.buffer = Math.max(0, Math.floor(ms)); },
      clip: (manifest: string, source: string, start: number, end: number) => {
        item.manifest = manifest; item.range = { source, start, end };
      },
    };
  }

  private insert(item: Observation) {
    const db = this.db;
    const attempts = item.attempts.length ? db.prepare(`SELECT id,account_id,latency_ms FROM managed_tts_attempts
      WHERE book_id=? AND id IN (SELECT value FROM json_each(?)) ORDER BY dispatched_at,rowid`)
      .all(item.bookId, JSON.stringify(item.attempts)) : [];
    const synthesisMs = attempts.length && attempts.every(a => typeof a.latency_ms === 'number')
      ? attempts.reduce((sum,a) => sum + Number(a.latency_ms), 0) : null;
    let buffer = item.buffer;
    const position = item.manifest && item.range ? db.prepare(`SELECT position FROM tts_manifest_entries
      WHERE manifest_id=? AND source=? AND start=? AND end=?`)
      .get(item.manifest, item.range.source, item.range.start, item.range.end)?.position : null;
    if (item.manifest && typeof position === 'number') {
      // Only a bounded, contiguous prefix of verified WAV metadata. Never read audio files for telemetry.
      const rows = db.prepare(`SELECT e.position,e.state,md.data_length FROM tts_manifest_entries e
        LEFT JOIN shared_audio_media_metadata md ON md.hash=e.object_hash AND md.status='ready'
        WHERE e.manifest_id=? AND e.position>=? ORDER BY e.position LIMIT 128`).all(item.manifest, position);
      let bytes = 0;
      for (const [offset,row] of rows.entries()) {
        if (row.position !== position + offset || row.state !== 'ready' || typeof row.data_length !== 'number') break;
        bytes += row.data_length;
      }
      if (bytes) buffer = Math.floor(bytes / 48);
    }
    db.prepare(`INSERT OR IGNORE INTO playback_quality_deliveries
      (id,user_id,book_id,chapter_ordinal,created_at,server_ms,queue_ms,synthesis_ms,server_buffer_ms,attempt_ids,account_id,source)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(item.id,item.userId,item.bookId,item.ordinal,item.at,item.serverMs,item.queueMs,
        synthesisMs,buffer,JSON.stringify(attempts.map(a => a.id)),attempts.at(-1)?.account_id ?? null,item.source);
  }

  flush() {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.pending.length) return;
    const batch = this.pending.splice(0, 32);
    try {
      withImmediateTransaction(this.db, () => {
        for (const item of batch) {
          try { this.insert(item); } catch { /* Deleted users and missing metadata cannot break other deliveries. */ }
        }
      });
    } catch { /* Optional evidence can be dropped under contention. */ }
    if (!this.closed && this.pending.length) this.timer = setTimeout(() => this.flush(), 50).unref();
  }

  prune() {
    try {
      this.db.prepare(`DELETE FROM playback_quality_deliveries WHERE id IN
        (SELECT id FROM playback_quality_deliveries WHERE created_at < ? ORDER BY created_at LIMIT 500)`)
        .run(Date.now() - 14 * 86400_000);
    } catch { /* Retry maintenance on the next tick. */ }
  }

  close() {
    this.closed = true;
    this.flush();
  }
}
