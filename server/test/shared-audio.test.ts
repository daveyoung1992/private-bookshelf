import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs, { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { Worker } from 'node:worker_threads';
import { withImmediateTransaction } from '../src/db.ts';
import { AudioFlights } from '../src/tts/audio-flights.ts';
import { chapterId, segmentId } from '../src/tts/audio-identity.ts';
import { CastAudio } from '../src/tts/cast-audio.ts';
import { DEFAULT_FORMAT } from '../src/tts/formats.ts';
import { SharedAudio, SHARED_AUDIO_RATE, type SharedAudioKey, type SharedAudioOptions } from '../src/tts/shared-audio.ts';
import { buildSineWav } from '../src/tts/wav.ts';

const revision = { content_version: 1, cast_revision_id: 'published-cast' };

function key(bookId: string, ordinal = 1, start = 0): SharedAudioKey {
  return { book_id: bookId, ...revision, chapter_ordinal: ordinal, source: 'text', start, end: start + 3 };
}

function audio(text = 'wav!') {
  return { audio: Buffer.from(text), contentType: 'audio/x-wav' };
}

function pcm(sample = 1) {
  const bytes = buildSineWav({ sampleRate: 24_000, durationMs: 0.1, frequencyHz: 440 });
  bytes.writeInt16LE(sample, 44);
  return { ...audio(), audio: bytes };
}

function setup(t: TestContext, options: SharedAudioOptions = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'pbs-test-shared-audio-'));
  const dbPath = join(directory, 'index.sqlite');
  const db = new DatabaseSync(dbPath);
  t.after(() => {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const time = { now: Date.UTC(2026, 3, 12), free: 10_000 };
  const config = {
    capacityBytes: 1000, minimumFreeBytes: 20,
    diskSpace: () => ({ capacityBytes: 10_000, freeBytes: time.free }), now: () => time.now,
    ...options,
  };
  return { db, dbPath, options: config, store: new SharedAudio(db, dbPath, config), time, objects: `${dbPath}.audio` };
}

function manifestTables(db: DatabaseSync) {
  db.exec(`CREATE TABLE tts_audio_manifests (id TEXT PRIMARY KEY, book_id TEXT, content_version INTEGER, content_hash TEXT,
    chapter_ordinal INTEGER, plan_id TEXT, cast_revision_id TEXT, format TEXT, storage_chapter_id TEXT UNIQUE, state TEXT,
    parent_id TEXT, protect_until INTEGER, retained_ready_json TEXT, created_at INTEGER);
    CREATE TABLE tts_manifest_entries (manifest_id TEXT, position INTEGER, source TEXT, start INTEGER, end INTEGER,
      character_id TEXT, part_digest TEXT, state TEXT, render_digest TEXT, object_hash TEXT, actual_voice_id TEXT,
      provider TEXT, model_key TEXT, applied_digest TEXT, unresolved_count INTEGER DEFAULT 0, PRIMARY KEY(manifest_id, position));
    CREATE TABLE tts_plan_sessions (book_id TEXT, user_id TEXT, playback_id TEXT, mode TEXT, protocol INTEGER,
      chapter_ordinal INTEGER, content_version INTEGER, plan_id TEXT, manifest_id TEXT, cast_revision_id TEXT, expires INTEGER);
    CREATE TABLE tts_plan_finished (book_id TEXT, user_id TEXT, playback_id TEXT, manifest_id TEXT,
      PRIMARY KEY(book_id, user_id, playback_id, manifest_id));`);
}

function addManifest(db: DatabaseSync, anchor: SharedAudioKey, manifestId: string, state: string, protectUntil: number | null = null) {
  const segment = { ...anchor, plan_revision_id: `plan-${manifestId}`, manifest_id: manifestId, format: DEFAULT_FORMAT };
  db.prepare(`INSERT INTO tts_audio_manifests (id, book_id, content_version, content_hash, chapter_ordinal, plan_id,
    cast_revision_id, format, storage_chapter_id, state, protect_until, retained_ready_json)
    VALUES (?, ?, ?, 'content-hash', ?, ?, ?, ?, ?, ?, ?, '[]')`).run(manifestId, segment.book_id, segment.content_version,
    segment.chapter_ordinal, segment.plan_revision_id, segment.cast_revision_id, segment.format, chapterId(segment), state, protectUntil);
  db.prepare(`INSERT INTO tts_manifest_entries (manifest_id, position, source, start, end, character_id, part_digest, state)
    VALUES (?, 0, ?, ?, ?, 'role', 'part-digest', 'missing')`).run(manifestId, segment.source, segment.start, segment.end);
  return segment;
}

const voice = { provider: 'fish', actualVoiceId: 'old-voice', roleKey: '"role"' };

test('versioned leases fence writes, retain exact playback keys and commit rendering metadata with the object', (t) => {
  const { db, store, objects } = setup(t);
  manifestTables(db);
  db.exec(`CREATE TABLE tts_plan_work (work_key TEXT PRIMARY KEY, book_id TEXT, manifest_id TEXT, attempt_id TEXT,
    job_id TEXT, state TEXT, committed_hash TEXT, updated_at INTEGER);
    CREATE TABLE managed_tts_attempts (id TEXT PRIMARY KEY, committed_hash TEXT);`);
  const legacy = key('versioned');
  const legacyLease = store.reserve(legacy)!;
  const old = addManifest(db, legacy, 'old', 'active');
  const next = addManifest(db, legacy, 'next', 'staging');
  const oldLease = store.reserve(old)!;
  const nextLease = store.reserve(next)!;
  assert.ok(oldLease && nextLease);
  assert.notEqual(segmentId(old), segmentId(next));
  assert.equal(store.put(legacy, audio(), legacyLease), null);
  assert.equal(store.put(next, audio(), oldLease), null);
  assert.equal(store.put(next, audio()), null);
  assert.deepEqual(store.playbackChapter(old, 'reader', 'playback'), old);
  assert.equal(store.currentChapter(legacy)?.manifest_id, 'old');
  db.prepare("INSERT INTO tts_plan_work (work_key, book_id, attempt_id, state) VALUES (?, ?, 'right', 'awaiting_commit')")
    .run(segmentId(next), legacy.book_id);
  db.exec("INSERT INTO managed_tts_attempts (id) VALUES ('right')");
  const input = { ...pcm(), ...voice, renderDigest: 'render', modelKey: 'model', appliedDigest: 'applied', unresolvedCount: 2 };
  assert.equal(store.put(next, { ...input, attemptId: 'stale' }, nextLease), null);
  assert.equal(store.lookup(next), null);
  assert.ok(store.put(next, { ...input, attemptId: 'right' }, nextLease));
  assert.deepEqual(store.getCachedOrdinals(legacy), []);
  const ready = db.prepare(`SELECT state, object_hash, render_digest, model_key, applied_digest, unresolved_count
    FROM tts_manifest_entries WHERE manifest_id = 'next'`).get()!;
  assert.deepEqual(Object.values(ready), ['ready', createHash('sha256').update(input.audio).digest('hex'), 'render', 'model', 'applied', 2]);
  assert.equal(db.prepare('SELECT committed_hash FROM tts_plan_work').get()?.committed_hash, ready.object_hash);
  assert.equal(store.verifiedObjectHash(next), ready.object_hash);
  const path = join(objects, String(ready.object_hash));
  writeFileSync(path, Buffer.alloc(input.audio.byteLength));
  assert.equal(store.verifiedObjectHash(next), null);
  writeFileSync(path, input.audio);
  db.exec("UPDATE tts_audio_manifests SET state = 'retained' WHERE id = 'old'; UPDATE tts_audio_manifests SET state = 'active' WHERE id = 'next'");
  assert.equal(store.put(old, input, oldLease), null);
  assert.equal(store.currentChapter(legacy)?.manifest_id, 'next');
  assert.deepEqual(store.getCachedOrdinals(legacy), [1]);
  assert.deepEqual(store.cachedRanges({ ...next, end: 5 }), []);
  assert.equal(store.markComplete(next, []), false);
  assert.equal(store.markComplete(next, [next]), true);
});

test('copyPart preserves the actual rendering and pins only for unchanged audio, including inside publication transactions', (t) => {
  const { db, store } = setup(t);
  manifestTables(db);
  const base = key('inherit-manifest');
  assert.ok(store.put(base, audio()));
  const previous = addManifest(db, base, 'previous', 'active');
  const changedCast = addManifest(db, { ...base, cast_revision_id: 'new-cast' }, 'changed-cast', 'staging');
  const sameCast = addManifest(db, base, 'same-cast', 'staging');
  const outOfScope = addManifest(db, { ...base, chapter_ordinal: 2 }, 'other-chapter', 'staging');
  const lease = store.reserve(previous)!;
  assert.ok(store.put(previous, { ...pcm(), ...voice, characterId: 'role', renderDigest: 'original-render' }, lease));
  lease.release();
  assert.equal(store.copyPart(previous, outOfScope), false);
  const writer = store.reserve(changedCast)!;
  assert.equal(store.copyPart(previous, changedCast), false);
  writer.release();
  withImmediateTransaction(db, () => {
    assert.equal(store.copyPart(previous, changedCast), true);
    assert.equal(store.copyPart(previous, sameCast, false), true);
  });
  assert.equal(store.lookup(changedCast)?.inherited, true);
  assert.equal(store.lookup(changedCast)?.actual_voice_id, voice.actualVoiceId);
  assert.equal(store.chapterVoice(changedCast, voice.roleKey), null);
  assert.equal(store.lookup(sameCast)?.inherited, false);
  assert.equal(store.chapterVoice(sameCast, voice.roleKey)?.actual_voice_id, voice.actualVoiceId);
  assert.ok(db.prepare('SELECT render_digest FROM tts_manifest_entries WHERE state = ?').all('ready')
    .every((row) => row.render_digest === 'original-render'));
  assert.equal(store.inheritRevision({ ...base, cast_revision_id: 'legacy-new' }, [base.cast_revision_id]), 0);
  assert.equal(store.previewCleanup().protected.find(({ manifest_id }) => manifest_id === 'same-cast')?.reason, 'staging');
  db.exec("UPDATE tts_audio_manifests SET state = 'retired' WHERE id = 'same-cast'");
  assert.equal(store.releaseRetiredManifest(sameCast), true);
  assert.equal(store.lookup(sameCast), null);
  assert.equal(db.prepare("SELECT state FROM tts_manifest_entries WHERE manifest_id = 'same-cast'").get()?.state, 'missing');
  assert.ok(store.lookup(changedCast));
  assert.equal(store.usage().objects, 2);
});

test('space reclamation follows the text through manifest changes and only published audio restores it', (t) => {
  const { db, store, time, options, dbPath } = setup(t);
  manifestTables(db);
  const base = key('reclaim');
  const initial = addManifest(db, base, 'original', 'active');
  const write = (target: SharedAudioKey) => {
    const lease = store.reserve(target)!;
    assert.ok(store.put(target, pcm(), lease));
    lease.release();
    assert.ok(store.markComplete(target, [target]));
  };
  write(initial);
  time.free = 0;
  assert.deepEqual(store.cleanup().reclaimed.map(ch => ch.manifest_id), ['original']);
  assert.ok(store.isReclaimed(base));
  assert.equal(store.isReclaimed({ ...base, content_version: 2 }), false);
  assert.equal(store.isReclaimed({ ...base, chapter_ordinal: 2 }), false);
  // Simulate upgrading from the physical reclaimed flag alone.
  db.exec('DROP TABLE shared_audio_reclaims');
  const upgraded = new SharedAudio(db, dbPath, options);
  assert.ok(upgraded.isReclaimed(base));
  time.free = 10_000;
  db.exec("UPDATE tts_audio_manifests SET state='retained' WHERE id='original'");
  const rebuilt = addManifest(db, base, 'rebuilt', 'active');
  assert.ok(store.isReclaimed(rebuilt));
  const staged = addManifest(db, base, 'staged', 'staging');
  write(staged);
  assert.ok(store.isReclaimed(base));
  db.exec("UPDATE tts_audio_manifests SET state='retired' WHERE id='staged'");
  assert.ok(store.releaseRetiredManifest(staged));
  assert.ok(store.isReclaimed(base));
  write(rebuilt);
  assert.equal(new SharedAudio(db, dbPath, options).isReclaimed(base), false);
  time.free = 0;
  assert.equal(store.cleanup().reclaimed.length, 1);
  assert.ok(store.isReclaimed(base));
  time.free = 10_000;
  const manual = addManifest(db, base, 'manual', 'staging');
  write(manual);
  assert.ok(store.isReclaimed(base));
  db.exec(`UPDATE tts_audio_manifests SET state='retained' WHERE id='rebuilt';
    UPDATE tts_audio_manifests SET state='active' WHERE id='manual'`);
  assert.equal(store.isReclaimed(base), false);
  time.free = 0;
  assert.equal(store.cleanup().reclaimed.length, 1);
  assert.ok(store.isReclaimed(base));
  withImmediateTransaction(db, () => store.removeBookReferences(base.book_id));
  assert.equal(store.isReclaimed(base), false);
});

test('only the finished manifest is eligible for reclamation after its rollback protection expires', (t) => {
  const { db, store, time } = setup(t, { capacityBytes: 100 });
  manifestTables(db);
  const base = key('finished-manifest');
  const old = addManifest(db, base, 'old', 'active');
  const current = addManifest(db, base, 'current', 'staging');
  const write = (segment: SharedAudioKey, sample: number) => {
    const lease = store.reserve(segment)!;
    assert.ok(store.put(segment, { ...pcm(sample), ...voice }, lease));
    lease.release();
  };
  write(old, 1);
  write(current, 2);
  const protection = time.now + 100;
  db.prepare("UPDATE tts_audio_manifests SET state = 'retained', protect_until = ? WHERE id = 'old'").run(protection);
  db.exec("UPDATE tts_audio_manifests SET state = 'active' WHERE id = 'current'");
  db.prepare(`INSERT INTO tts_plan_sessions VALUES (?, 'reader', 'playback', 'cast', 1, 1, 1, ?, ?, ?, ?)`)
    .run(base.book_id, old.plan_revision_id, old.manifest_id, old.cast_revision_id, time.now + 10_000);
  assert.equal(store.finish(base.book_id, 'reader', 'playback', 1, current), false);
  assert.equal(store.finish(base.book_id, 'reader', 'playback', 1, old), true);
  db.exec('UPDATE tts_plan_sessions SET chapter_ordinal = 4, manifest_id = NULL');
  assert.deepEqual(store.previewCleanup().protected.map(({ manifest_id, reason }) => [manifest_id, reason]).sort(),
    [['current', 'playback_incomplete'], ['old', 'rollback']]);
  time.now = protection;
  assert.deepEqual(store.previewCleanup().candidates.map(({ manifest_id }) => manifest_id), ['old']);
  assert.deepEqual(store.cleanup().reclaimed.map(({ manifest_id }) => manifest_id), ['old']);
  assert.equal(store.lookup(old), null);
  assert.equal(store.isReclaimed(current), false, 'collecting retained history does not retire active demand');
  assert.ok(store.lookup(current));
  assert.equal(db.prepare("SELECT state FROM tts_manifest_entries WHERE manifest_id = 'old'").get()?.state, 'missing');
  assert.equal(db.prepare("SELECT retained_ready_json FROM tts_audio_manifests WHERE id = 'old'").get()?.retained_ready_json, '[]');
});

test('foreground synthesis uses a live work key and can deliver audio without disk space', async (t) => {
  const { db, store, time } = setup(t, { capacityBytes: 800_000 });
  manifestTables(db);
  const anchor = addManifest(db, key('foreground'), 'current', 'active');
  const reading = { start: 0, marks: [{ start: 0, end: 1, original: '重', pinyin: ['chóng'], replacement: null }] };
  const request = { bookId: anchor.book_id, userId: 'reader', voiceId: 'voice', text: '重庆。', rate: 1, format: DEFAULT_FORMAT,
    reading, signal: new AbortController().signal, beforeAttempt: () => {} };
  let sends = 0;
  const castAudio = new CastAudio(store, { canReplacePinnedVoice: () => false, canStore: () => true, speak: async (routing) => {
    routing.beforeAttempt?.();
    assert.equal(routing.workKey, `live:${segmentId(anchor)}`);
    assert.deepEqual(routing.reading, reading);
    sends += 1;
    return { ...pcm(), provider: 'fish', actualVoiceId: 'voice', accountId: 'account', storageAllowed: true };
  } });
  time.free = 0;
  assert.deepEqual((await castAudio.generateShared(anchor, 'role', request, () => {})).audio.audio, pcm().audio);
  assert.equal(store.lookup(anchor), null);
  time.free = 800_000;
  const result = await castAudio.generateShared(anchor, 'role', request, () => {});
  assert.equal(result.cacheHit, false);
  assert.equal(sends, 2);
  assert.ok(store.lookup(anchor));
  await assert.rejects(castAudio.generateShared(anchor, 'role', { ...request, keepVoice: true, preferredVoiceId: 'other' }, () => {}),
    { code: 'voice_pin_mismatch' });
  assert.equal(sends, 2);
});

test('simultaneous reader requests are merged only within the same physical manifest', async () => {
  const flights = new AudioFlights();
  const first = { ...key('flight'), plan_revision_id: 'plan', manifest_id: 'first', format: DEFAULT_FORMAT };
  const second = { ...first, manifest_id: 'second' };
  const waiter = () => ({ signal: new AbortController().signal, authorize: () => {} });
  let sends = 0;
  const generate = async () => ({ ...audio(String(++sends)), provider: 'fish' as const, actualVoiceId: 'voice', accountId: 'account', storageAllowed: true });
  const results = await Promise.all([flights.run(first, waiter(), generate), flights.run(first, waiter(), generate),
    flights.run(second, waiter(), generate)]);
  assert.deepEqual(results.map(({ audio }) => audio.toString()), ['1', '1', '2']);
});

test('Fish Audio and Speechify clips retain their provider and voice when written and read back', (t) => {
  const { store } = setup(t);
  for (const provider of ['fish', 'speechify']) {
    const segment = key(provider);
    const input = { ...audio(provider), provider, actualVoiceId: `${provider}-voice`, accountId: provider, roleKey: 'narrator' };
    assert.equal(store.put(segment, input)?.provider, provider);
    const cached = store.get(segment);
    assert.ok(cached);
    assert.deepEqual(cached.audio, input.audio);
    assert.equal(cached.record.provider, provider);
    assert.equal(store.chapterVoice(segment, 'narrator')?.actual_voice_id, input.actualVoiceId);
    cached.release();
  }
});

test('single writer across concurrent SQLite connections, with expiry fencing and independent read leases', async (t) => {
  const { dbPath, store, time } = setup(t, { writeLeaseMs: 100 });
  const segment = key('concurrent');
  const barrier = new SharedArrayBuffer(4);
  const workers = [0, 1].map(() => new Worker(`
    const { parentPort, workerData } = require('node:worker_threads');
    const { DatabaseSync } = require('node:sqlite');
    (async () => {
      const { SharedAudio } = await import(workerData.module);
      const db = new DatabaseSync(workerData.dbPath);
      const store = new SharedAudio(db, workerData.dbPath, { now: () => workerData.now, writeLeaseMs: 100,
        minimumFreeBytes: 0, diskSpace: () => ({ capacityBytes: 10000, freeBytes: 10000 }) });
      const barrier = new Int32Array(workerData.barrier);
      Atomics.add(barrier, 0, 1);
      Atomics.notify(barrier, 0);
      while (Atomics.load(barrier, 0) < 2) Atomics.wait(barrier, 0, 1);
      parentPort.postMessage(store.reserve(workerData.segment)?.id ?? null);
      db.close();
    })().catch((error) => { throw error; });
  `, { eval: true, workerData: { barrier, dbPath, segment, now: time.now, module: new URL('../src/tts/shared-audio.ts', import.meta.url).href } }));
  t.after(() => Promise.all(workers.map((worker) => worker.terminate())));
  const results = await Promise.all(workers.map(async (worker) => (await once(worker, 'message'))[0] as string | null));
  const winners = results.filter((id): id is string => id !== null);
  assert.equal(winners.length, 1);
  assert.equal(store.isWriting(segment), true);
  assert.equal(store.reserve(segment), null);
  assert.equal(store.put(segment, audio()), null);
  time.now += 100;
  assert.equal(store.isWriting(segment), false);
  const replacement = store.reserve(segment)!;
  assert.ok(replacement);
  assert.equal(store.put(segment, audio(), { ...replacement, id: winners[0]! }), null);
  assert.ok(store.put(segment, audio(), replacement));
  replacement.release();
  assert.equal(store.isWriting(segment), false);
  assert.equal(store.reserve(segment), null);

  const first = store.get(segment)!;
  const second = store.get(segment)!;
  assert.deepEqual(first.audio, audio().audio);
  assert.equal(first.record.rate, SHARED_AUDIO_RATE);
  time.free = 16;
  first.release();
  assert.equal(store.previewCleanup().protected[0]?.reason, 'read_lease');
  second.release();
  assert.equal(store.cleanup().reclaimed_bytes, 4);
});

test('shared physical objects remain until every chapter reference is removed', (t) => {
  const { store, time, objects } = setup(t);
  const first = key('cold');
  const second = key('pinned');
  const third = key('other');
  assert.ok(store.put(first, audio()));
  assert.ok(store.put(second, audio()));
  assert.ok(store.put(third, audio('uniq')));
  assert.equal(readdirSync(objects).length, 2);
  assert.equal(store.usage().used_bytes, 8);
  assert.deepEqual(store.usage().chapters.map((chapter) => chapter.bytes), [4, 4, 4]);
  const pin = store.pin(second);
  time.free = 16;
  const plan = store.previewCleanup();
  assert.deepEqual(plan.candidates.map((candidate) => [candidate.book_id, candidate.reclaimable_bytes]), [['cold', 0], ['other', 4]]);
  assert.equal(store.cleanup(plan).reclaimed_bytes, 4);
  assert.equal(store.lookup(first), null);
  assert.equal(store.chapterUsage(first).status, 'reclaimed');
  assert.ok(store.lookup(second));
  assert.equal(readdirSync(objects).length, 1);
  pin.release();
  assert.equal(store.cleanup().reclaimed_bytes, 4);
  assert.deepEqual(readdirSync(objects), []);
});

test('book removal rolls back with the caller and invalidates existing write, pin and staging leases on commit', (t) => {
  const { db, store, objects } = setup(t);
  const removed = key('a"_%');
  const retained = key(`${removed.book_id}-other`);
  const unwritten = key(removed.book_id, 2);
  const next = key(removed.book_id, 1, 3);
  const voice = { actualVoiceId: 'old', provider: 'mock', roleKey: 'speaker' };
  const newVoice = { ...voice, actualVoiceId: 'new' };
  for (const chapter of [removed, retained]) {
    assert.ok(store.put(chapter, { ...audio(), ...voice }));
    store.touch(chapter.book_id, 'user', 'player', 1, revision);
    assert.equal(store.finish(chapter.book_id, 'user', 'player', 1, revision), true);
    store.recordPlayback(chapter, 'user', { cacheHit: true, durationMs: 1 });
  }
  const writer = store.reserve(unwritten, 4)!;
  const pin = store.pin(unwritten);
  const otherWriter = store.reserve(key(retained.book_id, 2), 4)!;
  const replacement = 'deleted-book-replacement';
  assert.equal(store.beginReplacement(replacement, removed, voice.roleKey, store.chapterVoice(removed, voice.roleKey),
    [removed, next]), 'staging');
  const staged = store.reserveReplacement(replacement, removed)!;
  assert.ok(store.putReplacement(replacement, removed, { ...audio('staged'), ...newVoice }, staged));
  const pending = store.reserveReplacement(replacement, next, 4)!;
  const filesBefore = readdirSync(objects);

  db.exec('BEGIN IMMEDIATE');
  store.removeBookReferences(removed.book_id);
  assert.equal(store.lookup(removed), null);
  assert.deepEqual(readdirSync(objects), filesBefore);
  db.exec('ROLLBACK');
  assert.ok(store.lookup(removed));
  assert.ok(store.lookupReplacement(replacement, removed));
  assert.equal(writer.renew(), true);
  assert.equal(pending.renew(), true);

  withImmediateTransaction(db, () => store.removeBookReferences(removed.book_id));
  withImmediateTransaction(db, () => store.removeBookReferences(removed.book_id));
  assert.equal(store.hasRevision(removed), false);
  assert.equal(store.chapterVoice(removed, voice.roleKey), null);
  assert.equal(store.lookupReplacement(replacement, removed), null);
  assert.equal(store.renewReplacement(replacement), false);
  assert.equal(store.commitReplacement(replacement), false);
  assert.equal(pin.renew(), false);
  assert.equal(writer.renew(), false);
  assert.equal(staged.renew(), false);
  assert.equal(pending.renew(), false);
  assert.equal(store.put(unwritten, audio('late'), writer), null);
  assert.equal(store.putReplacement(replacement, next, { ...audio('late'), ...newVoice }, pending), null);
  assert.equal(otherWriter.renew(), true);
  assert.ok(store.chapterVoice(retained, voice.roleKey));
  for (const table of ['shared_audio_sessions', 'shared_audio_finished', 'shared_audio_activity', 'shared_audio_playback_usage']) {
    assert.deepEqual(db.prepare(`SELECT book_id FROM ${table}`).all().map((row) => row.book_id), [retained.book_id]);
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS total FROM shared_audio_replacements').get()?.total, 0);
});

test('orphan reclamation after book removal preserves active readers and other books’ published and staged hashes', (t) => {
  const { db, store, time, objects } = setup(t);
  const removed = key('removed');
  const retained = key('retained');
  const reservedRead = key(removed.book_id, 1, 3);
  const sharedStaged = key(removed.book_id, 1, 6);
  const orphan = key(removed.book_id, 1, 9);
  const retainedStaged = key(retained.book_id, 1, 3);
  const voice = { provider: 'mock', actualVoiceId: 'new' };
  assert.ok(store.put(removed, audio('shared published')));
  assert.ok(store.put(retained, audio('shared published')));
  assert.ok(store.put(reservedRead, audio('in transfer')));
  assert.ok(store.put(sharedStaged, audio('shared staged')));
  assert.ok(store.put(orphan, audio('orphan')));
  const read = store.get(reservedRead)!;
  const transferHash = createHash('sha256').update(read.audio).digest('hex');
  assert.equal(store.beginReplacement('retained-stage', retained, 'speaker', null, [retainedStaged]), 'staging');
  const staged = store.reserveReplacement('retained-stage', retainedStaged)!;
  assert.ok(store.putReplacement('retained-stage', retainedStaged, { ...audio('shared staged'), ...voice }, staged));
  const cold = key('cold');
  assert.ok(store.put(cold, audio('cold book')));

  withImmediateTransaction(db, () => store.removeBookReferences(removed.book_id));
  time.free = 0;
  assert.ok(store.previewCleanup().candidates.some((candidate) => candidate.book_id === cold.book_id));
  assert.equal(store.reclaimUnreferenced(), Buffer.byteLength('orphan'));
  assert.ok(store.lookup(cold));
  assert.equal(store.get(reservedRead), null);
  assert.equal(read.renew(), true);
  assert.ok(readdirSync(objects).includes(transferHash));
  assert.ok(db.prepare('SELECT 1 FROM shared_audio_objects WHERE hash = ?').get(transferHash));
  const sameHashRead = store.get(retained)!;
  assert.deepEqual(sameHashRead.audio, audio('shared published').audio);
  sameHashRead.release();
  assert.ok(store.lookupReplacement('retained-stage', retainedStaged));
  assert.equal(store.commitReplacement('retained-stage'), true);
  const newRead = store.get(retainedStaged)!;
  assert.deepEqual(newRead.audio, audio('shared staged').audio);
  newRead.release();
  read.release();
  assert.equal(store.reclaimUnreferenced(), Buffer.byteLength('in transfer'));
  assert.ok(!readdirSync(objects).includes(transferHash));
  assert.equal(db.prepare('SELECT 1 FROM shared_audio_objects WHERE hash = ?').get(transferHash), undefined);
});

test('a read lease survives a stale preview, can renew, and expires without explicit release', (t) => {
  const { store, time } = setup(t, { readLeaseMs: 50 });
  const segment = key('lease');
  assert.ok(store.put(segment, audio()));
  time.free = 16;
  const initial = store.previewCleanup();
  assert.equal(initial.candidates.length, 1);
  const read = store.get(segment)!;
  assert.ok(read);
  assert.equal(store.cleanup(initial).reclaimed.length, 0);
  time.now += 40;
  assert.equal(read.renew(), true);
  time.now += 40;
  assert.equal(store.cleanup().reclaimed.length, 0);
  time.now += 10;
  assert.equal(read.renew(), false);
  assert.equal(store.cleanup().reclaimed_bytes, 4);
  assert.equal(store.get(segment), null);
  assert.deepEqual(read.audio, audio().audio);
  read.release();
});

test('activity prioritizes cold books, checks every device, and ignores skipped chapters', (t) => {
  const { db, store, time } = setup(t, { heartbeatMs: 30, pauseGraceMs: 100 });
  db.exec('CREATE TABLE user_progress (book_id TEXT, user_id TEXT, updated_at TEXT)');
  const reading = db.prepare('INSERT INTO user_progress VALUES (?, ?, ?)');
  const at = new Date(time.now).toISOString();
  reading.run('two-readers', 'first', at);
  reading.run('two-readers', 'second', at);
  reading.run('one-reader', 'first', at);
  for (const [index, book] of ['cold', 'one-reader', 'two-readers'].entries()) {
    assert.ok(store.put(key(book), audio(`b00${index}`)));
  }
  for (let ordinal = 1; ordinal <= 6; ordinal += 1) assert.ok(store.put(key('playing', ordinal), audio(`p00${ordinal}`)));
  store.touch('playing', 'first', 'device-a', 1, revision);
  store.touch('playing', 'second', 'device-b', 1, revision);
  assert.equal(store.finish('playing', 'first', 'device-a', 1, revision), true);
  store.touch('playing', 'first', 'device-a', 5, revision);
  assert.equal(store.finish('playing', 'first', 'device-a', 2, revision), false);
  time.free = 0;
  let preview = store.previewCleanup();
  assert.deepEqual(preview.candidates.map(({ book_id }) => book_id), ['cold', 'one-reader', 'two-readers']);
  assert.equal(preview.protected.find((item) => item.book_id === 'playing' && item.chapter_ordinal === 1)?.reason, 'active_window');
  assert.equal(store.finish('playing', 'second', 'device-b', 1, revision), true);
  store.touch('playing', 'second', 'device-b', 5, revision);
  preview = store.previewCleanup();
  assert.deepEqual(preview.candidates.map(({ book_id, chapter_ordinal, reason }) => [book_id, chapter_ordinal, reason]), [
    ['cold', 1, 'cold_book'], ['one-reader', 1, 'cold_book'], ['two-readers', 1, 'cold_book'], ['playing', 1, 'completed_chapter'],
  ]);
  assert.deepEqual(preview.protected.filter((item) => item.reason === 'active_window').map((item) => item.chapter_ordinal), [4, 5, 6]);
  assert.equal(preview.protected.find((item) => item.chapter_ordinal === 2)?.reason, 'playback_incomplete');
  store.touch('playing', 'second', 'device-b', 2, revision);
  const cleanup = store.cleanup(preview);
  assert.deepEqual(cleanup.reclaimed.map(({ book_id }) => book_id), ['cold', 'one-reader', 'two-readers']);
  assert.equal(store.chapterUsage(key('playing')).segments, 1);
});

test('repeated paused reports keep the original grace deadline, including after cleanup', (t) => {
  const { store, time } = setup(t, { heartbeatMs: 30, pauseGraceMs: 100 });
  const segment = key('paused');
  assert.ok(store.put(segment, audio()));
  store.touch('paused', 'user', 'device', 1, revision);
  time.now += 60;
  store.touch('paused', 'user', 'device', 1, revision, true);
  time.free = 16;
  time.now += 99;
  store.touch('paused', 'user', 'device', 1, revision, true);
  assert.equal(store.previewCleanup().protected[0]?.reason, 'active_window');
  time.now += 1;
  store.touch('paused', 'user', 'device', 1, revision, true);
  assert.equal(store.previewCleanup().candidates[0]?.reason, 'cold_book');
  assert.equal(store.cleanup().reclaimed_bytes, 4);
  time.free = 30;
  assert.ok(store.put(segment, audio()));
  store.touch('paused', 'user', 'device', 1, revision, true);
  assert.deepEqual(store.previewCleanup().protected, []);
  store.touch('paused', 'user', 'device', 1, revision);
  assert.equal(store.previewCleanup().protected[0]?.reason, 'active_window');
});

test('complete chapters degrade after a missing object and recover while retaining their exact segment roster', (t) => {
  const { dbPath, store, objects } = setup(t, { capacityBytes: 10 });
  const one = key('restore');
  const two = key('restore', 1, 3);
  assert.ok(store.put(one, audio('first')));
  const [firstObject] = readdirSync(objects);
  assert.ok(firstObject);
  assert.equal(store.markComplete(one, [one, two]), false);
  assert.ok(store.put(two, audio('last')));
  assert.equal(store.markComplete(one, [one, two]), true);
  assert.equal(store.chapterUsage(one).status, 'complete');
  rmSync(join(objects, firstObject));
  const db = new DatabaseSync(dbPath);
  t.after(() => db.close());
  const restored = new SharedAudio(db, dbPath, { capacityBytes: 10, minimumFreeBytes: 0 });
  assert.equal(restored.lookup(one), null);
  assert.equal(restored.get(one), null);
  assert.equal(restored.chapterUsage(one).status, 'partial');
  assert.equal(restored.markComplete(one), false);
  assert.equal(restored.usage().used_bytes, 4);
  const reservation = restored.reserve(one, 5)!;
  assert.ok(reservation);
  assert.ok(restored.put(one, audio('first'), reservation));
  reservation.release();
  assert.equal(restored.chapterUsage(one).status, 'complete');
  assert.equal(restored.usage().used_bytes, 9);
  assert.equal(restored.lookup({ ...one, source: 'heading' }), null);
  assert.equal(restored.lookup({ ...one, content_version: 2 }), null);
  assert.equal(restored.lookup({ ...one, cast_revision_id: 'other' }), null);
  assert.equal(restored.lookup({ ...one, end: one.end + 1 }), null);
});

test('inheritance combines compatible history newest first while retaining target clips, pins and physical objects', (t) => {
  const { db, store, objects } = setup(t);
  const old = (start: number, ordinal = 1) => key('inheritance', ordinal, start);
  const newest = (start: number, ordinal = 1) => ({ ...old(start, ordinal), cast_revision_id: 'newest' });
  const target = (start: number, ordinal = 1) => ({ ...old(start, ordinal), cast_revision_id: 'target' });
  const next = (start: number, ordinal = 1) => ({ ...old(start, ordinal), cast_revision_id: 'next' });
  const voice = (actualVoiceId: string) => ({ actualVoiceId, provider: 'mock', roleKey: 'speaker' });
  for (const start of [0, 3, 6, 9]) assert.ok(store.put(old(start), { ...audio(`old${start}`), ...voice('old') }));
  assert.ok(store.markComplete(old(0), [old(0), old(3), old(6), old(9)]));
  assert.ok(store.put(newest(0), { ...audio('newest0'), ...voice('newest') }));
  assert.ok(store.put(newest(3), { ...audio('unavailable'), ...voice('newest') }));
  assert.ok(store.put(newest(0, 2), audio('partial')));
  assert.ok(store.put(target(6), { ...audio('target6'), ...voice('target') }));
  assert.ok(store.put({ ...old(12), content_version: 2 }, audio('other content')));
  assert.ok(store.put({ ...old(12), book_id: 'other' }, audio('other book')));
  assert.ok(store.put({ ...old(12), cast_revision_id: 'incompatible' }, audio('other analysis')));
  rmSync(join(objects, createHash('sha256').update('unavailable').digest('hex')));
  const before = readdirSync(objects).sort();

  db.exec('BEGIN IMMEDIATE');
  assert.equal(store.inheritRevision(target(0), ['newest', revision.cast_revision_id]), 4);
  assert.deepEqual(store.getCompleteOrdinals(target(0)), [1]);
  db.exec('ROLLBACK');
  assert.equal(store.lookup(target(0)), null);
  assert.equal(store.lookup(target(6))?.inherited, false);
  assert.equal(store.inheritRevision(target(0), ['newest', revision.cast_revision_id, 'newest', 'target']), 4);
  assert.deepEqual(readdirSync(objects).sort(), before);
  assert.deepEqual({ ...store.usage().playback_30_days }, { shared_requests: 0, live_requests: 0 });
  assert.equal(store.lookup(target(0))?.actual_voice_id, 'newest');
  assert.equal(store.lookup(target(3))?.actual_voice_id, 'old');
  assert.equal(store.lookup(target(6))?.actual_voice_id, 'target');
  assert.equal(store.lookup(target(12)), null);
  assert.equal(store.chapterVoice(target(0), 'speaker')?.actual_voice_id, 'target');
  const inherited = store.get(target(3))!;
  assert.deepEqual(inherited.audio, audio('old3').audio);
  assert.equal(inherited.record.inherited, true);
  inherited.release();
  assert.equal(store.chapterUsage(target(0, 2)).status, 'partial');
  assert.equal(store.inheritRevision(target(0), ['newest', revision.cast_revision_id]), 0);

  assert.equal(store.inheritRevision(next(0), ['target']), 5);
  assert.equal(store.chapterVoice(next(0), 'speaker'), null);
  assert.equal(store.lookup(next(6))?.inherited, true);
  assert.ok(store.put(next(12), { ...audio('next12'), ...voice('next') }));
  assert.equal(store.put(next(15), { ...audio('wrong pin'), ...voice('old') }), null);
  rmSync(join(objects, createHash('sha256').update('old9').digest('hex')));
  assert.deepEqual(store.getCompleteOrdinals(next(0)), []);
  assert.equal(store.chapterUsage(next(0)).status, 'partial');
  assert.equal(store.chapterUsage(next(0)).expected_segments, 4);
  assert.ok(store.put(next(9), { ...audio('next9'), ...voice('next') }));
  assert.equal(store.lookup(next(9))?.inherited, false);
  assert.deepEqual(store.getCompleteOrdinals(next(0)), [1]);
  assert.equal(store.lookup(old(0))?.inherited, false);
  assert.equal(store.lookup(target(9)), null);
});

test('a bounded exclusion predicate can match narrator and legacy anchors, and fully excluded chapters lose the historical manifest', (t) => {
  const { db, store } = setup(t);
  const old = (ordinal: number, start = 0) => key('exclude', ordinal, start);
  const target = (ordinal: number, start = 0) => ({ ...old(ordinal, start), cast_revision_id: 'target' });
  for (const ordinal of [1, 2, 3, 4]) {
    assert.ok(store.put(old(ordinal), audio(`legacy${ordinal}`)));
    assert.ok(store.put(old(ordinal, 3), { ...audio(`narration${ordinal}`), roleKey: 'null', actualVoiceId: 'narrator', provider: 'mock' }));
    assert.ok(store.markComplete(old(ordinal), [old(ordinal), old(ordinal, 3)]));
  }
  db.exec('BEGIN IMMEDIATE');
  assert.throws(() => store.inheritRevision(target(1), [revision.cast_revision_id], {
    chapter_start: 2,
    exclude: () => { throw new Error('analysis unavailable'); },
  }), /analysis unavailable/u);
  assert.equal(db.isTransaction, true);
  assert.equal(store.lookup(target(1)), null);
  db.exec('COMMIT');

  const seen: Array<[number, number]> = [];
  assert.equal(store.inheritRevision(target(1), [revision.cast_revision_id], {
    start: 2, end: 3,
    matches: (anchor) => {
      assert.equal(anchor.cast_revision_id, 'target');
      seen.push([anchor.chapter_ordinal, anchor.start]);
      return anchor.chapter_ordinal === 3 || anchor.start === 0;
    },
  }), 5);
  assert.deepEqual(seen.sort(), [[2, 0], [2, 3], [3, 0], [3, 3]]);
  assert.equal(store.lookup(target(2)), null);
  assert.ok(store.lookup(target(2, 3))?.inherited);
  assert.equal(store.chapterUsage(target(2)).expected_segments, 2);
  assert.equal(store.chapterUsage(target(3)).expected_segments, null);
  assert.deepEqual(store.getCompleteOrdinals(target(1)), [1, 4]);
  assert.deepEqual(store.getCompleteOrdinals(old(1)), [1, 2, 3, 4]);

  const following = { ...target(1), cast_revision_id: 'following' };
  assert.equal(store.inheritRevision(following, ['target']), 5);
  assert.equal(store.lookup({ ...following, chapter_ordinal: 2 }), null);
  assert.equal(store.chapterUsage({ ...following, chapter_ordinal: 3 }).expected_segments, null);
});

test('role exclusion leaves existing target manifests and out-of-scope chapter references intact', (t) => {
  const { store } = setup(t);
  const dialogue = key('role-exclusion');
  const heading = { ...dialogue, source: 'heading' as const };
  const outside = { ...dialogue, chapter_ordinal: 2 };
  const voice = { actualVoiceId: 'one', provider: 'mock', roleKey: 'dialogue' };
  assert.ok(store.put(dialogue, { ...audio('old dialogue'), ...voice }));
  assert.ok(store.put(heading, { ...audio('heading'), ...voice, roleKey: 'narrator' }));
  assert.ok(store.put(outside, { ...audio('outside'), ...voice }));
  assert.ok(store.markComplete(dialogue, [dialogue, heading]));
  const target = { ...dialogue, cast_revision_id: 'target' };
  assert.ok(store.put(target, { ...audio('already generated'), ...voice }));
  assert.ok(store.markComplete(target, [target]));
  assert.equal(store.inheritRevision(target, [revision.cast_revision_id], {
    chapter_end: 1, role_keys: ['dialogue'],
  }), 2);
  assert.equal(store.lookup(target)?.inherited, false);
  assert.equal(store.lookup({ ...target, source: 'heading' })?.inherited, true);
  assert.equal(store.lookup({ ...target, chapter_ordinal: 2 })?.inherited, true);
  assert.equal(store.chapterUsage(target).expected_segments, 1);
});

test('reclaiming source references leaves inherited objects available and writer reservations take precedence', (t) => {
  const { store, time, objects } = setup(t);
  const source = key('retention');
  const target = { ...source, cast_revision_id: 'inherited' };
  assert.ok(store.put(source, audio('shared')));
  assert.ok(store.markComplete(source, [source]));
  const writer = store.reserve(target)!;
  assert.ok(writer);
  assert.equal(store.inheritRevision(target, [source.cast_revision_id]), 0);
  assert.deepEqual(store.getCompleteOrdinals(target), []);
  writer.release();
  assert.equal(store.inheritRevision(target, [source.cast_revision_id]), 1);
  const pin = store.pin(target);
  time.free = 10;
  assert.equal(store.cleanup().reclaimed_bytes, 0);
  assert.equal(store.lookup(source), null);
  assert.deepEqual(store.getCompleteOrdinals(source), []);
  assert.deepEqual(store.getCompleteOrdinals(target), [1]);
  assert.equal(readdirSync(objects).length, 1);
  pin.release();
  assert.equal(store.cleanup().reclaimed_bytes, 6);
  assert.deepEqual(store.getCompleteOrdinals(target), []);
});

test('voice pins are checked atomically across connections and released by chapter reclamation', (t) => {
  const { dbPath, options, store, time } = setup(t);
  const db = new DatabaseSync(dbPath);
  t.after(() => db.close());
  const other = new SharedAudio(db, dbPath, options);
  const first = key('voices');
  const second = key('voices', 1, 3);
  const firstVoice = { actualVoiceId: 'voice-a', provider: 'mock', accountId: 'acct-a', roleKey: 'narrator' };
  const nextVoice = { actualVoiceId: 'voice-b', provider: 'mock', accountId: 'acct-b', roleKey: 'narrator' };
  const pending = other.reserve(second)!;
  assert.ok(store.put(first, { ...audio(), ...firstVoice }));
  assert.equal(other.put(second, { ...audio('diff'), ...nextVoice }, pending), null);
  assert.equal(other.lookup(second), null);
  assert.equal(other.chapterVoice(second, 'narrator')?.actual_voice_id, 'voice-a');
  const winner = other.put(second, { ...audio('diff'), ...firstVoice }, pending);
  assert.equal(winner?.account_id, 'acct-a');
  assert.equal(winner?.provider, 'mock');
  time.free = 12;
  assert.equal(store.previewCleanup().protected[0]?.reason, 'write_reservation');
  pending.release();
  assert.equal(store.cleanup().reclaimed_bytes, 8);
  assert.equal(other.chapterVoice(first, 'narrator'), null);
  time.free = 99;
  assert.equal(other.put(first, { ...audio(), ...nextVoice })?.actual_voice_id, 'voice-b');
});

test('replacement publishes a complete role atomically in the job transaction and preserves old read leases', (t) => {
  const { db, dbPath, options, store, objects } = setup(t);
  const readerDb = new DatabaseSync(dbPath);
  t.after(() => readerDb.close());
  const reader = new SharedAudio(readerDb, dbPath, options);
  const first = key('replacement');
  const second = key('replacement', 1, 3);
  const knownOld = key('replacement', 1, 6);
  const legacyOld = key('replacement', 1, 9);
  const other = key('replacement', 1, 12);
  const legacyOther = key('replacement', 1, 15);
  const late = key('replacement', 1, 18);
  const role = 'speaker';
  const oldVoice = { actualVoiceId: 'old', provider: 'mock', roleKey: role, accountId: 'old-account' };
  const newVoice = { actualVoiceId: 'new', provider: 'mock', roleKey: role, accountId: 'new-account' };
  assert.ok(store.put(first, { ...audio('used'), ...oldVoice }));
  assert.ok(store.put(knownOld, { ...audio('old!'), ...oldVoice }));
  assert.ok(store.put(legacyOld, audio('legacy old')));
  assert.ok(store.put(other, { ...audio('different role'), ...oldVoice, roleKey: 'other' }));
  assert.ok(store.put(legacyOther, audio('legacy other')));
  assert.ok(store.markComplete(first, [first, knownOld, legacyOld, other, legacyOther]));
  assert.deepEqual(store.listLegacyByChapter(first).map(({ start }) => start), [9, 15]);
  const oldRead = reader.get(first)!;
  assert.deepEqual(oldRead.audio, audio('used').audio);
  const oldHash = createHash('sha256').update(oldRead.audio).digest('hex');
  const pending = reader.reserve(late)!;
  assert.ok(pending);
  const id = 'job/chapter/role/attempt-1';
  const oldPin = store.chapterVoice(first, role);
  db.exec('BEGIN IMMEDIATE');
  assert.equal(store.beginReplacement(id, first, role, oldPin, [first, second]), 'staging');
  const firstWrite = store.reserveReplacement(id, first, 4)!;
  assert.ok(firstWrite);
  assert.ok(store.putReplacement(id, first, { ...audio('new!'), ...newVoice }, firstWrite));
  db.exec('COMMIT');
  assert.equal(store.beginReplacement(id, first, role, oldPin, [second, first, first]), 'staging');
  assert.equal(store.beginReplacement(id, first, role, oldPin, [first]), null);
  assert.equal(store.beginReplacement('competing', first, role, oldPin, [first, second]), null);
  assert.equal(store.lookupReplacement(id, first)?.actual_voice_id, 'new');
  assert.equal(reader.lookup(first)?.actual_voice_id, 'old');
  assert.equal(reader.lookup(second), null);
  assert.equal(store.isWriting(first), false);
  assert.equal(store.reserveReplacement(id, late), null);
  assert.equal(store.commitReplacement(id, [legacyOld]), false);
  const secondWrite = store.reserveReplacement(id, second)!;
  assert.equal(store.putReplacement(id, second, { ...audio('oops'), ...oldVoice }, secondWrite), null);
  assert.ok(store.putReplacement(id, second, { ...audio('new!'), ...newVoice, accountId: 'same-voice-other-account' }, secondWrite));
  assert.equal(readdirSync(objects).length, 6);
  assert.equal(store.usage().reserved_bytes, 0);

  db.exec('BEGIN IMMEDIATE');
  assert.equal(store.commitReplacement(id, [legacyOld, other]), true);
  assert.equal(reader.lookup(first)?.actual_voice_id, 'old');
  assert.equal(reader.chapterVoice(first, role)?.actual_voice_id, 'old');
  db.exec('ROLLBACK');
  assert.equal(store.lookupReplacement(id, second)?.actual_voice_id, 'new');
  assert.equal(store.chapterVoice(first, role)?.actual_voice_id, 'old');

  db.exec('BEGIN IMMEDIATE');
  assert.equal(store.commitReplacement(id, [legacyOld, other]), true);
  db.exec('COMMIT');
  assert.equal(store.commitReplacement(id), true);
  assert.equal(store.beginReplacement(id, first, role, oldPin, [first, second]), 'committed');
  assert.equal(store.lookupReplacement(id, first), null);
  assert.equal(reader.lookup(first)?.actual_voice_id, 'new');
  assert.equal(reader.lookup(second)?.account_id, 'same-voice-other-account');
  assert.equal(reader.chapterVoice(first, role)?.actual_voice_id, 'new');
  assert.equal(reader.chapterVoice(first, role)?.account_id, 'new-account');
  assert.equal(reader.chapterVoice(first, 'other')?.actual_voice_id, 'old');
  assert.equal(reader.lookup(knownOld), null);
  assert.equal(reader.lookup(legacyOld), null);
  assert.ok(reader.lookup(other));
  assert.ok(reader.lookup(legacyOther));
  assert.equal(reader.chapterUsage(first).status, 'complete');
  assert.equal(reader.chapterUsage(first).expected_segments, 4);
  assert.equal(reader.put(late, { ...audio('late'), ...oldVoice }, pending), null);
  pending.release();
  assert.equal(store.cleanup().reclaimed_bytes, Buffer.byteLength('old!legacy old'));
  assert.ok(readdirSync(objects).includes(oldHash));
  assert.equal(oldRead.renew(), true);
  oldRead.release();
  assert.equal(store.cleanup().reclaimed_bytes, 4);
  assert.ok(!readdirSync(objects).includes(oldHash));
});

test('replacement capacity counts deduplicated files, reservations and crash orphans', (t) => {
  const { store, time, objects } = setup(t, { capacityBytes: 12 });
  const first = key('staged');
  const second = key('staged', 1, 3);
  const shared = key('deduplicated');
  const oldVoice = { actualVoiceId: 'old', provider: 'mock', roleKey: 'speaker' };
  const newVoice = { actualVoiceId: 'new', provider: 'mock' };
  assert.ok(store.put(first, { ...audio('orig'), ...oldVoice }));
  assert.ok(store.put(shared, audio('same')));
  writeFileSync(join(objects, 'f'.repeat(64)), 'junk');
  assert.equal(store.usage().orphan_bytes, 4);
  assert.equal(store.beginReplacement('capacity', first, 'speaker', store.chapterVoice(first, 'speaker'), [first, second]), 'staging');
  assert.equal(store.reserveReplacement('capacity', first, 1), null);
  const firstWrite = store.reserveReplacement('capacity', first)!;
  assert.ok(store.putReplacement('capacity', first, { ...audio('same'), ...newVoice }, firstWrite));
  assert.equal(store.usage().used_bytes, 12);
  time.free = 12;
  assert.equal(store.previewCleanup().protected[0]?.reason, 'write_reservation');
  assert.equal(store.previewCleanup().candidates[0]?.reclaimable_bytes, 0);
  assert.equal(store.cleanup().reclaimed_bytes, 4);
  assert.equal(store.lookup(shared), null);
  assert.ok(store.lookupReplacement('capacity', first));
  time.free = 100;
  const secondWrite = store.reserveReplacement('capacity', second, 4)!;
  assert.equal(store.usage().reserved_bytes, 4);
  assert.equal(store.reserve(key('over'), 1), null);
  const next = { ...audio('next'), ...newVoice };
  assert.equal(store.putReplacement('capacity', second, { ...next, cacheable: false }, secondWrite), null);
  assert.equal(store.putReplacement('capacity', second, { ...next, audio: new Uint8Array(0) }, secondWrite), null);
  assert.equal(store.putReplacement('capacity', second, { ...next, audio: new Uint8Array(16 * 1024 * 1024 + 1) }, secondWrite), null);
  assert.throws(() => store.putReplacement('capacity', second, { ...next, contentType: 'text/html' }, secondWrite), TypeError);
  assert.throws(() => store.putReplacement('capacity', second, { ...next, provider: 'unknown' }, secondWrite), TypeError);
  assert.equal(store.putReplacement('capacity', second, { ...audio('12345'), ...newVoice }, secondWrite), null);
  time.free = 23;
  assert.equal(store.putReplacement('capacity', second, { ...audio('next'), ...newVoice }, secondWrite), null);
  time.free = 100;
  assert.ok(store.putReplacement('capacity', second, { ...audio('next'), ...newVoice }, secondWrite));
  assert.equal(store.usage().used_bytes, 12);
  assert.equal(store.usage().reserved_bytes, 0);
  store.discardReplacement('capacity');
  store.discardReplacement('capacity');
  assert.equal(store.commitReplacement('capacity'), false);
  assert.equal(secondWrite.renew(), false);
  assert.equal(store.lookup(first)?.actual_voice_id, 'old');
  assert.equal(store.lookup(second), null);
  assert.equal(store.cleanup().reclaimed_bytes, 8);
});

test('replacement expiry fences old writers and makes interrupted audio collectible after reopening', (t) => {
  const { dbPath, options, store, time } = setup(t, { writeLeaseMs: 100, replacementLeaseMs: 300 });
  const first = key('expired');
  const second = key('expired', 1, 3);
  const oldVoice = { actualVoiceId: 'old', provider: 'mock', roleKey: 'speaker' };
  const newVoice = { actualVoiceId: 'new', provider: 'mock' };
  assert.ok(store.put(first, { ...audio('orig'), ...oldVoice }));
  const pin = store.chapterVoice(first, 'speaker');
  assert.equal(store.beginReplacement('interrupted', first, 'speaker', pin, [first, second]), 'staging');
  const interruptedWrite = store.reserveReplacement('interrupted', first, 4)!;
  time.now += 60;
  assert.equal(store.renewReplacement('interrupted'), true);
  time.now += 40;
  assert.equal(interruptedWrite.renew(), false);
  const freshWrite = store.reserveReplacement('interrupted', first, 4)!;
  assert.equal(store.putReplacement('interrupted', first, { ...audio('new!'), ...newVoice }, interruptedWrite), null);
  assert.ok(store.putReplacement('interrupted', first, { ...audio('new!'), ...newVoice }, freshWrite));
  time.now += 99;
  assert.equal(freshWrite.renew(), true);
  const pending = store.reserveReplacement('interrupted', second, 4)!;
  time.now += 101;
  const restartedDb = new DatabaseSync(dbPath);
  t.after(() => restartedDb.close());
  const restarted = new SharedAudio(restartedDb, dbPath, options);
  assert.equal(pending.renew(), false);
  assert.ok(restarted.lookupReplacement('interrupted', first));
  assert.equal(restarted.beginReplacement('interrupted', first, 'speaker', pin, [first, second]), 'staging');
  time.now += 300;
  assert.equal(restarted.lookupReplacement('interrupted', first), null);
  assert.equal(restarted.putReplacement('interrupted', second, { ...audio('next'), ...newVoice }, pending), null);
  assert.equal(restarted.usage().reserved_bytes, 0);
  assert.equal(restarted.usage().orphan_bytes, 4);
  assert.equal(restarted.cleanup().reclaimed_bytes, 4);
  assert.equal(restarted.lookup(first)?.actual_voice_id, 'old');
  assert.equal(restarted.beginReplacement('interrupted', first, 'speaker', pin, [first, second]), null);
  assert.equal(restarted.beginReplacement('new-attempt', first, 'speaker', pin, [first, second]), 'staging');
  assert.ok(restarted.reserveReplacement('new-attempt', first, 4));
});

test('replacement migrates old indexes and validates the old pin, staged files and canonical ownership', (t) => {
  const { db, dbPath, options, store, objects } = setup(t);
  const first = key('migrated');
  const second = key('migrated', 1, 3);
  const legacy = key('migrated', 1, 6);
  const oldVoice = { actualVoiceId: 'old', provider: 'mock', roleKey: 'speaker' };
  const newVoice = { actualVoiceId: 'new', provider: 'mock' };
  assert.ok(store.put(first, { ...audio('orig'), ...oldVoice }));
  assert.ok(store.put(legacy, audio('old fragment')));
  db.exec(`ALTER TABLE shared_audio_segments DROP COLUMN role_key;
    ALTER TABLE shared_audio_segments DROP COLUMN inherited;
    DROP INDEX shared_audio_lease_replacement;
    ALTER TABLE shared_audio_leases DROP COLUMN replacement_id`);
  const reopenedDb = new DatabaseSync(dbPath);
  t.after(() => reopenedDb.close());
  const reopened = new SharedAudio(reopenedDb, dbPath, options);
  assert.deepEqual(reopened.listLegacyByChapter(first).map(({ start, inherited }) => [start, inherited]), [[0, false], [6, false]]);
  assert.equal(reopened.beginReplacement('wrong-pin', first, 'speaker', null, [first]), null);
  const pin = reopened.chapterVoice(first, 'speaker');
  assert.equal(reopened.beginReplacement('migrate', first, 'speaker', pin, [first, second]), 'staging');
  const write = reopened.reserveReplacement('migrate', first)!;
  assert.ok(reopened.putReplacement('migrate', first, { ...audio('new!'), ...newVoice }, write));
  write.release();
  const secondWrite = reopened.reserveReplacement('migrate', second)!;
  assert.ok(reopened.putReplacement('migrate', second, { ...audio('next'), ...newVoice }, secondWrite));
  const stagedPath = join(objects, createHash('sha256').update('new!').digest('hex'));
  rmSync(stagedPath);
  assert.equal(reopened.commitReplacement('migrate', [legacy]), false);
  assert.equal(reopened.lookup(first)?.actual_voice_id, 'old');
  const repair = reopened.reserveReplacement('migrate', first)!;
  assert.ok(reopened.putReplacement('migrate', first, { ...audio('new!'), ...newVoice }, repair));
  db.prepare('UPDATE shared_audio_chapter_voices SET account_id = ?').run('changed');
  assert.equal(reopened.commitReplacement('migrate', [legacy]), false);
  db.exec('UPDATE shared_audio_chapter_voices SET account_id = NULL');
  assert.ok(reopened.put(second, { ...audio('other role'), ...oldVoice, roleKey: 'other' }));
  assert.equal(reopened.commitReplacement('migrate', [legacy]), false);
  assert.equal(reopened.lookup(second)?.actual_voice_id, 'old');
  assert.ok(reopened.lookup(legacy));
  db.exec('BEGIN IMMEDIATE');
  // Cancellation participates in the same transaction as job state changes.
  store.discardReplacement('migrate');
  db.exec('ROLLBACK');
  assert.ok(reopened.lookupReplacement('migrate', first));
  reopened.discardReplacement('migrate');
  assert.equal(reopened.lookupReplacement('migrate', first), null);
});

test('independent live and background writers commit one clip and update chapter inventory', (t) => {
  const { db, store, objects } = setup(t);
  manifestTables(db);
  db.exec(`CREATE TABLE tts_plan_work (work_key TEXT PRIMARY KEY, book_id TEXT, manifest_id TEXT, attempt_id TEXT,
    job_id TEXT, state TEXT, committed_hash TEXT, updated_at INTEGER);
    CREATE TABLE managed_tts_attempts (id TEXT PRIMARY KEY, committed_hash TEXT);`);
  const base = key('simultaneous');
  const anchor = addManifest(db, base, 'current', 'active');
  const heading = { ...anchor, source: 'heading' as const };
  db.exec(`INSERT INTO tts_manifest_entries (manifest_id, position, source, start, end, part_digest, state)
    VALUES ('current', 1, 'heading', 0, 3, 'heading-digest', 'missing')`);
  const lease = store.reserve(anchor, 100)!;
  const work = db.prepare("INSERT INTO tts_plan_work (work_key, book_id, attempt_id, state) VALUES (?, ?, ?, 'awaiting_commit')");
  work.run(segmentId(anchor), base.book_id, 'background');
  work.run(`live:${segmentId(anchor)}`, base.book_id, 'live');
  work.run(`live:${segmentId(heading)}`, base.book_id, 'revoked');
  db.exec("INSERT INTO managed_tts_attempts (id) VALUES ('background'), ('live'), ('revoked')");
  assert.throws(() => store.putImmediate(heading, { ...pcm(), attemptId: 'revoked', beforeCommit: () => {
    throw new Error('storage revoked');
  } }), /storage revoked/u);
  store.failCommit(heading, 'revoked', undefined, true);
  assert.equal(store.lookup(heading), null);
  assert.ok(store.putImmediate(anchor, { ...pcm(1), ...voice, attemptId: 'live' }));
  assert.equal(store.chapterUsage(base).status, 'partial');
  assert.ok(store.isWriting(anchor));
  assert.ok(store.put(anchor, { ...pcm(2), ...voice, attemptId: 'background' }, lease));
  lease.release();
  assert.equal(readdirSync(objects).length, 1);
  const winner = store.get(anchor)!;
  assert.deepEqual(winner.audio, pcm(1).audio);
  winner.release();
  const attempts = db.prepare('SELECT id, committed_hash FROM managed_tts_attempts ORDER BY id').all();
  assert.ok(attempts[0]?.committed_hash);
  assert.equal(attempts[0]?.committed_hash, attempts[1]?.committed_hash);
  assert.equal(attempts[2]?.committed_hash, null);
  assert.equal(store.putImmediate(anchor, { ...pcm(2), ...voice, actualVoiceId: 'different' }), null);
  assert.ok(store.putImmediate(heading, pcm(3)));
  assert.equal(store.chapterUsage(base).status, 'complete');
  assert.deepEqual(store.getCompleteOrdinals(base), [1]);
});

test('cleanup resumes exactly at low water and retains partial cleanup demand across reopen', (t) => {
  const { db, dbPath, store, options } = setup(t, { capacityBytes: 100 });
  const cold = key('cold');
  const active = key('hot');
  assert.ok(store.put(cold, audio('a'.repeat(10))));
  assert.ok(store.put(active, audio('b'.repeat(75))));
  assert.equal(store.allowsBackgroundWrite(false), false);
  db.exec(`CREATE TABLE audio_inventory_protected (book_id TEXT, content_version INTEGER, cast_revision_id TEXT, ordinal INTEGER);
    INSERT INTO audio_inventory_protected VALUES ('hot', 1, 'published-cast', 1);`);
  store.markComplete(active, [active]);
  const partial = store.cleanup();
  assert.equal(partial.usage.used_bytes, 75);
  assert.equal(partial.remaining_target_bytes, 5);
  assert.equal(partial.usage.needs_cleanup, true);
  const restarted = new SharedAudio(db, dbPath, options);
  assert.equal(restarted.allowsBackgroundWrite(false), false);
  assert.equal(restarted.cleanup().remaining_target_bytes, 5);
  assert.deepEqual(restarted.getCompleteOrdinals(active), [1]);
  db.exec('DELETE FROM audio_inventory_protected');
  assert.equal(restarted.cleanup().usage.needs_cleanup, false);
  assert.deepEqual(restarted.getCompleteOrdinals(active), []);
  assert.ok(restarted.put(cold, audio('c'.repeat(15))));
  assert.ok(restarted.put(active, audio('d'.repeat(70))));
  const protection = restarted.pin(active);
  assert.equal(restarted.allowsBackgroundWrite(false), false);
  assert.equal(restarted.cleanup().usage.used_bytes, 70);
  assert.equal(restarted.allowsBackgroundWrite(true), true);
  protection.release();
});

test('hot inventory, reservation and publish paths use incremental disk accounting', (t) => {
  const { db, store, time, objects } = setup(t, { capacityBytes: 100 });
  const ready = key('retained');
  assert.ok(store.put(ready, audio('a'.repeat(30))));
  writeFileSync(join(objects, 'f'.repeat(64)), 'orphan');
  assert.equal(store.usage().orphan_bytes, 6);
  const readdir = t.mock.method(fs, 'readdirSync', () => assert.fail('scanned the audio directory'));
  syncBuiltinESMExports();
  try {
    assert.equal(store.inventoryBudget(), 79);
    time.free = 40;
    const lease = store.reserve(key('next'), 10)!;
    assert.ok(lease);
    assert.equal(store.inventoryBudget(), 40);
    assert.ok(store.lookup(ready));
    assert.ok(store.put(key('next'), audio('b'.repeat(10)), lease));
    assert.equal(db.prepare('SELECT bytes FROM shared_audio_space').get()?.bytes, 46);
    lease.release();
  } finally {
    readdir.mock.restore();
    syncBuiltinESMExports();
  }
});

test('space reservations respect derived watermarks and unavailable storage leaves playback usage separate', (t) => {
  const { db, dbPath, store, time, objects } = setup(t, { capacityBytes: undefined, capacityFraction: 0.001 });
  const segment = key('watermarks');
  const reservation = store.reserve(segment, 6)!;
  assert.ok(reservation);
  assert.equal(store.reserve(key('other'), 5), null);
  assert.equal(store.usage().reserved_bytes, 6);
  reservation.release();
  assert.ok(store.put(segment, audio('123456789')));
  assert.equal(store.usage().high_watermark_bytes, 8);
  assert.equal(store.usage().low_watermark_bytes, 7);
  assert.equal(store.previewCleanup().target_bytes, 2);
  time.free = 22;
  assert.equal(store.put(key('other'), audio('more')), null);
  assert.equal(store.put(key('uncacheable'), { ...audio(), cacheable: false }), null);
  assert.equal(store.cleanup().reclaimed_bytes, 9);
  rmSync(objects, { recursive: true });
  writeFileSync(objects, 'blocked directory');
  const blocked = new SharedAudio(db, dbPath, { minimumFreeBytes: 0 });
  assert.equal(blocked.put(key('blocked'), audio()), null);
  assert.equal(blocked.usage().storage_available, false);
  store.recordPlayback(segment, 'reader', { cacheHit: true, durationMs: 1234 });
  const usage = db.prepare('SELECT cache_hit, plays, duration_ms FROM shared_audio_playback_usage').get();
  assert.deepEqual({ ...usage }, { cache_hit: 1, plays: 1, duration_ms: 1234 });
  assert.equal(db.prepare("SELECT COUNT(*) AS total FROM sqlite_schema WHERE name IN ('tts_usage', 'managed_tts_usage')").get()?.total, 0);
});

test('separate memory databases use independent objects and cleanup collects orphan and staging files', (t) => {
  const firstDb = new DatabaseSync(':memory:');
  const secondDb = new DatabaseSync(':memory:');
  t.after(() => { firstDb.close(); secondDb.close(); });
  const first = new SharedAudio(firstDb, ':memory:', { minimumFreeBytes: 0 });
  const second = new SharedAudio(secondDb, ':memory:', { minimumFreeBytes: 0 });
  const segment = key('memory');
  assert.ok(first.put(segment, audio()));
  assert.equal(second.lookup(segment), null);
  assert.ok(second.put(segment, audio()));
  assert.equal(first.usage().objects, 1);
  assert.equal(second.usage().objects, 1);

  const { store, db, objects } = setup(t);
  assert.ok(store.put(segment, audio()));
  db.exec('DELETE FROM shared_audio_segments');
  writeFileSync(join(objects, '.d6934232-00fe-43e6-841f-04697c48f725.tmp'), 'tmp');
  assert.equal(store.previewCleanup().reclaimable_bytes, 7);
  assert.equal(store.cleanup().reclaimed_bytes, 7);
  assert.deepEqual(readdirSync(objects), []);
});
