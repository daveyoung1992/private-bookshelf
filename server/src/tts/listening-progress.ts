import type { DatabaseSync } from 'node:sqlite';
import type { InventoryEvents } from './inventory-events.ts';
import { PlanConflict } from './reading-plan-store.ts';

export type ListeningTarget = {
  book_id: string; content_version: number; cast_revision_id: string; user_id: string;
  session_id: string; ordinal: number;
};
type State = 'playing' | 'paused' | 'completed' | 'ended';
type Input = Record<string, unknown>;
const invalid = () => new PlanConflict('invalid_playback', 400);
const nonnegative = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
const validRate = (rate: unknown): rate is number => typeof rate === 'number' && Number.isFinite(rate) && rate >= 0.25 && rate <= 5;

/** A media lease has its own sequence. Inventory follows the listening run across leases. */
export class ListeningProgress {
  private readonly db: DatabaseSync;
  private readonly events: Pick<InventoryEvents, 'publish'>;

  constructor(db: DatabaseSync, events: Pick<InventoryEvents, 'publish'>) {
    this.db = db;
    this.events = events;
    db.exec(`CREATE TABLE IF NOT EXISTS listening_progress (
      book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      session_id TEXT NOT NULL, ordinal INTEGER NOT NULL, content_version INTEGER NOT NULL,
      cast_revision_id TEXT NOT NULL, lease TEXT NOT NULL, sequence INTEGER NOT NULL,
      revision INTEGER NOT NULL, state TEXT NOT NULL, touched INTEGER NOT NULL,
      PRIMARY KEY (book_id,user_id,session_id)
    );
    CREATE INDEX IF NOT EXISTS listening_expiry ON listening_progress(touched);
    CREATE TABLE IF NOT EXISTS listening_clips (
      book_id TEXT NOT NULL, user_id TEXT NOT NULL, session_id TEXT NOT NULL,
      manifest_id TEXT NOT NULL, source TEXT NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL,
      PRIMARY KEY(book_id,user_id,session_id,manifest_id,source,start,end),
      FOREIGN KEY(book_id,user_id,session_id) REFERENCES listening_progress ON DELETE CASCADE
    );`);
  }

  prune(before: number) {
    this.db.prepare('DELETE FROM listening_progress WHERE touched < ?').run(before);
  }

  stop(book: string, user: string, session: string) {
    const last = this.db.prepare(`SELECT * FROM listening_progress WHERE book_id=? AND user_id=? AND session_id=?`)
      .get(book, user, session);
    if (!last || last.state === 'ended' || last.state === 'completed') return;
    this.report({ book_id: book, user_id: user, session_id: session, ordinal: Number(last.ordinal),
      content_version: Number(last.content_version), cast_revision_id: String(last.cast_revision_id) },
      String(last.lease), 'ended', { sequence: Number(last.sequence) + 1, played_ms: 0 });
  }

  /** Called inside the authorized activity transaction, never during prefetch or audio delivery. */
  report(target: ListeningTarget, lease: string, state: State, input: Input, segmented = false) {
    const { sequence, rate = 1, remaining_ms, played_ms = 0, cache_hit, clip } = input;
    if (!nonnegative(sequence) || sequence === 0 || !validRate(rate) || !nonnegative(played_ms) ||
        (remaining_ms !== undefined && !nonnegative(remaining_ms)) ||
        (cache_hit !== undefined && typeof cache_hit !== 'boolean')) throw invalid();
    const { book_id, user_id, session_id, ordinal, content_version, cast_revision_id } = target;
    const args = [book_id, user_id, session_id] as const;
    const last = this.db.prepare(`SELECT lease,sequence,touched,state FROM listening_progress
      WHERE book_id=? AND user_id=? AND session_id=?`).get(...args);
    if (last?.lease === lease && Number(last.sequence) >= sequence) return { duplicate: true, covered: false };
    const now = Date.now();
    const elapsed = last?.state === 'playing' ? Math.max(0, now - Number(last.touched)) : 0;
    const delta = Math.min(played_ms, segmented ? Math.min(elapsed + 1000, 360_000) : played_ms);
    const { revision } = this.db.prepare(`INSERT INTO listening_progress
        (book_id,user_id,session_id,ordinal,content_version,cast_revision_id,lease,sequence,revision,state,touched)
        VALUES(?,?,?,?,?,?,?,?,1,?,?) ON CONFLICT(book_id,user_id,session_id) DO UPDATE SET
        ordinal=excluded.ordinal,content_version=excluded.content_version,cast_revision_id=excluded.cast_revision_id,
        lease=excluded.lease,sequence=excluded.sequence,revision=revision+1,state=excluded.state,touched=excluded.touched
        RETURNING revision`).get(...args, ordinal, content_version, cast_revision_id, lease, sequence, state, now)!;
    let covered = false;
    let heardClip: {source: 'text' | 'heading'; start: number; end: number} | undefined;
    if (segmented) {
      const manifest = typeof input.manifest_id === 'string' ? input.manifest_id : '';
      let starts = 0;
      if (clip !== undefined) {
        if (!clip || typeof clip !== 'object') throw invalid();
        const { source, start, end } = clip as Input;
        if ((source !== 'text' && source !== 'heading') || !nonnegative(start) || !nonnegative(end) || end <= start) throw invalid();
        // Only use a position within the currently leased plan. A clipped seek cannot mark an entire segment heard.
        if (this.db.prepare(`SELECT 1 FROM tts_manifest_entries e JOIN tts_audio_manifests m ON m.id=e.manifest_id
          WHERE m.id=? AND m.book_id=? AND m.content_version=? AND m.cast_revision_id=? AND m.chapter_ordinal=?
            AND m.state='active' AND e.source=? AND e.start<=? AND e.end>=?`)
          .get(manifest, book_id, content_version, cast_revision_id, ordinal, source, start, end)) {
          heardClip = { source, start, end };
        }
        starts = Number(this.db.prepare(`INSERT OR IGNORE INTO listening_clips
          SELECT ?,?,?,manifest_id,source,start,end FROM tts_manifest_entries
          WHERE manifest_id=? AND source=? AND start=? AND end=?`).run(...args, manifest, source, start, end).changes);
      }
      if (delta || starts) this.db.prepare(`INSERT INTO shared_audio_playback_usage VALUES(?,?,?,?,?,?)
        ON CONFLICT(book_id,user_id,day,cache_hit) DO UPDATE SET plays=plays+excluded.plays,duration_ms=duration_ms+excluded.duration_ms`)
        .run(book_id, user_id, new Date(now).toISOString().slice(0,10), Number(cache_hit === true), starts, delta);
      if (state === 'completed' && manifest) {
        const coverage = this.db.prepare(`SELECT COUNT(*) AS total,COUNT(c.start) AS heard FROM tts_manifest_entries e
          LEFT JOIN listening_clips c ON c.book_id=? AND c.user_id=? AND c.session_id=? AND c.manifest_id=e.manifest_id
            AND c.source=e.source AND c.start=e.start AND c.end=e.end
          WHERE e.manifest_id=? AND e.source='text'`).get(...args, manifest)!;
        covered = Number(coverage.total) > 0 && coverage.heard === coverage.total;
      }
    }
    // A failed notification must not roll back playback or leave a half-consumed event.
    this.db.exec('SAVEPOINT notify_inventory');
    try {
      this.events.publish({ ...target, sequence: Number(revision), state: state === 'ended' ? 'stopped' : state,
        rate, remaining_ms: typeof remaining_ms === 'number' ? remaining_ms : undefined, played_ms: delta,
        ...(heardClip && { clip: heardClip }) });
      this.db.exec('RELEASE notify_inventory');
    } catch {
      this.db.exec('ROLLBACK TO notify_inventory; RELEASE notify_inventory');
      console.warn('[private-bookshelf] inventory notification deferred until next listening activity');
    }
    return { duplicate: false, covered };
  }
}
