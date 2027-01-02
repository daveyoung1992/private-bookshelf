import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createBook, createUser } from '../src/admin.ts';
import { AiJobs } from '../src/analysis/ai-jobs.ts';
import { loadConfig } from '../src/config.ts';
import { createDatabase, findUserByUsername } from '../src/db.ts';
import { chapterId, segmentId } from '../src/tts/audio-identity.ts';
import { AudioJobs, AudioJobWait } from '../src/tts/audio-jobs.ts';
import { BookCast } from '../src/tts/book-cast.ts';
import { DEFAULT_FORMAT } from '../src/tts/formats.ts';
import { ManagedTtsSettings } from '../src/tts/managed-settings.ts';
import { ReadingPlanStore } from '../src/tts/reading-plan-store.ts';
import { initReadingPlanSchema } from '../src/tts/reading-plan-schema.ts';
import { AudioInventory } from '../src/tts/audio-inventory.ts';
import { SharedAudio, type SharedAudioChapter, type SharedAudioChapterUsage } from '../src/tts/shared-audio.ts';
import { buildSineWav } from '../src/tts/wav.ts';

const MINUTE = 60_000;
const BYTES_PER_MS = 48;

type Activity = Parameters<AudioInventory['activity']>[0];

function fixture(t: TestContext, { catalog = false, onDisk = false, realAudio = false } = {}) {
  const directory = onDisk ? mkdtempSync(join(tmpdir(), 'audio-inventory-')) : undefined;
  const path = directory ? join(directory, 'test.sqlite') : ':memory:';
  let db = catalog ? createDatabase(loadConfig({ PBS_DB_PATH: path, PBS_DEMO_MODE: '1' })) : new DatabaseSync(path);
  let now = Date.UTC(2026, 0, 1);
  let budget = Infinity;
  const stocked = new Map<string, SharedAudioChapterUsage>();
  const reads: string[] = [];
  const store = {
    inventoryBudget: () => budget,
    isReclaimed: (chapter: SharedAudioChapter) => stocked.get(chapterId(chapter))?.status === 'reclaimed',
    chapterUsage(chapter: SharedAudioChapter): SharedAudioChapterUsage {
      reads.push(chapter.book_id);
      return stocked.get(chapterId(chapter)) ?? { ...chapter, status: 'empty', bytes: 0, segments: 0, expected_segments: null };
    },
  } as SharedAudio;
  const makeStore = () => realAudio ? new SharedAudio(db, path, {
    capacityBytes: 64_000_000, minimumFreeBytes: 100, now: () => now,
    diskSpace: () => ({ capacityBytes: 100_000_000, freeBytes: Math.min(100_000_000, budget) }),
  }) : store;
  let audio = makeStore();
  const makeInventory = () => new AudioInventory(db, audio, () => now);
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
  const partial = (bookId: string, ordinal: number, segments: number, expected_segments: number) => {
    const chapter = { ...target(bookId), chapter_ordinal: ordinal };
    stocked.set(chapterId(chapter), { ...chapter, status: 'partial', bytes: segments * 48_000, segments, expected_segments });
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
    get db() { return db; }, get inventory() { return inventory; }, get audio() { return audio; }, target, event, ready, partial, job, reads,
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
      audio = makeStore();
      inventory = makeInventory();
    },
  };
}

test('the chapter job fills ahead beyond the short lookahead, then fills paused gaps before its successor', async t => {
  const f = fixture(t, { catalog: true, onDisk: true, realAudio: true });
  const { db, audio, inventory } = f;
  const admin = findUserByUsername(db, 'admin')!;
  const text = Array.from({ length: 12 }, () => 'A long sentence describes the landscape and the winding paths leading toward the distant hills.').join(' ');
  const book = createBook(db, { title: 'Partial inventory', language: 'en', chapters: [
    { title: 'First chapter', text }, { title: 'Second chapter', text: 'The sun rose.' },
  ] });
  const settings = new ManagedTtsSettings(db, { PBS_TTS_ACCOUNTS: JSON.stringify([
    { id: 'mock', label: 'Mock', provider: 'mock', local: true,
      voices: [{ id: 'narrator', label: 'Narrator', language: 'en', gender: 'neutral', provider_voice_id: 'narrator' }] },
  ]) });
  const analyses = new AiJobs(db, {
    getDefault: () => ({ account_id: 'fixture', model_id: 'model' }),
    resolveModel: () => ({ baseUrl: 'http://localhost:1234', structured: true, modelId: 'model', connectionKey: 'fixture' }),
  }, { analyzeChapter: async () => ({ characters: [], dialogue: [] }) });
  const cast = new BookCast(db, analyses, settings);
  cast.attachReadingPlans(new ReadingPlanStore(db, audio, analyses));
  let jobs: AudioJobs | undefined;
  t.after(() => { jobs?.close(); analyses.close(); });
  const until = async (condition: () => boolean) => {
    for (let attempt = 0; attempt < 300; attempt++) {
      if (condition()) return;
      await delay(10);
    }
    assert.fail(JSON.stringify(jobs?.list()));
  };
  const analysis = analyses.start(book.id, admin.id);
  await until(() => analyses.get(analysis.id)?.status === 'ready');
  const revision = analyses.saveRevision(analysis.id, { userId: admin.id, baseRevisionId: null, publish: true,
    characters: [], dialogue: [] })!;
  cast.saveDraft(book.id, { content_version: 1, analysis_revision_id: revision.id, narration_voice_id: 'narrator',
    assignments: [], fallback: 'sentence' }, { publish: true });
  const token = cast.getSharedPlayback(admin, book.id);
  const plan = cast.getAudioPlan!(admin, book.id, token, 1)!;
  assert.equal(plan.parts.length, 13);
  const chapter = { ...token, ...plan, book_id: book.id, chapter_ordinal: 1 };
  const save = (anchor: Parameters<SharedAudio['put']>[0]) => {
    assert.ok(audio.putImmediate(anchor, { audio: buildSineWav({ sampleRate: 24_000, durationMs: 50, frequencyHz: 440 }),
      contentType: 'audio/wav', provider: 'mock', accountId: 'mock', actualVoiceId: 'narrator', roleKey: 'null' }));
  };
  save({ ...chapter, ...plan.parts[4]! });
  save({ ...chapter, ...plan.parts[11]! });
  assert.equal(audio.chapterUsage(chapter).segments, 2);
  const activity = (state: 'playing' | 'paused', sequence: number, position?: number, ordinal = 1) => inventory.activity({ ...chapter,
    user_id: admin.id, session_id: 'reader', ordinal, state, sequence, rate: 1, played_ms: 0,
    clip: position === undefined ? undefined : plan.parts[position] });
  let readyToRender = false;
  let paused = false;
  const sent: Array<{ ordinal: number; position: number; job: string }> = [];
  jobs = new AudioJobs(db, cast, { inventory, storageEnabled: () => true,
    lookupSharedAudio: anchor => audio.lookup(anchor), onChapterComplete: (target, anchors) => audio.markComplete(target, anchors),
    autoStart: false, workerLimit: () => 1, render: async ({ anchor, jobId, beforeAttempt, beforeCommit }) => {
      if (!readyToRender) throw new AudioJobWait('capacity');
      beforeAttempt();
      sent.push({ ordinal: anchor.chapter_ordinal, job: jobId,
        position: plan.parts.findIndex(part => part.source === anchor.source && part.start === anchor.start && part.end === anchor.end) });
      beforeCommit('narrator');
      save(anchor);
      if (sent.length === 5) setImmediate(() => { activity('paused', 5); paused = true; });
      return { actualVoiceId: 'narrator' };
    } });
  jobs.ensureAutomatic(admin, book.id);
  jobs.startScheduler();
  await until(() => jobs?.list()[0]?.status === 'waiting');
  const whole = jobs.list()[0]!.id;
  db.prepare('UPDATE audio_jobs SET retry_at=0 WHERE id=?').run(whole);
  activity('playing', 1, 11);
  assert.equal(inventory.next()?.ordinal, 2, 'the only forward gap belongs to foreground playback');
  activity('paused', 2);
  assert.equal(inventory.next()?.ordinal, 1, 'pause releases the last upcoming clip');
  activity('playing', 3, undefined, 2);
  assert.equal(inventory.forwardRange(book.id, 1, plan.manifest_id), undefined);
  assert.equal(inventory.wanted(book.id, 1), false, 'a chapter jump retires the old paused demand');
  activity('playing', 4, 4);
  f.setBudget(0);
  assert.equal(inventory.next(), null);
  assert.equal(inventory.wanted(book.id, 1), true, 'temporary capacity pressure preserves the task');
  f.setBudget(Infinity);
  readyToRender = true;
  jobs.ensureAutomatic(admin, book.id);
  await until(() => paused && jobs?.list().some(job => job.chapter_start === 2 && job.status === 'ready') === true);
  assert.equal(jobs.get(whole)?.status, 'ready');
  assert.equal(audio.chapterUsage(chapter).segments, 13);
  assert.deepEqual(sent.slice(0, 11).map(({ ordinal, position, job }) => [ordinal, position, job]),
    [6, 7, 8, 9, 10, 5, 12, 0, 1, 2, 3].map(position => [1, position, whole]));
  assert.ok(sent.slice(11).length > 0 && sent.slice(11).every(({ ordinal }) => ordinal === 2));
  assert.equal(inventory.next(), null);
});

test('expired legacy pause repairs a partially stocked chapter once and keeps its complete successor', t => {
  const f = fixture(t, { onDisk: true });
  f.inventory.register(f.target('book', 3));
  f.partial('book', 2, 57, 65);
  f.ready('book', 3, 1_000);
  f.event('book', 2);
  f.event('book', 2, { state: 'paused', sequence: 2 });
  f.advance(6 * MINUTE);
  f.restart();
  assert.equal(f.db.prepare('SELECT clip_json FROM audio_inventory_positions').get()?.clip_json, null);
  f.setBudget(0);
  assert.equal(f.inventory.next(), null);
  assert.ok(f.inventory.wanted('book', 2));
  f.setBudget(Infinity);
  assert.equal(f.inventory.next()?.ordinal, 2);
  f.ready('book', 2, 60_000);
  f.inventory.finish('book', 2, 'ready');
  assert.equal(f.inventory.next(), null);
  assert.deepEqual(f.protected('book'), [3]);
  f.advance(MINUTE);
  f.restart();
  assert.equal(f.inventory.next(), null);
});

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

test('only real reclamation suppresses a cold first chapter across recovery, restart and cast inheritance', t => {
  const f = fixture(t, { onDisk: true, realAudio: true });
  const book = f.target('book');
  const first = { ...book, chapter_ordinal: 1, source: 'text' as const, start: 0, end: 5 };
  const input = { audio: buildSineWav({ sampleRate: 24_000, durationMs: 50, frequencyHz: 440 }), contentType: 'audio/wav' };
  f.inventory.register(book);
  f.setBudget(0);
  assert.equal(f.inventory.next(), null);
  assert.ok(f.inventory.wanted('book', 1));
  f.setBudget(Infinity);
  assert.equal(f.inventory.next()?.ordinal, 1, 'an initial capacity wait is recoverable');
  assert.ok(f.audio.put(first, input));
  assert.ok(f.audio.markComplete(first, [first]));
  f.inventory.finish('book', 1, 'ready');
  f.setBudget(0);
  assert.equal(f.inventory.next(), null);
  assert.deepEqual(f.protected('book'), []);
  assert.equal(f.stored('book').desired_json, '[1]');
  assert.equal(f.audio.cleanup().reclaimed.length, 1);
  assert.equal(f.inventory.wanted('book', 1), false, 'recheck even a fresh allocation snapshot');
  f.setBudget(Infinity);
  for (let cycle = 0; cycle < 3; cycle++) {
    f.advance(MINUTE);
    f.inventory.register(book);
    assert.equal(f.inventory.next(), null);
    assert.equal(f.row('book').reason, null);
    assert.equal(f.row('book').target, 0);
    assert.deepEqual(f.protected('book'), []);
    assert.deepEqual(f.inventory.analysisWindow('book'), { active: false, current: [], audio: [], analysis: [1, 2, 3, 4] });
    f.restart();
  }
  const revised = { ...first, cast_revision_id: 'new-cast' };
  assert.equal(f.audio.inheritRevision(revised, [book.cast_revision_id]), 0);
  f.inventory.register(revised);
  assert.equal(f.inventory.next(), null);
  assert.equal(f.inventory.wanted('book', 1), false);
  assert.ok(f.audio.put(revised, input), 'manual recording can restore the chapter');
  assert.ok(f.audio.markComplete(revised, [revised]));
  f.restart();
  const hash = f.db.prepare('SELECT hash FROM shared_audio_segments').get()!.hash;
  unlinkSync(join(`${f.db.location()}.audio`, String(hash)));
  assert.equal(f.inventory.next()?.ordinal, 1, 'a later accidental loss still needs repair');
  f.inventory.register(f.target('book', 20, 2));
  assert.equal(f.inventory.next()?.content_version, 2);
});

test('a reclaimed dormant successor stays cold until covered by an active window', t => {
  const f = fixture(t, { onDisk: true, realAudio: true });
  const book = f.target('book');
  const key = { ...book, chapter_ordinal: 5, source: 'text' as const, start: 0, end: 5 };
  f.inventory.register(book);
  f.event('book', 4);
  assert.ok(f.audio.put(key, { audio: buildSineWav({ sampleRate: 24_000, durationMs: 50, frequencyHz: 440 }), contentType: 'audio/wav' }));
  assert.ok(f.audio.markComplete(key, [key]));
  f.advance(7 * MINUTE);
  assert.ok(f.inventory.wanted('book', 5));
  f.setBudget(0);
  assert.equal(f.audio.cleanup().reclaimed[0]?.chapter_ordinal, 5);
  assert.equal(f.inventory.wanted('book', 5), false, 'cached segment checks must see cleanup');
  f.setBudget(Infinity);
  f.restart();
  assert.equal(f.inventory.next(), null);
  assert.deepEqual(f.inventory.analysisWindow('book'), { active: false, current: [], audio: [], analysis: [] });
  f.event('book', 14, { sequence: 2 });
  assert.equal(f.inventory.next()?.ordinal, 15);
  assert.equal(f.inventory.wanted('book', 5), false);
  f.event('book', 4, { sequence: 3 });
  assert.equal(f.inventory.next()?.ordinal, 5);
  assert.ok(f.inventory.wanted('book', 5));
  f.advance(7 * MINUTE);
  assert.equal(f.inventory.wanted('book', 5), false);
  assert.equal(f.inventory.next(), null);
});

test('analysis windows are bounded, read-only and follow actual sessions through pause and dormancy', t => {
  const f = fixture(t, { onDisk: true });
  assert.equal(f.inventory.analysisWindow('book'), null);
  for (const end of [1, 2, 100]) {
    f.inventory.register(f.target('book', end));
    assert.deepEqual(f.inventory.analysisWindow('book'), {
      active: false, current: [], audio: [1], analysis: [1, 2, 3, 4].slice(0, end),
    });
  }
  f.inventory.register(f.target('other'));
  f.event('book', 4);
  f.event('book', 5, { user_id: 'second' });
  f.event('book', 98, { user_id: 'third' });
  f.reads.length = 0;
  f.setBudget(0);
  const before = f.stored('book');
  const merged = { active: true, current: [4, 5, 98], audio: [6, 7, 99, 100], analysis: [4, 5, 6, 7, 8, 9, 10, 98, 99, 100] };
  assert.deepEqual(f.inventory.analysisWindow('book'), merged);
  assert.deepEqual(f.stored('book'), before);
  assert.deepEqual(f.protected('book'), [4, 5, 98]);
  assert.deepEqual(f.reads, [], 'heat-only windows require no audio scans');
  f.inventory.setPaused('book', true);
  assert.deepEqual(f.inventory.analysisWindow('book'), { active: false, current: [], audio: [], analysis: [] });
  f.inventory.setPaused('book', false);
  f.restart();
  assert.deepEqual(f.inventory.analysisWindow('book'), merged);
  f.event('book', 50, { session_id: 'new' });
  f.event('book', 50, { session_id: 'new', sequence: 2, state: 'paused' });
  f.advance(5 * MINUTE - 1);
  assert.deepEqual(f.inventory.analysisWindow('book')?.current, [5, 50, 98]);
  f.advance(1);
  assert.deepEqual(f.inventory.analysisWindow('book')?.current, [5, 98]);
  f.advance(MINUTE);
  assert.deepEqual(f.inventory.analysisWindow('book'), { active: false, current: [], audio: [51], analysis: [] });
  f.event('book', 100, { session_id: 'new', sequence: 3 });
  assert.deepEqual(f.inventory.analysisWindow('book'), { active: true, current: [100], audio: [], analysis: [100] });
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
  f.db.exec("UPDATE audio_jobs SET status='running',automatic=0,owner='manual'");
  assert.equal(f.inventory.next()?.ordinal, 3, 'legacy manual ranges do not reserve the whole book');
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

test('urgent successors beat hotter distant work and only the manual worker’s held chapter conflicts', t => {
  const f = fixture(t);
  for (const id of ['hot', 'live', 'cold']) f.inventory.register(f.target(id));
  f.event('hot', 5);
  f.event('hot', 5, { user_id: 'another' });
  f.ready('hot', 6, 10_000);
  f.event('live', 8);
  f.job('live', 1, { automatic: 0, state: 'running', owner: 'manual' });
  f.db.exec('ALTER TABLE audio_jobs ADD COLUMN worker_ordinal INTEGER; UPDATE audio_jobs SET worker_ordinal=8');
  const next = () => {
    const claim = f.inventory.next();
    return [claim?.book_id, claim?.ordinal, !!claim?.urgent];
  };
  assert.deepEqual(next(), ['live', 9, true]);
  f.db.exec('UPDATE audio_jobs SET worker_ordinal=9');
  assert.deepEqual(next(), ['hot', 7, false]);
  assert.equal(f.row('live').reason, 'regeneration_overlap');
  f.event('live', 8, { user_id: 'another' });
  assert.equal(f.row('live').next_ordinal, 10, 'one held chapter leaves other inventory targets available');
  f.db.exec('UPDATE audio_jobs SET automatic=1');
  assert.equal(f.row('live').next_ordinal, null, 'one automatic worker per book');
  f.db.exec("UPDATE audio_jobs SET automatic=0,owner=NULL,status='ready'");
  assert.deepEqual(next(), ['live', 9, true]);
  f.advance(7 * MINUTE);
  assert.equal(!!f.inventory.next()?.urgent, false, 'dormant successors are ordinary inventory');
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
  f.event('book', 4, { user_id: 'second', rate: 2, remaining_ms: 40_000 });
  f.reads.length = 0;
  assert.deepEqual(f.inventory.analysisWindow('book'), {
    active: true, current: [4], audio: [5, 8, 10], analysis: [4, 5, 8, 10, 12, 15, 20],
  });
  assert.equal(f.reads.length, 4, 'overlapping sessions share duration checks and never scan the extra analysis chapters');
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

test('reading a time-based window rolls back physical repairs even inside a caller transaction', t => {
  const f = fixture(t, { onDisk: true, realAudio: true });
  const book = f.target('book');
  const key = { ...book, chapter_ordinal: 2, source: 'text' as const, start: 0, end: 5 };
  f.inventory.register(book);
  for (let sample = 0; sample < 3; sample++) f.job('book', 1, { state: 'ready', elapsed: 120_000 });
  assert.ok(f.audio.put(key, { audio: buildSineWav({ sampleRate: 24_000, durationMs: 50, frequencyHz: 440 }), contentType: 'audio/wav' }));
  assert.ok(f.audio.markComplete(key, [key]));
  f.event('book', 1, { remaining_ms: 0 });
  const hash = f.db.prepare('SELECT hash FROM shared_audio_segments').get()!.hash;
  unlinkSync(join(`${f.db.location()}.audio`, String(hash)));
  f.db.exec('BEGIN IMMEDIATE');
  assert.deepEqual(f.inventory.analysisWindow('book'), { active: true, current: [1], audio: [2], analysis: [1, 2, 3, 4, 5] });
  f.db.exec('COMMIT');
  assert.equal(f.db.prepare('SELECT hash FROM shared_audio_segments').get()?.hash, hash);
  f.setBudget(0);
  f.audio.cleanup();
  assert.equal(f.audio.isReclaimed(key), false, 'cleanup of an already absent file is not a real reclaim');
  f.setBudget(Infinity);
  f.advance(7 * MINUTE);
  assert.equal(f.inventory.next()?.ordinal, 2);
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

test('continuous end follows the sparse catalog and uses the index past the physical verification window', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE chapters(book_id TEXT,ordinal INTEGER,word_count INTEGER,PRIMARY KEY(book_id,ordinal))');
  const store = new SharedAudio(db, ':memory:', { minimumFreeBytes: 0,
    diskSpace: () => ({ capacityBytes: 100_000_000, freeBytes: 100_000_000 }) });
  const target = { book_id: 'book', content_version: 1, cast_revision_id: 'cast', chapter_end: 696, requested_by: 'admin' };
  const inventory = new AudioInventory(db, store);
  inventory.register(target);
  const audio = buildSineWav({ sampleRate: 24_000, durationMs: 50, frequencyHz: 440 });
  const insertChapter = db.prepare('INSERT INTO chapters VALUES(?,?,300)');
  for (let ordinal = 2; ordinal <= 26; ordinal += 2) {
    insertChapter.run('book', ordinal);
    const key = { ...target, chapter_ordinal: ordinal, source: 'text' as const, start: 0, end: 5 };
    assert.ok(store.put(key, { audio, contentType: 'audio/wav' }));
    assert.ok(store.markComplete(key, [key]));
  }
  // Seed a distant catalog of about 29,000 indexed clips that reuse the same verified WAV.
  db.exec('PRAGMA foreign_keys=OFF');
  initReadingPlanSchema(db);
  const object = db.prepare('SELECT name,bytes FROM shared_audio_files').get()!;
  const manifest = db.prepare(`INSERT INTO tts_audio_manifests
    (id,book_id,content_version,content_hash,chapter_ordinal,plan_id,cast_revision_id,format,storage_chapter_id,state,created_at)
    VALUES (?,'book',1,'content',?,?,'cast',?,?,'active',0)`);
  const entry = db.prepare(`INSERT INTO tts_manifest_entries (manifest_id,position,source,start,end,part_digest,state,object_hash)
    VALUES (?,?,'text',?,?,'part',?,?)`);
  const indexedChapter = db.prepare('INSERT INTO shared_audio_chapters (id,book_id,content_version,cast_revision_id,chapter_ordinal) VALUES (?,\'book\',1,\'cast\',?)');
  const segment = db.prepare(`INSERT INTO shared_audio_segments (id,chapter_id,source,start,end,rate,hash,bytes,content_type)
    VALUES (?,?,'text',?,?,1,?,?,'audio/wav')`);
  db.exec('BEGIN');
  for (let ordinal = 28; ordinal <= target.chapter_end; ordinal += 2) {
    insertChapter.run('book', ordinal);
    const key = { ...target, chapter_ordinal: ordinal, plan_revision_id: `plan-${ordinal}`, manifest_id: `manifest-${ordinal}`, format: DEFAULT_FORMAT };
    const id = chapterId(key);
    manifest.run(key.manifest_id, ordinal, key.plan_revision_id, key.format, id);
    indexedChapter.run(id, ordinal);
    for (let position = 0; position < 86; position++) {
      const range = { ...key, source: 'text' as const, start: position * 10, end: (position + 1) * 10 };
      const missing = ordinal === 660 && position === 40;
      entry.run(key.manifest_id, position, range.start, range.end, missing ? 'missing' : 'ready', missing ? null : object.name!);
      if (!missing) segment.run(segmentId(range), id, range.start, range.end, object.name!, object.bytes!);
    }
  }
  db.exec('COMMIT; PRAGMA foreign_keys=ON');
  const verified: number[] = [];
  const chapterUsage = store.chapterUsage.bind(store);
  store.chapterUsage = chapter => { verified.push(chapter.chapter_ordinal); return chapterUsage(chapter); };
  const initial = inventory.list()[0]!;
  assert.equal(initial.focus_ordinal, null);
  assert.equal(initial.continuous_end, 658);
  assert.deepEqual(verified, [2, 4, 6, 8, 10, 12]);
  inventory.activity({ ...target, user_id: 'reader', session_id: 'run', ordinal: 6, state: 'playing',
    sequence: 1, rate: 1, played_ms: 0 });
  const moved = inventory.list()[0]!;
  assert.equal(moved.focus_ordinal, 6);
  assert.equal(moved.continuous_end, 658);
  db.prepare('UPDATE shared_audio_chapters SET expected=NULL WHERE chapter_ordinal=20').run();
  inventory.activity({ ...target, user_id: 'reader', session_id: 'run', ordinal: 18, state: 'playing',
    sequence: 2, rate: 1, played_ms: 0 });
  const gap = inventory.list()[0]!;
  assert.equal(gap.focus_ordinal, 18);
  assert.equal(gap.continuous_end, null);
  inventory.activity({ ...target, user_id: 'reader', session_id: 'run', ordinal: 660, state: 'playing',
    sequence: 3, rate: 1, played_ms: 0, clip: { source: 'text', start: 380, end: 390 } });
  assert.deepEqual(inventory.next(), { book_id: 'book', content_version: 1, cast_revision_id: 'cast', requested_by: 'admin',
    ordinal: 660, urgent: true });
  inventory.activity({ ...target, user_id: 'reader', session_id: 'run', ordinal: 660, state: 'paused',
    sequence: 4, rate: 1, played_ms: 0 });
  db.exec(`UPDATE audio_inventory_positions SET active_until=0 WHERE ordinal=660;
    DELETE FROM shared_audio_segments WHERE chapter_id IN (SELECT id FROM shared_audio_chapters WHERE chapter_ordinal=660)`);
  assert.equal(inventory.next()?.ordinal, 660, 'an expired pause with a bound clip still refills an empty chapter');
});

test('upgrading a positions table preserves focus and accepts clip-less activity', t => {
  const f = fixture(t, { onDisk: true });
  f.inventory.register(f.target('book'));
  f.event('book', 2);
  f.db.exec('ALTER TABLE audio_inventory_positions DROP COLUMN clip_json');
  f.restart();
  assert.equal(f.row('book').focus_ordinal, 2);
  f.event('book', 10, { sequence: 2 });
  assert.equal(f.row('book').focus_ordinal, 10);
  assert.equal(f.inventory.next()?.ordinal, 11);
  assert.equal(f.db.prepare('SELECT clip_json FROM audio_inventory_positions').get()?.clip_json, null);
});

test('revoked accounts, version replacement and book deletion discard stale demand and protection', t => {
  const f = fixture(t, { catalog: true });
  const book = String(f.db.prepare('SELECT id FROM books ORDER BY id LIMIT 1').get()?.id);
  const admin = String(f.db.prepare("SELECT id FROM users WHERE role='admin'").get()?.id);
  const user = createUser(f.db, { accessScope: 'selected', allowedBookIds: [book], username: 'inventory-reader', password: 'test-fixture-password' });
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
