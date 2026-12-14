import type { DatabaseSync } from 'node:sqlite';
import { findUserById, withImmediateTransaction } from '../db.ts';
import type { AudioJobs } from './audio-jobs.ts';
import type { BookCastSharedToken } from './book-cast.ts';
import type { SharedAudio, SharedAudioChapter, SharedAudioInheritanceScope } from './shared-audio.ts';

export type CastAudioRevision = BookCastSharedToken & { book_id: string } &
  Pick<SharedAudioChapter, 'plan_revision_id' | 'manifest_id' | 'format'>;
type LegacyRevision = CastAudioRevision & { content_hash: string };

/** Each publication inherits once so an intentional regeneration cannot be undone at startup. */
export class CastAudioLineage {
  readonly #db: DatabaseSync;
  readonly #store: SharedAudio;

  constructor(db: DatabaseSync, store: SharedAudio) {
    this.#db = db;
    this.#store = store;
    db.exec(`CREATE TABLE IF NOT EXISTS cast_audio_lineage (
      cast_revision_id TEXT PRIMARY KEY
    )`);
  }

  publish(next: CastAudioRevision, previous: CastAudioRevision | null | undefined,
    regeneration?: SharedAudioInheritanceScope): void {
    if (next.manifest_id === undefined && next.plan_revision_id === undefined &&
        previous && previous.manifest_id === undefined && previous.plan_revision_id === undefined &&
        previous.book_id === next.book_id && previous.content_version === next.content_version &&
        previous.analysis_revision_id === next.analysis_revision_id && previous.cast_revision_id !== next.cast_revision_id) {
      this.#store.inheritRevision(next, [previous.cast_revision_id], regeneration);
    }
    this.#record(next.cast_revision_id);
  }

  /** Recover publications made before cache inheritance was available. */
  recover(audioJobs: AudioJobs): void {
    const rows = this.#db.prepare(`SELECT r.book_id, r.id AS cast_revision_id, r.content_version,
      r.content_hash, r.analysis_revision_id FROM book_cast_revisions r JOIN books b ON b.id = r.book_id
      WHERE r.state = 'published' AND b.content_hash = r.content_hash AND b.content_version = r.content_version
        AND NOT EXISTS (SELECT 1 FROM cast_audio_lineage l WHERE l.cast_revision_id = r.id)`)
      .all() as LegacyRevision[];
    for (const row of rows) {
      try {
        withImmediateTransaction(this.#db, () => {
          const sources = this.#db.prepare(`SELECT cast_revision_id FROM audio_jobs WHERE book_id = ?
            AND content_version = ? AND content_hash = ? AND analysis_revision_id = ? AND cast_revision_id <> ?
            GROUP BY cast_revision_id ORDER BY max(rowid) DESC`)
            .all(row.book_id, row.content_version, row.content_hash, row.analysis_revision_id, row.cast_revision_id) as { cast_revision_id: string }[];
          if (sources.length) this.#store.inheritRevision(row, sources.map(({ cast_revision_id }) => cast_revision_id));
          this.#record(row.cast_revision_id);
        });
        const request = this.#db.prepare(`SELECT requested_by FROM audio_jobs WHERE book_id = ? AND cast_revision_id = ?
          AND json_extract(selection_json, '$.kind') = 'all' ORDER BY rowid DESC LIMIT 1`)
          .get(row.book_id, row.cast_revision_id) as { requested_by: string } | undefined;
        const admin = request && findUserById(this.#db, request.requested_by);
        if (admin?.role === 'admin' && !admin.disabled) audioJobs.ensureAutomatic(admin, row.book_id, { recover: true });
      } catch {
        console.warn('[private-bookshelf] existing cast audio could not be reconciled');
      }
    }
  }

  #record(revision: string): void {
    this.#db.prepare('INSERT OR IGNORE INTO cast_audio_lineage VALUES (?)').run(revision);
  }
}
