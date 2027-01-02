import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createBook, updateBook } from '../src/admin.ts';
import { AiJobs } from '../src/analysis/ai-jobs.ts';
import { loadConfig } from '../src/config.ts';
import { createDatabase, findUserByUsername, listChapters, withImmediateTransaction } from '../src/db.ts';
import {
  AudioJobError, AudioJobs, AudioJobVoiceUnavailable, AudioJobWait, canonicalBoundaries, canonicalChapterBoundaries,
  type AudioJobAnchor, type AudioJobOptions, type AudioJobPlan, type AudioJobRenderRequest, type AudioJobReplacementStart, type AudioJobStatus,
} from '../src/tts/audio-jobs.ts';
import { BookCast, type BookCastDraftInput } from '../src/tts/book-cast.ts';
import { CastAudio } from '../src/tts/cast-audio.ts';
import { DEFAULT_FORMAT } from '../src/tts/formats.ts';
import { ManagedTtsRouter } from '../src/tts/managed-router.ts';
import { ManagedTtsSettings } from '../src/tts/managed-settings.ts';
import { TtsProviderError } from '../src/tts/provider.ts';
import { SharedAudio } from '../src/tts/shared-audio.ts';
import { segmentId } from '../src/tts/audio-identity.ts';
import { getTtsPlanWork } from '../src/tts/plan-work.ts';
import { TtsQuota } from '../src/tts/tts-quota.ts';
import { ReadingPlanStore } from '../src/tts/reading-plan-store.ts';
import { AudioInventory } from '../src/tts/audio-inventory.ts';
import { buildSineWav } from '../src/tts/wav.ts';

const wav = buildSineWav({ sampleRate: 24_000, durationMs: 50, frequencyHz: 440 });

const mainText = 'Dr. Smith came. Then left.\n\n “Hello!” and “Goodbye!”\n 🦉 \n！！！';
const voices = ['narrator', 'speaker', 'backup'].map((id) => ({
  id, label: id, language: 'en', gender: 'neutral', provider_voice_id: id,
}));

function open(dbPath: string, autoStartAnalysis = true) {
  const db = createDatabase(loadConfig({ PBS_DB_PATH: dbPath, PBS_DEMO_MODE: '1' }));
  const settings = new ManagedTtsSettings(db, {
    PBS_TTS_ACCOUNTS: JSON.stringify([
      { id: 'mock', label: 'Mock', provider: 'mock', local: true, voices: voices.slice(0, 2) },
      // backup lives on its own account so same-voice member switches are
      // genuinely cross-account in combination tests.
      { id: 'mock2', label: 'Mock2', provider: 'mock', local: true, voices: voices.slice(2) },
    ]),
  });
  const analyses = new AiJobs(db, {
    getDefault: () => ({ account_id: 'fixture', model_id: 'model' }),
    resolveModel: () => ({ baseUrl: 'http://localhost:1234', structured: true, modelId: 'model', connectionKey: 'fixture' }),
  }, { analyzeChapter: async () => ({ characters: [], dialogue: [] }), autoStart: autoStartAnalysis });
  const cast = new BookCast(db, analyses, settings);
  const admin = findUserByUsername(db, 'admin')!;
  return { db, analyses, settings, cast, admin, close() { analyses.close(); db.close(); } };
}

async function fixture(t: TestContext, dbPath = ':memory:', extraChapters: Array<{ title: string; text: string }> = []) {
  const f = open(dbPath);
  t.after(f.close);
  const book = createBook(f.db, { title: 'Audio jobs', language: 'en', ageMin: 0,
    chapters: [{ title: 'Chapter one', text: mainText }, { title: 'Chapter two', text: 'Another chapter.' },
      { title: 'Chapter three', text: 'Last chapter.' }, ...extraChapters] });
  const chapters = listChapters(f.db, book.id);
  const analysis = f.analyses.start(book.id, f.admin.id);
  await until(() => f.analyses.get(analysis.id)?.status === 'ready');
  const revision = f.analyses.saveRevision(analysis.id, { userId: f.admin.id, baseRevisionId: null, publish: true,
    characters: [{ id: 'speaker', name: 'Speaker' }], dialogue: ['“Hello!”', '“Goodbye!”'].map((text) => {
      const start = chapters[0].text.indexOf(text);
      return { start, end: start + text.length, characterId: 'speaker', chapterId: chapters[0].id };
    }),
  })!;
  const group = f.settings.createGroup({ label: 'Speaker', language: 'en', gender: 'neutral', listed: false,
    members: [{ voice_id: 'speaker' }, { voice_id: 'backup' }] });
  const draft: BookCastDraftInput = { content_version: 1, analysis_revision_id: revision.id, narration_voice_id: 'narrator',
    assignments: [{ character_id: 'speaker', voice_id: group.id }], fallback: 'sentence' };
  f.cast.saveDraft(book.id, draft, { publish: true });
  const token = f.cast.getSharedPlayback(f.admin, book.id);
  return { ...f, token, book, chapters, draft };
}

function queue(t: TestContext, f: ReturnType<typeof open>, options: Partial<AudioJobOptions> = {}) {
  const jobs = new AudioJobs(f.db, f.cast, { storageEnabled: () => true, render: async (request) => {
    request.beforeAttempt();
    const actualVoiceId = request.preferredVoiceId ?? (request.role ?? 'narrator');
    request.beforeCommit(actualVoiceId);
    return { actualVoiceId };
  }, ...options, autoStart: false });
  t.after(() => jobs.close());
  return jobs;
}

async function until(condition: () => boolean, timeoutMs = 2_000) {
  for (let i = 0; i < timeoutMs / 10; i++) {
    if (condition()) return;
    await delay(10);
  }
  assert.fail('worker did not reach the expected state');
}

async function status(jobs: AudioJobs, id: string, expected: AudioJobStatus, timeoutMs = 2_000) {
  try {
    await until(() => jobs.get(id)?.status === expected, timeoutMs);
  } catch {
    assert.fail(`Expected ${expected}, received ${JSON.stringify(jobs.get(id))}`);
  }
  return jobs.get(id)!;
}

const segmentKey = (request: AudioJobRenderRequest) => JSON.stringify(request.anchor);

function persistentRenderer(stored: Map<string, string>, select: (request: AudioJobRenderRequest) => string) {
  return async (request: AudioJobRenderRequest) => {
    const key = segmentKey(request);
    let actualVoiceId = stored.get(key);
    if (!actualVoiceId) {
      request.beforeAttempt();
      actualVoiceId = select(request);
      request.beforeCommit(actualVoiceId);
      stored.set(key, actualVoiceId);
    }
    return { actualVoiceId };
  };
}

test('inventory registers the first chapter and waits for its analysis instead of producing other chapters', async (t) => {
  const f = open(':memory:', false);
  t.after(f.close);
  const { db, analyses, cast, admin } = f;
  const book = createBook(db, { title: 'Inventory first chapter',
    chapters: ['First chapter.', 'Second chapter.', 'Third chapter.'].map((text) => ({ title: text, text })) });
  const chapters = listChapters(db, book.id);
  const analysis = analyses.start(book.id, admin.id);
  const completeChapter = (ordinal: number, name: string) => {
    const chapter = chapters[ordinal - 1];
    const span = { chapterId: chapter.id, start: 0, end: chapter.text.length, quote: chapter.text,
      paragraphIndex: 0, endParagraphIndex: 0 };
    db.prepare('UPDATE ai_analysis_chapters SET candidate_json = ? WHERE job_id = ? AND chapter_id = ?')
      .run(JSON.stringify({ characters: [{ name, aliases: [], gender: null, age: null, personality: [], confidence: null,
        evidence: [span] }], dialogue: [{ ...span, speaker: name }] }), analysis.id, chapter.id);
  };
  completeChapter(2, 'Speaker');
  const current = cast.getAdmin(book.id);
  const draft: BookCastDraftInput = { content_version: current.content_version, analysis_revision_id: current.analysis_revision_id!,
    narration_voice_id: 'narrator', assignments: [{ character_id: current.characters[0].id, voice_id: 'speaker' }], fallback: 'sentence' };
  cast.saveDraft(book.id, draft, { publish: true });
  const token = cast.getSharedPlayback(admin, book.id);
  const rendered: Array<{ ordinal: number; voice: string }> = [];
  const store = replacementStore(f);
  const inventory = new AudioInventory(db, store);
  const jobs = queue(t, f, { inventory, lookupSharedAudio: (anchor) => store.lookup(anchor),
    onChapterComplete: (chapter, anchors) => store.markComplete(chapter, anchors), render: async (request) => {
      request.beforeAttempt();
      rendered.push({ ordinal: request.anchor.chapter_ordinal, voice: request.voiceId });
      request.beforeCommit(request.voiceId);
      assert.ok(store.put(request.anchor, { audio: wav, contentType: 'audio/wav', provider: 'mock', accountId: 'mock',
        actualVoiceId: request.voiceId, roleKey: JSON.stringify(request.role) }));
      return { actualVoiceId: request.voiceId };
    } });
  jobs.ensureAutomatic(admin, book.id);
  jobs.ensureAutomatic(admin, book.id);
  assert.equal(jobs.list().length, 0);
  jobs.startScheduler();
  await until(() => jobs.list()[0]?.error === 'chapter_analysis_pending');
  const firstOnly = jobs.list()[0]!;
  assert.equal(firstOnly.chapter_start, 1);
  assert.equal(firstOnly.chapter_end, 1);
  assert.deepEqual(rendered, []);
  completeChapter(3, 'Speaker');
  assert.equal(cast.getSharedPlayback(admin, book.id).cast_revision_id, token.cast_revision_id);
  completeChapter(1, 'New speaker');
  const expanded = cast.getAdmin(book.id);
  assert.equal(expanded.characters.find(({ name }) => name === 'Speaker')?.id, current.characters[0].id);
  assert.equal(expanded.chapter_results[0].ready, true);
  db.prepare('UPDATE audio_jobs SET retry_at = 0 WHERE id = ?').run(firstOnly.id);
  jobs.ensureAutomatic(admin, book.id);
  assert.equal((await status(jobs, firstOnly.id, 'ready')).progress.chapters_completed, 1);
  assert.equal(jobs.list().length, 1);
  assert.ok(rendered.length > 0);
  assert.ok(rendered.every(({ ordinal, voice }) => ordinal === 1 && voice === 'narrator'));
});

test('startup retires legacy whole-book work and preserves history, audio and the latest pause intent', async (t) => {
  const f = await fixture(t);
  const { admin, book, db } = f;
  const old = queue(t, f);
  const range = { kind: 'range', start: 1, end: 3 };
  const running = old.create(admin, { book_id: book.id, selection: range });
  const paused = old.create(admin, { book_id: book.id, selection: range });
  const targeted = old.create(admin, { book_id: book.id, selection: { kind: 'range', start: 2, end: 2 } });
  const legacy = db.prepare(`UPDATE audio_jobs SET selection_json = '{"kind":"all"}', automatic = 1, status = ? WHERE id = ?`);
  legacy.run('running', running.id);
  legacy.run('paused', paused.id);
  db.prepare("UPDATE audio_jobs SET owner = 'old-worker', lease_until = 1 WHERE id = ?").run(running.id);
  db.prepare('UPDATE audio_job_chapters SET completed = 1 WHERE job_id = ? AND ordinal = 1').run(running.id);
  old.close();
  const store = replacementStore(f);
  const inventory = new AudioInventory(db, store);
  const clip = { ...f.token, book_id: book.id, chapter_ordinal: 1, source: 'heading' as const, start: 0, end: 11 };
  assert.ok(store.put(clip, { audio: Buffer.from('cached'), contentType: 'audio/wav', provider: 'mock', accountId: 'mock',
    actualVoiceId: 'narrator', roleKey: 'null' }));
  const jobs = queue(t, f, { inventory });
  jobs.ensureAutomatic(admin, book.id);
  assert.equal(jobs.get(running.id)?.status, 'superseded');
  assert.equal(jobs.get(running.id)?.progress.chapters_completed, 1);
  assert.equal(jobs.get(paused.id)?.status, 'paused');
  assert.deepEqual(jobs.get(paused.id)?.actions, []);
  assert.ok(store.lookup(clip));
  assert.equal(inventory.list()[0]?.paused, true);
  jobs.startScheduler();
  await status(jobs, targeted.id, 'ready');
  assert.equal(jobs.list().length, 3);
  jobs.setInventoryPaused(book.id, false);
  jobs.ensureAutomatic(admin, book.id);
  assert.equal(inventory.list()[0]?.paused, false);
});

test('inventory abandons a waiting chapter after a jump and isolates a permanent failure without recreating work', async (t) => {
  const f = await fixture(t);
  const { admin, book, db, token } = f;
  const store = new SharedAudio(db, ':memory:', { minimumFreeBytes: 0,
    diskSpace: () => ({ capacityBytes: 100_000_000, freeBytes: 100_000_000 }) });
  const inventory = new AudioInventory(db, store);
  const sent: number[] = [];
  const jobs = queue(t, f, { inventory, render: async ({ anchor, beforeAttempt }) => {
    if (anchor.chapter_ordinal === 1) throw new AudioJobWait('rate_limit', new Date().toISOString());
    beforeAttempt();
    sent.push(anchor.chapter_ordinal);
    throw new TtsProviderError('invalid_input');
  } });
  jobs.ensureAutomatic(admin, book.id);
  assert.equal(inventory.list()[0]?.next_ordinal, 1, JSON.stringify(inventory.list()));
  jobs.startScheduler();
  await until(() => jobs.list()[0]?.status === 'waiting');
  const first = jobs.list()[0]!;
  assert.equal(first.chapter_start, 1);
  assert.equal(first.retry_count, undefined);
  assert.ok(Date.parse(first.retry_at!) > Date.now());
  assert.deepEqual(sent, []);

  jobs.setInventoryPaused(book.id, true);
  assert.equal(jobs.get(first.id)?.status, 'paused');
  assert.equal(inventory.list()[0]?.paused, true);
  assert.equal(jobs.get(first.id)?.retry_at, first.retry_at);
  inventory.activity({ ...token, book_id: book.id, user_id: admin.id, session_id: 'reader', ordinal: 2,
    sequence: 1, state: 'playing', rate: 1, played_ms: 0 });
  jobs.setInventoryPaused(book.id, false);
  await until(() => jobs.list().some(job => job.chapter_start === 3 && job.status === 'failed'));
  assert.equal(jobs.get(first.id)?.status, 'superseded');
  assert.equal(jobs.get(first.id)?.error, 'inventory_obsolete');
  assert.deepEqual(sent, [3]);

  inventory.activity({ ...token, book_id: book.id, user_id: admin.id, session_id: 'reader', ordinal: 2,
    sequence: 2, state: 'playing', rate: 1, played_ms: 1 });
  jobs.ensureAutomatic(admin, book.id);
  await delay(30);
  assert.equal(jobs.list().length, 2);
  assert.deepEqual(sent, [3]);
});

test('inventory schedules a fresh task after the manifest invalidates a recorded failure', async (t) => {
  const f = await fixture(t);
  const { db, admin, book, cast, token } = f;
  const store = new SharedAudio(db, ':memory:', { minimumFreeBytes: 0,
    diskSpace: () => ({ capacityBytes: 100_000_000, freeBytes: 100_000_000 }) });
  const plans = new ReadingPlanStore(db, store, f.analyses);
  cast.attachReadingPlans(plans);
  const firstPlan = cast.getAudioPlan!(admin, book.id, token, 1)!;
  let now = Date.now();
  const inventory = new AudioInventory(db, store, () => now);
  const sent: string[] = [];
  const jobs = queue(t, f, { inventory, render: async ({ anchor, beforeAttempt }) => {
    beforeAttempt();
    sent.push(anchor.manifest_id!);
    throw new TtsProviderError('invalid_input');
  } });
  jobs.ensureAutomatic(admin, book.id);
  jobs.startScheduler();
  await until(() => jobs.list()[0]?.status === 'failed');
  const historical = jobs.list()[0]!;
  assert.deepEqual(sent, [firstPlan.manifest_id]);
  const previous = plans.manifest(firstPlan.manifest_id);
  const next = withImmediateTransaction(db, () => {
    const { plan } = plans.pinned(book.id, 1, firstPlan.plan_revision_id, previous.id, token.cast_revision_id);
    const stage = plans.createManifest(plan, token.cast_revision_id, 'staging', previous.id);
    plans.activate(stage, previous);
    return stage;
  });
  now += 60_000;
  jobs.ensureAutomatic(admin, book.id);
  await until(() => jobs.list()[0]?.id !== historical.id && jobs.list()[0]?.status === 'failed');
  assert.equal(jobs.get(historical.id)?.status, 'failed');
  assert.deepEqual(sent, [previous.id, next.id]);
});

test('inventory recovers an expired active chapter on SQLite reopen and backs off before replaying its pending send', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'pbs-audio-inventory-restart-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const dbPath = join(directory, 'library.db');
  const f = await fixture(t, dbPath);
  const { db, admin, book } = f;
  const storageOptions = { minimumFreeBytes: 0, diskSpace: () => ({ capacityBytes: 100_000_000, freeBytes: 100_000_000 }) };
  const inventory = new AudioInventory(db, new SharedAudio(db, dbPath, storageOptions));
  const gate = Promise.withResolvers<void>();
  t.after(() => gate.resolve());
  const started = Promise.withResolvers<AudioJobRenderRequest>();
  const before = queue(t, f, { inventory, render: async (request) => {
    request.beforeAttempt();
    started.resolve(request);
    await gate.promise;
    request.beforeCommit('narrator');
    throw new Error('closed worker reached commit');
  } });
  before.ensureAutomatic(admin, book.id);
  before.startScheduler();
  const { jobId: id, signal, workKey } = await started.promise;
  before.close();
  assert.ok(signal.aborted);
  db.prepare("UPDATE audio_jobs SET status = 'running', owner = 'expired-worker', lease_until = 1 WHERE id = ?").run(id);
  const peer = open(dbPath);
  t.after(peer.close);
  const store = new SharedAudio(peer.db, dbPath, storageOptions);
  const sent: AudioJobRenderRequest[] = [];
  const restarted = queue(t, peer, { inventory: new AudioInventory(peer.db, store), lookupSharedAudio: anchor => store.lookup(anchor),
    onChapterComplete: (chapter, anchors) => store.markComplete(chapter, anchors), render: async (request) => {
      request.beforeAttempt();
      sent.push(request);
      const actualVoiceId = normalVoice(request);
      request.beforeCommit(actualVoiceId);
      assert.ok(store.put(request.anchor, { audio: wav, contentType: 'audio/wav', provider: 'mock', accountId: 'mock', actualVoiceId,
        roleKey: JSON.stringify(request.role) }));
      return { actualVoiceId };
    } });
  gate.resolve();
  restarted.startScheduler();
  assert.equal((await status(restarted, id, 'waiting')).error, 'attempt_interrupted');
  assert.equal(sent.length, 0);
  peer.db.prepare('UPDATE audio_jobs SET retry_at = 0 WHERE id = ?').run(id);
  await status(restarted, id, 'ready');
  assert.deepEqual(restarted.list().map(job => job.id), [id]);
  assert.equal(sent.filter(request => request.workKey === workKey).length, 1);
});

async function inventoryDuringDispatch(t: TestContext, interruptions = 1) {
  const f = await fixture(t);
  const { admin, book, db, token, settings } = f;
  const store = replacementStore(f);
  f.cast.attachReadingPlans(new ReadingPlanStore(db, store, f.analyses));
  const inventory = new AudioInventory(db, store);
  let sequence = 0;
  const listen = (ordinal: number) => inventory.activity({ ...token, book_id: book.id, user_id: admin.id,
    session_id: 'reader', ordinal, sequence: ++sequence, state: 'playing', rate: 1, played_ms: 0 });
  const sends: string[] = [];
  const router = new ManagedTtsRouter(db, settings, { retryUncertain: true, synthesize: async (_account, { text }, signal) => {
    sends.push(text);
    if (sends.length > 1 && sends.length <= interruptions + 1) await delay(10_000, undefined, { signal });
    return { audio: wav, provider: 'mock', contentType: 'audio/wav' };
  } });
  const audio = new CastAudio(store, router);
  const worker = (retryUncertain = true) => queue(t, f, { inventory, retryUncertain, lookupSharedAudio: key => store.lookup(key),
    onChapterComplete: (chapter, keys) => store.markComplete(chapter, keys), render: request => audio.renderJob(request) });
  const jobs = worker();
  jobs.ensureAutomatic(admin, book.id);
  listen(2);
  jobs.startScheduler();
  await until(() => sends.length === 2);
  const { id } = jobs.list()[0]!;
  const interrupted = db.prepare(`SELECT id, work_key FROM managed_tts_attempts WHERE job_id = ?
    AND status = 'pending' AND dispatched_at IS NOT NULL`).get(id)!;
  assert.ok(interrupted?.id);
  const canceled = () => !!db.prepare(`SELECT 1 FROM managed_tts_attempts WHERE id = ? AND status = 'uncertain'
    AND error = 'canceled'`).get(interrupted.id);
  return { admin, book, db, inventory, worker, jobs, id, listen, sends, interrupted, canceled };
}

test('whole inventory backs off once after a listening jump interrupts a dispatched segment', async (t) => {
  const { admin, book, db, inventory, worker, jobs, id, listen, sends, interrupted, canceled } = await inventoryDuringDispatch(t);
  listen(3);
  await status(jobs, id, 'superseded');
  assert.equal(jobs.get(id)?.error, 'inventory_obsolete');
  assert.ok(canceled());
  assert.equal(db.prepare('SELECT inventory_abort_attempt_id FROM audio_jobs WHERE id = ?').get(id)?.inventory_abort_attempt_id,
    interrupted.id);
  // Model an unmarked send canceled just after the inventory released its lease.
  db.prepare(`UPDATE audio_jobs SET inventory_abort_attempt_id = NULL,
    finished_at = strftime('%Y-%m-%dT%H:%M:%fZ', (SELECT finished_at - 15 FROM managed_tts_attempts WHERE id=?) / 1000.0, 'unixepoch')
    WHERE id = ?`).run(interrupted.id, id);
  assert.equal(inventory.next(), null);
  assert.equal(jobs.get(id)?.progress.segments_completed, 1);
  const failures = () => db.prepare('SELECT ordinal FROM audio_inventory_failures WHERE book_id = ?').all(book.id);
  assert.deepEqual(failures(), []);
  // Neither a newer dispatch of the same work by another job nor a different segment owns this retry.
  const other = db.prepare(`INSERT INTO managed_tts_attempts
    (id, account_id, voice_id, book_id, user_id, requested_chars, started_at, lease_until, dispatched_at,
      work_key, source, job_id, status) VALUES (?, 'mock', 'narrator', ?, ?, 16, 1, 2, 1, ?, 'background', ?, 'succeeded')`);
  other.run('other-job', book.id, admin.id, interrupted.work_key, 'another-job');
  other.run('other-segment', book.id, admin.id, 'another-segment', id);
  listen(2);
  jobs.ensureAutomatic(admin, book.id);
  await until(() => ['failed', 'waiting'].includes(jobs.get(id)!.status));
  const result = db.prepare(`SELECT status, error, retry_count, inventory_abort_attempt_id, uncertain_retry_attempt_id
    FROM audio_jobs WHERE id = ?`).get(id);
  assert.deepEqual({ ...result, failures: failures() }, { status: 'waiting', error: 'attempt_interrupted', retry_count: 1,
    inventory_abort_attempt_id: interrupted.id, uncertain_retry_attempt_id: interrupted.id, failures: [] });
  const retryAt = jobs.get(id)!.retry_at!;
  assert.ok(Date.parse(retryAt) > Date.now());
  assert.equal(jobs.get(id)?.finished_at, null);
  jobs.action(id, 'pause');
  jobs.close();
  const restarted = worker();
  assert.equal(restarted.get(id)?.status, 'paused');
  assert.equal(restarted.get(id)?.retry_count, 1);
  assert.equal(restarted.get(id)?.retry_at, retryAt);
  assert.deepEqual(sends, ['Chapter three', 'Last chapter.']);
  restarted.action(id, 'resume');
  listen(3);
  restarted.startScheduler();
  await status(restarted, id, 'superseded');
  assert.equal(inventory.next(), null);
  listen(2);
  restarted.ensureAutomatic(admin, book.id);
  await status(restarted, id, 'waiting');
  assert.equal(restarted.get(id)?.retry_count, 1);
  assert.equal(restarted.get(id)?.retry_at, retryAt);
  db.prepare('UPDATE audio_jobs SET retry_at = 0 WHERE id = ?').run(id);
  restarted.ensureAutomatic(admin, book.id);
  await status(restarted, id, 'ready');
  assert.deepEqual(restarted.list().map(job => job.id), [id]);
  assert.deepEqual(sends, ['Chapter three', 'Last chapter.', 'Last chapter.']);
  assert.deepEqual(db.prepare(`SELECT status FROM managed_tts_attempts WHERE job_id = ? AND work_key = ? ORDER BY rowid`)
    .all(id, interrupted.work_key).map(row => row.status), ['uncertain', 'succeeded']);
  assert.deepEqual(failures(), []);
});

test('an explicit inventory cancellation stays canceled and a fresh job does not consume its dispatch', async (t) => {
  const { admin, book, db, inventory, worker, jobs, id, sends, interrupted, canceled } = await inventoryDuringDispatch(t);
  jobs.action(id, 'cancel');
  await until(canceled);
  jobs.close();
  const restarted = worker();
  restarted.ensureAutomatic(admin, book.id);
  restarted.startScheduler();
  assert.equal(inventory.list()[0]?.paused, true);
  assert.equal(inventory.next(), null);
  assert.equal(restarted.get(id)?.status, 'canceled');
  restarted.setInventoryPaused(book.id, false);
  await until(() => restarted.list()[0]?.status === 'ready');
  const fresh = restarted.list()[0]!;
  assert.notEqual(fresh.id, id);
  assert.equal(restarted.get(id)?.status, 'canceled');
  assert.equal(fresh.retry_count, undefined);
  assert.deepEqual(db.prepare('SELECT job_id FROM managed_tts_attempts WHERE work_key = ? ORDER BY rowid')
    .all(interrupted.work_key).map(row => row.job_id), [id, fresh.id]);
  assert.deepEqual(sends, ['Chapter three', 'Last chapter.', 'Last chapter.']);
});

test('closing a worker mid-dispatch backs off on restart and only fills the missing segment', async (t) => {
  const { db, worker, jobs, id, sends, canceled, interrupted } = await inventoryDuringDispatch(t);
  jobs.close();
  await until(canceled);
  const restarted = worker();
  assert.equal(restarted.get(id)?.status, 'queued');
  restarted.startScheduler();
  const waiting = await status(restarted, id, 'waiting');
  assert.equal(waiting.error, 'attempt_interrupted');
  assert.equal(waiting.retry_count, 1);
  assert.ok(Date.parse(waiting.retry_at!) > Date.now());
  assert.equal(waiting.progress.segments_completed, 1);
  assert.equal(db.prepare('SELECT uncertain_retry_attempt_id FROM audio_jobs WHERE id = ?').get(id)?.uncertain_retry_attempt_id,
    interrupted.id);
  assert.deepEqual(sends, ['Chapter three', 'Last chapter.']);
  restarted.close();
  db.prepare('UPDATE audio_jobs SET retry_at = 0 WHERE id = ?').run(id);
  const next = worker();
  next.startScheduler();
  await status(next, id, 'ready');
  assert.deepEqual(sends, ['Chapter three', 'Last chapter.', 'Last chapter.']);
  assert.equal(db.prepare('SELECT count(*) AS n FROM audio_inventory_failures').get()?.n, 0);
});

test('a second shutdown on the same work key only consumes a new retry when the target returns', async (t) => {
  const { admin, book, db, worker, jobs, id, listen, sends, canceled, interrupted } = await inventoryDuringDispatch(t, 2);
  jobs.close();
  await until(canceled);
  const retry = worker();
  retry.startScheduler();
  await status(retry, id, 'waiting');
  db.prepare('UPDATE audio_jobs SET retry_at = 0 WHERE id = ?').run(id);
  retry.ensureAutomatic(admin, book.id);
  await until(() => sends.length === 3);
  retry.close();
  const canceledAttempts = () => db.prepare(`SELECT id FROM managed_tts_attempts WHERE job_id = ? AND work_key = ?
    AND status = 'uncertain' AND error = 'canceled' ORDER BY rowid`).all(id, interrupted.work_key);
  await until(() => canceledAttempts().length === 2);
  listen(3);
  const restarted = worker();
  restarted.startScheduler();
  assert.equal((await status(restarted, id, 'superseded')).retry_count, 1);
  listen(2);
  restarted.ensureAutomatic(admin, book.id);
  const waiting = await status(restarted, id, 'waiting');
  assert.equal(waiting.retry_count, 2);
  assert.equal(waiting.dispatch_count, 2);
  assert.equal(db.prepare('SELECT uncertain_retry_attempt_id FROM audio_jobs WHERE id = ?').get(id)?.uncertain_retry_attempt_id,
    canceledAttempts()[1]!.id);
  assert.equal(sends.length, 3);
});

test('closing after an in-flight inventory pause never authorizes a resend', async (t) => {
  const { book, inventory, worker, jobs, id, sends, canceled } = await inventoryDuringDispatch(t);
  jobs.action(id, 'pause');
  jobs.close();
  await until(canceled);
  const restarted = worker();
  restarted.startScheduler();
  assert.equal(restarted.get(id)?.status, 'paused');
  assert.equal(inventory.next(), null);
  restarted.setInventoryPaused(book.id, false);
  const failed = await status(restarted, id, 'failed');
  assert.equal(failed.error, 'attempt_interrupted');
  assert.equal(failed.retry_at, null);
  assert.deepEqual(sends, ['Chapter three', 'Last chapter.']);
});

test('moving away after a paused shutdown does not turn the canceled send into an inventory abort', async (t) => {
  const { admin, book, worker, jobs, id, sends, canceled, listen } = await inventoryDuringDispatch(t);
  jobs.action(id, 'pause');
  jobs.close();
  await until(canceled);
  const restarted = worker();
  listen(3);
  restarted.setInventoryPaused(book.id, false);
  restarted.startScheduler();
  await status(restarted, id, 'superseded');
  listen(2);
  restarted.ensureAutomatic(admin, book.id);
  await until(() => ['failed', 'waiting'].includes(restarted.get(id)!.status));
  assert.equal(restarted.get(id)?.status, 'failed');
  assert.equal(restarted.get(id)?.retry_at, null);
  assert.deepEqual(sends, ['Chapter three', 'Last chapter.']);
});

test('a canceled dispatch requires enabled retries and remaining budget', async (t) => {
  for (const mode of ['disabled', 'exhausted'] as const) await t.test(mode, async (t) => {
    const { db, worker, jobs, id, sends, canceled } = await inventoryDuringDispatch(t);
    jobs.close();
    await until(canceled);
    if (mode === 'exhausted') db.prepare('UPDATE audio_jobs SET retry_count = 10 WHERE id = ?').run(id);
    const restarted = worker(mode !== 'disabled');
    restarted.startScheduler();
    const failed = await status(restarted, id, 'failed');
    assert.equal(failed.error, 'attempt_interrupted');
    assert.equal(failed.retry_count, mode === 'exhausted' ? 10 : undefined);
    assert.equal(failed.retry_at, null);
    assert.deepEqual(sends, ['Chapter three', 'Last chapter.']);
  });
});

test('shared canonical boundaries preserve source, role and UTF-16 coordinates when candidates are disabled', async (t) => {
  const f = await fixture(t);
  const { cast, settings, admin, book, chapters, token } = f;
  const plan = canonicalChapterBoundaries(cast, admin, book.id, token, chapters[0], 'en');
  const actual = plan.map(({ start, end, source, character_id }) => [
    source, (source === 'text' ? chapters[0].text : chapters[0].title).slice(start, end), character_id,
  ]);
  assert.deepEqual(actual, [
    ['heading', 'Chapter one', null], ['text', 'Dr. Smith came.', null], ['text', 'Then left.', null],
    ['text', '“Hello!”', 'speaker'], ['text', 'and', null], ['text', '“Goodbye!”', 'speaker'], ['text', '🦉', null],
  ]);
  for (const voice of voices) settings.setVoiceVisibility(voice.id, { visibility: 'off' });
  assert.throws(() => cast.assertCurrent(admin, book.id, token), { code: 'voice_unavailable' });
  cast.assertSharedCurrent(admin, book.id, token);
  assert.throws(() => cast.assertSharedCurrent(admin, book.id, { ...token, analysis_revision_id: 'older' }),
    { code: 'analysis_changed' });
  assert.deepEqual(cast.getSharedPlayback(admin, book.id), token);
  assert.deepEqual(canonicalChapterBoundaries(cast, admin, book.id, token, chapters[0], 'en'), plan);
  const exact = plan.find(({ character_id }) => character_id === 'speaker')!;
  assert.equal(cast.resolveSharedSegment(admin, book.id, { ...token, ...exact, chapter_ordinal: 1 }).parts[0].text, '“Hello!”');
  assert.throws(() => cast.assertSharedCurrent(findUserByUsername(f.db, 'guest')!, book.id, token), { code: 'book_not_found' });
  assert.deepEqual(canonicalBoundaries('。\r\n 🪶\n；', { source: 'text', parts: [{ start: 0, end: 9, character_id: null }] }), [
    { start: 4, end: 6, source: 'text', character_id: null },
  ]);
  const long = '🦉'.repeat(241);
  f.db.prepare('UPDATE chapters SET text = ? WHERE id = ?').run(long, chapters[1].id);
  const capped = canonicalChapterBoundaries(cast, admin, book.id, token, { ...chapters[1], title: '', text: long }, 'en');
  assert.deepEqual(capped.map(({ start, end }) => [start, end]), [[0, 480], [480, 482]]);
});

test('admin creates directed ranges and can pause, resume and cancel without storage side effects', async (t) => {
  const f = await fixture(t);
  let enabled = false;
  const jobs = queue(t, f, { storageEnabled: () => enabled });
  const create = (selection: unknown) => jobs.create(f.admin, { book_id: f.book.id, selection });
  assert.throws(() => create({ kind: 'range', start: 1, end: 1 }), { code: 'storage_disabled', status: 503 });
  enabled = true;
  assert.throws(() => jobs.create(findUserByUsername(f.db, 'guest')!, {
    book_id: f.book.id, selection: { kind: 'range', start: 1, end: 1 },
  }),
    { code: 'admin_required', status: 403 });
  for (const input of [{ kind: 'first', count: 1 }, { kind: 'range', start: 0, end: 2 }, { kind: 'all' }]) {
    assert.throws(() => create(input), { code: 'invalid_selection', status: 400 });
  }
  const first = create({ kind: 'range', start: 1, end: 2 });
  const range = create({ kind: 'range', start: 2, end: 3 });
  assert.deepEqual(jobs.list({ book_id: f.book.id }).map(({ chapter_start, chapter_end, progress }) =>
    [chapter_start, chapter_end, progress.chapters_total]), [[2, 3, 2], [1, 2, 2]]);
  assert.equal(jobs.action(first.id, 'pause').status, 'paused');
  enabled = false;
  assert.throws(() => jobs.action(first.id, 'resume'), { code: 'storage_disabled' });
  enabled = true;
  assert.equal(jobs.action(first.id, 'resume').status, 'queued');
  assert.equal(jobs.action(range.id, 'cancel').status, 'canceled');
  assert.throws(() => jobs.action(range.id, 'resume'), { code: 'invalid_audio_job_action' });
  assert.equal(jobs.get(first.id)?.cast_revision_id, f.token.cast_revision_id);
  assert.doesNotMatch(JSON.stringify(jobs.get(first.id)), /content_hash|owner|lease_until|requested_by|provider_voice_id/u);
});

test('a failed later chapter retains completed chapters and retry continues the missing segment using chapter voice pins', async (t) => {
  const f = await fixture(t);
  const stored = new Map<string, string>();
  const attempts: AudioJobRenderRequest[] = [];
  const manifests: Array<[number, number]> = [];
  let fail = true;
  const jobs = queue(t, f, { render: persistentRenderer(stored, (request) => {
    attempts.push(request);
    if (request.anchor.chapter_ordinal === 2 && request.anchor.source === 'text' && fail) throw new TtsProviderError('invalid_input');
    return request.preferredVoiceId ?? (request.role === 'speaker' ? 'backup' : 'narrator');
  }), onChapterComplete: (chapter, keys) => {
    manifests.push([chapter.chapter_ordinal, keys.length]);
    return keys.every((key) => stored.has(JSON.stringify(key)));
  } });
  const job = jobs.create(f.admin, { book_id: f.book.id, selection: { kind: 'range', start: 1, end: 2 } });
  jobs.startScheduler();
  const failed = await status(jobs, job.id, 'failed');
  assert.equal(failed.error, 'invalid_input');
  assert.equal(failed.progress.chapters_completed, 1);
  assert.deepEqual(manifests, [[1, 7]]);
  const speakers = attempts.filter(({ role }) => role === 'speaker');
  assert.deepEqual(speakers.map(({ preferredVoiceId, keepVoice }) => [preferredVoiceId, keepVoice]), [[undefined, false], ['backup', true]]);
  assert.ok(attempts.every(({ rate, background, requireStorage }) => rate === 1 && background && requireStorage));
  const count = attempts.length;
  fail = false;
  jobs.action(job.id, 'retry');
  const done = await status(jobs, job.id, 'ready');
  assert.equal(attempts.length, count + 1);
  assert.equal(attempts.at(-1)?.preferredVoiceId, 'narrator');
  assert.equal(done.progress.segments_completed, 9);
  assert.equal(done.progress.chapters_completed, 2);
  assert.deepEqual(manifests, [[1, 7], [2, 2]]);
});

test('space waits release the slot without exhausting retries and publication rechecks missing audio', async (t) => {
  const f = await fixture(t);
  const stored = new Map<string, string>();
  let holdSpace = true;
  let invalidate = true;
  const sent: string[] = [];
  const render = persistentRenderer(stored, (request) => { sent.push(request.text); return 'narrator'; });
  const jobs = queue(t, f, {
    lookupSharedAudio: (anchor) => stored.has(JSON.stringify(anchor)) ? {} : null,
    render: async (request) => {
      if (holdSpace) throw new AudioJobWait('storage_full');
      return render(request);
    },
    onChapterComplete: (_chapter, keys) => {
      if (invalidate) stored.delete(JSON.stringify(keys[0]));
      return keys.every((key) => stored.has(JSON.stringify(key)));
    },
  });
  const job = jobs.create(f.admin, { book_id: f.book.id, selection: { kind: 'range', start: 2, end: 2 } });
  jobs.startScheduler();
  const waiting = await status(jobs, job.id, 'waiting');
  assert.equal(waiting.error, 'storage_full');
  assert.ok(Date.parse(waiting.retry_at!) > Date.now());
  f.db.prepare('UPDATE audio_jobs SET wait_count = 50, retry_at = 0 WHERE id = ?').run(job.id);
  await until(() => f.db.prepare('SELECT wait_count FROM audio_jobs WHERE id = ?').get(job.id)?.wait_count === 51);
  assert.equal(jobs.get(job.id)?.retry_count, undefined);
  assert.deepEqual(sent, []);
  holdSpace = false;
  f.db.prepare('UPDATE audio_jobs SET retry_at = 0 WHERE id = ?').run(job.id);
  await until(() => jobs.get(job.id)?.error === 'storage_incomplete');
  assert.equal(jobs.get(job.id)?.status, 'waiting');
  assert.equal(jobs.get(job.id)?.progress.segments_completed, 1);
  assert.deepEqual(sent, ['Chapter two', 'Another chapter.']);
  // Rechecking segments in a failed publication must not reset the publication retry budget.
  f.db.prepare('UPDATE audio_jobs SET publication_retry_count = 10, retry_at = 0 WHERE id = ?').run(job.id);
  assert.equal((await status(jobs, job.id, 'failed')).error, 'storage_incomplete');
  assert.equal(jobs.get(job.id)?.retry_count, 10);
  invalidate = false;
  jobs.action(job.id, 'retry');
  await status(jobs, job.id, 'ready');
  assert.deepEqual(sent, ['Chapter two', 'Another chapter.', 'Chapter two', 'Chapter two']);
});

test('worker drains a paused segment and continues after a voice-only publication', async (t) => {
  const f = await fixture(t);
  const sent: string[] = [];
  const gate = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  const jobs = queue(t, f, { render: async (request) => {
    request.beforeAttempt();
    sent.push(request.text);
    await (sent.length === 1 ? gate.promise : second.promise);
    request.beforeCommit('narrator');
    return { actualVoiceId: 'narrator' };
  } });
  const job = jobs.create(f.admin, { book_id: f.book.id, selection: { kind: 'range', start: 2, end: 2 } });
  jobs.startScheduler();
  await until(() => sent.length === 1);
  jobs.action(job.id, 'pause');
  gate.resolve();
  await until(() => jobs.get(job.id)?.progress.segments_completed === 1);
  assert.deepEqual(sent, ['Chapter two']);
  jobs.action(job.id, 'resume');
  await until(() => sent.length === 2);
  f.cast.saveDraft(f.book.id, f.draft, { publish: true });
  second.resolve();
  const completed = await status(jobs, job.id, 'ready');
  assert.equal(completed.error, null);
  assert.equal(completed.progress.segments_completed, 2);
  assert.throws(() => jobs.action(job.id, 'retry'), { code: 'invalid_audio_job_action' });
  assert.equal(sent.length, 2);
});

test('ordinary jobs resolve the current role voice when a binding changes before synthesis', async (t) => {
  const f = await fixture(t);
  const voices: string[] = [];
  const jobs = queue(t, f, { render: async (request) => {
    request.beforeAttempt();
    voices.push(request.voiceId);
    request.beforeCommit(request.voiceId);
    return { actualVoiceId: request.voiceId };
  } });
  const job = jobs.create(f.admin, { book_id: f.book.id, selection: { kind: 'range', start: 1, end: 1 } });
  f.cast.saveDraft(f.book.id, { ...f.draft, assignments: [{ character_id: 'speaker', voice_id: 'backup' }] }, { publish: true });
  jobs.startScheduler();
  await status(jobs, job.id, 'ready');
  assert.equal(voices.includes('backup'), true);
});

test('cancel releases the book lease across SQLite workers and rejects a late segment', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'pbs-audio-workers-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const dbPath = join(directory, 'library.db');
  const f = await fixture(t, dbPath);
  const peer = open(dbPath);
  t.after(peer.close);
  const gate = Promise.withResolvers<void>();
  const sent: string[] = [];
  const render = async (request: AudioJobRenderRequest) => {
    request.beforeAttempt();
    sent.push(request.text);
    if (request.text === 'Chapter two') await gate.promise;
    request.beforeCommit('narrator');
    return { actualVoiceId: 'narrator' };
  };
  const first = queue(t, f, { render });
  const second = queue(t, peer, { render });
  const held = first.create(f.admin, { book_id: f.book.id, selection: { kind: 'range', start: 2, end: 2 } });
  first.startScheduler();
  await until(() => sent.length === 1);
  const next = second.create(peer.admin, { book_id: f.book.id, selection: { kind: 'range', start: 3, end: 3 } });
  second.startScheduler();
  second.action(held.id, 'cancel');
  await status(second, next.id, 'ready');
  gate.resolve();
  await delay(20);
  assert.deepEqual(sent, ['Chapter two', 'Chapter three', 'Last chapter.']);
  assert.equal(first.get(held.id)?.status, 'canceled');
  assert.equal(first.get(held.id)?.progress.segments_completed, 0);
});

test('a listening gap and a manual job hold different chapters concurrently, but never share a chapter or lane', async t => {
  const f = await fixture(t);
  const { db, book, token, admin } = f;
  const store = replacementStore(f);
  const inventory = new AudioInventory(db, store);
  const gate = Promise.withResolvers<void>();
  t.after(() => gate.resolve());
  const starts = new Map<string, number>();
  let limit = 1;
  const jobs = queue(t, f, { inventory, workerLimit: () => limit, lookupSharedAudio: anchor => store.lookup(anchor),
    onChapterComplete: (chapter, anchors) => store.markComplete(chapter, anchors), render: async request => {
      request.beforeAttempt();
      starts.set(request.jobId, request.anchor.chapter_ordinal);
      await gate.promise;
      const actualVoiceId = normalVoice(request);
      request.beforeCommit(actualVoiceId);
      assert.ok(store.put(request.anchor, { audio: wav, contentType: 'audio/wav', provider: 'mock', accountId: 'mock',
        actualVoiceId, roleKey: JSON.stringify(request.role) }));
      return { actualVoiceId };
    } });
  jobs.ensureAutomatic(admin, book.id);
  inventory.activity({ ...token, book_id: book.id, session_id: 'reader', user_id: admin.id, ordinal: 2,
    state: 'playing', rate: 1, sequence: 1, played_ms: 0 });
  const manual = (ordinal: number) => jobs.create(admin, { book_id: book.id, selection: { kind: 'range', start: ordinal, end: ordinal } });
  const overlap = manual(3);
  const other = manual(1);
  jobs.startScheduler();
  await until(() => starts.size === 1);
  assert.deepEqual([...starts.values()], [3]);
  assert.equal(jobs.get(overlap.id)?.status, 'queued');
  assert.deepEqual(jobs.snapshot(), { workers_used: 1, workers_limit: 1 });
  limit = 4;
  const queued = manual(2);
  await until(() => starts.size === 2);
  assert.equal(starts.get(other.id), 1);
  assert.equal(jobs.get(queued.id)?.status, 'queued');
  assert.equal(jobs.get(overlap.id)?.status, 'queued');
  assert.deepEqual(jobs.snapshot(), { workers_used: 2, workers_limit: 4 });
  gate.resolve();
  await status(jobs, overlap.id, 'ready');
  await status(jobs, other.id, 'ready');
  await status(jobs, queued.id, 'ready');
  assert.equal(starts.has(overlap.id), false, 'the queued range reuses the stock without another send');
});

test('a last-slot manual job finishes its in-flight line then yields to newly reported listening demand', async t => {
  const f = await fixture(t);
  const { db, book, token, admin } = f;
  const store = replacementStore(f);
  const inventory = new AudioInventory(db, store);
  const sent: number[] = [];
  const first = Promise.withResolvers<void>();
  t.after(() => first.resolve());
  const jobs = queue(t, f, { inventory, workerLimit: () => 1, lookupSharedAudio: anchor => store.lookup(anchor),
    onChapterComplete: (chapter, anchors) => store.markComplete(chapter, anchors), render: async request => {
      request.beforeAttempt();
      sent.push(request.anchor.chapter_ordinal);
      if (sent.length === 1) await first.promise;
      assert.equal(request.signal.aborted, false);
      const actualVoiceId = normalVoice(request);
      request.beforeCommit(actualVoiceId);
      assert.ok(store.put(request.anchor, { audio: wav, contentType: 'audio/wav', provider: 'mock', accountId: 'mock',
        actualVoiceId, roleKey: JSON.stringify(request.role) }));
      return { actualVoiceId };
    } });
  const manual = jobs.create(admin, { book_id: book.id, selection: { kind: 'range', start: 1, end: 1 } });
  jobs.startScheduler();
  await until(() => sent.length > 0);
  jobs.ensureAutomatic(admin, book.id);
  inventory.activity({ ...token, book_id: book.id, user_id: admin.id, session_id: 'reader', ordinal: 2,
    state: 'playing', rate: 1, sequence: 1, played_ms: 0 });
  first.resolve();
  await status(jobs, manual.id, 'ready');
  assert.deepEqual(sent.slice(0, 4), [1, 3, 3, 1]);
  assert.equal(sent.length, 9, 'manual work resumed at the next line');
});

test('a stalled chapter keeps its own book lease while another book completes', async (t) => {
  const f = await fixture(t);
  const { admin, db, analyses, cast } = f;
  const other = createBook(db, { title: 'Another inventory book', chapters: [{ title: 'Other', text: 'Other book text.' }] });
  const analysis = analyses.start(other.id, admin.id);
  await until(() => analyses.get(analysis.id)?.status === 'ready');
  const revision = analyses.saveRevision(analysis.id, { userId: admin.id, baseRevisionId: null, publish: true,
    characters: [], dialogue: [] })!;
  cast.saveDraft(other.id, { content_version: 1, analysis_revision_id: revision.id,
    narration_voice_id: 'narrator', assignments: [], fallback: 'sentence' }, { publish: true });
  const gate = Promise.withResolvers<void>();
  t.after(() => gate.resolve());
  let heldSignal: AbortSignal | undefined;
  const jobs = queue(t, f, { render: async (request) => {
    request.beforeAttempt();
    if (request.bookId === f.book.id) {
      heldSignal = request.signal;
      await gate.promise;
    }
    request.beforeCommit('narrator');
    return { actualVoiceId: 'narrator' };
  } });
  const held = jobs.create(admin, { book_id: f.book.id, selection: { kind: 'range', start: 2, end: 2 } });
  const sameBook = jobs.create(admin, { book_id: f.book.id, selection: { kind: 'range', start: 3, end: 3 } });
  const independent = jobs.create(admin, { book_id: other.id, selection: { kind: 'range', start: 1, end: 1 } });
  jobs.startScheduler();
  await until(() => !!heldSignal);
  await status(jobs, independent.id, 'ready');
  assert.equal(jobs.get(sameBook.id)?.status, 'queued');
  jobs.action(sameBook.id, 'cancel');
  jobs.action(held.id, 'cancel');
  assert.ok(heldSignal?.aborted);
});

test('restart trusts durable audio and backs off before resending an interrupted segment without an attempt record', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'pbs-audio-jobs-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const dbPath = join(directory, 'library.db');
  const f = await fixture(t, dbPath);
  const old = queue(t, f);
  const recoverable = old.create(f.admin, { book_id: f.book.id, selection: { kind: 'range', start: 2, end: 2 } });
  f.db.prepare(`UPDATE audio_jobs SET status = 'running', owner = 'dead-worker', lease_until = 1, attempt_started = 1 WHERE id = ?`)
    .run(recoverable.id);
  old.close();
  const restarted = open(dbPath);
  t.after(restarted.close);
  const cached = new Map<string, string>();
  const sent: string[] = [];
  const { content_version, analysis_revision_id, cast_revision_id } = f.token;
  const key = { book_id: f.book.id, content_version, analysis_revision_id, cast_revision_id,
    chapter_ordinal: 2, source: 'heading', start: 0, end: 11, character_id: null };
  cached.set(JSON.stringify(key), 'narrator');
  const render = persistentRenderer(cached, (request) => { sent.push(request.text); return 'narrator'; });
  const jobs = queue(t, restarted, { render });
  jobs.startScheduler();
  await status(jobs, recoverable.id, 'ready');
  assert.deepEqual(sent, ['Another chapter.']);
  const interrupted = jobs.create(restarted.admin, { book_id: f.book.id, selection: { kind: 'range', start: 3, end: 3 } });
  restarted.db.prepare(`UPDATE audio_jobs SET status = 'running', owner = 'another-worker', lease_until = 1, attempt_started = 1 WHERE id = ?`)
    .run(interrupted.id);
  const waiting = await status(jobs, interrupted.id, 'waiting');
  assert.equal(waiting.error, 'attempt_interrupted');
  assert.equal(waiting.retry_count, 1);
  assert.ok(Date.parse(waiting.retry_at!) > Date.now());
  assert.deepEqual(sent, ['Another chapter.']);
  restarted.db.prepare('UPDATE audio_jobs SET retry_at = 0 WHERE id = ?').run(interrupted.id);
  await status(jobs, interrupted.id, 'ready');
  assert.deepEqual(sent, ['Another chapter.', 'Chapter three', 'Last chapter.']);
});

function replacementStore(f: ReturnType<typeof open>, dbPath = ':memory:', now = Date.now) {
  return new SharedAudio(f.db, dbPath, { minimumFreeBytes: 0, now,
    diskSpace: () => ({ capacityBytes: 10_000_000, freeBytes: 10_000_000 }) });
}

test('confirmed transient provider rejections retain the deadline, cursor and ten-retry limit across restart', async (t) => {
  const f = await fixture(t);
  const sent: string[] = [];
  const retryAfter = new Date(Date.now() + 240_000).toISOString();
  let failing = true;
  let failures = 0;
  const render = async (request: AudioJobRenderRequest) => {
    request.beforeAttempt();
    sent.push(request.text);
    if (failing && request.anchor.source === 'text') {
      failures++;
      if (failures === 1) throw new TtsProviderError('unavailable', { retryAt: retryAfter });
      throw new TtsProviderError('unavailable');
    }
    request.beforeCommit('narrator');
    return { actualVoiceId: 'narrator' };
  };
  const old = queue(t, f, { render });
  const { id } = old.create(f.admin, { book_id: f.book.id, selection: { kind: 'range', start: 2, end: 2 } });
  old.startScheduler();
  const first = await status(old, id, 'waiting');
  assert.equal(first.retry_count, 1);
  assert.equal(first.max_retries, 10);
  assert.equal(first.retry_at, retryAfter);
  assert.equal(first.progress.segments_completed, 1);
  old.close();
  const jobs = queue(t, f, { render });
  assert.equal(jobs.get(id)?.retry_at, retryAfter);
  assert.equal(jobs.get(id)?.retry_count, 1);
  const resumeDueWait = () => {
    f.db.prepare('UPDATE audio_jobs SET retry_at = 0 WHERE id = ?').run(id);
    jobs.action(id, 'pause');
    jobs.action(id, 'resume');
  };
  jobs.startScheduler();
  for (let count = 2; count <= 10; count++) {
    resumeDueWait();
    await until(() => jobs.get(id)?.retry_count === count);
    const waiting = await status(jobs, id, 'waiting');
    assert.equal(waiting.error, 'unavailable');
    assert.equal(waiting.progress.segments_completed, 1);
    assert.ok(Date.parse(waiting.retry_at!) - Date.now() >= Math.min(300_000, 15_000 * 2 ** (count - 1)) - 1_000);
  }
  resumeDueWait();
  const failed = await status(jobs, id, 'failed');
  assert.equal(failed.retry_count, 10);
  assert.equal(failed.retry_at, null);
  assert.equal(failed.progress.segments_completed, 1);
  assert.equal(failures, 11);
  failing = false;
  jobs.action(id, 'retry');
  assert.equal((await status(jobs, id, 'ready')).retry_count, undefined);
  assert.equal(sent.filter((text) => text === 'Chapter two').length, 1);
});

test('the first uncached segment waits for a book grant and resumes with the same voice', async (t) => {
  const f = await fixture(t);
  const { admin, book, cast, chapters, db, settings, token } = f;
  const store = replacementStore(f);
  const [heading, body] = canonicalChapterBoundaries(cast, admin, book.id, token, chapters[1], 'en')
    .map((part) => ({ ...token, ...part, book_id: book.id, chapter_ordinal: 2 }));
  assert.ok(store.put(heading, { audio: Buffer.from('cached'), contentType: 'audio/wav',
    provider: 'mock', accountId: 'mock', actualVoiceId: 'narrator', roleKey: 'null' }));
  let bookGranted = false;
  const sent: string[] = [];
  const releaseLive = Promise.withResolvers<void>();
  let routerNow = Date.now();
  const router = new ManagedTtsRouter(db, {
    listRoutingAccounts: () => settings.listRoutingAccounts().map((account) => ({ ...account, maxConcurrency: 1 })),
    getRoutingVoice: (id) => settings.getRoutingVoice(id),
    getRoutingGroup: (id) => settings.getRoutingGroup(id),
    canSendBook: (bookId, accountId) => bookGranted && settings.canSendBook(bookId, accountId),
  }, { now: () => routerNow, synthesize: async (_account, { text }) => {
    sent.push(text);
    if (text === 'Live playback.') await releaseLive.promise;
    return { audio: Buffer.from(text), provider: 'mock', contentType: 'audio/wav' };
  } });
  const audio = new CastAudio(store, router);
  const jobs = queue(t, f, { render: (request) => audio.renderJob(request),
    onChapterComplete: (chapter, anchors) => store.markComplete(chapter, anchors) });
  const job = jobs.create(admin, { book_id: book.id, selection: { kind: 'range', start: 2, end: 2 } });
  jobs.startScheduler();
  const blocked = await status(jobs, job.id, 'waiting');
  assert.equal(blocked.error, 'no_candidate');
  assert.ok(Date.parse(blocked.retry_at!) > Date.now());
  assert.deepEqual(blocked.actions, ['pause', 'cancel']);
  assert.equal(blocked.progress.segments_completed, 1);
  assert.deepEqual(sent, []);
  assert.deepEqual(router.listUsage().attempts, []);

  const playback = {
    bookId: book.id, userId: admin.id, voiceId: 'narrator', castAssigned: true, text: 'Another chapter.',
    rate: 1, format: DEFAULT_FORMAT, signal: new AbortController().signal, beforeAttempt: () => {},
  };
  await assert.rejects(audio.generateShared(body, null, playback,
    () => assert.fail('shared synthesis requires a book grant')), { code: 'no_candidate' });
  bookGranted = true;
  const live = router.speak({ ...playback, text: 'Live playback.' });
  try {
    db.prepare('UPDATE audio_jobs SET retry_at = 0 WHERE id = ?').run(job.id);
    await until(() => jobs.get(job.id)?.error === 'capacity');
    const waiting = await status(jobs, job.id, 'waiting');
    assert.equal(waiting.error, 'capacity');
    assert.ok(Date.parse(waiting.retry_at!) > Date.now());
    assert.equal(waiting.progress.segments_completed, 1);
    assert.deepEqual(sent, ['Live playback.']);
  } finally {
    releaseLive.resolve();
    assert.equal((await live).storageAllowed, true);
  }
  routerNow += 10_001;
  db.prepare('UPDATE audio_jobs SET retry_at = 0 WHERE id = ?').run(job.id);
  assert.equal((await status(jobs, job.id, 'ready')).progress.segments_completed, 2);
  assert.deepEqual(sent, ['Live playback.', 'Another chapter.']);
  assert.equal(store.lookup(body)?.actual_voice_id, 'narrator');
});

function replacementOptions(store: SharedAudio,
  send: (request: AudioJobRenderRequest) => string | Promise<string>,
  afterStage?: (request: AudioJobRenderRequest) => Promise<void>): Partial<AudioJobOptions> {
  return {
    getPublishedChapterVoice: (chapter, _format, role) => store.chapterVoice(chapter, JSON.stringify(role))?.actual_voice_id,
    onReplacementStart: ({ id, chapter, role, anchors }) => {
      const roleKey = JSON.stringify(role);
      return store.beginReplacement(id, chapter, roleKey, store.chapterVoice(chapter, roleKey), anchors) === 'staging';
    },
    onReplacementComplete: ({ id }) => {
      if (!store.renewReplacement(id)) throw new AudioJobError('voice_replacement_expired');
      return store.commitReplacement(id);
    },
    onReplacementDiscard: (id) => store.discardReplacement(id),
    onChapterComplete: (chapter, anchors) => store.markComplete(chapter, anchors),
    render: async (request) => {
      const { replacement, anchor, role, beforeCommit } = request;
      if (replacement && !store.renewReplacement(replacement.id)) throw new AudioJobError('voice_replacement_expired');
      const cached = replacement ? store.lookupReplacement(replacement.id, anchor) : store.lookup(anchor);
      if (cached?.actual_voice_id) return { actualVoiceId: cached.actual_voice_id };
      const lease = replacement ? store.reserveReplacement(replacement.id, anchor) : store.reserve(anchor);
      assert.ok(lease);
      try {
        const actualVoiceId = await send(request);
        beforeCommit(actualVoiceId);
        const input = { audio: Buffer.from(`${actualVoiceId}:${request.text}`), contentType: 'audio/wav',
          actualVoiceId, provider: 'mock', roleKey: JSON.stringify(role) };
        const saved = replacement ? store.putReplacement(replacement.id, anchor, input, lease) : store.put(anchor, input, lease);
        assert.equal(saved?.actual_voice_id, actualVoiceId);
        if (replacement) await afterStage?.(request);
        return { actualVoiceId };
      } finally { lease.release(); }
    },
  };
}

function seedRegenerationChapter(f: Awaited<ReturnType<typeof fixture>>, store: SharedAudio, ordinal: number) {
  const chapter = { ...f.token, book_id: f.book.id, chapter_ordinal: ordinal };
  const clips = canonicalChapterBoundaries(f.cast, f.admin, f.book.id, f.token, f.chapters[ordinal - 1], 'en')
    .map((part) => ({ ...chapter, ...part }));
  for (const clip of clips) {
    assert.ok(store.put(clip, { audio: Buffer.from(`old:${ordinal}:${clip.source}:${clip.start}`), contentType: 'audio/wav',
      actualVoiceId: clip.character_id ?? 'narrator', provider: 'mock', roleKey: JSON.stringify(clip.character_id) }));
  }
  assert.equal(store.markComplete(chapter, clips), true);
  return { chapter, clips };
}

function readRegenerationClip(store: SharedAudio, anchor: AudioJobAnchor) {
  const read = store.get(anchor);
  assert.ok(read);
  try { return read.audio.toString(); }
  finally { read.release(); }
}

test('confirmed character regeneration keeps inherited audio until cutover and pins old playback to its chapter', async (t) => {
  const f = await fixture(t);
  let now = Date.now();
  const store = replacementStore(f, ':memory:', () => now);
  const { chapter, clips } = seedRegenerationChapter(f, store, 1);
  const { clips: outside } = seedRegenerationChapter(f, store, 2);
  const [first, second] = clips.filter(({ character_id }) => character_id === 'speaker');
  const legacy = { ...first, start: first.start + 1 };
  assert.ok(store.put(legacy, { audio: Buffer.from('old legacy'), contentType: 'audio/wav' }));
  const { published } = f.cast.saveDraft(f.book.id, { ...f.draft, assignments: [] }, { publish: true });
  const current = { ...chapter, cast_revision_id: published!.id };
  store.inheritRevision(current, [chapter.cast_revision_id]);
  const currentFirst = { ...first, ...current };
  const currentSecond = { ...second, ...current };
  const currentLegacy = { ...legacy, ...current };
  const currentHeading = { ...clips[0], ...current };
  const currentOutside = { ...outside[0], cast_revision_id: current.cast_revision_id };
  const before = [currentFirst, currentSecond, currentLegacy, currentHeading, currentOutside]
    .map((clip) => readRegenerationClip(store, clip));
  let secondStarted = false;
  const router = new ManagedTtsRouter(f.db, f.settings, { synthesize: async (_account, { text }) => {
    if (text === '“Goodbye!”') {
      secondStarted = true;
      await unblockSecond.promise;
    }
    return { audio: Buffer.from(`new:${text}`), provider: 'mock', contentType: 'audio/wav' };
  } });
  const unblockSecond = Promise.withResolvers<void>();
  t.after(() => unblockSecond.resolve());
  const castAudio = new CastAudio(store, router);
  const jobs = queue(t, f, { regeneration: store, render: (request) => castAudio.renderJob(request) });
  const input = { start: 1, end: 1, character_id: 'speaker', expected_cast_revision_id: current.cast_revision_id, confirm: true };
  assert.throws(() => jobs.queueRegeneration(f.admin, f.book.id, { ...input, confirm: false }), { code: 'regeneration_confirmation_required' });
  assert.throws(() => jobs.queueRegeneration(f.admin, f.book.id, { ...input, end: 4 }), { code: 'invalid_selection' });
  assert.throws(() => jobs.queueRegeneration(f.admin, f.book.id, { ...input, character_id: 'missing' }), { code: 'invalid_character' });
  assert.throws(() => jobs.queueRegeneration(f.admin, f.book.id, { ...input, expected_cast_revision_id: f.token.cast_revision_id }), { code: 'cast_changed' });
  assert.throws(() => jobs.queueRegeneration(findUserByUsername(f.db, 'teen')!, f.book.id, input), { code: 'admin_required' });
  assert.equal(jobs.list().length, 0);
  assert.deepEqual(router.listUsage().attempts, []);
  const job = jobs.queueRegeneration(f.admin, f.book.id, input);
  assert.deepEqual(job.regeneration, { character_id: 'speaker', character_name: 'Speaker' });
  const overlap = jobs.queueRegeneration(f.admin, f.book.id, { ...input, end: 2 });
  assert.equal(overlap.status, 'queued');
  jobs.action(overlap.id, 'cancel');
  const disjoint = jobs.queueRegeneration(f.admin, f.book.id, { ...input, start: 2, end: 2 });
  jobs.action(disjoint.id, 'cancel');
  store.touch(f.book.id, 'reader', 'old-playback', 1, current);
  jobs.startScheduler();
  await until(() => secondStarted || ['waiting', 'failed'].includes(jobs.get(job.id)!.status));
  assert.equal(secondStarted, true, JSON.stringify(jobs.get(job.id)));
  assert.deepEqual([currentFirst, currentSecond, currentLegacy, currentHeading, currentOutside]
    .map((clip) => readRegenerationClip(store, clip)), before);
  const inFlightRead = store.get(currentFirst)!;
  assert.equal(inFlightRead.audio.toString(), before[0]);
  unblockSecond.resolve();
  const ready = await status(jobs, job.id, 'ready');
  assert.equal(ready.progress.segments_completed, 3);
  assert.equal(readRegenerationClip(store, currentFirst), 'new:“Hello!”');
  assert.equal(readRegenerationClip(store, currentSecond), 'new:“Goodbye!”');
  assert.equal(readRegenerationClip(store, currentLegacy), 'new:Hello!”');
  assert.equal(readRegenerationClip(store, currentHeading), before[3]);
  assert.equal(readRegenerationClip(store, currentOutside), before[4]);
  assert.equal(store.lookup(currentFirst)?.inherited, false);
  assert.equal(store.lookup(currentFirst)?.voice_independent, true);
  assert.equal(store.lookup(currentHeading)?.inherited, true);
  assert.equal(store.lookup(currentOutside)?.inherited, true);
  assert.equal(store.chapterVoice(current, 'null'), null);
  assert.equal(f.cast.getSharedPlayback(f.admin, f.book.id).cast_revision_id, current.cast_revision_id);
  assert.equal(router.listUsage().attempts.length, 3);
  store.touch(f.book.id, 'reader', 'old-playback', 1, current);
  const oldKey = store.playbackChapter(currentFirst, 'reader', 'old-playback');
  assert.equal(readRegenerationClip(store, oldKey), before[0]);
  store.touch(f.book.id, 'reader', 'new-playback', 1, current);
  assert.equal(readRegenerationClip(store, store.playbackChapter(currentFirst, 'reader', 'new-playback')), 'new:“Hello!”');
  assert.equal(inFlightRead.renew(), true);
  inFlightRead.release();
  now += 7 * 60_000;
  store.reclaimUnreferenced();
  assert.equal(store.get(oldKey), null);
});

test('whole-chapter regeneration keeps the failed chapter untouched and retries the same staging cursor', async (t) => {
  const f = await fixture(t);
  const store = replacementStore(f);
  const { clips: first } = seedRegenerationChapter(f, store, 1);
  const { clips: second } = seedRegenerationChapter(f, store, 2);
  const { clips: third } = seedRegenerationChapter(f, store, 3);
  let fail = true;
  const sent: string[] = [];
  const castAudio = new CastAudio(store, { canReplacePinnedVoice: () => false, canStore: () => true, speak: async (request) => {
    request.beforeAttempt?.();
    sent.push(request.text);
    assert.equal(f.db.prepare("SELECT count(*) AS count FROM shared_audio_replacements WHERE state = 'staging'").get()?.count, 1);
    assert.equal(f.db.prepare('SELECT count(*) AS count FROM audio_job_chapters WHERE planned = 1 AND completed = 0').get()?.count, 1);
    if (fail && request.text === 'Another chapter.') throw new TtsProviderError('auth');
    return { audio: Buffer.from(`new:${request.text}`), provider: 'mock', contentType: 'audio/wav',
      actualVoiceId: request.preferredVoiceId ?? request.voiceId, accountId: 'mock', storageAllowed: true };
  } });
  const jobs = queue(t, f, { regeneration: store, render: (request) => castAudio.renderJob(request) });
  const { id } = jobs.queueRegeneration(f.admin, f.book.id,
    { start: 1, end: 2, expected_cast_revision_id: f.token.cast_revision_id, confirm: true });
  jobs.startScheduler();
  const failed = await status(jobs, id, 'failed');
  assert.equal(failed.error, 'auth');
  assert.equal(failed.progress.chapters_completed, 1);
  assert.deepEqual(failed.replacement, { chapter_ordinal: 2, completed_segments: 1, total_segments: 2 });
  assert.ok(first.every((clip) => readRegenerationClip(store, clip).startsWith('new:')));
  assert.ok(second.every((clip) => readRegenerationClip(store, clip).startsWith('old:')));
  assert.ok(third.every((clip) => readRegenerationClip(store, clip).startsWith('old:')));
  fail = false;
  jobs.action(id, 'retry');
  await status(jobs, id, 'ready');
  assert.ok(second.every((clip) => readRegenerationClip(store, clip).startsWith('new:')));
  assert.equal(sent.filter((text) => text === 'Chapter two').length, 1);
  assert.equal(sent.filter((text) => text === 'Another chapter.').length, 2);
});

test('a cached range crossing character boundaries blocks selective regeneration before synthesis', async (t) => {
  const f = await fixture(t);
  const store = replacementStore(f);
  const { clips } = seedRegenerationChapter(f, store, 1);
  const [first, second] = clips.filter(({ character_id }) => character_id === 'speaker');
  const unverifiable = { ...first, end: second.end };
  assert.ok(store.put(unverifiable, { audio: Buffer.from('legacy mixed range'), contentType: 'audio/wav' }));
  const jobs = queue(t, f, { regeneration: store, render: () => assert.fail('must verify ranges before any provider call') });
  assert.throws(() => jobs.queueRegeneration(f.admin, f.book.id,
    { start: 1, end: 1, character_id: 'speaker', expected_cast_revision_id: f.token.cast_revision_id, confirm: true }),
    { code: 'regeneration_unverified_range' });
  assert.equal(readRegenerationClip(store, unverifiable), 'legacy mixed range');
  assert.ok(clips.every((clip) => readRegenerationClip(store, clip).startsWith('old:')));
});

test('a thousand-chapter regeneration stages one chapter at a time and ordinary jobs reuse its committed clips', async (t) => {
  const f = open(':memory:', false);
  t.after(f.close);
  const book = createBook(f.db, { title: 'Long regeneration', language: 'en',
    chapters: Array.from({ length: 1_000 }, (_, i) => ({ title: `Chapter ${i + 1}`, text: `Text for chapter ${i + 1}.` })) });
  const chapters = listChapters(f.db, book.id);
  const token = { content_version: 1, analysis_revision_id: 'analysis', cast_revision_id: 'cast' };
  const cast = {
    getSharedPlayback: () => token,
    assertSharedCurrent: () => {},
    getSharedChapterResults: () => assert.fail('chapter execution must not enumerate the whole book'),
    getAdmin: () => assert.fail('a whole-book request has no target character to validate'),
    regenerationMatcher: () => assert.fail('whole-book regeneration selects all roles'),
    planSharedChapter: (_user: typeof f.admin, bookId: string, anchor: AudioJobAnchor) => ({ ...anchor, book_id: bookId,
      fallback: 'hold' as const, cacheable: true, next_offset: null,
      parts: [{ start: anchor.start, end: anchor.end, character_id: null }] }),
    resolveSharedSegment: (_user: typeof f.admin, bookId: string, anchor: AudioJobAnchor) => ({ ...anchor, book_id: bookId,
      fallback: 'hold' as const, cacheable: true, next_offset: null, narration_voice_id: 'narrator',
      parts: [{ start: anchor.start, end: anchor.end, character_id: null, voice_id: 'narrator',
        text: (anchor.source === 'heading' ? chapters[anchor.chapter_ordinal - 1].title : chapters[anchor.chapter_ordinal - 1].text)
          .slice(anchor.start, anchor.end) }] }),
  } as ConstructorParameters<typeof AudioJobs>[1];
  const store = replacementStore(f);
  const sent: string[] = [];
  const unblockSecond = Promise.withResolvers<void>();
  const castAudio = new CastAudio(store, { canReplacePinnedVoice: () => false, canStore: () => true, speak: async (request) => {
    request.beforeAttempt?.();
    sent.push(request.text);
    if (request.text === 'Chapter 2') await unblockSecond.promise;
    return { audio: Buffer.from(request.text), contentType: 'audio/wav', provider: 'mock', actualVoiceId: 'narrator',
      accountId: 'mock', storageAllowed: true };
  } });
  const jobs = new AudioJobs(f.db, cast, { regeneration: store, storageEnabled: () => true, autoStart: false,
    render: (request) => castAudio.renderJob(request) });
  t.after(() => { jobs.close(); unblockSecond.resolve(); });
  const ordinary = jobs.create(f.admin, { book_id: book.id, selection: { kind: 'range', start: 1, end: 1 } });
  const manual = jobs.queueRegeneration(f.admin, book.id, { start: 1, end: 1_000,
    expected_cast_revision_id: token.cast_revision_id, confirm: true });
  assert.equal(manual.progress.chapters_total, 1_000);
  assert.equal(manual.progress.chapters_planned, 0);
  assert.equal(manual.progress.segments_total, 0);
  assert.equal(f.db.prepare('SELECT count(*) AS count FROM audio_job_chapters WHERE job_id = ? AND regeneration_frozen = 1').get(manual.id)?.count, 1_000);
  assert.equal(f.db.prepare('SELECT count(*) AS count FROM audio_job_regeneration_targets WHERE job_id = ?').get(manual.id)?.count, 2_000);
  jobs.startScheduler();
  await until(() => sent.includes('Chapter 2'));
  assert.equal(jobs.get(manual.id)?.progress.chapters_planned, 2);
  assert.equal(jobs.get(manual.id)?.progress.chapters_completed, 1);
  assert.equal(f.db.prepare("SELECT count(*) AS count FROM shared_audio_replacements WHERE state = 'staging'").get()?.count, 1);
  assert.equal(jobs.get(ordinary.id)?.status, 'ready');
  assert.equal(jobs.get(ordinary.id)?.error, null);
  jobs.action(manual.id, 'cancel');
  unblockSecond.resolve();
  await status(jobs, ordinary.id, 'ready');
  assert.deepEqual(sent, ['Chapter 1', 'Text for chapter 1.', 'Chapter 1', 'Text for chapter 1.', 'Chapter 2']);
  assert.equal(f.db.prepare("SELECT count(*) AS count FROM shared_audio_replacements WHERE state = 'staging'").get()?.count, 0);
});

const firstChapter = { kind: 'range', start: 1, end: 1 };
const normalVoice = (request: AudioJobRenderRequest) => request.preferredVoiceId ?? request.role ?? 'narrator';

test('same-voice jobs retain actual members through manifest reuse and legacy regeneration without role replacement', async t => {
  for (const versioned of [true, false]) await t.test(versioned ? 'reading plan' : 'legacy', async t => {
    const f = await fixture(t);
    const { db, settings, cast, book, admin } = f;
    const group = settings.updateGroup(settings.listGroups()[0]!.id, { routing: 'rotate', same_voice: true });
    const store = replacementStore(f);
    const plans = versioned ? new ReadingPlanStore(db, store, f.analyses) : null;
    if (plans) cast.attachReadingPlans(plans);
    const router = new ManagedTtsRouter(db, settings, { synthesize: async () => ({
      audio: wav, contentType: 'audio/wav', provider: 'mock',
    }) });
    const audio = new CastAudio(store, router);
    const jobs = queue(t, f, { regeneration: store, isSameVoiceGroup: id => router.isSameVoiceGroup(id),
      lookupSharedAudio: key => store.lookup(key), render: request => audio.renderJob(request),
      getPublishedChapterVoice: (key, _format, role) => store.chapterVoice(key, JSON.stringify(role))?.actual_voice_id ?? null,
      onChapterComplete: (chapter, keys) => store.markComplete(chapter, keys),
      onReplacementStart: () => assert.fail('unexpected role replacement'),
      onPlanReplacementStart: () => assert.fail('unexpected manifest replacement') });
    const create = () => jobs.create(admin, { book_id: book.id, selection: firstChapter });
    const job = create();
    jobs.startScheduler();
    await status(jobs, job.id, 'ready');
    const dispatched = () => db.prepare(`SELECT voice_id FROM managed_tts_attempts WHERE group_id = ? AND committed_hash IS NOT NULL
      ORDER BY rowid`).all(group.id).map(row => row.voice_id);
    const role = JSON.stringify('speaker');
    const members = () => db.prepare('SELECT actual_voice_id FROM shared_audio_segments WHERE role_key = ? ORDER BY start')
      .all(role).map(row => row.actual_voice_id);
    assert.deepEqual(dispatched(), ['speaker', 'backup']);
    assert.deepEqual(members(), dispatched());
    assert.equal(db.prepare('SELECT 1 FROM shared_audio_chapter_voices WHERE role = ?').get(role), undefined);
    assert.equal(db.prepare('SELECT 1 FROM audio_job_voice_pins WHERE role_key = ?').get(role), undefined);
    assert.equal(db.prepare('SELECT 1 FROM tts_manifest_pins WHERE role_key = ?').get(role), undefined);
    await status(jobs, create().id, 'ready');
    assert.deepEqual(dispatched(), ['speaker', 'backup']);
    if (plans) {
      const { plan, manifest } = plans.ensureCurrent(book.id, 1, f.token.cast_revision_id);
      const stage = plans.createManifest(plan, f.token.cast_revision_id, 'staging', manifest!.id);
      for (const part of plan.parts) assert.ok(store.copyPart(plans.key(manifest!, part), plans.key(stage, part), false));
      const rows = db.prepare(`SELECT actual_voice_id, render_digest FROM tts_manifest_entries
        WHERE manifest_id = ? AND character_id = 'speaker' AND state = 'ready' ORDER BY position`).all(stage.id);
      assert.deepEqual(rows.map(row => row.actual_voice_id), dispatched());
      assert.ok(rows.every(row => row.render_digest));
    } else {
      const regen = jobs.queueRegeneration(admin, book.id, { start: 1, end: 1, character_id: 'speaker',
        expected_cast_revision_id: f.token.cast_revision_id, confirm: true });
      await status(jobs, regen.id, 'ready');
      assert.deepEqual(dispatched(), ['speaker', 'backup', 'speaker', 'backup']);
      assert.deepEqual(members(), ['speaker', 'backup']);
      assert.equal(db.prepare('SELECT 1 FROM shared_audio_chapter_voices WHERE role = ?').get(role), undefined);
    }
  });
});

test('same-voice queue recovers from an uncertain charge with the same bounded retry as other groups', async t => {
  const f = await fixture(t);
  const { db, settings, book, admin } = f;
  const group = settings.updateGroup(settings.listGroups()[0]!.id, { same_voice: true });
  const store = replacementStore(f);
  let providerDown = true;
  const router = new ManagedTtsRouter(db, settings, { retryUncertain: true, synthesize: async (_, { voice }) => {
    if (providerDown && voice.id !== 'narrator') throw new TtsProviderError('timeout', { uncertain: true, scope: 'network' });
    return { audio: wav, contentType: 'audio/wav', provider: 'mock' };
  } });
  const audio = new CastAudio(store, router);
  const jobs = queue(t, f, { retryUncertain: true, isSameVoiceGroup: id => router.isSameVoiceGroup(id),
    render: request => audio.renderJob(request) });
  const job = jobs.create(admin, { book_id: book.id, selection: firstChapter });
  jobs.startScheduler();
  // An uncertain receipt alone must not strand the job: it waits for a bounded retry.
  const waiting = await status(jobs, job.id, 'waiting');
  assert.equal(waiting.error, 'timeout');
  assert.notEqual(waiting.retry_at, null);
  // Restart recovery must keep the authorized retry instead of failing the job.
  jobs.close();
  providerDown = false;
  // Simulate the retry delay and provider cooldown elapsing before the restart.
  db.prepare(`UPDATE audio_jobs SET retry_at = 0 WHERE id = ?`).run(job.id);
  db.prepare(`UPDATE managed_tts_holds SET retry_at = 0`).run();
  db.prepare(`UPDATE managed_tts_scoped_holds SET retry_at = 0`).run();
  const recovered = queue(t, f, { retryUncertain: true, isSameVoiceGroup: id => router.isSameVoiceGroup(id),
    render: request => audio.renderJob(request) });
  recovered.startScheduler();
  await status(recovered, job.id, 'ready');
  const attempts = db.prepare('SELECT status FROM managed_tts_attempts WHERE group_id = ? ORDER BY rowid').all(group.id)
    .map(row => row.status);
  assert.ok(attempts.includes('uncertain'));
  assert.equal(attempts.at(-1), 'succeeded');
});

test('cold start reconciles a same-voice uncertain receipt recorded before the retry marker', async (t) => {
  // The provider receipt is already in managed_tts_attempts, but the worker died
  // before #retryFailure could write uncertain_retry_attempt_id. A fresh
  // AudioJobs must reconcile that row itself (#stopUncertainJobs), not rely on
  // a marker an earlier waiting state happened to leave behind.
  for (const mode of ['recover', 'switch-off', 'canceled-unmarked', 'canceled-internal', 'paused', 'budget-exhausted', 'explicit-cancel'] as const) {
    await t.test(mode, async (t) => {
      const f = await fixture(t);
      const { db, settings, book, admin } = f;
      const group = settings.updateGroup(settings.listGroups()[0]!.id, { same_voice: true });
      new TtsQuota(db);
      const sent: string[] = [];
      const render = async (request: AudioJobRenderRequest) => {
        request.beforeAttempt();
        sent.push(request.text);
        request.beforeCommit('narrator');
        return { actualVoiceId: 'narrator' };
      };
      const before = queue(t, f, { render });
      const { id } = before.create(admin, { book_id: book.id, selection: { kind: 'range', start: 2, end: 2 } });
      const workKey = `cold-${mode}`;
      const now = Date.now();
      const canceled = mode.startsWith('canceled');
      db.prepare(`INSERT INTO managed_tts_attempts
        (id, account_id, voice_id, book_id, provider, user_id, requested_chars, started_at, lease_until,
         dispatched_at, work_key, source, job_id, status, error, finished_at, group_id)
        VALUES (?, 'mock', 'speaker', ?, 'mock', ?, 16, ?, ?, ?, ?, 'background', ?, 'uncertain', ?, ?, ?)`)
        .run(`attempt-${mode}`, book.id, admin.id, now - 60_000, now - 30_000, now - 60_000, workKey, id,
          canceled ? 'canceled' : 'timeout', now - 30_000, group.id);
      db.prepare(`UPDATE audio_jobs SET status = ?, error = ?, retry_at = ?, retry_count = ?,
        attempt_started = 1, attempt_work_key = ?, dispatch_work_key = ?, dispatch_same_voice = 1,
        uncertain_retry_attempt_id = NULL, inventory_abort_attempt_id = ? WHERE id = ?`)
        .run(mode === 'paused' ? 'paused' : 'waiting', canceled ? 'attempt_interrupted' : 'timeout',
          mode === 'paused' ? now + 60_000 : 0, mode === 'budget-exhausted' ? 10 : 0,
          workKey, workKey, mode === 'canceled-internal' ? `attempt-${mode}` : null, id);
      // The declaration changed after dispatch: recovery follows the recorded
      // dispatch, and withdrawing same_voice must not strand the job either.
      settings.updateGroup(group.id, { same_voice: false });
      before.close();

      const jobs = queue(t, f, { render, retryUncertain: mode !== 'switch-off' });
      if (mode === 'recover' || mode === 'explicit-cancel') {
        const waiting = jobs.get(id)!;
        assert.equal(waiting.status, 'waiting');
        assert.equal(waiting.error, 'timeout');
        assert.equal(waiting.retry_count, 1, 'cold start authorizes exactly one bounded retry');
        assert.ok(Date.parse(waiting.retry_at!) > Date.now());
        assert.equal(db.prepare('SELECT uncertain_retry_attempt_id FROM audio_jobs WHERE id = ?').get(id)
          ?.uncertain_retry_attempt_id, `attempt-${mode}`);
        assert.deepEqual(sent, [], 'reconciliation itself sends nothing');
        if (mode === 'explicit-cancel') {
          assert.equal(jobs.action(id, 'cancel').status, 'canceled');
          db.prepare('UPDATE audio_jobs SET retry_at = 0 WHERE id = ?').run(id);
          jobs.startScheduler();
          await delay(50);
          assert.equal(jobs.get(id)?.status, 'canceled');
          assert.deepEqual(sent, [], 'an explicit cancel is never resurrected by recovery');
          return;
        }
        db.prepare('UPDATE audio_jobs SET retry_at = 0 WHERE id = ?').run(id);
        jobs.startScheduler();
        await status(jobs, id, 'ready');
        assert.deepEqual(sent, ['Chapter two', 'Another chapter.']);
        return;
      }
      if (mode === 'canceled-internal') {
        // A proven internal abort (inventory marker) is not a true unknown
        // receipt: it backs off as attempt_interrupted, then resumes.
        jobs.startScheduler();
        await until(() => jobs.get(id)?.retry_count === 1);
        const waiting = jobs.get(id)!;
        assert.equal(waiting.status, 'waiting');
        assert.equal(waiting.error, 'attempt_interrupted');
        assert.equal(waiting.retry_count, 1);
        assert.deepEqual(sent, []);
        db.prepare('UPDATE audio_jobs SET retry_at = 0 WHERE id = ?').run(id);
        await status(jobs, id, 'ready');
        assert.deepEqual(sent, ['Chapter two', 'Another chapter.']);
        return;
      }
      jobs.startScheduler();
      const failed = await status(jobs, id, 'failed');
      assert.equal(failed.error, canceled ? 'attempt_interrupted' : 'timeout');
      assert.equal(failed.retry_at, null);
      await delay(50);
      assert.deepEqual(sent, [], `${mode} must not authorize another send`);
    });
  }
});

test('same-voice uncertain retries stay within the durable dispatch budget across restarts', async (t) => {
  const f = await fixture(t);
  const { db, settings, book, admin } = f;
  const group = settings.updateGroup(settings.listGroups()[0]!.id, { same_voice: true });
  const store = replacementStore(f);
  const sent: string[] = [];
  const router = new ManagedTtsRouter(db, settings, { retryUncertain: true, synthesize: async (_, { voice }) => {
    sent.push(voice.id);
    if (voice.id !== 'narrator') {
      throw new TtsProviderError('timeout', { uncertain: true, delivery: 'unknown', scope: 'network' });
    }
    return { audio: wav, contentType: 'audio/wav', provider: 'mock' };
  } });
  const audio = new CastAudio(store, router);
  const makeJobs = () => queue(t, f, { retryUncertain: true, isSameVoiceGroup: id => router.isSameVoiceGroup(id),
    lookupSharedAudio: key => store.lookup(key), render: request => audio.renderJob(request) });
  let jobs = makeJobs();
  const job = jobs.create(admin, { book_id: book.id, selection: firstChapter });
  const groupSends = () => sent.filter(id => id !== 'narrator').length;
  const wake = () => {
    db.prepare('UPDATE managed_tts_holds SET retry_at = 0').run();
    db.prepare('UPDATE managed_tts_scoped_holds SET retry_at = 0').run();
    db.prepare('UPDATE audio_jobs SET retry_at = 0 WHERE id = ?').run(job.id);
    jobs.action(job.id, 'pause');
    jobs.action(job.id, 'resume');
  };
  jobs.startScheduler();
  await status(jobs, job.id, 'waiting');
  // Combination proof: one round really switched members across accounts, so
  // dispatches outran queue retries (a single-account 11 could be explained
  // by MAX_RETRIES alone; this cannot).
  assert.deepEqual(sent.filter(id => id !== 'narrator'), ['speaker', 'backup']);
  let outranRetries = false;
  for (let cycle = 0; cycle < 12 && jobs.get(job.id)?.status !== 'failed'; cycle++) {
    if (cycle === 2) {
      // Restart mid-recovery: neither the queue retry count nor the durable
      // per-segment dispatch budget may reset.
      jobs.close();
      jobs = makeJobs();
      jobs.startScheduler();
    }
    wake();
    await until(() => ['waiting', 'failed'].includes(jobs.get(job.id)!.status)
      && (jobs.get(job.id)!.retry_at === null || Date.parse(jobs.get(job.id)!.retry_at!) > Date.now()));
    await delay(20);
    const current = jobs.get(job.id)!;
    if (current.dispatch_count > current.retry_count + 1) outranRetries = true;
  }
  assert.ok(outranRetries,
    'cross-member instant switches must make dispatch_count exceed retry_count+1 during recovery');
  const failed = await status(jobs, job.id, 'failed');
  assert.equal(failed.error, 'dispatch_limit');
  assert.equal(failed.retry_at, null);
  // MAX_ATTEMPTS per call and MAX_RETRIES=10 in the queue would naively allow
  // far more; the durable budget caps this segment at 11 actual dispatches.
  assert.equal(groupSends(), 11);
  assert.equal(failed.dispatch_count, 11);
  assert.equal(failed.max_dispatches_per_segment, 11);
  const attempts = db.prepare(`SELECT status FROM managed_tts_attempts WHERE group_id = ? AND dispatched_at IS NOT NULL
    ORDER BY rowid`).all(group.id).map(row => row.status);
  assert.equal(attempts.length, 11);
  assert.ok(attempts.every(status => status === 'uncertain'));
  // Budget exhausted: a fresh worker plus wake/resume sends nothing more.
  jobs.close();
  jobs = makeJobs();
  jobs.startScheduler();
  db.prepare('UPDATE audio_jobs SET retry_at = 0 WHERE id = ?').run(job.id);
  await delay(100);
  assert.equal(groupSends(), 11, 'exhausted durable budget must not send again after restart');
  assert.equal(jobs.get(job.id)?.dispatch_count, 11);
});

test('role replacement stages canonical bounds, survives pause and restart, then atomically updates the old voice', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'pbs-audio-replacement-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const dbPath = join(directory, 'library.db');
  const f = await fixture(t, dbPath);
  const store = replacementStore(f, dbPath);
  const sent: AudioJobRenderRequest[] = [];
  const firstStaged = Promise.withResolvers<void>();
  const unblockFirst = Promise.withResolvers<void>();
  let stage: AudioJobReplacementStart | undefined;
  let heading: AudioJobAnchor | undefined;
  const send = (request: AudioJobRenderRequest) => {
    request.beforeAttempt();
    sent.push(request);
    if (request.anchor.source === 'heading') heading = request.anchor;
    if (!request.replacement && request.text === '“Goodbye!”') {
      assert.ok(request.preferredVoiceId);
      throw new AudioJobVoiceUnavailable(request.preferredVoiceId);
    }
    return request.replacement ? 'backup' : normalVoice(request);
  };
  const options = replacementOptions(store, send, async () => {
    firstStaged.resolve();
    await unblockFirst.promise;
  });
  const old = queue(t, f, { ...options, onReplacementStart: (request) => {
    stage = request;
    assert.equal(f.db.isTransaction, true);
    return options.onReplacementStart!(request);
  } });
  const job = old.create(f.admin, { book_id: f.book.id, selection: firstChapter });
  old.startScheduler();
  await firstStaged.promise;
  // The detail exposes the role, chapter and exact line being synthesized so progress is observable.
  assert.deepEqual(old.get(job.id)?.current, { character_id: 'speaker', character_name: 'Speaker', chapter_ordinal: 1,
    chapter_title: 'Chapter one', position: 3, source: 'text', text: '“Hello!”', live: true, chapter_segments_remaining: 2, chapter_segments_total: 2 });
  old.action(job.id, 'pause');
  assert.ok(stage && heading);
  const paused = old.get(job.id)!;
  assert.equal(paused.current, undefined);
  assert.equal(paused.replacement?.chapter_ordinal, 1);
  const [first, second] = stage.anchors;
  assert.deepEqual(stage.anchors.map(({ character_id }) => character_id), ['speaker', 'speaker']);
  assert.equal(old.getChapterVoicePin(first, job.format, 'speaker'), 'speaker');
  assert.equal(store.lookup(first)?.actual_voice_id, 'speaker');
  assert.equal(store.lookup(second), null);
  assert.equal(store.lookup(heading)?.actual_voice_id, 'narrator');
  assert.equal(store.lookupReplacement(stage.id, first)?.actual_voice_id, 'backup');
  assert.deepEqual(old.get(job.id)?.replacement, { chapter_ordinal: 1, completed_segments: 0, total_segments: 2 });
  // Close after the store committed, before the queue acknowledged the first replacement segment.
  old.close();
  unblockFirst.resolve();
  const peer = open(dbPath);
  t.after(peer.close);
  const reopened = replacementStore(peer, dbPath);
  const resumedOptions = replacementOptions(reopened, send);
  const jobs = queue(t, peer, { ...resumedOptions, onReplacementStart: () => assert.fail('must reuse the existing stage'),
    onReplacementComplete: (publication, user) => {
      assert.equal(peer.db.isTransaction, true);
      assert.equal(user.id, peer.admin.id);
      assert.equal(reopened.lookup(first)?.actual_voice_id, 'speaker');
      assert.equal(reopened.lookup(heading!)?.actual_voice_id, 'narrator');
      assert.deepEqual(publication.anchors, [first, second]);
      return resumedOptions.onReplacementComplete!(publication, user);
    },
  });
  assert.equal(jobs.get(job.id)?.status, 'paused');
  jobs.action(job.id, 'resume');
  jobs.startScheduler();
  const done = await status(jobs, job.id, 'ready');
  assert.equal(done.replacement, undefined);
  assert.equal(done.progress.segments_completed, 7);
  assert.equal(reopened.lookup(first)?.actual_voice_id, 'backup');
  assert.equal(reopened.lookup(second)?.actual_voice_id, 'backup');
  assert.equal(reopened.lookup(heading)?.actual_voice_id, 'narrator');
  assert.equal(jobs.getChapterVoicePin(first, job.format, 'speaker'), 'backup');
  assert.equal(peer.db.prepare("SELECT voice_id FROM audio_job_voice_pins WHERE role_key = '\"speaker\"'").get()?.voice_id, 'backup');
  assert.deepEqual(sent.filter(({ replacement }) => replacement).map(({ text, preferredVoiceId, keepVoice, replacement }) =>
    [text, preferredVoiceId, keepVoice, replacement?.id]), [['“Hello!”', undefined, false, stage.id], ['“Goodbye!”', 'backup', true, stage.id]]);

  // A new job for the same publication still observes the one-switch limit.
  const duplicate = jobs.create(peer.admin, { book_id: f.book.id, selection: firstChapter });
  peer.db.prepare('DELETE FROM shared_audio_segments WHERE start = ? AND end = ? AND source = ?')
    .run(second.start, second.end, second.source);
  assert.equal((await status(jobs, duplicate.id, 'failed')).error, 'voice_replacement_limit');
  assert.equal(jobs.get(duplicate.id)?.replacement, undefined);
  assert.equal(reopened.lookup(first)?.actual_voice_id, 'backup');
});

test('automatic voice replacement preserves inherited speech of the same character', async (t) => {
  const f = await fixture(t);
  const inherited = f.chapters[0].text.indexOf('“Hello!”');
  const staged: AudioJobAnchor[] = [];
  const jobs = queue(t, f, {
    lookupSharedAudio: (anchor) => anchor.chapter_ordinal === 1 && anchor.source === 'text' && anchor.start === inherited
      ? { inherited: true } : null,
    getPublishedChapterVoice: (_chapter, _format, role) => role === 'speaker' ? 'speaker' : undefined,
    onReplacementStart: ({ anchors }) => { staged.push(...anchors); return true; },
    onReplacementComplete: () => true,
    onReplacementDiscard: () => {},
    render: async (request) => {
      assert.notEqual(request.text, '“Hello!”');
      request.beforeAttempt();
      if (!request.replacement && request.role === 'speaker') throw new AudioJobVoiceUnavailable('speaker');
      const actualVoiceId = request.replacement ? 'backup' : 'narrator';
      request.beforeCommit(actualVoiceId);
      return { actualVoiceId };
    },
  });
  const { id } = jobs.create(f.admin, { book_id: f.book.id, selection: firstChapter });
  jobs.startScheduler();
  await status(jobs, id, 'ready');
  assert.deepEqual(staged.map(({ start, end }) => f.chapters[0].text.slice(start, end)), ['“Goodbye!”']);
});

test('replacement quota waits preserve the staged cursor and selected voice until cancel', async (t) => {
  const f = await fixture(t);
  const store = replacementStore(f);
  let quota = true;
  let stage: AudioJobReplacementStart | undefined;
  const attempts: AudioJobRenderRequest[] = [];
  const options = replacementOptions(store, (request) => {
    request.beforeAttempt();
    attempts.push(request);
    if (!request.replacement && request.text === '“Goodbye!”') throw new AudioJobVoiceUnavailable('speaker');
    if (request.replacement && request.text === '“Goodbye!”') {
      if (quota) throw new TtsProviderError('quota', { retryAt: new Date(Date.now() + 60_000).toISOString() });
      throw new AudioJobVoiceUnavailable('backup');
    }
    return request.replacement ? 'backup' : normalVoice(request);
  });
  const jobs = queue(t, f, { ...options, onReplacementStart: (request) => {
    stage = request;
    return options.onReplacementStart!(request);
  }, onReplacementComplete: () => assert.fail('incomplete stage must stay unpublished') });
  const job = jobs.create(f.admin, { book_id: f.book.id, selection: firstChapter });
  jobs.startScheduler();
  const waiting = await status(jobs, job.id, 'waiting');
  assert.equal(waiting.error, 'quota');
  assert.equal(waiting.progress.segments_completed, 5);
  assert.deepEqual(waiting.replacement, { chapter_ordinal: 1, completed_segments: 1, total_segments: 2 });
  assert.ok(stage);
  const { id, anchors: [first] } = stage;
  assert.equal(store.lookup(first)?.actual_voice_id, 'speaker');
  assert.equal(store.lookupReplacement(id, first)?.actual_voice_id, 'backup');
  assert.equal(waiting.retry_count, undefined);
  assert.ok(Date.parse(waiting.retry_at!) > Date.now() + 50_000);
  quota = false;
  f.db.prepare('UPDATE audio_jobs SET retry_at = 0 WHERE id = ?').run(job.id);
  assert.equal((await status(jobs, job.id, 'failed')).error, 'voice_replacement_limit');
  assert.deepEqual(attempts.filter(({ replacement, text }) => replacement && text === '“Goodbye!”')
    .map(({ replacement, preferredVoiceId, keepVoice }) => [replacement?.id, preferredVoiceId, keepVoice]),
    [[id, 'backup', true], [id, 'backup', true]]);
  assert.equal(jobs.action(job.id, 'cancel').replacement, undefined);
  assert.equal(store.lookupReplacement(id, first), null);
  assert.equal(store.lookup(first)?.actual_voice_id, 'speaker');
  assert.equal(jobs.getChapterVoicePin(first, job.format, 'speaker'), 'speaker');
});

test('a failed replacement publication retries with the original stage and voice', async (t) => {
  const f = await fixture(t);
  const group = f.draft.assignments?.[0]?.voice_id;
  assert.ok(group);
  f.cast.saveDraft(f.book.id, { ...f.draft, narration_voice_id: group,
    assignments: [{ character_id: 'speaker', voice_id: null }] }, { publish: true });
  const token = f.cast.getSharedPlayback(f.admin, f.book.id);
  const chapter = { ...token, book_id: f.book.id, chapter_ordinal: 1 };
  const store = replacementStore(f);
  const sent: string[] = [];
  let publish = false;
  const options = replacementOptions(store, (request) => {
    assert.equal(request.role, null);
    request.beforeAttempt();
    if (!request.replacement) {
      assert.equal(request.preferredVoiceId, 'speaker');
      throw new AudioJobVoiceUnavailable('speaker');
    }
    sent.push(request.text);
    return 'backup';
  });
  const jobs = queue(t, f, { ...options, onReplacementComplete: (replacement, user) =>
    publish && options.onReplacementComplete!(replacement, user) });
  const job = jobs.create(f.admin, { book_id: f.book.id, selection: firstChapter });
  // This is the durable pin left by an older queue after storage reclaimed the role's references.
  f.db.prepare(`INSERT INTO audio_job_voice_pins VALUES (?, ?, ?, ?, 1, 'null', 'speaker')`)
    .run(f.book.id, token.content_version, token.cast_revision_id, job.format);
  assert.equal(store.chapterVoice(chapter, 'null'), null);
  jobs.startScheduler();
  assert.equal((await status(jobs, job.id, 'waiting')).error, 'storage_incomplete');
  assert.equal(jobs.get(job.id)?.progress.segments_completed, 0);
  assert.equal(jobs.getChapterVoicePin(chapter, job.format, null), 'speaker');
  assert.equal(store.chapterVoice(chapter, 'null'), null);
  assert.deepEqual(sent, ['Chapter one', 'Dr. Smith came.', 'Then left.', '“Hello!”', 'and', '“Goodbye!”', '🦉']);
  publish = true;
  f.db.prepare('UPDATE audio_jobs SET retry_at = 0 WHERE id = ?').run(job.id);
  assert.equal((await status(jobs, job.id, 'ready')).progress.segments_completed, 7);
  assert.equal(sent.length, 7);
  assert.equal(jobs.getChapterVoicePin(chapter, job.format, null), 'backup');
});

test('expired staging requires explicit retry, with a fresh ID and the same voice', async (t) => {
  for (const pauseAfter of ['“Hello!”', '“Goodbye!”']) {
    await t.test(`paused after ${pauseAfter}`, async (t) => {
      const f = await fixture(t);
      let now = Date.now();
      const store = replacementStore(f, ':memory:', () => now);
      const staged: AudioJobRenderRequest[] = [];
      const starts: AudioJobReplacementStart[] = [];
      let paused = false;
      const options = replacementOptions(store, (request) => {
        request.beforeAttempt();
        if (!request.replacement && request.text === '“Goodbye!”') throw new AudioJobVoiceUnavailable('speaker');
        if (request.replacement) staged.push(request);
        return request.replacement ? 'backup' : normalVoice(request);
      }, async (request) => {
        if (!paused && request.text === pauseAfter) {
          paused = true;
          jobs.action(job.id, 'pause');
        }
      });
      const jobs = queue(t, f, { ...options, onReplacementStart: (request) => {
        starts.push(request);
        return options.onReplacementStart!(request);
      } });
      const job = jobs.create(f.admin, { book_id: f.book.id, selection: firstChapter });
      jobs.startScheduler();
      const stagedBeforeExpiry = pauseAfter === '“Hello!”' ? 1 : 2;
      await until(() => jobs.get(job.id)?.replacement?.completed_segments === stagedBeforeExpiry);
      assert.equal(jobs.get(job.id)?.status, 'paused');
      const [first] = starts[0].anchors;
      now += 2 * 86_400_000;
      jobs.action(job.id, 'resume');
      assert.equal((await status(jobs, job.id, 'failed')).error, 'voice_replacement_expired');
      assert.equal(staged.length, stagedBeforeExpiry);
      assert.equal(store.lookup(first)?.actual_voice_id, 'speaker');
      assert.equal(jobs.action(job.id, 'retry').replacement?.completed_segments, 0);
      await status(jobs, job.id, 'ready');
      assert.equal(starts.length, 2);
      assert.notEqual(starts[1].id, starts[0].id);
      assert.deepEqual(starts[1].anchors, starts[0].anchors);
      assert.deepEqual(staged.slice(stagedBeforeExpiry).map(({ text, preferredVoiceId, keepVoice, replacement }) =>
        [text, preferredVoiceId, keepVoice, replacement?.id]), [['“Hello!”', 'backup', true, starts[1].id],
        ['“Goodbye!”', 'backup', true, starts[1].id]]);
      assert.equal(store.lookup(first)?.actual_voice_id, 'backup');
    });
  }
});

test('a restarted replacement resumes the same staging cursor after an automatic wait', async (t) => {
  const f = await fixture(t);
  const store = replacementStore(f);
  const sent: string[] = [];
  const pending = Promise.withResolvers<void>();
  const start = Promise.withResolvers<void>();
  const send = async (request: AudioJobRenderRequest) => {
    request.beforeAttempt();
    sent.push(request.text);
    if (!request.replacement && request.text === '“Goodbye!”') throw new AudioJobVoiceUnavailable('speaker');
    if (request.replacement) {
      start.resolve();
      await pending.promise;
    }
    return request.replacement ? 'backup' : normalVoice(request);
  };
  const old = queue(t, f, replacementOptions(store, send));
  const job = old.create(f.admin, { book_id: f.book.id, selection: firstChapter });
  old.startScheduler();
  await start.promise;
  old.close();
  pending.resolve();
  const beforeRestart = sent.length;
  const options = replacementOptions(store, (request) => {
    request.beforeAttempt();
    if (request.replacement) sent.push(request.text);
    return request.replacement ? 'backup' : normalVoice(request);
  });
  let block = true;
  const jobs = queue(t, f, { ...options, render: (request) => {
    if (block && request.replacement) throw new AudioJobWait('quota', new Date(Date.now() + 60_000).toISOString());
    return options.render!(request);
  } });
  jobs.startScheduler();
  const waiting = await status(jobs, job.id, 'waiting');
  assert.equal(waiting.error, 'quota');
  assert.equal(waiting.retry_count, undefined);
  assert.deepEqual(waiting.replacement, { chapter_ordinal: 1, completed_segments: 0, total_segments: 2 });
  assert.equal(sent.length, beforeRestart);
  block = false;
  f.db.prepare('UPDATE audio_jobs SET retry_at = 0 WHERE id = ?').run(job.id);
  await status(jobs, job.id, 'ready');
  assert.deepEqual(sent.slice(beforeRestart), ['“Hello!”', '“Goodbye!”']);
});

function planFixture(f: Awaited<ReturnType<typeof fixture>>) {
  const active = new Map<number, AudioJobPlan>();
  const staged = new Map<string, AudioJobPlan>();
  const resolve = f.cast.resolveSharedSegment.bind(f.cast);
  f.cast.resolveSharedSegment = (user, bookId, { plan_revision_id: _plan, manifest_id: _manifest, format: _format, ...input }) =>
    resolve(user, bookId, input);
  f.cast.getAudioPlan = (_admin, _book, _token, ordinal, manifestId) => {
    assert.equal(f.db.isTransaction, false, 'plan compilation runs outside the queue transaction');
    return (manifestId ? staged.get(manifestId) : active.get(ordinal)) ?? null;
  };
  return { active, staged };
}

test('ordinary v2 jobs fill the active manifest through the real plan and shared-audio stores', async (t) => {
  const f = await fixture(t);
  const store = replacementStore(f);
  const plans = new ReadingPlanStore(f.db, store, f.analyses);
  f.cast.attachReadingPlans(plans);
  const sends: AudioJobRenderRequest[] = [];
  const audio = new CastAudio(store, { canReplacePinnedVoice: () => false, canStore: () => true, speak: async (request) => {
    request.beforeAttempt?.();
    return { audio: wav, provider: 'mock', contentType: 'audio/wav',
      actualVoiceId: request.preferredVoiceId ?? request.voiceId, accountId: 'mock', storageAllowed: true };
  } });
  const jobs = queue(t, f, { lookupSharedAudio: (key) => store.lookup(key), onChapterComplete: (chapter, keys) => store.markComplete(chapter, keys),
    render: (request) => { sends.push(request); return audio.renderJob(request); } });
  const job = jobs.create(f.admin, { book_id: f.book.id, selection: firstChapter });
  jobs.startScheduler();
  await until(() => ['ready', 'failed'].includes(jobs.get(job.id)!.status));
  assert.equal(jobs.get(job.id)?.status, 'ready', JSON.stringify(jobs.get(job.id)));
  const manifest = plans.active(plans.base(f.book.id, 1), f.token.cast_revision_id)!;
  const canonical = canonicalChapterBoundaries(f.cast, f.admin, f.book.id, f.token, f.chapters[0]);
  assert.deepEqual(sends.map(({ anchor: { source, start, end, character_id } }) => ({ source, start, end, character_id })), canonical);
  assert.ok(sends.length > 0 && sends.every(({ anchor, jobId, workKey }) => jobId === job.id && anchor.manifest_id === manifest.id
    && anchor.plan_revision_id === manifest.plan_id && workKey === segmentId(anchor) && store.lookup(anchor)));
  assert.equal(f.db.prepare('SELECT count(*) AS count FROM tts_manifest_entries WHERE manifest_id = ? AND state = ?')
    .get(manifest.id, 'ready')?.count, canonical.length);
});

test('with clip-sized capacity the real inventory queue keeps a bounded window and follows progress and chapter jumps', async (t) => {
  const longText = Array.from({ length: 35 }, (_, i) =>
    `In scene ${i + 1}, the lantern illuminated the stairway and the travelers kept walking.`).join('\n');
  const f = await fixture(t, ':memory:', [
    { title: 'Jump here', text: longText }, { title: 'Next whole chapter', text: 'A short new chapter.' },
    { title: 'Jump again', text: longText },
  ]);
  const { db, book, cast, admin, token } = f;
  const store = new SharedAudio(db, ':memory:', { capacityBytes: 64_000_000, minimumFreeBytes: 0,
    diskSpace: () => ({ capacityBytes: 100_000_000, freeBytes: 100_000_000 }) });
  const plans = new ReadingPlanStore(db, store, f.analyses);
  cast.attachReadingPlans(plans);
  const canonical = (ordinal: number) => {
    const chapter = f.chapters.find(chapter => chapter.ordinal === ordinal)!;
    const parts = canonicalChapterBoundaries(cast, admin, book.id, token, chapter);
    const manifest = plans.active(plans.base(book.id, ordinal), token.cast_revision_id)!;
    return parts.map(part => ({ ...token, ...part, book_id: book.id, chapter_ordinal: ordinal,
      manifest_id: manifest.id, plan_revision_id: manifest.plan_id, format: DEFAULT_FORMAT }));
  };
  const first = canonical(4);
  const second = canonical(6);
  assert.ok(first.length > 25);
  const inventory = new AudioInventory(db, store);
  const key = (ordinal: number) => ({ ...token, book_id: book.id, chapter_ordinal: ordinal });
  let sequence = 0;
  const report = (ordinal: number, clip: AudioJobAnchor, state: 'playing' | 'paused' | 'stopped' = 'playing') => {
    const { source, start, end } = clip;
    inventory.activity({ ...token, book_id: book.id, session_id: 'reader', user_id: admin.id, ordinal,
      state, sequence: ++sequence, played_ms: 0, rate: 1, clip: { source, start, end } });
  };
  const dispatches: AudioJobRenderRequest[] = [];
  const completion = Promise.withResolvers<void>();
  t.after(() => completion.resolve());
  let inFlight = false;
  let holdAfterJump: AudioJobRenderRequest | undefined;
  let holdBeforeStop: AudioJobRenderRequest | undefined;
  const audio = new CastAudio(store, { canReplacePinnedVoice: () => false, canStore: () => true, speak: async (request) => {
    request.beforeAttempt?.();
    if (request.workKey === segmentId(first[9]!)) {
      inFlight = true;
      await completion.promise;
    }
    // Distinct objects keep the chapter estimate above the clip-only budget as the window fills.
    const position = [...first, ...second].findIndex(anchor => segmentId(anchor) === request.workKey);
    const audio = position < 0 ? wav : buildSineWav({ sampleRate: 24_000, durationMs: 1_000, frequencyHz: 440 + position });
    return { audio, provider: 'mock', contentType: 'audio/wav', actualVoiceId: request.preferredVoiceId ?? request.voiceId,
      accountId: 'mock', storageAllowed: true };
  } });
  const published: number[] = [];
  const jobs = queue(t, f, { inventory, lookupSharedAudio: anchor => store.lookup(anchor),
    onChapterComplete: (chapter, anchors) => {
      published.push(chapter.chapter_ordinal);
      return store.markComplete(chapter, anchors);
    },
    render: async request => {
      const { anchor, workKey, signal } = request;
      dispatches.push(request);
      if (workKey === segmentId(first[8]!)) throw new AudioJobError('voice_unavailable');
      if (workKey === segmentId(first[17]!)) throw new AudioJobWait('quota', new Date(Date.now() + 60_000).toISOString());
      if (anchor.chapter_ordinal === 6) {
        if (workKey === segmentId(second[4]!)) holdAfterJump = request;
        else if (workKey === segmentId(second[9]!)) holdBeforeStop = request;
        if (holdAfterJump === request || holdBeforeStop === request) {
          request.beforeAttempt();
          await delay(5_000, undefined, { signal });
        }
      }
      return audio.renderJob(request);
    } });
  jobs.ensureAutomatic(admin, book.id);
  assert.equal(store.chapterUsage(key(4)).status, 'empty');
  report(4, first[6]!);
  const words = Number(db.prepare('SELECT word_count FROM chapters WHERE book_id=? AND ordinal=5').get(book.id)?.word_count);
  store.inventoryBudget = () => words * 300 * 48;
  assert.equal(inventory.next()?.ordinal, 5, 'the next whole chapter keeps its storage allocation');
  store.inventoryBudget = () => 900_000;
  assert.equal(inventory.next()?.clip?.position, 8);
  jobs.startScheduler();
  await until(() => inFlight);
  report(4, first[8]!);
  completion.resolve();
  await until(() => store.chapterUsage(key(5)).status === 'complete');
  assert.ok(store.lookup(first[9]!));
  assert.equal(store.chapterUsage(key(4)).status, 'partial');
  assert.equal(inventory.list()[0]?.continuous_end, 5);
  assert.equal(inventory.list()[0]?.priority, 0, 'completing both targets clears the shortage round');
  assert.deepEqual(published, [5]);
  const firstWindow = dispatches.filter(request => request.anchor.chapter_ordinal === 4)
    .map(request => first.findIndex(anchor => segmentId(anchor) === request.workKey));
  assert.equal(firstWindow[0], 8);
  assert.equal(firstWindow[1], 9);
  assert.ok(firstWindow.every(position => position >= 8 && position < 15), JSON.stringify(firstWindow));
  assert.equal(new Set(firstWindow).size, firstWindow.length);
  assert.ok(jobs.list().filter(job => job.chapter_start === 4).every(job => job.progress.chapters_completed === 0));

  report(4, first[15]!);
  await until(() => jobs.list().some(job => job.chapter_start === 4 && job.status === 'waiting' && job.error === 'quota'));
  const waiting = jobs.list().find(job => job.chapter_start === 4 && job.status === 'waiting')!;
  assert.ok(inventory.list()[0]!.priority > 0, 'the near gap keeps priority when the next chapter is stocked');
  report(6, second[2]!);
  await until(() => holdAfterJump !== undefined);
  assert.equal(jobs.get(waiting.id)?.status, 'superseded');
  const lastChapter = inventory.list()[0]!;
  assert.equal(lastChapter.focus_ordinal, 6);
  assert.ok(lastChapter.priority > 0, 'the near gap is still urgent in the last chapter');
  report(6, second[2]!, 'paused');
  await until(() => holdAfterJump!.signal.aborted);
  assert.equal(jobs.get(holdAfterJump!.jobId)?.status, 'superseded');
  report(6, second[7]!);
  await until(() => holdBeforeStop !== undefined);
  report(6, second[7]!, 'stopped');
  await until(() => holdBeforeStop!.signal.aborted);
  assert.equal(jobs.get(holdBeforeStop!.jobId)?.status, 'superseded');
  assert.equal(store.lookup(second[9]!), null);
  assert.equal(inventory.next(), null);
});

test('a newly playing empty chapter takes the lease from whole-chapter work that remains wanted', async (t) => {
  const text = 'The travelers crossed the courtyard, climbed the stairs, and left through the gate.\n';
  const f = await fixture(t, ':memory:', [{ title: 'Destination', text: text.repeat(12) }]);
  const { db, book, cast, token, admin } = f;
  const reader = findUserByUsername(db, 'teen')!;
  const store = replacementStore(f);
  cast.attachReadingPlans(new ReadingPlanStore(db, store, f.analyses));
  const parts = canonicalChapterBoundaries(cast, admin, book.id, token, f.chapters[3]!);
  assert.ok(parts.length > 4);
  const inventory = new AudioInventory(db, store);
  let whole: AudioJobRenderRequest | undefined;
  let near: AudioJobRenderRequest | undefined;
  const jobs = queue(t, f, { inventory, render: async request => {
    if (request.anchor.chapter_ordinal === 3) whole = request;
    if (request.anchor.chapter_ordinal === 4) near = request;
    await delay(5_000, undefined, { signal: request.signal });
    throw new AudioJobWait('capacity');
  } });
  jobs.ensureAutomatic(admin, book.id);
  const activity = { ...token, book_id: book.id, session_id: 'reader', state: 'playing' as const, rate: 1,
    sequence: 1, played_ms: 0 };
  inventory.activity({ ...activity, ordinal: 2, user_id: reader.id });
  jobs.startScheduler();
  await until(() => whole !== undefined);
  inventory.activity({ ...activity, ordinal: 4, user_id: admin.id, clip: parts[2]! });
  assert.ok(inventory.wanted(book.id, 3));
  await until(() => near !== undefined);
  assert.ok(whole!.signal.aborted);
  assert.equal(jobs.get(whole!.jobId)?.status, 'queued');
  assert.deepEqual({ source: near!.anchor.source, start: near!.anchor.start, end: near!.anchor.end },
    { source: parts[4]!.source, start: parts[4]!.start, end: parts[4]!.end });
});

test('v2 diff freezes sparse chapter targets and skips unselected positions across retry', async (t) => {
  const f = await fixture(t);
  const { db, cast, admin, book } = f;
  const { active, staged } = planFixture(f);
  const reading = { start: 0, marks: [{ start: 0, end: 1, original: 'D', pinyin: ['de1'], replacement: null }] };
  const resolve = cast.resolveSharedSegment.bind(cast);
  cast.resolveSharedSegment = (user, bookId, input) => {
    const result = resolve(user, bookId, input);
    return { ...result, parts: result.parts.map((part) => ({ ...part, reading })) };
  };
  const targets = [1, 3].map((ordinal) => ({ ordinal, manifest_id: `stage-${ordinal}` }));
  for (const { ordinal, manifest_id } of targets) {
    const chapter = f.chapters[ordinal - 1];
    const parts: AudioJobPlan['parts'] = [{ source: 'heading', start: 0, end: chapter.title.length, character_id: null, skip: true },
      { source: 'text', start: 0, end: ordinal === 1 ? chapter.text.indexOf('\n') : chapter.text.length,
        character_id: null, voice_independent: true }];
    const plan = { manifest_id, plan_revision_id: `plan-${ordinal}`, format: DEFAULT_FORMAT, parts };
    staged.set(manifest_id, plan);
  }
  const saved = new Set<string>();
  const sends: string[] = [];
  const published: number[] = [];
  let reject = true;
  const jobs = queue(t, f, {
    lookupSharedAudio: (anchor) => saved.has(segmentId(anchor)) ? {} : null,
    render: async (request) => {
      assert.equal(request.anchor.plan_revision_id, `plan-${request.anchor.chapter_ordinal}`);
      assert.equal(request.anchor.format, DEFAULT_FORMAT);
      assert.deepEqual(request.reading, reading);
      assert.equal(request.voiceIndependent, true);
      request.beforeAttempt();
      sends.push(request.text);
      if (reject && request.anchor.chapter_ordinal === 3) throw new TtsProviderError('auth');
      request.beforeCommit('narrator');
      saved.add(request.workKey);
      return { actualVoiceId: 'narrator' };
    },
    onChapterComplete: () => assert.fail('a diff must publish its own staging manifest'),
    onPlanChapterComplete: (jobId, diffId, chapter) => {
      assert.equal(db.isTransaction, true);
      assert.equal(diffId, 'diff');
      assert.equal(jobId, job.id);
      published.push(chapter.chapter_ordinal);
      active.set(chapter.chapter_ordinal, staged.get(chapter.manifest_id!)!);
    },
  });
  const job = withImmediateTransaction(db, () => jobs.queuePlanDiff(admin, book.id, 'diff', targets));
  assert.equal(job.progress.chapters_total, 2);
  assert.equal(jobs.queuePlanDiff(admin, book.id, 'diff', targets).id, job.id);
  const overlapping = jobs.queuePlanDiff(admin, book.id, 'overlapping', [targets[0]]);
  assert.equal(overlapping.status, 'queued');
  jobs.startScheduler();
  assert.equal((await status(jobs, job.id, 'failed')).error, 'auth');
  assert.deepEqual(published, [1]);
  reject = false;
  jobs.action(job.id, 'retry');
  const completed = await status(jobs, job.id, 'ready');
  assert.equal(completed.progress.segments_completed, 2);
  assert.deepEqual(sends, ['Dr. Smith came. Then left.', 'Last chapter.', 'Last chapter.']);
  assert.deepEqual(published, [1, 3]);
  assert.equal(db.prepare('SELECT count(*) AS count FROM tts_manifest_pins').get()?.count, 0);
});

test('v2 substitutes the actual narration role including inherited dialogue, then rebinds the chapter', async (t) => {
  const f = await fixture(t);
  f.cast.saveDraft(f.book.id, { ...f.draft, assignments: [] }, { publish: true });
  const token = f.cast.getSharedPlayback(f.admin, f.book.id);
  const parts = canonicalChapterBoundaries(f.cast, f.admin, f.book.id, token, f.chapters[0]);
  const plan = { manifest_id: 'active', plan_revision_id: 'plan', format: DEFAULT_FORMAT, parts };
  const { active } = planFixture(f);
  active.set(1, plan);
  const inherited = parts.find(({ character_id }) => character_id === 'speaker')!;
  const sent: AudioJobRenderRequest[] = [];
  const stored = new Set<string>();
  const jobs = queue(t, f, {
    lookupSharedAudio: (a) => a.manifest_id === 'active' && a.source === inherited.source && a.start === inherited.start
      ? { inherited: true } : stored.has(segmentId(a)) ? {} : null,
    getPublishedChapterVoice: ({ manifest_id }) => manifest_id === 'active' ? 'narrator' : undefined,
    onPlanReplacementStart: ({ chapter, anchors, role }) => {
      assert.equal(f.db.isTransaction, true);
      assert.equal(chapter.manifest_id, 'active');
      assert.equal(role, null);
      assert.deepEqual(anchors.map(({ character_id }) => character_id), parts.map(({ character_id }) => character_id));
      return { ...plan, manifest_id: 'substitute' };
    },
    onPlanReplacementComplete: ({ actualVoiceId, target }) => {
      assert.equal(actualVoiceId, 'backup');
      active.set(1, { ...plan, ...target });
      return true;
    },
    onPlanReplacementDiscard: () => assert.fail('stage should publish'),
    render: async (request) => {
      sent.push(request);
      if (request.anchor.manifest_id === 'active') throw new AudioJobVoiceUnavailable('narrator');
      assert.equal(request.excludedVoiceId, 'narrator');
      assert.equal(request.role, null);
      request.beforeAttempt();
      request.beforeCommit('backup');
      stored.add(request.workKey);
      return { actualVoiceId: 'backup' };
    },
  });
  const job = jobs.create(f.admin, { book_id: f.book.id, selection: firstChapter });
  jobs.startScheduler();
  await status(jobs, job.id, 'ready');
  assert.equal(sent.length, parts.length + 1);
  assert.ok(sent.some(({ anchor }) => anchor.manifest_id === 'substitute' && anchor.start === inherited.start));
  assert.equal(f.db.prepare('SELECT manifest_id FROM audio_job_chapters WHERE job_id = ?').get(job.id)?.manifest_id, 'substitute');
  assert.equal(f.db.prepare("SELECT voice_id FROM tts_manifest_pins WHERE manifest_id = 'substitute'").get()?.voice_id, 'backup');
  assert.equal(f.db.prepare('SELECT count(*) AS count FROM tts_role_switches').get()?.count, 1);

  // Restoring the original manifest cannot restore its replacement allowance.
  active.set(1, plan);
  const later = jobs.create(f.admin, { book_id: f.book.id, selection: firstChapter });
  assert.equal((await status(jobs, later.id, 'failed')).error, 'voice_replacement_limit');
  assert.equal(sent.filter(({ anchor }) => anchor.manifest_id === 'substitute').length, parts.length);
});

test('queue migration backfills only published automatic role switches and is idempotent across reopen', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'pbs-audio-job-migration-'));
  const dbPath = join(directory, 'library.db');
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const f = await fixture(t, dbPath);
  const old = queue(t, f);
  const job = old.create(f.admin, { book_id: f.book.id, selection: firstChapter });
  old.close();
  f.db.exec(`DROP INDEX audio_jobs_diff;
    ALTER TABLE audio_jobs DROP COLUMN diff_id;
    ALTER TABLE audio_jobs DROP COLUMN workflow_version;
    ALTER TABLE audio_jobs DROP COLUMN attempt_work_key;
    ALTER TABLE audio_jobs DROP COLUMN publication_retry_count;
    ALTER TABLE audio_job_chapters DROP COLUMN key_version;
    ALTER TABLE audio_job_chapters DROP COLUMN plan_revision_id;
    ALTER TABLE audio_job_chapters DROP COLUMN manifest_id;
    ALTER TABLE audio_job_chapters DROP COLUMN format;
    ALTER TABLE audio_job_chapters DROP COLUMN target_manifest_id;
    ALTER TABLE audio_job_chapters DROP COLUMN plan_generation;
    ALTER TABLE audio_job_segments DROP COLUMN voice_independent;
    DROP TABLE tts_role_switches; DROP TABLE tts_manifest_replacements; DROP TABLE tts_manifest_pins;`);
  const insert = f.db.prepare(`INSERT INTO audio_job_replacements (id, job_id, ordinal, book_id, content_version, cast_revision_id,
    format, role_key, previous_voice_id, positions_json, published) VALUES (?, ?, 1, ?, ?, ?, ?, ?, 'old', '[]', ?)`);
  for (const [id, role, published] of [['switched', 'null', 1], ['manual', 'regeneration', 1], ['staged', '"speaker"', 0]] as const) {
    insert.run(id, job.id, f.book.id, f.token.content_version, f.token.cast_revision_id, DEFAULT_FORMAT, role, published);
  }
  for (let reopen = 0; reopen < 2; reopen++) {
    const peer = open(dbPath);
    const jobs = new AudioJobs(peer.db, peer.cast, { storageEnabled: () => true, autoStart: false,
      render: () => assert.fail('migration must never dispatch') });
    try {
      assert.equal(jobs.get(job.id)?.status, 'queued');
      assert.equal(peer.db.prepare('SELECT workflow_version FROM audio_jobs WHERE id = ?').get(job.id)?.workflow_version, 1);
      assert.equal(peer.db.prepare('SELECT count(*) AS count FROM tts_role_switches').get()?.count, 1);
      assert.equal(peer.db.prepare('SELECT replacement_id FROM tts_role_switches').get()?.replacement_id, 'switched');
      assert.deepEqual(peer.db.prepare('PRAGMA foreign_key_check').all(), []);
      assert.equal(peer.db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
    } finally {
      jobs.close();
      peer.close();
    }
  }
});

test('v2 jobs reconcile provider dispatches across retry, resource waits and restart', async (t) => {
  for (const mode of ['timeout', 'unavailable', 'auto-capacity', 'manual-capacity', 'switch-off', 'limit', 'cancel', 'write'] as const) {
    await t.test(mode, async (t) => {
      const directory = mkdtempSync(join(tmpdir(), 'pbs-audio-retry-'));
      t.after(() => rmSync(directory, { recursive: true, force: true }));
      const dbPath = join(directory, 'library.db');
      const f = await fixture(t, dbPath);
      const { admin, book } = f;
      const sent: string[] = [];
      const bodyRequests: AudioJobRenderRequest[] = [];
      const providerError = mode === 'unavailable' ? 'unavailable' : 'timeout';
      let fail = true;
      const makeWorker = (peer: ReturnType<typeof open>, retryUncertain: boolean) => {
        const { db, cast, analyses, settings } = peer;
        const store = replacementStore(peer, dbPath);
        cast.attachReadingPlans(new ReadingPlanStore(db, store, analyses));
        const put = store.put.bind(store);
        store.put = (key, input, lease) => fail && mode === 'write' && key.source === 'text' ? null : put(key, input, lease);
        const router = new ManagedTtsRouter(db, settings, { retryUncertain, synthesize: async (_account, { text }) => {
          sent.push(text);
          if (fail && mode !== 'write' && text === 'Another chapter.') {
            throw new TtsProviderError(providerError, { uncertain: true, delivery: 'unknown', scope: 'network' });
          }
          return { audio: wav, provider: 'mock', contentType: 'audio/wav' };
        } });
        const audio = new CastAudio(store, router);
        const jobs = queue(t, peer, {
          retryUncertain, lookupSharedAudio: (key) => store.lookup(key),
          onChapterComplete: (chapter, keys) => store.markComplete(chapter, keys),
          render: (request) => {
            if (request.anchor.source === 'text') bodyRequests.push(request);
            return audio.renderJob(request);
          },
        });
        return { jobs, db, store };
      };
      const retryUncertain = mode !== 'manual-capacity';
      let { jobs, db, store } = makeWorker(f, retryUncertain);
      const { id } = jobs.create(admin, { book_id: book.id, selection: { kind: 'range', start: 2, end: 2 } });
      const expireBackoff = () => {
        db.prepare('UPDATE managed_tts_holds SET retry_at = 0').run();
        db.prepare('UPDATE audio_jobs SET retry_at = 0 WHERE id = ?').run(id);
      };
      const wakeDueRetry = () => {
        jobs.action(id, 'pause');
        expireBackoff();
        jobs.action(id, 'resume');
      };
      const reopen = (allowUncertain = retryUncertain) => {
        jobs.close();
        const peer = open(dbPath, false);
        t.after(peer.close);
        ({ jobs, db, store } = makeWorker(peer, allowUncertain));
      };
      const firstSend = Date.now();
      jobs.startScheduler();
      const first = await status(jobs, id, retryUncertain ? 'waiting' : 'failed');
      assert.equal(first.error, mode === 'write' ? 'storage_full' : providerError);
      assert.equal(first.progress.segments_completed, 1);
      assert.equal(first.retry_count, retryUncertain && mode !== 'write' ? 1 : undefined);
      assert.equal(first.dispatch_count, 1);
      assert.equal(first.max_dispatches_per_segment, 11);
      if (first.status === 'waiting') assert.ok(Date.parse(first.retry_at!) >= firstSend + 15_000);
      else {
        assert.equal(first.retry_at, null);
        assert.deepEqual(first.actions, ['retry', 'cancel']);
      }
      assert.deepEqual(sent, ['Chapter two', 'Another chapter.']);
      const { workKey, anchor } = bodyRequests[0];
      const original = getTtsPlanWork(db, workKey)!;
      const attempts = () => db.prepare(`SELECT id, status, error, committed_hash FROM managed_tts_attempts
        WHERE job_id = ? AND work_key = ? AND dispatched_at IS NOT NULL ORDER BY rowid`).all(id, workKey);
      assert.equal(original.state, 'ready');
      assert.equal(attempts()[0]?.id, original.attempt_id);
      assert.equal(attempts()[0]?.status, mode === 'write' ? 'succeeded' : 'uncertain');

      if (mode === 'limit') {
        for (let count = 2; count <= 10; count++) {
          const started = Date.now();
          wakeDueRetry();
          await until(() => jobs.get(id)?.retry_count === count);
          const waiting = jobs.get(id)!;
          assert.equal(waiting.status, 'waiting');
          assert.ok(Date.parse(waiting.retry_at!) >= started + Math.min(300_000, 15_000 * 2 ** (count - 1)));
          assert.equal(attempts().length, count);
        }
        wakeDueRetry();
        const failed = await status(jobs, id, 'failed');
        assert.equal(failed.error, providerError);
        assert.equal(failed.retry_count, 10);
        assert.equal(failed.retry_at, null);
        assert.equal(failed.dispatch_count, 11);
        assert.equal(sent.length, 12);
        assert.equal(attempts().filter(({ status }) => status === 'uncertain').length, 11);
        return;
      }

      if (mode === 'auto-capacity' || mode === 'manual-capacity' || mode === 'switch-off') {
        const lease = store.reserve(anchor, 1_000)!;
        assert.ok(lease);
        try {
          const waitingSince = Date.now();
          if (mode === 'manual-capacity') {
            expireBackoff();
            jobs.action(id, 'retry');
          } else wakeDueRetry();
          await until(() => jobs.get(id)?.error === 'capacity');
          assert.ok(Date.parse(jobs.get(id)!.retry_at!) >= waitingSince + 30_000);
          assert.equal(attempts().length, 1);
        } finally {
          lease.release();
        }
        reopen(mode !== 'switch-off' && retryUncertain);
        if (mode === 'switch-off') {
          const failed = await status(jobs, id, 'failed');
          assert.equal(failed.error, 'timeout');
          assert.equal(failed.retry_at, null);
          assert.equal(attempts().length, 1);
          return;
        }
        assert.equal(jobs.get(id)?.error, 'capacity');
        assert.equal(jobs.get(id)?.retry_count, mode === 'auto-capacity' ? 1 : undefined);
      } else if (mode === 'unavailable' || mode === 'write') {
        assert.equal(jobs.action(id, 'pause').retry_at, first.retry_at);
        if (mode === 'unavailable') {
          // Simulate a backoff persisted by a worker from before the retry authorization migration.
          db.prepare('UPDATE audio_jobs SET uncertain_retry_attempt_id = NULL WHERE id = ?').run(id);
        }
        reopen();
        assert.equal(jobs.get(id)?.status, 'paused');
        assert.equal(jobs.get(id)?.retry_count, first.retry_count);
        assert.equal(jobs.get(id)?.dispatch_count, 1);
        assert.equal(jobs.get(id)?.retry_at, first.retry_at);
        expireBackoff();
        jobs.startScheduler();
        await delay(50);
        assert.equal(jobs.get(id)?.status, 'paused');
        assert.equal(attempts().length, 1);
        assert.equal(jobs.action(id, 'resume').status, 'waiting');
      } else if (mode === 'cancel') {
        expireBackoff();
        assert.equal(jobs.action(id, 'cancel').status, 'canceled');
        reopen();
        jobs.startScheduler();
        await delay(50);
        assert.equal(jobs.get(id)?.status, 'canceled');
        assert.equal(attempts().length, 1);
        assert.deepEqual(sent, ['Chapter two', 'Another chapter.']);
        return;
      }

      fail = false;
      expireBackoff();
      jobs.startScheduler();
      const ready = await status(jobs, id, 'ready');
      assert.equal(ready.progress.segments_completed, 2);
      assert.equal(ready.retry_count, undefined);
      assert.deepEqual(sent, ['Chapter two', 'Another chapter.', 'Another chapter.']);
      assert.ok(bodyRequests.every((request) => request.workKey === workKey));
      const [firstAttempt, resend] = attempts();
      assert.equal(attempts().length, 2);
      assert.equal(firstAttempt.id, original.attempt_id);
      assert.notEqual(resend.id, firstAttempt.id);
      assert.equal(resend.status, 'succeeded');
      assert.ok(resend.committed_hash);
      assert.equal(getTtsPlanWork(db, workKey)?.state, 'completed');
      assert.equal(getTtsPlanWork(db, workKey)?.attempt_id, resend.id);
    });
  }
});

test('pausing an in-flight send cannot authorize another charge on resume or restart', async (t) => {
  for (const automatic of [false, true]) await t.test(automatic ? 'inventory' : 'manual', async (t) => {
    const f = await fixture(t);
    const { admin, book, db } = f;
    const inventory = new AudioInventory(db, new SharedAudio(db, ':memory:', { minimumFreeBytes: 0,
      diskSpace: () => ({ capacityBytes: 100_000_000, freeBytes: 100_000_000 }) }));
    const started = Promise.withResolvers<string>();
    const finish = Promise.withResolvers<void>();
    let sends = 0;
    const options: Partial<AudioJobOptions> = { inventory, retryUncertain: true, render: async request => {
      request.beforeAttempt();
      sends++;
      started.resolve(request.jobId);
      await finish.promise;
      throw new TtsProviderError('timeout', { uncertain: true });
    } };
    const jobs = queue(t, f, options);
    if (automatic) {
      jobs.ensureAutomatic(admin, book.id);
      assert.equal(inventory.list()[0]?.next_ordinal, 1);
    } else jobs.create(admin, { book_id: book.id, selection: { kind: 'range', start: 1, end: 1 } });
    jobs.startScheduler();
    const id = await started.promise;
    assert.equal(jobs.action(id, 'pause').status, 'paused');
    finish.resolve();
    const failed = await status(jobs, id, 'failed');
    assert.equal(failed.retry_at, null);
    assert.deepEqual(failed.actions, ['retry', 'cancel']);
    assert.throws(() => jobs.action(id, 'resume'), { code: 'invalid_audio_job_action' });
    jobs.close();
    const restarted = queue(t, f, options);
    if (automatic) {
      restarted.setInventoryPaused(book.id, false);
      restarted.ensureAutomatic(admin, book.id);
      assert.equal(inventory.list()[0]?.reason, 'failed');
      assert.equal(inventory.next(), null);
    }
    restarted.startScheduler();
    await delay(50);
    assert.equal(restarted.get(id)?.status, 'failed');
    assert.equal(sends, 1);
  });
});

test('explicitly retrying a failed automatic inventory job clears the failure and resumes synthesis', async (t) => {
  const f = await fixture(t);
  const { admin, book, db } = f;
  const inventory = new AudioInventory(db, new SharedAudio(db, ':memory:', {
    minimumFreeBytes: 0,
    diskSpace: () => ({ capacityBytes: 100_000_000, freeBytes: 100_000_000 }),
  }));
  let shouldFail = true;
  const started = Promise.withResolvers<string>();
  const jobs = queue(t, f, {
    inventory,
    render: async (request) => {
      request.beforeAttempt();
      started.resolve(request.jobId);
      if (shouldFail) throw new TtsProviderError('timeout', { uncertain: true });
      request.beforeCommit('narrator');
      return { actualVoiceId: 'narrator' };
    },
  });
  jobs.ensureAutomatic(admin, book.id);
  jobs.startScheduler();
  const id = await started.promise;
  const failed = await status(jobs, id, 'failed');
  assert.deepEqual(failed.actions, ['retry', 'cancel']);
  assert.equal(inventory.list()[0]?.reason, 'failed');

  shouldFail = false;
  const retried = jobs.action(id, 'retry');
  assert.equal(retried.status, 'queued');
  const ready = await status(jobs, id, 'ready');
  assert.equal(ready.status, 'ready');
});

test('restart honors the configured policy when the latest dispatch becomes uncertain', async (t) => {
  for (const mode of ['interrupted', 'scheduled', 'paused', 'expired', 'expired-enabled'] as const) await t.test(mode, async (t) => {
    const f = await fixture(t);
    const { db, admin, book } = f;
    new TtsQuota(db);
    const sent: string[] = [];
    const render = async (request: AudioJobRenderRequest) => {
      request.beforeAttempt();
      sent.push(request.text);
      request.beforeCommit('narrator');
      return { actualVoiceId: 'narrator' };
    };
    const old = queue(t, f, { render });
    const { id } = old.create(admin, { book_id: book.id, selection: { kind: 'range', start: 2, end: 2 } });
    const workKey = `uncertain-${mode}`;
    const now = Date.now();
    db.prepare(`INSERT INTO managed_tts_attempts
      (id, account_id, voice_id, book_id, provider, user_id, requested_chars, started_at, lease_until,
       dispatched_at, work_key, source, job_id, status, error, finished_at)
      VALUES (?, 'mock', 'narrator', ?, 'mock', ?, 16, ?, ?, ?, ?, 'background', ?, 'uncertain', 'timeout', ?)`)
      .run(`attempt-${mode}`, book.id, admin.id, now - 60_000, now - 30_000, now - 60_000, workKey, id, now - 30_000);
    if (mode === 'interrupted') {
      // The worker died after the provider send was recorded uncertain, before failing the job.
      db.prepare(`UPDATE audio_jobs SET status = 'running', owner = 'dead-worker', lease_until = 1,
        attempt_started = 1, attempt_work_key = ?, dispatch_work_key = ? WHERE id = ?`).run(workKey, workKey, id);
    } else {
      // An older version had already scheduled (or paused) an automatic retry of the uncertain send.
      db.prepare(`UPDATE audio_jobs SET status = ?, error = 'timeout', retry_at = ?, retry_count = 1,
        attempt_started = 0, attempt_work_key = NULL, dispatch_work_key = ? WHERE id = ?`)
        .run(mode === 'paused' ? 'paused' : 'waiting', mode === 'paused' ? now + 60_000 : 0, workKey, id);
    }
    const expires = mode === 'expired' || mode === 'expired-enabled';
    if (expires) {
      db.prepare(`UPDATE audio_jobs SET error = 'capacity', retry_count = 0 WHERE id = ?`).run(id);
      db.prepare(`UPDATE managed_tts_attempts SET status = 'pending', error = NULL, finished_at = NULL,
        lease_until = ? WHERE job_id = ?`).run(now + 60_000, id);
    }
    old.close();

    const jobs = queue(t, f, { render, retryUncertain: mode === 'expired-enabled' });
    if (expires) {
      assert.equal(jobs.get(id)?.status, 'waiting');
      db.prepare('UPDATE managed_tts_attempts SET lease_until = 1 WHERE job_id = ?').run(id);
    }
    jobs.startScheduler();
    if (mode === 'expired-enabled') {
      await until(() => jobs.get(id)?.retry_count === 1);
      const waiting = jobs.get(id)!;
      assert.equal(waiting.status, 'waiting');
      assert.equal(waiting.error, 'timeout');
      assert.ok(Date.parse(waiting.retry_at!) > Date.now());
      assert.deepEqual(sent, []);
      db.prepare('UPDATE audio_jobs SET retry_at = 0 WHERE id = ?').run(id);
      await status(jobs, id, 'ready');
      assert.deepEqual(sent, ['Chapter two', 'Another chapter.']);
      return;
    }
    const failed = await status(jobs, id, 'failed');
    assert.equal(failed.error, 'timeout');
    assert.equal(failed.retry_at, null, 'a recorded uncertain attempt must not be scheduled for automatic resend');
    assert.deepEqual(failed.actions, ['retry', 'cancel']);
    await delay(50);
    assert.deepEqual(sent, [], 'restart recovery must not resend a possibly-charged segment');
    // Only the explicit manual retry may spend again.
    jobs.action(id, 'retry');
    assert.equal((await status(jobs, id, 'ready')).progress.segments_completed, 2);
    assert.deepEqual(sent, ['Chapter two', 'Another chapter.']);
  });
});

test('retry recovery uses the latest dispatch for the same job and segment', async (t) => {
  const f = await fixture(t);
  const { db, admin, book } = f;
  new TtsQuota(db);
  const old = queue(t, f);
  const { id } = old.create(admin, { book_id: book.id, selection: { kind: 'range', start: 2, end: 2 } });
  db.prepare(`UPDATE audio_jobs SET status = 'waiting', retry_at = 0, dispatch_work_key = 'target' WHERE id = ?`).run(id);
  const add = db.prepare(`INSERT INTO managed_tts_attempts
    (id, account_id, voice_id, book_id, user_id, requested_chars, started_at, lease_until, dispatched_at,
      work_key, source, job_id, status, error) VALUES (?, 'mock', 'narrator', ?, ?, 16, 1, 2, 1, ?, 'background', ?, ?, ?)`);
  add.run('original', book.id, admin.id, 'target', id, 'uncertain', 'timeout');
  add.run('manual', book.id, admin.id, 'target', id, 'rejected', 'unavailable');
  add.run('other-segment', book.id, admin.id, 'other', id, 'uncertain', 'timeout');
  add.run('other-job', book.id, admin.id, 'target', 'other', 'uncertain', 'timeout');
  old.close();
  const jobs = queue(t, f);
  assert.equal(jobs.get(id)?.status, 'waiting');
  jobs.startScheduler();
  await status(jobs, id, 'ready');
});

test('startup recovers both legacy failed reasons and keeps progress, pause and cancellation', async (t) => {
  const f = await fixture(t);
  const { db, admin, book } = f;
  const old = queue(t, f);
  const create = () => old.create(admin, { book_id: book.id, selection: { kind: 'range', start: 2, end: 2 } }).id;
  const failed = ['reconciliation_required', 'redispatch_required'].map((reason) => ({ id: create(), reason }));
  const paused = old.action(create(), 'pause').id;
  const canceled = old.action(create(), 'cancel').id;
  const [heading, body] = canonicalChapterBoundaries(f.cast, admin, book.id, f.token, f.chapters[1]);
  for (const { id, reason } of failed) {
    db.prepare('UPDATE audio_job_chapters SET planned = 1 WHERE job_id = ?').run(id);
    db.prepare(`INSERT INTO audio_job_segments (job_id, ordinal, position, source, start, end, completed)
      VALUES (?, 2, 0, 'heading', ?, ?, 1), (?, 2, 1, 'text', ?, ?, 0)`).run(id, heading.start, heading.end, id, body.start, body.end);
    db.prepare(`UPDATE audio_jobs SET status = 'failed', error = ?, retry_count = 1, finished_at = 'old' WHERE id = ?`).run(reason, id);
  }
  old.close();
  const sent: string[] = [];
  const jobs = queue(t, f, { render: persistentRenderer(new Map(), (request) => { sent.push(request.text); return 'narrator'; }) });
  for (const { id } of failed) {
    const recovered = jobs.get(id)!;
    assert.equal(recovered.status, 'queued');
    assert.equal(recovered.error, null);
    assert.equal(recovered.finished_at, null);
    assert.equal(recovered.progress.segments_completed, 1);
    assert.equal(recovered.retry_count, 1);
  }
  jobs.startScheduler();
  for (const { id } of failed) {
    const waiting = await status(jobs, id, 'waiting');
    assert.equal(waiting.error, 'attempt_interrupted');
    assert.equal(waiting.retry_count, 2);
  }
  assert.deepEqual(sent, []);
  db.prepare("UPDATE audio_jobs SET retry_at = 0 WHERE status = 'waiting'").run();
  for (const { id } of failed) assert.equal((await status(jobs, id, 'ready')).progress.segments_completed, 2);
  assert.deepEqual(sent, ['Another chapter.']);
  assert.equal(jobs.get(paused)?.status, 'paused');
  assert.equal(jobs.get(canceled)?.status, 'canceled');
});

test('a job waits while another attempt owns its target and can be canceled during backoff', async (t) => {
  const f = await fixture(t);
  const { db, admin, book, token } = f;
  const sent: string[] = [];
  const jobs = queue(t, f, { render: async (request) => {
    request.beforeAttempt();
    sent.push(request.text);
    return { actualVoiceId: 'narrator' };
  } });
  const { id } = jobs.create(admin, { book_id: book.id, selection: { kind: 'range', start: 2, end: 2 } });
  const [heading] = canonicalChapterBoundaries(f.cast, admin, book.id, token, f.chapters[1]);
  const key = segmentId({ ...token, book_id: book.id, chapter_ordinal: 2, ...heading });
  db.prepare('INSERT INTO tts_plan_work (work_key, book_id, state, updated_at) VALUES (?, ?, ?, ?)')
    .run(key, book.id, 'reserved', Date.now());
  jobs.startScheduler();
  for (const [count, state] of ['reserved', 'dispatched', 'awaiting_commit'].entries()) {
    await until(() => db.prepare('SELECT wait_count FROM audio_jobs WHERE id = ?').get(id)?.wait_count === count + 1);
    assert.equal(jobs.get(id)?.error, 'capacity');
    assert.equal(getTtsPlanWork(db, key)?.state, state);
    assert.deepEqual(sent, []);
    if (state === 'awaiting_commit') break;
    db.prepare('UPDATE tts_plan_work SET state = ? WHERE work_key = ?').run(state === 'reserved' ? 'dispatched' : 'awaiting_commit', key);
    db.prepare('UPDATE audio_jobs SET retry_at = 0 WHERE id = ?').run(id);
  }
  assert.equal(jobs.action(id, 'cancel').status, 'canceled');
  db.prepare("UPDATE tts_plan_work SET state = 'ready' WHERE work_key = ?").run(key);
  const next = jobs.create(admin, { book_id: book.id, selection: { kind: 'range', start: 2, end: 2 } });
  await status(jobs, next.id, 'ready');
  assert.deepEqual(sent, ['Chapter two', 'Another chapter.']);
  assert.equal(jobs.get(id)?.status, 'canceled');
});