import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { chapterId, segmentId } from '../src/tts/audio-identity.ts';
import { CastAudio } from '../src/tts/cast-audio.ts';
import { DEFAULT_FORMAT } from '../src/tts/formats.ts';
import { AudioJobError, AudioJobWait, type AudioJobRenderRequest } from '../src/tts/audio-jobs.ts';
import { ManagedTtsRoutingError, type ManagedSpeakRequest, type ManagedSynthesisResult } from '../src/tts/managed-router.ts';
import { getTtsPlanWork } from '../src/tts/plan-work.ts';
import { SharedAudio, type SharedAudioKey } from '../src/tts/shared-audio.ts';
import { buildSineWav } from '../src/tts/wav.ts';

const revision = { content_version: 1, cast_revision_id: 'cast', analysis_revision_id: 'analysis' };
const baseKey: SharedAudioKey = {
  book_id: 'book', ...revision, chapter_ordinal: 1, source: 'text', start: 0, end: 3,
};

function wav(frequencyHz = 440): Buffer {
  return buildSineWav({ sampleRate: 24_000, durationMs: 40, frequencyHz });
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

function addManifest(db: DatabaseSync, manifestId: string,
  ranges: readonly { source: 'text' | 'heading'; start: number; end: number; character_id?: string | null }[],
  state = 'active'): SharedAudioKey {
  const key: SharedAudioKey = { ...baseKey, plan_revision_id: `plan-${manifestId}`, manifest_id: manifestId, format: DEFAULT_FORMAT };
  db.prepare(`INSERT INTO tts_audio_manifests
    (id, book_id, content_version, content_hash, chapter_ordinal, plan_id, cast_revision_id, format, storage_chapter_id,
      state, protect_until, retained_ready_json, created_at)
    VALUES (?, ?, ?, 'content-hash', ?, ?, ?, ?, ?, ?, NULL, '[]', ?)`)
    .run(manifestId, key.book_id, key.content_version, key.chapter_ordinal, key.plan_revision_id,
      key.cast_revision_id, key.format, chapterId(key), state, Date.now());
  for (const [position, range] of ranges.entries()) {
    db.prepare(`INSERT INTO tts_manifest_entries
      (manifest_id, position, source, start, end, character_id, part_digest, state)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'missing')`)
      .run(manifestId, position, range.source, range.start, range.end, range.character_id ?? null, `digest-${position}`);
  }
  return key;
}

function attemptRow(db: DatabaseSync, workKey: string, attemptId: string, state = 'awaiting_commit') {
  db.prepare(`INSERT INTO tts_plan_work (work_key, book_id, attempt_id, state, updated_at)
    VALUES (?, 'book', ?, ?, ?)
    ON CONFLICT(work_key) DO UPDATE SET attempt_id = excluded.attempt_id, state = excluded.state,
      updated_at = excluded.updated_at, committed_hash = NULL, manifest_id = NULL`)
    .run(workKey, attemptId, state, Date.now());
  db.prepare('INSERT OR REPLACE INTO managed_tts_attempts (id, committed_hash) VALUES (?, NULL)').run(attemptId);
}

function setup(t: TestContext, options: ConstructorParameters<typeof SharedAudio>[2] = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'pbs-test-cast-audio-'));
  const dbPath = join(directory, 'index.sqlite');
  const db = new DatabaseSync(dbPath);
  t.after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
  const store = new SharedAudio(db, dbPath, {
    capacityBytes: 5_000_000, minimumFreeBytes: 0,
    diskSpace: () => ({ capacityBytes: 20_000_000, freeBytes: 20_000_000 }),
    ...options,
  });
  db.exec(`CREATE TABLE managed_tts_attempts (id TEXT PRIMARY KEY, committed_hash TEXT);
    CREATE TABLE tts_plan_work (work_key TEXT PRIMARY KEY, book_id TEXT NOT NULL, manifest_id TEXT, attempt_id TEXT,
      job_id TEXT, state TEXT NOT NULL, committed_hash TEXT, updated_at INTEGER NOT NULL);`);
  manifestTables(db);
  return { db, store };
}

function speakRequest(): ManagedSpeakRequest & { signal: AbortSignal; beforeAttempt: () => void } {
  return {
    bookId: 'book', userId: 'reader', voiceId: 'voice', text: 'abc', rate: 1, format: DEFAULT_FORMAT,
    signal: new AbortController().signal, beforeAttempt: () => {},
  };
}

function renderRequest(anchor: SharedAudioKey, overrides: Partial<AudioJobRenderRequest> = {}): AudioJobRenderRequest {
  return {
    anchor, jobId: 'job', workKey: segmentId(anchor), text: 'abc', bookId: anchor.book_id, userId: 'reader',
    voiceId: 'voice', rate: 1, format: DEFAULT_FORMAT, role: null, preferredVoiceId: 'narrator', keepVoice: true,
    castAssigned: true, background: true, requireStorage: true, signal: new AbortController().signal,
    beforeAttempt: () => {}, beforeCommit: () => {}, ...overrides,
  };
}

function selectedAudio(overrides: Partial<ManagedSynthesisResult> = {}): ManagedSynthesisResult {
  return { audio: wav(660), contentType: 'audio/x-wav', provider: 'fish', actualVoiceId: 'narrator',
    accountId: 'account', storageAllowed: true, attemptId: 'attempt', ...overrides };
}

test('foreground passes the physical clip identity while keeping a distinct commit key', { timeout: 2000 }, async (t) => {
  const { db, store } = setup(t);
  const anchor = addManifest(db, 'manifest', [{ source: 'text', start: 0, end: 3 }]);
  const backgroundKey = segmentId(anchor);
  attemptRow(db, backgroundKey, 'background-attempt', 'dispatched');
  const backgroundLease = store.reserve(anchor, 1000)!;
  assert.ok(backgroundLease);
  assert.equal(store.isWriting(anchor), true);
  const seen: ManagedSpeakRequest[] = [];
  let synthesized = 0;
  const castAudio = new CastAudio(store, {
    canStore: () => true,
    canReplacePinnedVoice: () => false,
    speak: async (routing) => {
      seen.push(routing);
      routing.beforeAttempt?.();
      assert.equal(routing.workKey, `live:${backgroundKey}`);
      assert.equal(routing.sharedSegmentKey, backgroundKey);
      attemptRow(db, routing.workKey!, 'live-attempt', 'awaiting_commit');
      return selectedAudio({ actualVoiceId: routing.preferredVoiceId ?? 'narrator', attemptId: 'live-attempt' });
    },
  });
  const request = speakRequest();
  const result = await castAudio.generateShared(anchor, 'role', request, () => { synthesized++; });
  assert.equal(seen.length, 1);
  assert.equal(synthesized, 1);
  assert.equal(result.cacheHit, false);
  assert.equal(result.audio.actualVoiceId, 'narrator');
  assert.equal(store.lookup(anchor)?.actual_voice_id, 'narrator');
  assert.equal(getTtsPlanWork(db, `live:${backgroundKey}`)?.state, 'completed');
  assert.equal(getTtsPlanWork(db, backgroundKey)?.state, 'dispatched');
  assert.equal(backgroundLease.renew(), true);
  backgroundLease.release();
});

test('foreground sharing keeps the second reader alive when the first cancels after dispatch', { timeout: 2000 }, async (t) => {
  const { db, store } = setup(t);
  const anchor = addManifest(db, 'manifest', [{ source: 'text', start: 0, end: 3 }]);
  const gate = Promise.withResolvers<void>();
  let calls = 0;
  const castAudio = new CastAudio(store, {
    canStore: () => true,
    canReplacePinnedVoice: () => false,
    speak: async (routing) => {
      calls++;
      routing.beforeAttempt?.();
      attemptRow(db, routing.workKey!, 'live-attempt', 'awaiting_commit');
      await gate.promise;
      return selectedAudio({ actualVoiceId: 'narrator', attemptId: 'live-attempt' });
    },
  });
  const firstController = new AbortController();
  const firstRequest = { ...speakRequest(), signal: firstController.signal };
  const secondRequest = speakRequest();
  let firstSynthesis = 0;
  let secondSynthesis = 0;
  const first = castAudio.generateShared(anchor, 'role', firstRequest, () => { firstSynthesis++; });
  const second = castAudio.generateShared(anchor, 'role', secondRequest, () => { secondSynthesis++; });
  await Promise.resolve();
  firstController.abort();
  const rejected = assert.rejects(first, { name: 'AbortError' });
  gate.resolve();
  await rejected;
  const result = await second;
  assert.equal(calls, 1);
  assert.equal(firstSynthesis, 1);
  assert.equal(secondSynthesis, 0);
  assert.equal(result.audio.actualVoiceId, 'narrator');
  assert.equal(store.lookup(anchor)?.actual_voice_id, 'narrator');
  assert.equal(getTtsPlanWork(db, `live:${segmentId(anchor)}`)?.state, 'completed');
});

test('automatic background passes the physical clip identity and priority to routing', { timeout: 2000 }, async (t) => {
  const { db, store } = setup(t);
  const anchor = addManifest(db, 'manifest', [{ source: 'text', start: 0, end: 3 }]);
  const backgroundKey = segmentId(anchor);
  attemptRow(db, `live:${backgroundKey}`, 'live-attempt', 'dispatched');
  const commits: string[] = [];
  const castAudio = new CastAudio(store, {
    canStore: () => true,
    canReplacePinnedVoice: () => false,
    speak: async (routing) => {
      routing.beforeAttempt?.();
      assert.equal(routing.workKey, backgroundKey);
      assert.equal(routing.sharedSegmentKey, backgroundKey);
      assert.equal(routing.automatic, true);
      attemptRow(db, backgroundKey, 'background-attempt', 'awaiting_commit');
      return selectedAudio({ actualVoiceId: routing.preferredVoiceId ?? 'narrator', attemptId: 'background-attempt' });
    },
  });
  const result = await castAudio.renderJob(renderRequest(anchor, { automatic: true, beforeCommit: (voice) => commits.push(voice) }));
  assert.equal(result.actualVoiceId, 'narrator');
  assert.deepEqual(commits, ['narrator']);
  assert.equal(store.lookup(anchor)?.actual_voice_id, 'narrator');
  assert.equal(getTtsPlanWork(db, backgroundKey)?.state, 'completed');
  assert.equal(getTtsPlanWork(db, `live:${backgroundKey}`)?.state, 'dispatched');
  assert.equal(getTtsPlanWork(db, `live:${backgroundKey}`)?.attempt_id, 'live-attempt');
});

test('background backs off immediately instead of waiting on an existing write lease', { timeout: 1000 }, async (t) => {
  const { db, store } = setup(t);
  const anchor = addManifest(db, 'manifest', [{ source: 'text', start: 0, end: 3 }]);
  const lease = store.reserve(anchor, 1000)!;
  let calls = 0;
  const castAudio = new CastAudio(store, {
    canStore: () => true, canReplacePinnedVoice: () => false,
    speak: async () => { calls++; return selectedAudio(); },
  });
  const started = Date.now();
  await assert.rejects(castAudio.renderJob(renderRequest(anchor)), (error) => error instanceof AudioJobWait && error.code === 'capacity');
  assert.equal(calls, 0);
  assert.ok(Date.now() - started < 500);
  lease.release();
});

test('foreground commit rechecks storage permission and releases its live row without storing', { timeout: 2000 }, async (t) => {
  const { db, store } = setup(t);
  const anchor = addManifest(db, 'manifest', [{ source: 'text', start: 0, end: 3 }]);
  let allowed = true;
  let synthesized = 0;
  const castAudio = new CastAudio(store, {
    canStore: () => allowed,
    canReplacePinnedVoice: () => false,
    speak: async (routing) => {
      routing.beforeAttempt?.();
      attemptRow(db, routing.workKey!, 'live-attempt', 'awaiting_commit');
      allowed = false;
      return selectedAudio({ actualVoiceId: 'narrator', attemptId: 'live-attempt' });
    },
  });
  const result = await castAudio.generateShared(anchor, 'role', speakRequest(), () => { synthesized++; });
  assert.equal(result.audio.actualVoiceId, 'narrator');
  assert.equal(synthesized, 1);
  assert.equal(store.lookup(anchor), null);
  assert.equal(getTtsPlanWork(db, `live:${segmentId(anchor)}`)?.state, 'ready');
});

test('background and staged replacement refuse to publish after storage permission is revoked', { timeout: 2000 }, async (t) => {
  const { db, store } = setup(t);
  const anchor = addManifest(db, 'manifest', [{ source: 'text', start: 0, end: 3 }]);
  let allowed = true;
  const castAudio = new CastAudio(store, {
    canStore: () => allowed,
    canReplacePinnedVoice: () => false,
    speak: async (routing) => {
      routing.beforeAttempt?.();
      attemptRow(db, routing.workKey!, 'background-attempt', 'awaiting_commit');
      allowed = false;
      return selectedAudio({ actualVoiceId: routing.preferredVoiceId ?? 'narrator', attemptId: 'background-attempt' });
    },
  });
  await assert.rejects(castAudio.renderJob(renderRequest(anchor)),
    (error) => error instanceof ManagedTtsRoutingError && error.code === 'voice_storage_disabled');
  assert.equal(store.lookup(anchor), null);
  assert.equal(getTtsPlanWork(db, segmentId(anchor))?.state, 'ready');

  const legacy: SharedAudioKey = { book_id: 'book', content_version: 1, cast_revision_id: 'cast',
    chapter_ordinal: 2, source: 'text', start: 0, end: 3 };
  const roleKey = JSON.stringify('speaker');
  const replacementId = 'replacement-1';
  assert.equal(store.beginReplacement(replacementId, legacy, roleKey, null, [legacy]), 'staging');
  allowed = true;
  const replacementAudio = new CastAudio(store, {
    canStore: () => allowed,
    canReplacePinnedVoice: () => false,
    speak: async (routing) => {
      routing.beforeAttempt?.();
      assert.equal(routing.sharedSegmentKey, undefined);
      assert.equal(routing.automatic, false);
      assert.equal(routing.workKey, segmentId(legacy, `replacement:${replacementId}`));
      attemptRow(db, routing.workKey!, 'replacement-attempt', 'awaiting_commit');
      allowed = false;
      return selectedAudio({ actualVoiceId: 'replacement-voice', attemptId: 'replacement-attempt' });
    },
  });
  await assert.rejects(replacementAudio.renderJob(renderRequest(legacy, {
    role: 'speaker', automatic: false, replacement: { id: replacementId },
  })), (error) => error instanceof ManagedTtsRoutingError && error.code === 'voice_storage_disabled');
  assert.equal(store.lookupReplacement(replacementId, legacy), null);
  assert.equal(getTtsPlanWork(db, segmentId(legacy, `replacement:${replacementId}`))?.state, 'ready');
});

test('fixed voice mismatch is rejected and never stored', { timeout: 2000 }, async (t) => {
  const { db, store } = setup(t);
  const anchor = addManifest(db, 'manifest', [{ source: 'text', start: 0, end: 3 }]);
  let synthesized = 0;
  let seenPreferred: string | undefined;
  const castAudio = new CastAudio(store, {
    canStore: () => true,
    canReplacePinnedVoice: () => false,
    speak: async (routing) => {
      routing.beforeAttempt?.();
      seenPreferred = routing.preferredVoiceId;
      assert.equal(routing.keepVoice, true);
      attemptRow(db, routing.workKey!, 'live-attempt', 'awaiting_commit');
      return selectedAudio({ actualVoiceId: 'other-voice', attemptId: 'live-attempt' });
    },
  });
  const request = { ...speakRequest(), keepVoice: true, preferredVoiceId: 'voice-a' };
  await assert.rejects(castAudio.generateShared(anchor, 'role', request, () => { synthesized++; }),
    (error) => error instanceof AudioJobError && error.code === 'voice_pin_mismatch');
  assert.equal(seenPreferred, 'voice-a');
  assert.equal(synthesized, 1);
  assert.equal(store.lookup(anchor), null);
  assert.equal(getTtsPlanWork(db, `live:${segmentId(anchor)}`)?.state, 'ready');
});

test('a late incompatible result is discarded without overwriting the published voice', { timeout: 2000 }, async (t) => {
  const { db, store } = setup(t);
  const anchor = addManifest(db, 'manifest', [{ source: 'text', start: 0, end: 3 }]);
  const roleKey = JSON.stringify('role');
  const original = wav(220);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const castAudio = new CastAudio(store, {
    canStore: () => true,
    canReplacePinnedVoice: () => false,
    speak: async (routing) => {
      routing.beforeAttempt?.();
      attemptRow(db, routing.workKey!, 'live-attempt', 'awaiting_commit');
      started.resolve();
      await release.promise;
      return selectedAudio({ actualVoiceId: 'voice-b', attemptId: 'live-attempt' });
    },
  });
  const pending = castAudio.generateShared(anchor, 'role', speakRequest(), () => {});
  await started.promise;
  assert.ok(store.putImmediate(anchor, { audio: original, contentType: 'audio/x-wav', provider: 'fish',
    actualVoiceId: 'voice-a', accountId: 'account', roleKey, cacheable: true }));
  release.resolve();
  const result = await pending;
  assert.equal(result.audio.actualVoiceId, 'voice-b');
  assert.equal(getTtsPlanWork(db, `live:${segmentId(anchor)}`)?.state, 'ready');
  assert.equal(store.lookup(anchor)?.actual_voice_id, 'voice-a');
  const saved = store.get(anchor)!;
  try { assert.deepEqual(saved.audio, original); }
  finally { saved.release(); }
});

test('a background race reuses a compatible published result without duplicating storage', { timeout: 2000 }, async (t) => {
  const { db, store } = setup(t);
  const anchor = addManifest(db, 'manifest', [{ source: 'text', start: 0, end: 3 }]);
  const roleKey = JSON.stringify(null);
  const original = wav(220);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const castAudio = new CastAudio(store, {
    canStore: () => true,
    canReplacePinnedVoice: () => false,
    speak: async (routing) => {
      routing.beforeAttempt?.();
      assert.equal(routing.preferredVoiceId, 'narrator');
      attemptRow(db, routing.workKey!, 'background-attempt', 'awaiting_commit');
      started.resolve();
      await release.promise;
      return selectedAudio({ actualVoiceId: 'different-voice', attemptId: 'background-attempt' });
    },
  });
  const commits: string[] = [];
  const pending = castAudio.renderJob(renderRequest(anchor, { beforeCommit: (voice) => commits.push(voice) }));
  await started.promise;
  assert.ok(store.putImmediate(anchor, { audio: original, contentType: 'audio/x-wav', provider: 'fish',
    actualVoiceId: 'narrator', accountId: 'account', roleKey, cacheable: true }));
  release.resolve();
  const result = await pending;
  assert.equal(result.actualVoiceId, 'narrator');
  assert.ok(commits.includes('narrator'));
  assert.equal(getTtsPlanWork(db, segmentId(anchor))?.state, 'ready');
  assert.equal(store.lookup(anchor)?.actual_voice_id, 'narrator');
  const saved = store.get(anchor)!;
  try { assert.deepEqual(saved.audio, original); }
  finally { saved.release(); }
});

test('a missing canStore capability does not default to storage permission', { timeout: 2000 }, async (t) => {
  const { db, store } = setup(t);
  const anchor = addManifest(db, 'manifest', [{ source: 'text', start: 0, end: 3 }]);
  const castAudio = new CastAudio(store as never, {
    canReplacePinnedVoice: () => false,
    speak: async (routing) => {
      routing.beforeAttempt?.();
      attemptRow(db, routing.workKey!, 'live-attempt', 'awaiting_commit');
      return selectedAudio({ actualVoiceId: 'narrator', attemptId: 'live-attempt' });
    },
  } as never);
  const result = await castAudio.generateShared(anchor, 'role', speakRequest(), () => {});
  assert.equal(result.audio.actualVoiceId, 'narrator');
  assert.equal(store.lookup(anchor), null);
  assert.equal(getTtsPlanWork(db, `live:${segmentId(anchor)}`)?.state, 'ready');
});

test('filling the last missing segment atomically completes the chapter and background reuses it', { timeout: 2000 }, async (t) => {
  const { db, store } = setup(t);
  const anchor = addManifest(db, 'manifest', [
    { source: 'text', start: 0, end: 3 },
    { source: 'text', start: 3, end: 6 },
  ]);
  const roleKey = JSON.stringify(null);
  const first: SharedAudioKey = { ...anchor, start: 0, end: 3 };
  const last: SharedAudioKey = { ...anchor, start: 3, end: 6 };
  assert.ok(store.putImmediate(first, { audio: wav(220), contentType: 'audio/x-wav', provider: 'fish',
    actualVoiceId: 'narrator', accountId: 'account', roleKey, cacheable: true }));
  assert.equal(store.chapterUsage(last).status, 'partial');
  let liveCalls = 0;
  let backgroundCalls = 0;
  const castAudio = new CastAudio(store, {
    canStore: () => true,
    canReplacePinnedVoice: () => false,
    speak: async (routing) => {
      liveCalls++;
      routing.beforeAttempt?.();
      assert.equal(routing.preferredVoiceId, 'narrator');
      attemptRow(db, routing.workKey!, 'live-attempt', 'awaiting_commit');
      return selectedAudio({ actualVoiceId: 'narrator', attemptId: 'live-attempt' });
    },
  });
  const result = await castAudio.generateShared(last, null, speakRequest(), () => {});
  assert.equal(result.audio.actualVoiceId, 'narrator');
  assert.equal(liveCalls, 1);
  assert.equal(store.chapterUsage(last).status, 'complete');
  assert.deepEqual(store.getCompleteOrdinals(anchor), [1]);
  assert.equal(getTtsPlanWork(db, `live:${segmentId(last)}`)?.state, 'completed');

  const commits: string[] = [];
  const background = await castAudio.renderJob(renderRequest(last, {
    role: null, preferredVoiceId: 'narrator', beforeCommit: (voice) => commits.push(voice),
  }));
  assert.equal(background.actualVoiceId, 'narrator');
  assert.deepEqual(commits, ['narrator']);
  assert.equal(backgroundCalls, 0);
});

test('foreground only marks a pre-dispatch storage rejection as fallbackable routing failure', { timeout: 2000 }, async (t) => {
  const { db, store } = setup(t);
  const anchor = addManifest(db, 'manifest', [{ source: 'text', start: 0, end: 3 }]);
  const preDispatch = new CastAudio(store, {
    canStore: () => false,
    canReplacePinnedVoice: () => false,
    speak: async () => { throw new ManagedTtsRoutingError('voice_storage_disabled'); },
  });
  await assert.rejects(preDispatch.generateShared(anchor, 'role', speakRequest(), () => {}),
    (error) => error instanceof ManagedTtsRoutingError && error.code === 'no_candidate');

  const postDispatch = new CastAudio(store, {
    canStore: () => false,
    canReplacePinnedVoice: () => false,
    speak: async (routing) => {
      routing.beforeAttempt?.();
      attemptRow(db, routing.workKey!, 'live-attempt', 'ready');
      throw new ManagedTtsRoutingError('voice_storage_disabled');
    },
  });
  await assert.rejects(postDispatch.generateShared(anchor, 'role', speakRequest(), () => {}),
    (error) => !(error instanceof ManagedTtsRoutingError) && (error as { code?: string }).code === 'voice_storage_disabled');
  assert.equal(store.lookup(anchor), null);
});

test('a late incompatible background result is discarded without overwriting committed audio', { timeout: 2000 }, async (t) => {
  const { db, store } = setup(t);
  const anchor = addManifest(db, 'manifest', [{ source: 'text', start: 0, end: 3 }]);
  const roleKey = JSON.stringify(null);
  const original = wav(220);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const castAudio = new CastAudio(store, {
    canStore: () => true,
    canReplacePinnedVoice: () => false,
    speak: async (routing) => {
      routing.beforeAttempt?.();
      attemptRow(db, routing.workKey!, 'background-attempt', 'awaiting_commit');
      assert.equal(routing.preferredVoiceId, 'narrator');
      started.resolve();
      await release.promise;
      return selectedAudio({ actualVoiceId: 'different-voice', attemptId: 'background-attempt' });
    },
  });
  const pending = castAudio.renderJob(renderRequest(anchor, { preferredVoiceId: 'narrator' }));
  await started.promise;
  assert.ok(store.putImmediate(anchor, { audio: original, contentType: 'audio/x-wav', provider: 'fish',
    actualVoiceId: 'voice-a', accountId: 'account', roleKey, cacheable: true }));
  release.resolve();
  await assert.rejects(pending, (error) => error instanceof AudioJobError && error.code === 'voice_pin_mismatch');
  assert.equal(getTtsPlanWork(db, segmentId(anchor))?.state, 'ready');
  assert.equal(store.lookup(anchor)?.actual_voice_id, 'voice-a');
  const saved = store.get(anchor)!;
  try { assert.deepEqual(saved.audio, original); }
  finally { saved.release(); }
});
