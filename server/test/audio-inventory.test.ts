import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { createUser } from '../src/admin.ts';
import { loadConfig } from '../src/config.ts';
import { createDatabase } from '../src/db.ts';
import { chapterId } from '../src/tts/audio-identity.ts';
import { AudioInventory } from '../src/tts/audio-inventory.ts';
import { SharedAudio, type SharedAudioChapter, type SharedAudioChapterUsage } from '../src/tts/shared-audio.ts';
import { buildSineWav } from '../src/tts/wav.ts';

const MINUTE = 60_000;
const BYTES_PER_MS = 48;

type Activity = Parameters<AudioInventory['activity']>[0];

function fixture(t: TestContext, { catalog = false, onDisk = false } = {}) {
  const directory = onDisk ? mkdtempSync(join(tmpdir(), 'audio-inventory-')) : undefined;
  const path = directory ? join(directory, 'test.sqlite') : ':memory:';
  let db = catalog ? createDatabase(loadConfig({ PBS_DB_PATH: path, PBS_DEMO_MODE: '1' })) : new DatabaseSync(path);
  let now = Date.UTC(2026, 0, 1);
  let budget = Infinity;
  const stocked = new Map<string, SharedAudioChapterUsage>();
  const reads: string[] = [];
  const store = {
    inventoryBudget: () => budget,
    chapterUsage(chapter: SharedAudioChapter): SharedAudioChapterUsage {
      reads.push(chapter.book_id);
      return stocked.get(chapterId(chapter)) ?? { ...chapter, status: 'empty', bytes: 0, segments: 0, expected_segments: null };
    },
  } as SharedAudio;
  const makeInventory = () => new AudioInventory(db, store, () => now);
  let inventory = makeInventory();
  t.after(() => {
    db.close();
    if (directory) rmSync(directory, { recursive: true, force: true });
  });
  const target = (book_id: string, chapter_end = 20, content_version = 1, requested_by = 'admin') =>
    ({ book_id, chapter_end, content_version, cast_revision_id: `cast-${content_version}`, requested_by });
  const event = (bookId: string, ordinal: number, options: Partial<Activity> = {}) => inventory.activity({
    ...target(bookId), ordinal, user_id: 'reader', session_id: 'run', sequence: 1, state: 'playing', rate: 1, played_ms: 0, ...options,
  });
  const ready = (bookId: string, chapterOrdinal: number, duration: number, hash = `${bookId}:${chapterOrdinal}`) => {
    const chapter = { ...target(bookId), chapter_ordinal: chapterOrdinal };
    const bytes = BYTES_PER_MS * duration + 44;
    stocked.set(chapterId(chapter), { ...chapter, status: 'complete', bytes, segments: 1, expected_segments: 1 });
    db.exec(`CREATE TABLE IF NOT EXISTS shared_audio_segments (chapter_id TEXT,hash TEXT,bytes INTEGER);
      CREATE TABLE IF NOT EXISTS shared_audio_media_metadata (hash TEXT PRIMARY KEY,status TEXT,data_length INTEGER)`);
    db.prepare('INSERT INTO shared_audio_segments VALUES(?,?,?)').run(chapterId(chapter), hash, bytes);
    db.prepare("INSERT OR REPLACE INTO shared_audio_media_metadata VALUES(?,'ready',?)").run(hash, duration * BYTES_PER_MS);
    return bytes;
  };
  function job(bookId: string, ordinal: number, { state = 'waiting', wait = MINUTE, owner = null as string | null,
    automatic = 1, elapsed = 60_000 } = {}) {
    db.exec(`CREATE TABLE IF NOT EXISTS audio_jobs (book_id TEXT,content_version INTEGER,cast_revision_id TEXT,
      chapter_start INTEGER,chapter_end INTEGER,status TEXT,error TEXT,retry_at INTEGER,owner TEXT,automatic INTEGER,
      created_at TEXT,finished_at TEXT,wait_count INTEGER)`);
    db.prepare('INSERT INTO audio_jobs VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(bookId, 1, 'cast-1', ordinal, ordinal,
      state, state === 'waiting' ? 'quota' : null, state === 'waiting' ? now + wait : null, owner, automatic,
      new Date(now - elapsed).toISOString(), state === 'ready' ? new Date(now).toISOString() : null, 0);
  }
  return {
    get db() { return db; }, get inventory() { return inventory; }, target, event, ready, job, reads,
    row: (bookId: string) => inventory.list().find(book => book.book_id === bookId)!,
    stored: (bookId: string) => db.prepare('SELECT * FROM audio_inventory_books WHERE book_id=?').get(bookId)!,
    protected: (bookId: string) => db.prepare('SELECT ordinal FROM audio_inventory_protected WHERE book_id=? ORDER BY ordinal')
      .all(bookId).map(row => row.ordinal),
    advance: (ms: number) => { now += ms; },
    setBudget: (bytes: number) => { budget = bytes; },
    restart: () => {
      assert.ok(onDisk);
      db.close();
      db = new DatabaseSync(path);
      inventory = makeInventory();
    },
  };
}

test('first chapter is the only initial target and registration is idempotent', t => {
  const f = fixture(t);
  f.inventory.register(f.target('book'));
  const initialTurn = f.stored('book').turn_seq;
  f.inventory.register(f.target('book'));
  assert.equal(f.stored('book').turn_seq, initialTurn);
  assert.equal(f.inventory.next()?.ordinal, 1);
  assert.equal(f.inventory.next()?.ordinal, 1, 'selection does not take a lease');
  assert.deepEqual(f.protected('book'), [1]);
  f.ready('book', 1, 10_000);
  f.inventory.finish('book', 1, 'ready');
  assert.equal(f.inventory.next(), null);
  assert.equal(f.row('book').continuous_ready, 1);
  assert.equal(f.row('book').target, 1);
});

test('real play time and repeated shortage events are durable and deduplicated across restart', t => {
  const f = fixture(t, { onDisk: true });
  f.inventory.register(f.target('book'));
  f.db.exec('BEGIN IMMEDIATE');
  f.event('book', 4);
  f.db.exec('ROLLBACK');
  assert.equal(f.stored('book').priority, 0);
  assert.deepEqual(f.protected('book'), []);
  f.db.exec('BEGIN IMMEDIATE');
  f.event('book', 4);
  f.db.exec('COMMIT');
  f.restart();
  for (let replay = 0; replay < 10; replay++) f.event('book', 4);
  f.advance(MINUTE);
  f.event('book', 4, { sequence: 2, played_ms: 10 * MINUTE });
  assert.equal(f.stored('book').played, MINUTE);
  assert.equal(f.stored('book').priority, 1);
  f.event('book', 5, { sequence: 3 });
  f.event('book', 2, { sequence: 2 });
  f.event('book', 8, { user_id: 'second', session_id: 'run-2' });
  assert.equal(f.stored('book').priority, 3);
  assert.deepEqual(f.row('book').positions, [5, 8]);
  assert.equal(f.inventory.next()?.ordinal, 6);
});

test('pause, idle heartbeats, explicit replay and book end use trusted positions', t => {
  const f = fixture(t);
  f.inventory.register(f.target('book', 12));
  f.event('book', 4);
  f.advance(1_000);
  f.event('book', 4, { sequence: 2, state: 'paused', played_ms: 1_000 });
  f.advance(2 * MINUTE);
  f.event('book', 4, { sequence: 3, state: 'paused', played_ms: MINUTE });
  f.event('book', 4, { sequence: 4 });
  assert.equal(f.stored('book').played, 1_000);
  assert.equal(f.stored('book').priority, 1);
  f.advance(6 * MINUTE + 1);
  f.event('book', 4, { sequence: 5 });
  assert.equal(f.stored('book').priority, 1, 'a late zero-progress heartbeat does not report a shortage');
  assert.equal(f.inventory.next()?.ordinal, 5);
  assert.equal(f.stored('book').priority, 0);
  assert.deepEqual(f.protected('book'), [5]);
  f.event('book', 4, { sequence: 6, state: 'stopped' });
  f.event('book', 12, { sequence: 7 });
  f.event('book', 12, { sequence: 8, state: 'completed' });
  assert.equal(f.inventory.next(), null);
  assert.equal(f.row('book').target, 0);
  f.event('book', 2, { session_id: 'new-run' });
  f.event('book', 11, { sequence: 9 });
  assert.deepEqual(f.row('book').positions, [2]);
  assert.equal(f.inventory.next()?.ordinal, 3);
});

test('five minutes of effective play repeats a shortage and heat decays over a day', t => {
  const f = fixture(t);
  f.inventory.register(f.target('book'));
  f.event('book', 5);
  for (let index = 1; index <= 5; index++) {
    f.advance(MINUTE);
    f.event('book', 5, { sequence: index + 1, played_ms: MINUTE });
  }
  assert.equal(f.stored('book').priority, 2);
  assert.equal(f.row('book').target, 2);
  f.advance(24 * 60 * MINUTE);
  assert.equal(f.inventory.next()?.ordinal, 6);
  assert.equal(f.stored('book').priority, 0);
  assert.equal(f.row('book').target, 1);
  f.ready('book', 4, 10_000);
  f.ready('book', 5, 10_000);
  f.ready('book', 6, 10_000);
  f.event('book', 4, { sequence: 7 });
  assert.equal(f.row('book').target, 1, 'old warnings decay while the book is dormant');
});

test('strict priority and equal-priority chapter turns survive replanning and restart', t => {
  const f = fixture(t, { onDisk: true });
  for (const book of ['A', 'B', 'C']) {
    f.inventory.register(f.target(book));
    f.event(book, 3);
  }
  f.event('A', 3, { user_id: 'other' });
  f.event('B', 3, { user_id: 'other' });
  assert.equal(f.inventory.next()?.book_id, 'A');
  f.ready('A', 4, 10_000);
  f.inventory.finish('A', 4, 'ready');
  f.restart();
  assert.equal(f.inventory.next()?.book_id, 'B');
  f.event('C', 3, { user_id: 'other' });
  f.event('C', 3, { user_id: 'third' });
  assert.equal(f.inventory.next()?.book_id, 'C');
  f.ready('C', 4, 10_000);
  f.ready('C', 5, 10_000);
  f.inventory.finish('C', 5, 'ready');
  assert.equal(f.inventory.next()?.book_id, 'B');
  assert.equal(f.stored('C').priority, 0);
});

test('far-apart windows remain independent and an obsolete job cannot keep producing after a jump', t => {
  const f = fixture(t);
  f.inventory.register(f.target('book', 200));
  f.event('book', 3);
  assert.equal(f.inventory.next()?.ordinal, 4);
  assert.ok(f.inventory.wanted('book', 4));
  f.job('book', 4, { state: 'running', owner: 'worker' });
  f.event('book', 5, { sequence: 2 });
  assert.ok(!f.inventory.wanted('book', 4));
  f.reads.length = 0;
  assert.ok(!f.inventory.wanted('book', 4));
  assert.deepEqual(f.reads, [], 'consecutive segment checks reuse the reevaluated window');
  assert.ok(f.protected('book').includes(5));
  assert.equal(f.inventory.next(), null);
  assert.ok(f.protected('book').includes(4), 'protect a running job until it releases');
  f.db.exec('DELETE FROM audio_jobs');
  f.inventory.finish('book', 4, 'obsolete');
  f.ready('book', 6, 1_000);
  f.event('book', 100, { user_id: 'second' });
  f.event('book', 100, { user_id: 'third' });
  assert.deepEqual(f.row('book').positions, [5, 100]);
  assert.equal(f.row('book').allocated, f.row('book').target);
  assert.equal(f.inventory.next()?.ordinal, 101, 'a window with zero supply precedes a window with a ready next chapter');
  f.ready('book', 101, 1_000);
  f.inventory.finish('book', 101, 'ready');
  assert.equal(f.inventory.next()?.ordinal, 7);
  assert.ok(!f.protected('book').includes(4));
});

test('capacity allocates the hot next chapter while protecting active audio and deduplicating physical objects', t => {
  const f = fixture(t);
  for (const book of ['cold', 'hot', 'new']) f.inventory.register(f.target(book));
  const currentBytes = f.ready('cold', 2, 3_000, 'shared');
  f.ready('hot', 2, 3_000, 'shared');
  f.event('cold', 2);
  f.event('hot', 2);
  f.event('hot', 2, { user_id: 'second' });
  f.setBudget(currentBytes + 3 * MINUTE * BYTES_PER_MS);
  assert.equal(f.inventory.next()?.book_id, 'hot');
  assert.deepEqual(f.protected('cold'), [2]);
  assert.deepEqual(f.protected('hot'), [2, 3]);
  assert.deepEqual(f.protected('new'), []);
  assert.equal(f.row('cold').reason, 'capacity');
  assert.equal(f.stored('cold').priority, 1);
  f.setBudget(currentBytes - 1);
  assert.equal(f.inventory.next(), null);
  assert.deepEqual(f.protected('hot'), [2]);
  assert.ok(f.inventory.wanted('hot', 3), 'space pressure does not obsolete existing demand');
  f.setBudget(Infinity);
  assert.equal(f.inventory.next()?.book_id, 'hot');
});

test('resource waits release other books, due and queued jobs can resume, and failed chapters stay isolated', t => {
  const f = fixture(t);
  f.inventory.register(f.target('first'));
  f.inventory.register(f.target('other'));
  f.event('first', 2);
  f.event('first', 2, { user_id: 'second' });
  f.job('first', 3, { wait: 30 * MINUTE });
  assert.equal(f.inventory.next()?.book_id, 'other');
  assert.equal(f.row('first').reason, 'quota');
  assert.equal(f.stored('first').priority, 2);
  f.inventory.setPaused('other', true);
  assert.equal(f.inventory.next(), null);
  f.advance(30 * MINUTE);
  assert.equal(f.inventory.next()?.ordinal, 3);
  f.db.exec("UPDATE audio_jobs SET status='queued',retry_at=NULL");
  assert.equal(f.inventory.next()?.ordinal, 3);
  f.db.exec("UPDATE audio_jobs SET status='running',automatic=0");
  assert.equal(f.inventory.next(), null);
  f.db.exec('DELETE FROM audio_jobs');
  f.event('first', 2, { sequence: 2 });
  f.event('first', 2, { session_id: 'new-run', user_id: 'third' });
  f.inventory.finish('first', 3, 'failed');
  assert.equal(f.inventory.next()?.ordinal, 4);
  assert.equal(f.row('first').continuous_ready, 0);
  assert.ok(!f.inventory.wanted('first', 3));
  f.ready('first', 3, 5_000);
  assert.equal(f.inventory.next()?.ordinal, 4);
  assert.equal(f.row('first').continuous_ready, 1);
});

test('verified playable time uses the playback rate and a time target can exceed the heat target', t => {
  const f = fixture(t);
  f.inventory.register(f.target('book'));
  f.db.exec('CREATE TABLE chapters(book_id TEXT,ordinal INTEGER,word_count INTEGER,PRIMARY KEY(book_id,ordinal))');
  for (const ordinal of [4, 5, 8, 10, 12, 15, 20]) f.db.prepare('INSERT INTO chapters VALUES(?,?,300)').run('book', ordinal);
  for (let sample = 0; sample < 3; sample++) f.job('book', 1, { state: 'ready', elapsed: 120_000 });
  f.ready('book', 4, 180_000);
  f.ready('book', 5, 80_000);
  f.event('book', 4, { rate: 2, remaining_ms: 40_000 });
  assert.equal(f.row('book').playable_ms, 60_000);
  assert.equal(f.row('book').target, 3);
  assert.equal(f.row('book').continuous_ready, 1);
  assert.equal(f.stored('book').priority, 1);
  assert.equal(f.inventory.next()?.ordinal, 8, 'chapter ordinals are taken from the actual catalog');
});

test('activity assesses only its own book and list leaves scheduling unchanged', t => {
  const f = fixture(t);
  for (const book of ['A', 'B']) f.inventory.register(f.target(book));
  f.event('A', 4);
  assert.ok(f.reads.length);
  assert.ok(f.reads.every(book => book === 'A'));
  f.reads.length = 0;
  for (let seq = 2; seq < 10; seq++) {
    f.advance(1_000);
    f.event('A', 4, { sequence: seq, played_ms: 1_000 });
  }
  assert.deepEqual(f.reads, []);
  f.ready('A', 4, 5_000);
  f.ready('A', 5, 5_000);
  const state = f.stored('A');
  assert.equal(f.row('A').priority, 0);
  assert.deepEqual(f.stored('A'), state);
  assert.deepEqual(f.protected('A'), [4]);
  assert.equal(f.inventory.next()?.book_id, 'B');
  assert.equal(f.stored('A').priority, 0);
  assert.deepEqual(f.protected('A'), [4, 5]);
  f.inventory.setPaused('B', true);
  assert.equal(f.inventory.next(), null);
  f.reads.length = 0;
  for (let sec = 0; sec < 5; sec++) {
    f.advance(1_000);
    assert.equal(f.inventory.next(), null);
  }
  assert.deepEqual(f.reads, [], 'idle queue ticks reuse a bounded snapshot');
});

test('a listing sees a missing physical object without committing storage repairs', t => {
  const directory = mkdtempSync(join(tmpdir(), 'inventory-store-'));
  const dbPath = join(directory, 'test.sqlite');
  const db = new DatabaseSync(dbPath);
  t.after(() => {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const store = new SharedAudio(db, dbPath, { capacityBytes: 64_000_000, minimumFreeBytes: 0,
    diskSpace: () => ({ capacityBytes: 100_000_000, freeBytes: 100_000_000 }) });
  const inventory = new AudioInventory(db, store);
  const key = { book_id: 'book', content_version: 1, cast_revision_id: 'cast', chapter_ordinal: 1,
    source: 'text' as const, start: 0, end: 5 };
  inventory.register({ ...key, chapter_end: 3, requested_by: 'admin' });
  const record = store.put(key, { audio: buildSineWav({ sampleRate: 24_000, durationMs: 1_000, frequencyHz: 440 }),
    contentType: 'audio/wav' });
  assert.ok(record);
  assert.ok(store.markComplete(key, [key]));
  assert.equal(inventory.list()[0]?.continuous_ready, 1);
  const hash = db.prepare('SELECT hash FROM shared_audio_segments').get()?.hash;
  unlinkSync(join(`${dbPath}.audio`, String(hash)));
  assert.equal(inventory.list()[0]?.continuous_ready, 0);
  assert.equal(db.prepare('SELECT hash FROM shared_audio_segments').get()?.hash, hash);
  assert.equal(inventory.next()?.ordinal, 1);
  assert.equal(db.prepare('SELECT hash FROM shared_audio_segments').get(), undefined);
});

test('revoked accounts, version replacement and book deletion discard stale demand and protection', t => {
  const f = fixture(t, { catalog: true });
  const book = String(f.db.prepare('SELECT id FROM books ORDER BY id LIMIT 1').get()?.id);
  const admin = String(f.db.prepare("SELECT id FROM users WHERE role='admin'").get()?.id);
  const user = createUser(f.db, { username: 'inventory-reader', password: 'test-fixture-password' });
  f.inventory.register(f.target(book, 1, 1, admin));
  f.event(book, 1, { user_id: user.id });
  assert.deepEqual(f.protected(book), [1]);
  f.db.prepare('UPDATE users SET disabled=1 WHERE id=?').run(user.id);
  assert.deepEqual(f.row(book).positions, []);
  assert.equal(f.inventory.next()?.ordinal, 1);
  assert.equal(f.db.prepare('SELECT superseded FROM audio_inventory_positions').get()?.superseded, 1);
  f.db.prepare('UPDATE books SET content_version=2 WHERE id=?').run(book);
  f.inventory.register(f.target(book, 1, 2, admin));
  f.event(book, 1, { user_id: user.id, sequence: 2 });
  assert.deepEqual(f.row(book).positions, []);
  assert.equal(f.inventory.next()?.content_version, 2);
  f.db.prepare('UPDATE books SET enabled=0 WHERE id=?').run(book);
  assert.deepEqual(f.protected(book), []);
  assert.equal(f.inventory.next(), null);
  f.inventory.register(f.target(book, 1, 2, admin));
  assert.equal(f.inventory.next()?.ordinal, 1, 'explicit administrative registration can prepare an unlisted book');
  f.db.prepare('DELETE FROM books WHERE id=?').run(book);
  assert.deepEqual(f.inventory.list(), []);
  assert.deepEqual(f.protected(book), []);
});
