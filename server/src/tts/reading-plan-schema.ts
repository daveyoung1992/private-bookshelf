import type { DatabaseSync } from 'node:sqlite';
import { withImmediateTransaction } from '../db.ts';

/** Constructors of the original stores still own their tables. No file or model IO here. */
export function initReadingPlanSchema(db: DatabaseSync): void {
  const init = () => db.exec(`
    CREATE TABLE IF NOT EXISTS tts_plan_schema(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS tts_reading_plans(
      id TEXT PRIMARY KEY, book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      content_version INTEGER NOT NULL, content_hash TEXT NOT NULL, chapter_ordinal INTEGER NOT NULL,
      chapter_hash TEXT NOT NULL, analysis_revision_id TEXT, rules_version TEXT NOT NULL,
      dictionary_revision_id TEXT, input_digest TEXT NOT NULL, origin TEXT NOT NULL,
      diagnostics_json TEXT NOT NULL, created_at INTEGER NOT NULL,
      UNIQUE(book_id,content_version,content_hash,chapter_ordinal,input_digest)
    );
    CREATE TABLE IF NOT EXISTS tts_reading_parts(
      plan_id TEXT NOT NULL REFERENCES tts_reading_plans(id) ON DELETE CASCADE,
      position INTEGER NOT NULL, source TEXT NOT NULL CHECK(source IN ('text','heading')),
      start INTEGER NOT NULL CHECK(start >= 0), end INTEGER NOT NULL CHECK(end > start),
      character_id TEXT, sentence_start INTEGER NOT NULL, text_hash TEXT NOT NULL,
      pronunciations_json TEXT NOT NULL, part_digest TEXT NOT NULL,
      PRIMARY KEY(plan_id,position), UNIQUE(plan_id,source,start,end)
    );
    CREATE TABLE IF NOT EXISTS tts_plan_heads(
      book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE, content_version INTEGER NOT NULL,
      content_hash TEXT NOT NULL, chapter_ordinal INTEGER NOT NULL,
      plan_id TEXT NOT NULL REFERENCES tts_reading_plans(id), generation INTEGER NOT NULL,
      PRIMARY KEY(book_id,content_version,content_hash,chapter_ordinal)
    );
    CREATE TABLE IF NOT EXISTS tts_plan_history(
      book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      content_version INTEGER NOT NULL, content_hash TEXT NOT NULL, chapter_ordinal INTEGER NOT NULL,
      generation INTEGER NOT NULL, plan_id TEXT NOT NULL REFERENCES tts_reading_plans(id),
      PRIMARY KEY(book_id,content_version,content_hash,chapter_ordinal)
    );
    CREATE TABLE IF NOT EXISTS tts_audio_manifests(
      id TEXT PRIMARY KEY, book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      content_version INTEGER NOT NULL, content_hash TEXT NOT NULL, chapter_ordinal INTEGER NOT NULL,
      plan_id TEXT NOT NULL REFERENCES tts_reading_plans(id), cast_revision_id TEXT NOT NULL,
      format TEXT NOT NULL, storage_chapter_id TEXT NOT NULL UNIQUE,
      state TEXT NOT NULL CHECK(state IN ('active','staging','retained','retired')),
      parent_id TEXT, protect_until INTEGER, retained_ready_json TEXT, created_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS tts_manifest_targets ON tts_audio_manifests
      (book_id,content_version,content_hash,chapter_ordinal,cast_revision_id,format,state)
      WHERE state IN ('active','staging');
    CREATE INDEX IF NOT EXISTS tts_manifest_history ON tts_audio_manifests(book_id,cast_revision_id,chapter_ordinal,state);
    CREATE TABLE IF NOT EXISTS tts_manifest_cast(
      manifest_id TEXT PRIMARY KEY REFERENCES tts_audio_manifests(id) ON DELETE CASCADE,
      narration_voice_id TEXT NOT NULL, assignments_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS tts_manifest_entries(
      manifest_id TEXT NOT NULL REFERENCES tts_audio_manifests(id) ON DELETE CASCADE,
      position INTEGER NOT NULL, source TEXT NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL,
      character_id TEXT, part_digest TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'missing',
      render_digest TEXT, object_hash TEXT, actual_voice_id TEXT, provider TEXT, model_key TEXT,
      applied_digest TEXT, unresolved_count INTEGER NOT NULL DEFAULT 0, skip INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(manifest_id,position), UNIQUE(manifest_id,source,start,end)
    );
    CREATE TABLE IF NOT EXISTS tts_plan_sessions(
      book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, playback_id TEXT NOT NULL,
      mode TEXT NOT NULL, protocol INTEGER NOT NULL, chapter_ordinal INTEGER NOT NULL, content_version INTEGER NOT NULL,
      plan_id TEXT NOT NULL REFERENCES tts_reading_plans(id), manifest_id TEXT, cast_revision_id TEXT,
      temporary_ranges_json TEXT NOT NULL DEFAULT '[]', expires INTEGER NOT NULL,
      PRIMARY KEY(book_id,user_id,playback_id,mode)
    );
    CREATE INDEX IF NOT EXISTS tts_plan_session_expiry ON tts_plan_sessions(expires);
    CREATE TABLE IF NOT EXISTS tts_plan_finished(
      book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, playback_id TEXT NOT NULL,
      manifest_id TEXT NOT NULL REFERENCES tts_audio_manifests(id) ON DELETE CASCADE,
      PRIMARY KEY(book_id,user_id,playback_id,manifest_id)
    );
    CREATE TABLE IF NOT EXISTS tts_plan_diffs(
      id TEXT PRIMARY KEY, book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      created_by TEXT NOT NULL, base_json TEXT NOT NULL, target_json TEXT NOT NULL,
      operations_json TEXT NOT NULL, status TEXT NOT NULL, job_id TEXT UNIQUE, expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS tts_plan_diff_book ON tts_plan_diffs(book_id,status);
    CREATE TABLE IF NOT EXISTS tts_plan_commands(
      actor_id TEXT NOT NULL, book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      operation TEXT NOT NULL, request_id TEXT NOT NULL, input_digest TEXT NOT NULL, result_json TEXT NOT NULL,
      PRIMARY KEY(actor_id,book_id,operation,request_id)
    );
    CREATE TABLE IF NOT EXISTS tts_plan_inheritance(
      cast_revision_id TEXT PRIMARY KEY, book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      previous_id TEXT NOT NULL, scope_json TEXT
    );
    INSERT OR IGNORE INTO tts_plan_schema VALUES (1,datetime('now'));
  `);
  const migrate = () => {
    init();
    if (!db.prepare('PRAGMA table_info(tts_reading_parts)').all().some(c => c.name === 'expression_json')) {
      db.exec('ALTER TABLE tts_reading_parts ADD COLUMN expression_json TEXT');
    }
    db.exec("INSERT OR IGNORE INTO tts_plan_schema VALUES (2,datetime('now'))");
    if (!db.prepare('PRAGMA table_info(tts_reading_parts)').all().some(c => c.name === 'pause_after_ms')) {
      db.exec('ALTER TABLE tts_reading_parts ADD COLUMN pause_after_ms INTEGER CHECK(pause_after_ms IN (200,600))');
    }
    db.exec("INSERT OR IGNORE INTO tts_plan_schema VALUES (3,datetime('now'))");
  };
  if (db.isTransaction) migrate();
  else withImmediateTransaction(db, migrate);
}
