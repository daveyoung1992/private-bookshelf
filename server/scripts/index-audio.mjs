#!/usr/bin/env node
/**
 * Local shared-audio media-metadata backfill maintenance command (P5.2).
 *
 * Preview is the default and opens the database read-only. --apply calls
 * SharedAudio.indexMedia() for a bounded batch of existing ready versioned
 * objects. It never creates the database/audio directory, never synthesizes,
 * never starts the server scheduler and never reads books, users, credentials
 * or the network. Output is JSON counters only (plus an opaque object cursor).
 *
 * Usage:
 *   node server/scripts/index-audio.mjs --db <existing.sqlite> [options]
 *
 * Options:
 *   --db <path>          Existing local SQLite database file (required)
 *   --apply              Write metadata; without it preview is read-only
 *   --batch-size <n>     Max ready versioned objects per run (default 20, max 100)
 *   --cursor <sha256>    Resume after a previously returned next_cursor
 *   --delay-ms <ms>      Delay between objects for disk pacing (default 25, max 60000)
 *   --help               Show this help
 *
 * Safe output fields: mode, status, candidates_total, metadata counts, batch
 * counts, processed/indexed/unsupported/corrupt/missing/failed, has_more,
 * next_cursor, interrupted. No text, file paths, identities or voice values.
 */
import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { audioTableExists, chapterId } from '../src/tts/audio-identity.ts';
import { AUDIO_VALIDATION_VERSION } from '../src/tts/audio-metadata.ts';
import { SharedAudio } from '../src/tts/shared-audio.ts';

const DEFAULT_BATCH_SIZE = 20;
const MAX_BATCH_SIZE = 100;
const DEFAULT_DELAY_MS = 25;
const MAX_DELAY_MS = 60_000;
const REQUIRED_TABLES = [
  'shared_audio_chapters',
  'shared_audio_segments',
  'shared_audio_objects',
  'tts_audio_manifests',
  'tts_manifest_entries',
];

function output(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function fail(code) {
  output({ status: 'error', error: code });
  return 2;
}

function usage() {
  process.stdout.write(`Shared audio metadata backfill (local maintenance; preview by default)

Usage:
  node server/scripts/index-audio.mjs --db <existing.sqlite> [options]

Options:
  --db <path>          Existing local SQLite database file (required; never created)
  --apply              Write metadata via SharedAudio.indexMedia; preview is read-only
  --batch-size <n>     Max ready versioned objects per run (default ${DEFAULT_BATCH_SIZE}, max ${MAX_BATCH_SIZE})
  --cursor <sha256>    Resume after an object returned as next_cursor
  --delay-ms <ms>      Delay between objects to limit disk load (default ${DEFAULT_DELAY_MS}, max ${MAX_DELAY_MS})
  --help               Show this help

Scope and limits:
  - Visits only existing ready versioned audio (non-retired manifests with a ready entry).
  - Legacy audio, unready entries, replacement staging rows, missing files and corrupt files are never repaired or synthesized.
  - Preview opens SQLite read-only. --apply never creates the database or its audio directory.
  - SIGINT/SIGTERM stops after the current object and prints safe statistics with a resumable cursor.
  - Local verification/maintenance only; not an admin endpoint. It does not start jobs, check ACL, call TTS or use the network.
  - Prints JSON counters only; never prints book text, paths, book/user/role/voice identifiers or audio paths.
`);
}

function parseInteger(value, min, max) {
  if (typeof value !== 'string' || !/^(?:0|[1-9]\d*)$/u.test(value)) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= min && number <= max ? number : null;
}

function parseArgs(argv) {
  const options = {
    db: null, apply: false, batchSize: DEFAULT_BATCH_SIZE, cursor: '', delayMs: DEFAULT_DELAY_MS, help: false,
  };
  const seen = new Set();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') return { help: true };
    if (arg === '--apply') {
      if (seen.has('apply')) throw new Error('duplicate argument');
      seen.add('apply');
      options.apply = true;
      continue;
    }
    let name = arg;
    let value;
    const equals = arg.indexOf('=');
    if (arg.startsWith('--') && equals !== -1) {
      name = arg.slice(0, equals);
      value = arg.slice(equals + 1);
    }
    if (!['--db', '--batch-size', '--cursor', '--delay-ms'].includes(name)) throw new Error('invalid argument');
    if (seen.has(name)) throw new Error('duplicate argument');
    if (value === undefined) {
      index += 1;
      if (index >= argv.length) throw new Error('missing value');
      value = argv[index];
    }
    if (value === '' || value.startsWith('--')) throw new Error('invalid value');
    seen.add(name);
    if (name === '--db') options.db = value;
    else if (name === '--batch-size') options.batchSize = parseInteger(value, 1, MAX_BATCH_SIZE);
    else if (name === '--delay-ms') options.delayMs = parseInteger(value, 0, MAX_DELAY_MS);
    else if (name === '--cursor') {
      if (!/^[a-f0-9]{64}$/u.test(value)) throw new Error('invalid cursor');
      options.cursor = value;
    }
    if (name === '--batch-size' && options.batchSize === null) throw new Error('invalid batch size');
    if (name === '--delay-ms' && options.delayMs === null) throw new Error('invalid delay');
  }
  if (!options.db) throw new Error('missing database');
  if (!options.db.trim() || options.db === ':memory:' || /^file:/iu.test(options.db) || options.db.includes('\0')) {
    throw new Error('invalid database');
  }
  return options;
}

function preflightDatabase(dbPath) {
  let stat;
  try { stat = statSync(dbPath); } catch { return 'database_not_found'; }
  if (!stat.isFile()) return 'database_not_file';
  if (stat.size < 16) return 'not_sqlite_database';
  let fd;
  try {
    fd = openSync(dbPath, 'r');
    const header = Buffer.alloc(16);
    if (readSync(fd, header, 0, 16, 0) !== 16 ||
        header.toString('latin1', 0, 16) !== 'SQLite format 3\0') return 'not_sqlite_database';
  } catch {
    return 'database_unreadable';
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* already failing or closed */ }
    }
  }
  return null;
}

function inventoryParts(db) {
  const hasParts = audioTableExists(db, 'tts_reading_parts');
  const joins = `FROM tts_audio_manifests m
    JOIN shared_audio_chapters c ON c.id = m.storage_chapter_id
    JOIN shared_audio_segments s ON s.chapter_id = c.id
    JOIN tts_manifest_entries e ON e.manifest_id = m.id
      AND e.source = s.source AND e.start = s.start AND e.end = s.end
      AND e.state = 'ready' AND e.object_hash = s.hash
    ${hasParts ? `JOIN tts_reading_parts p ON p.plan_id = m.plan_id AND p.position = e.position
      AND p.source = e.source AND p.start = e.start AND p.end = e.end
      AND p.part_digest = e.part_digest AND p.character_id IS e.character_id` : ''}`;
  const where = `WHERE instr(c.id, '["rp2",') = 1
    AND m.state IN ('active', 'staging', 'retained')
    AND s.rate = 1 AND s.start >= 0 AND s.end > s.start`;
  return { joins, where };
}

function metadataSummary(db, parts) {
  const hasMetadata = audioTableExists(db, 'shared_audio_media_metadata');
  if (!hasMetadata) {
    const total = Number(db.prepare(`SELECT COUNT(DISTINCT s.hash) AS total ${parts.joins} ${parts.where}`).get()?.total ?? 0);
    return {
      total_objects: total, metadata_ready: 0, metadata_unsupported: 0, metadata_corrupt: 0, metadata_missing: total,
    };
  }
  const row = db.prepare(`SELECT COUNT(*) AS total_objects,
      COALESCE(SUM(CASE WHEN status = ? AND validation_version = ? THEN 1 ELSE 0 END), 0) AS metadata_ready,
      COALESCE(SUM(CASE WHEN status = 'unsupported' THEN 1 ELSE 0 END), 0) AS metadata_unsupported,
      COALESCE(SUM(CASE WHEN status = 'corrupt' THEN 1 ELSE 0 END), 0) AS metadata_corrupt,
      COALESCE(SUM(CASE WHEN status IS NULL THEN 1 ELSE 0 END), 0) AS metadata_missing
    FROM (
      SELECT s.hash AS hash, md.status AS status, md.validation_version AS validation_version
      ${parts.joins}
      LEFT JOIN shared_audio_media_metadata md ON md.hash = s.hash
      ${parts.where}
      GROUP BY s.hash
    )`).get('ready', AUDIO_VALIDATION_VERSION);
  return {
    total_objects: Number(row?.total_objects ?? 0),
    metadata_ready: Number(row?.metadata_ready ?? 0),
    metadata_unsupported: Number(row?.metadata_unsupported ?? 0),
    metadata_corrupt: Number(row?.metadata_corrupt ?? 0),
    metadata_missing: Number(row?.metadata_missing ?? 0),
  };
}

function readBatch(db, parts, cursor, batchSize) {
  const rows = db.prepare(`WITH ready AS (
      SELECT s.hash AS hash, c.id AS chapter_id, c.book_id AS book_id, c.content_version AS content_version,
        c.cast_revision_id AS cast_revision_id, c.chapter_ordinal AS chapter_ordinal,
        m.id AS manifest_id, m.plan_id AS plan_revision_id, m.format AS format,
        s.source AS source, s.start AS start, s.end AS end
      ${parts.joins}
      ${parts.where}
        AND s.hash > ?
    ), ranked AS (
      SELECT *, ROW_NUMBER() OVER (PARTITION BY hash ORDER BY chapter_id, source, start, end) AS rn
      FROM ready
    )
    SELECT chapter_id, book_id, content_version, cast_revision_id, chapter_ordinal, manifest_id,
      plan_revision_id, format, source, start, end, hash
    FROM ranked WHERE rn = 1 ORDER BY hash LIMIT ?`).all(cursor, batchSize + 1);
  return {
    rows: rows.slice(0, batchSize),
    hasMore: rows.length > batchSize,
  };
}

function keyFromRow(row) {
  try {
    const key = {
      book_id: row.book_id,
      content_version: Number(row.content_version),
      cast_revision_id: row.cast_revision_id,
      chapter_ordinal: Number(row.chapter_ordinal),
      plan_revision_id: row.plan_revision_id,
      manifest_id: row.manifest_id,
      format: row.format,
      source: row.source,
      start: Number(row.start),
      end: Number(row.end),
      rate: 1,
    };
    return chapterId(key) === row.chapter_id ? key : null;
  } catch {
    return null;
  }
}

function metadataStatus(db, hash) {
  try {
    const row = db.prepare('SELECT status FROM shared_audio_media_metadata WHERE hash = ?').get(hash);
    return typeof row?.status === 'string' ? row.status : null;
  } catch {
    return null;
  }
}

async function main() {
  let options;
  try { options = parseArgs(process.argv.slice(2)); } catch { return fail('invalid_arguments'); }
  if (options.help) {
    usage();
    return 0;
  }
  const preflight = preflightDatabase(options.db);
  if (preflight) return fail(preflight);

  let db;
  try {
    db = new DatabaseSync(options.db, options.apply ? {} : { readOnly: true });
  } catch {
    return fail('database_open_failed');
  }

  let interrupted = false;
  const wake = new Set();
  const onSignal = () => {
    interrupted = true;
    for (const finish of wake) finish();
  };
  const sleep = (ms) => {
    if (ms <= 0 || interrupted) return Promise.resolve();
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        wake.delete(finish);
        resolve();
      };
      const timer = setTimeout(finish, ms);
      wake.add(finish);
    });
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  try {
    const tables = new Set(db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all().map((row) => row.name));
    if (!REQUIRED_TABLES.every((name) => tables.has(name))) return fail('unsupported_database_schema');

    let parts;
    let summary;
    let batch;
    try {
      parts = inventoryParts(db);
      summary = metadataSummary(db, parts);
      batch = readBatch(db, parts, options.cursor, options.batchSize);
    } catch {
      return fail('inventory_read_failed');
    }

    if (!options.apply) {
      output({
        mode: 'preview',
        status: 'ok',
        batch_size: options.batchSize,
        candidates_total: summary.total_objects,
        metadata_ready: summary.metadata_ready,
        metadata_missing: summary.metadata_missing,
        metadata_unsupported: summary.metadata_unsupported,
        metadata_corrupt: summary.metadata_corrupt,
        batch_objects: batch.rows.length,
        has_more: batch.hasMore,
        next_cursor: batch.hasMore ? batch.rows.at(-1)?.hash ?? null : null,
        applied: false,
      });
      return 0;
    }

    let store;
    try {
      store = new SharedAudio(db, options.db);
    } catch {
      return fail('apply_setup_failed');
    }

    const selected = batch.rows;
    const selectedHasMore = batch.hasMore;
    const stats = {
      processed: 0, indexed: 0, unsupported: 0, corrupt: 0, missing: 0, failed: 0,
    };
    let lastProcessed = null;
    for (let index = 0; index < selected.length; index += 1) {
      if (interrupted) break;
      const row = selected[index];
      const key = keyFromRow(row);
      if (!key) {
        stats.failed += 1;
        stats.processed += 1;
        lastProcessed = row.hash;
      } else {
        try {
          const result = await store.indexMedia(key);
          if (result) {
            stats.indexed += 1;
          } else {
            const status = metadataStatus(db, row.hash);
            if (status === 'unsupported') stats.unsupported += 1;
            else if (status === 'corrupt') stats.corrupt += 1;
            else stats.missing += 1;
          }
        } catch (error) {
          if (error instanceof Error && error.message === 'audio_corrupt') stats.corrupt += 1;
          else stats.failed += 1;
        }
        stats.processed += 1;
        lastProcessed = row.hash;
      }
      if (index < selected.length - 1 && options.delayMs > 0 && !interrupted) await sleep(options.delayMs);
    }

    const remainingInBatch = selected.length - stats.processed;
    const hasMore = remainingInBatch > 0 || selectedHasMore;
    let nextCursor = null;
    if (hasMore) {
      if (stats.processed > 0) nextCursor = lastProcessed;
      else nextCursor = options.cursor || null;
    }
    output({
      mode: 'apply',
      status: interrupted ? 'interrupted' : 'ok',
      batch_size: options.batchSize,
      delay_ms: options.delayMs,
      candidates_total: summary.total_objects,
      metadata_ready_before: summary.metadata_ready,
      metadata_missing_before: summary.metadata_missing,
      metadata_unsupported_before: summary.metadata_unsupported,
      metadata_corrupt_before: summary.metadata_corrupt,
      batch_objects: selected.length,
      processed: stats.processed,
      indexed: stats.indexed,
      unsupported: stats.unsupported,
      corrupt: stats.corrupt,
      missing: stats.missing,
      failed: stats.failed,
      has_more: hasMore,
      next_cursor: nextCursor,
      interrupted,
    });
    return interrupted ? 130 : 0;
  } catch {
    return fail('unexpected_failure');
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    try { db.close(); } catch { /* already closed or failed */ }
  }
}

main().then((code) => {
  process.exitCode = code;
}).catch(() => {
  process.exitCode = fail('unexpected_failure');
});
