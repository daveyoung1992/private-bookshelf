import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { chapterId } from '../src/tts/audio-identity.ts';
import { AUDIO_VALIDATION_VERSION } from '../src/tts/audio-metadata.ts';
import { DEFAULT_FORMAT } from '../src/tts/formats.ts';
import { SharedAudio } from '../src/tts/shared-audio.ts';
import { buildSineWav } from '../src/tts/wav.ts';

const scriptPath = fileURLToPath(new URL('../scripts/index-audio.mjs', import.meta.url));
const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

type Clip = {
  audio: Buffer;
  start?: number;
  end?: number;
  contentType?: string;
};

function wav(frequencyHz: number) {
  return buildSineWav({ sampleRate: 24_000, durationMs: 10, frequencyHz });
}

function runCli(args: string[], env: Record<string, string> = {}) {
  const result = spawnSync(process.execPath, [scriptPath, ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 20_000,
    env: { ...process.env, ...env },
  });
  const lines = result.stdout.trim().split('\n').filter(Boolean);
  let json: Record<string, any> | null = null;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      json = JSON.parse(lines[index]!);
      break;
    } catch { /* keep looking for the JSON line */ }
  }
  return { ...result, json: json! };
}

function assertNoSecrets(result: { stdout: string; stderr: string }, secrets: string[]) {
  const combined = `${result.stdout}\n${result.stderr}`;
  for (const secret of secrets) assert.equal(combined.includes(secret), false, 'CLI output leaked a private value');
}

function makeFixture(t: TestContext, build: (fixture: ReturnType<typeof fixtureShape>) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'pbs-index-audio-'));
  const dbPath = join(dir, 'fixture.sqlite');
  const audioDir = `${dbPath}.audio`;
  const db = new DatabaseSync(dbPath);
  const store = new SharedAudio(db, dbPath, {
    now: () => 1_000,
    capacityBytes: 10_000_000,
    minimumFreeBytes: 0,
    diskSpace: () => ({ capacityBytes: 10_000_000, freeBytes: 10_000_000 }),
  });
  db.exec(`
    CREATE TABLE tts_audio_manifests (
      id TEXT PRIMARY KEY, book_id TEXT, content_version INTEGER, content_hash TEXT, chapter_ordinal INTEGER,
      plan_id TEXT, cast_revision_id TEXT, format TEXT, storage_chapter_id TEXT UNIQUE, state TEXT,
      parent_id TEXT, protect_until INTEGER, retained_ready_json TEXT, created_at INTEGER
    );
    CREATE TABLE tts_manifest_entries (
      manifest_id TEXT, position INTEGER, source TEXT, start INTEGER, end INTEGER, character_id TEXT,
      part_digest TEXT, state TEXT, render_digest TEXT, object_hash TEXT, actual_voice_id TEXT, provider TEXT,
      model_key TEXT, applied_digest TEXT, unresolved_count INTEGER DEFAULT 0, PRIMARY KEY(manifest_id, position)
    );
    CREATE TABLE tts_reading_parts (
      plan_id TEXT, position INTEGER, source TEXT, start INTEGER, end INTEGER, character_id TEXT,
      part_digest TEXT, PRIMARY KEY(plan_id, position)
    );
  `);

  const fixture = fixtureShape(db, store, dbPath, audioDir, dir);
  try {
    build(fixture);
  } finally {
    db.close();
  }
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return fixture;
}

function fixtureShape(
  db: DatabaseSync, store: SharedAudio, dbPath: string, audioDir: string, dir: string,
) {
  const secrets: string[] = [dir, audioDir];
  const api = {
    db, store, dbPath, audioDir, dir, secrets,
    open(readOnly = true) { return new DatabaseSync(dbPath, readOnly ? { readOnly: true } : {}); },
    seedVersioned(options: {
      name: string; clips: Clip[]; state?: 'active' | 'staging' | 'retained' | 'retired';
      markMissing?: boolean;
    }) {
      const bookId = `BOOK-SECRET-${options.name}`;
      const cast = `CAST-SECRET-${options.name}`;
      const planId = `PLAN-SECRET-${options.name}`;
      const manifestId = `MANIFEST-SECRET-${options.name}`;
      secrets.push(bookId, cast, planId, manifestId);
      const chapter = {
        book_id: bookId, content_version: 1, cast_revision_id: cast, chapter_ordinal: 1,
        plan_revision_id: planId, manifest_id: manifestId, format: DEFAULT_FORMAT,
      };
      const storage = chapterId(chapter);
      db.prepare(`INSERT INTO tts_audio_manifests (id, book_id, content_version, content_hash, chapter_ordinal,
        plan_id, cast_revision_id, format, storage_chapter_id, state, parent_id, protect_until,
        retained_ready_json, created_at) VALUES (?, ?, 1, 'content-hash', 1, ?, ?, ?, ?, ?, NULL, NULL, '[]', 1)`)
        .run(manifestId, bookId, planId, cast, DEFAULT_FORMAT, storage, 'active');
      const hashes: string[] = [];
      for (const [index, clip] of options.clips.entries()) {
        const start = clip.start ?? index * 3;
        const end = clip.end ?? start + 3;
        const key = { ...chapter, source: 'text' as const, start, end, rate: 1 as const };
        const character = `ROLE-SECRET-${options.name}-${index}`;
        const digest = `DIGEST-SECRET-${options.name}-${index}`;
        const voice = `VOICE-SECRET-${options.name}-${index}`;
        const roleKey = `ROLE-KEY-SECRET-${options.name}-${index}`;
        secrets.push(character, digest, voice, roleKey);
        db.prepare(`INSERT INTO tts_manifest_entries (manifest_id, position, source, start, end, character_id,
          part_digest, state) VALUES (?, ?, 'text', ?, ?, ?, ?, 'missing')`)
          .run(manifestId, index, start, end, character, digest);
        db.prepare(`INSERT INTO tts_reading_parts (plan_id, position, source, start, end, character_id, part_digest)
          VALUES (?, ?, 'text', ?, ?, ?, ?)`).run(planId, index, start, end, character, digest);
        const lease = store.reserve(key);
        assert.ok(lease);
        let saved = null;
        try {
          saved = store.put(key, {
            audio: clip.audio, contentType: clip.contentType ?? 'audio/wav', provider: 'mock',
            actualVoiceId: voice, roleKey,
          }, lease);
        } finally {
          lease.release();
        }
        assert.ok(saved);
        hashes.push(sha256(clip.audio));
      }
      if (options.markMissing) {
        db.prepare("UPDATE tts_manifest_entries SET state = 'missing', object_hash = NULL WHERE manifest_id = ?")
          .run(manifestId);
      }
      if (options.state && options.state !== 'active') {
        db.prepare('UPDATE tts_audio_manifests SET state = ? WHERE id = ?').run(options.state, manifestId);
      }
      return { bookId, cast, planId, manifestId, storage, hashes };
    },
    seedLegacy(name: string, audio: Buffer) {
      const bookId = `BOOK-SECRET-${name}`;
      const cast = `CAST-SECRET-${name}`;
      const voice = `VOICE-SECRET-${name}`;
      const roleKey = `ROLE-KEY-SECRET-${name}`;
      secrets.push(bookId, cast, voice, roleKey);
      const key = {
        book_id: bookId, content_version: 1, cast_revision_id: cast, chapter_ordinal: 1,
        source: 'text' as const, start: 0, end: 3, rate: 1 as const,
      };
      const saved = store.put(key, { audio, contentType: 'audio/wav', provider: 'mock', actualVoiceId: voice, roleKey });
      assert.ok(saved);
      return sha256(audio);
    },
  };
  return api;
}

test('local CLI rejects missing, invalid and wrong-schema paths without creating databases', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pbs-index-audio-paths-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const missing = join(dir, 'missing.sqlite');
  const absent = runCli(['--db', missing, '--apply']);
  assert.equal(absent.status, 2);
  assert.equal(absent.json.status, 'error');
  assert.equal(absent.json.error, 'database_not_found');
  assert.equal(existsSync(missing), false);
  assert.equal(absent.stdout.includes(dir), false);
  assert.equal(absent.stderr.includes(dir), false);

  const empty = join(dir, 'empty.sqlite');
  writeFileSync(empty, '');
  const emptyBytes = readFileSync(empty);
  const emptyResult = runCli(['--db', empty, '--apply']);
  assert.equal(emptyResult.status, 2);
  assert.equal(emptyResult.json.error, 'not_sqlite_database');
  assert.deepEqual(readFileSync(empty), emptyBytes);
  assert.equal(existsSync(`${empty}.audio`), false);

  const plain = join(dir, 'plain.sqlite');
  const plainDb = new DatabaseSync(plain);
  plainDb.exec('CREATE TABLE unrelated (value TEXT)');
  plainDb.close();
  const plainBefore = readFileSync(plain);
  const plainResult = runCli(['--db', plain, '--apply']);
  assert.equal(plainResult.status, 2);
  assert.equal(plainResult.json.error, 'unsupported_database_schema');
  assert.deepEqual(readFileSync(plain), plainBefore);
  assert.equal(existsSync(`${plain}.audio`), false);
  const check = new DatabaseSync(plain, { readOnly: true });
  assert.deepEqual(check.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((row) => row.name),
    ['unrelated']);
  check.close();

  const envDb = join(dir, 'env.sqlite');
  const noDb = runCli(['--apply'], { PBS_DB_PATH: envDb });
  assert.equal(noDb.status, 2);
  assert.equal(noDb.json.error, 'invalid_arguments');
  assert.equal(existsSync(envDb), false);

  assert.equal(runCli(['--db', ':memory:', '--apply']).status, 2);
  assert.equal(runCli(['--db', plain, '--batch-size', '0']).status, 2);
  assert.equal(runCli(['--db', plain, '--batch-size', '101']).status, 2);
  assert.equal(runCli(['--db', plain, '--delay-ms', '60001']).status, 2);
  assert.equal(runCli(['--db', plain, '--cursor', 'not-a-cursor']).status, 2);
  const help = runCli(['--help']);
  assert.equal(help.status, 0);
  assert.ok(help.stdout.includes('--db'));
});

test('preview is read-only and only counts ready versioned audio', (t) => {
  const fixture = makeFixture(t, (fx) => {
    fx.seedVersioned({
      name: 'active',
      clips: [{ audio: wav(100) }, { audio: wav(110) }, { audio: wav(120) }, { audio: wav(130) }],
    });
    fx.seedVersioned({
      name: 'staging',
      clips: [{ audio: wav(100) }], // Same bytes as the first active clip: one shared object.
      state: 'staging',
    });
    fx.seedVersioned({ name: 'retained', clips: [{ audio: wav(140) }], state: 'retained' });
    fx.seedVersioned({ name: 'retired', clips: [{ audio: wav(150) }], state: 'retired' });
    fx.seedVersioned({ name: 'missing-entry', clips: [{ audio: wav(160) }], markMissing: true });
    fx.seedLegacy('legacy', wav(170));
    fx.db.exec('DELETE FROM shared_audio_media_metadata');
  });

  const dbBefore = readFileSync(fixture.dbPath);
  const filesBefore = readdirSync(fixture.dir).sort();
  const result = runCli(['--db', fixture.dbPath, '--batch-size', '2']);
  assert.equal(result.status, 0);
  assert.equal(result.json.mode, 'preview');
  assert.equal(result.json.status, 'ok');
  assert.equal(result.json.applied, false);
  assert.equal(result.json.candidates_total, 5);
  assert.equal(result.json.metadata_ready, 0);
  assert.equal(result.json.metadata_missing, 5);
  assert.equal(result.json.metadata_unsupported, 0);
  assert.equal(result.json.metadata_corrupt, 0);
  assert.equal(result.json.batch_objects, 2);
  assert.equal(result.json.has_more, true);
  assert.match(result.json.next_cursor, /^[a-f0-9]{64}$/u);
  assertNoSecrets(result, fixture.secrets);
  assert.deepEqual(readFileSync(fixture.dbPath), dbBefore);
  assert.deepEqual(readdirSync(fixture.dir).sort(), filesBefore);

  const db = fixture.open();
  assert.equal(Number(db.prepare('SELECT count(*) AS n FROM shared_audio_media_metadata').get()?.n), 0);
  db.close();
});

test('apply processes bounded batches by cursor and stays idempotent', (t) => {
  let hashes: string[] = [];
  const fixture = makeFixture(t, (fx) => {
    const seeded = fx.seedVersioned({
      name: 'batch',
      clips: [1, 2, 3, 4, 5].map((index) => ({ audio: wav(200 + index * 10) })),
    });
    hashes = seeded.hashes;
    fx.db.exec('DELETE FROM shared_audio_media_metadata');
  });
  const expectedHashes = [...hashes].sort();
  const metadataHashes = () => {
    const db = fixture.open();
    try {
      return db.prepare('SELECT hash FROM shared_audio_media_metadata ORDER BY hash').all().map((row) => String(row.hash));
    } finally { db.close(); }
  };

  const first = runCli(['--db', fixture.dbPath, '--apply', '--batch-size', '2', '--delay-ms', '0']);
  assert.equal(first.status, 0);
  assert.equal(first.json.mode, 'apply');
  assert.equal(first.json.status, 'ok');
  assert.equal(first.json.processed, 2);
  assert.equal(first.json.indexed, 2);
  assert.equal(first.json.has_more, true);
  assert.equal(first.json.interrupted, false);
  assert.match(first.json.next_cursor, /^[a-f0-9]{64}$/u);
  assert.deepEqual(metadataHashes(), expectedHashes.slice(0, 2));
  assertNoSecrets(first, fixture.secrets);

  const second = runCli(['--db', fixture.dbPath, '--apply', '--batch-size', '2',
    '--cursor', first.json.next_cursor, '--delay-ms', '0']);
  assert.equal(second.status, 0);
  assert.equal(second.json.processed, 2);
  assert.equal(second.json.indexed, 2);
  assert.equal(second.json.has_more, true);
  assert.deepEqual(metadataHashes(), expectedHashes.slice(0, 4));

  const third = runCli(['--db', fixture.dbPath, '--apply', '--batch-size', '2',
    '--cursor', second.json.next_cursor, '--delay-ms', '0']);
  assert.equal(third.status, 0);
  assert.equal(third.json.processed, 1);
  assert.equal(third.json.indexed, 1);
  assert.equal(third.json.has_more, false);
  assert.equal(third.json.next_cursor, null);
  assert.deepEqual(metadataHashes(), expectedHashes);

  const db = fixture.open();
  const before = db.prepare(`SELECT hash, status, format, sample_rate, channels, bits_per_sample,
    data_offset, data_length, sample_count, validation_version, validated_at
    FROM shared_audio_media_metadata ORDER BY hash`).all();
  assert.ok(before.every((row) => row.status === 'ready' && row.validation_version === AUDIO_VALIDATION_VERSION &&
    row.sample_count === 240 && row.bits_per_sample === 16));
  db.close();

  const repeat = runCli(['--db', fixture.dbPath, '--apply', '--batch-size', '10', '--delay-ms', '0']);
  assert.equal(repeat.status, 0);
  assert.equal(repeat.json.processed, 5);
  assert.equal(repeat.json.indexed, 5);
  assert.equal(repeat.json.corrupt, 0);
  assert.equal(repeat.json.unsupported, 0);
  assert.equal(repeat.json.missing, 0);
  assert.equal(repeat.json.has_more, false);
  assert.equal(repeat.json.next_cursor, null);
  const check = fixture.open();
  const after = check.prepare(`SELECT hash, status, format, sample_rate, channels, bits_per_sample,
    data_offset, data_length, sample_count, validation_version, validated_at
    FROM shared_audio_media_metadata ORDER BY hash`).all();
  check.close();
  assert.deepEqual(after, before);

  const preview = runCli(['--db', fixture.dbPath, '--batch-size', '10']);
  assert.equal(preview.status, 0);
  assert.equal(preview.json.metadata_ready, 5);
  assert.equal(preview.json.metadata_missing, 0);
});

test('apply reports safe statistics for corrupt, unsupported and missing objects without failing the batch', (t) => {
  const fixture = makeFixture(t, (fx) => {
    const valid = wav(300);
    const corrupt = wav(310);
    const unsupported = Buffer.from('MP3-SECRET-PAYLOAD-NOT-WAV');
    const missing = wav(320);
    const seeded = fx.seedVersioned({
      name: 'mixed',
      clips: [
        { audio: valid },
        { audio: corrupt },
        { audio: wav(315) },
        { audio: missing },
      ],
    });
    const [validHash, corruptHash, placeholderHash, missingHash] = seeded.hashes as [string, string, string, string];
    // Simulate an unsupported recording admitted to an older versioned manifest.
    const unsupportedHash = fx.seedLegacy('unsupported', unsupported);
    fx.db.prepare('UPDATE shared_audio_segments SET hash = ?, bytes = ?, content_type = ? WHERE hash = ?')
      .run(unsupportedHash, unsupported.length, 'audio/mpeg', placeholderHash);
    fx.db.prepare('UPDATE tts_manifest_entries SET object_hash = ? WHERE object_hash = ?').run(unsupportedHash, placeholderHash);
    const corruptBytes = Buffer.from(corrupt);
    corruptBytes[corruptBytes.length - 1] = corruptBytes[corruptBytes.length - 1]! ^ 0xff;
    writeFileSync(join(fx.audioDir, corruptHash), corruptBytes);
    rmSync(join(fx.audioDir, missingHash));
    fx.db.exec('DELETE FROM shared_audio_media_metadata');
    fx.secrets.push(unsupported.toString('utf8'));
    fx.secrets.push(validHash, corruptHash, unsupportedHash, missingHash);
  });

  const result = runCli(['--db', fixture.dbPath, '--apply', '--batch-size', '10', '--delay-ms', '0']);
  assert.equal(result.status, 0);
  assert.equal(result.json.status, 'ok');
  assert.equal(result.json.processed, 4);
  assert.equal(result.json.indexed, 1);
  assert.equal(result.json.corrupt, 1);
  assert.equal(result.json.unsupported, 1);
  assert.equal(result.json.missing, 1);
  assert.equal(result.json.failed, 0);
  assert.equal(result.json.has_more, false);
  assertNoSecrets(result, fixture.secrets);
  assert.equal(result.stderr.includes('ENOENT'), false);

  const db = fixture.open();
  const rows = db.prepare('SELECT status FROM shared_audio_media_metadata').all().map((row) => row.status).sort();
  assert.equal(db.prepare("SELECT count(*) AS n FROM tts_manifest_entries WHERE state = 'missing' AND object_hash IS NULL").get()?.n, 1);
  db.close();
  assert.deepEqual(rows, ['corrupt', 'ready', 'unsupported']);
});

test('delay pacing works and SIGINT stops after the current object with a resumable cursor', async (t) => {
  const fixture = makeFixture(t, (fx) => {
    fx.seedVersioned({
      name: 'abort',
      clips: [{ audio: wav(400) }, { audio: wav(410) }, { audio: wav(420) }],
    });
    fx.db.exec('DELETE FROM shared_audio_media_metadata');
  });

  const child = spawn(process.execPath, [
    scriptPath, '--db', fixture.dbPath, '--apply', '--batch-size', '3', '--delay-ms', '10000',
  ], { cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.on('close', (code, signal) => resolve({ code, signal }));
  });

  const deadline = Date.now() + 10_000;
  let processed = 0;
  while (Date.now() < deadline) {
    try {
      const check = new DatabaseSync(fixture.dbPath, { readOnly: true });
      try {
        processed = Number(check.prepare('SELECT count(*) AS n FROM shared_audio_media_metadata').get()?.n ?? 0);
      } finally { check.close(); }
    } catch { /* script is between transactions */ }
    if (processed >= 1) break;
    await delay(25);
  }
  assert.ok(processed >= 1, 'first object was not indexed before abort');
  child.kill('SIGINT');
  const ended = await closed;
  assert.equal(ended.code, 130);
  const lines = stdout.trim().split('\n').filter(Boolean);
  const stats = JSON.parse(lines.at(-1)!);
  assert.equal(stats.status, 'interrupted');
  assert.equal(stats.interrupted, true);
  assert.equal(stats.processed, 1);
  assert.equal(stats.indexed, 1);
  assert.equal(stats.has_more, true);
  assert.match(stats.next_cursor, /^[a-f0-9]{64}$/u);
  assertNoSecrets({ stdout, stderr }, fixture.secrets);

  const startedAt = Date.now();
  const resumed = runCli(['--db', fixture.dbPath, '--apply', '--batch-size', '2',
    '--cursor', stats.next_cursor, '--delay-ms', '80']);
  const elapsed = Date.now() - startedAt;
  assert.equal(resumed.status, 0);
  assert.equal(resumed.json.processed, 2);
  assert.equal(resumed.json.indexed, 2);
  assert.equal(resumed.json.has_more, false);
  assert.equal(resumed.json.next_cursor, null);
  assert.ok(elapsed >= 50, `expected pacing delay, elapsed ${elapsed}ms`);
  const check = fixture.open();
  assert.equal(Number(check.prepare('SELECT count(*) AS n FROM shared_audio_media_metadata').get()?.n), 3);
  check.close();
});

test('missing metadata table stays untouched in preview and is created only by --apply', (t) => {
  const fixture = makeFixture(t, (fx) => {
    fx.seedVersioned({ name: 'legacy-schema', clips: [{ audio: wav(500) }] });
    fx.db.exec('DROP TABLE shared_audio_media_metadata');
  });
  const before = readFileSync(fixture.dbPath);
  const preview = runCli(['--db', fixture.dbPath, '--batch-size', '1']);
  assert.equal(preview.status, 0);
  assert.equal(preview.json.candidates_total, 1);
  assert.equal(preview.json.metadata_missing, 1);
  assert.deepEqual(readFileSync(fixture.dbPath), before);
  const checkAbsent = fixture.open();
  assert.equal(checkAbsent.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'shared_audio_media_metadata'").get(),
    undefined);
  checkAbsent.close();

  const apply = runCli(['--db', fixture.dbPath, '--apply', '--batch-size', '1', '--delay-ms', '0']);
  assert.equal(apply.status, 0);
  assert.equal(apply.json.indexed, 1);
  const checkPresent = fixture.open();
  assert.equal(checkPresent.prepare('SELECT status FROM shared_audio_media_metadata').get()?.status, 'ready');
  checkPresent.close();
  assert.ok(statSync(fixture.dbPath).size > 0);
});
