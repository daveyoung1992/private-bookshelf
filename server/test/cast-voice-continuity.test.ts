import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { createBook } from '../src/admin.ts';
import { loadConfig } from '../src/config.ts';
import { createDatabase, withImmediateTransaction } from '../src/db.ts';
import { segmentId } from '../src/tts/audio-identity.ts';
import type { AudioJobAnchor, AudioJobRenderRequest } from '../src/tts/audio-jobs.ts';
import { CastAudio } from '../src/tts/cast-audio.ts';
import { DEFAULT_FORMAT } from '../src/tts/formats.ts';
import { ManagedTtsRouter, type ManagedRoutingGroup, type ManagedRoutingVoice, type ManagedSpeakRequest } from '../src/tts/managed-router.ts';
import { TtsProviderError } from '../src/tts/provider.ts';
import { ReadingPlanStore } from '../src/tts/reading-plan-store.ts';
import { SharedAudio, type SharedAudioKey } from '../src/tts/shared-audio.ts';
import { buildSineWav } from '../src/tts/wav.ts';

const clip = { audio: buildSineWav({ sampleRate: 24_000, durationMs: 40, frequencyHz: 440 }),
  contentType: 'audio/wav', provider: 'mock' };
const roleKey = JSON.stringify('lead');
const anchor = (ordinal: number, start = 0): AudioJobAnchor => ({
  book_id: 'book', content_version: 1, cast_revision_id: 'cast', analysis_revision_id: 'analysis',
  chapter_ordinal: ordinal, source: 'text', start, end: start + 3, character_id: 'lead',
});

function fixture(t: TestContext, db = new DatabaseSync(':memory:'), retryUncertain = false) {
  t.after(() => db.close());
  const store = new SharedAudio(db, ':memory:', { capacityBytes: 16_777_216, minimumFreeBytes: 0 });
  const accounts = ['a', 'b', 'c'].map(id => ({ id, enabled: true, local: true, maxConcurrency: 2,
    connectionKey: id, billing: 'auto' as const }));
  const voices: ManagedRoutingVoice[] = accounts.map(({ id }) => ({ id, accountId: id, enabled: true,
    label: id, provider: 'mock', providerVoiceId: id, visibility: 'standalone', gender: 'neutral',
    language: 'zh-CN', formats: [DEFAULT_FORMAT] }));
  const group: ManagedRoutingGroup = { id: 'group:cast', listed: false, enabled: true, routing: 'order',
    members: voices.map(({ id }) => ({ voiceId: id })) };
  const denied = new Set<string>();
  const exhausted = new Set<string>();
  const failures = new Map<string, TtsProviderError>();
  const holds = new Map<string, Promise<void>>();
  const sent: string[] = [];
  const router = new ManagedTtsRouter(db, {
    listRoutingAccounts: () => accounts,
    getRoutingVoice: id => voices.find(v => v.id === id),
    getRoutingGroup: id => id === group.id ? group : null,
    canSendBook: (_book, account) => !denied.has(account),
  }, {
    officialQuota: id => exhausted.has(id) ? { as_of: new Date(Date.now() - 1000).toISOString(),
      windows: [{ period: '5h', unit: 'characters', exhausted: true, reset_at: new Date(Date.now() + 60_000).toISOString() }] } : null,
    retryUncertain,
    async synthesize(_account, { voice, text }) {
      sent.push(voice.id);
      const hold = holds.get(text);
      if (hold) await hold;
      if (failures.has(voice.id)) throw failures.get(voice.id);
      return clip;
    },
  });
  const cast = new CastAudio(store, router);
  const put = (key: SharedAudioKey, actualVoiceId: string, role: string | null = 'lead') => {
    assert.ok(store.putImmediate(key, { ...clip, actualVoiceId, accountId: actualVoiceId, roleKey: JSON.stringify(role) }));
  };
  const request = { voiceId: group.id, userId: 'reader', text: 'abc', rate: 1, format: DEFAULT_FORMAT,
    castAssigned: true, signal: new AbortController().signal, beforeAttempt() {} } as const;
  const live = (key: SharedAudioKey, role: string | null = 'lead', preferredVoiceId?: string,
    overrides: Partial<ManagedSpeakRequest & { signal: AbortSignal; beforeAttempt: () => void }> = {}) =>
    cast.generateShared(key, role, { ...request, bookId: key.book_id, preferredVoiceId, ...overrides }, () => {});
  const job = (key: AudioJobAnchor, overrides: Partial<AudioJobRenderRequest> = {}) =>
    cast.renderJob({ ...request, anchor: key, bookId: key.book_id, role: key.character_id, jobId: 'job',
      workKey: segmentId(key), keepVoice: false, background: true, requireStorage: true, beforeCommit() {}, ...overrides });
  return { store, router, group, accounts, denied, exhausted, failures, holds, sent, put, live, job };
}

test('live and background carry the actual member forward and pin only the committed choice', async t => {
  const f = fixture(t);
  f.put(anchor(1), 'b');
  assert.equal((await f.live(anchor(2))).audio.actualVoiceId, 'b');
  assert.equal((await f.job(anchor(3))).actualVoiceId, 'b');
  f.exhausted.add('b');
  assert.equal((await f.job(anchor(4))).actualVoiceId, 'a');
  f.exhausted.clear();
  f.group.members = [{ voiceId: 'b' }, { voiceId: 'a' }];
  assert.equal((await f.live(anchor(4, 3))).audio.actualVoiceId, 'a');
  assert.equal((await f.live(anchor(5))).audio.actualVoiceId, 'a');
  assert.deepEqual(f.sent, ['b', 'b', 'a', 'a', 'a']);
});

test('same-voice rotation ignores prior chapter and existing member pins but preserves exact clips and hard choices', async t => {
  const f = fixture(t);
  f.put(anchor(1), 'c');
  f.put(anchor(2), 'c');
  f.group.sameVoice = true;
  f.group.routing = 'rotate';
  const first = anchor(2, 3);
  const second = anchor(2, 6);
  assert.equal((await f.live(first, 'lead', 'c')).audio.actualVoiceId, 'a');
  assert.equal((await f.job(second)).actualVoiceId, 'b');
  assert.equal((await f.job(first)).actualVoiceId, 'a');
  assert.equal((await f.live(second)).audio.actualVoiceId, 'b');
  assert.equal((await f.live(anchor(2))).audio.actualVoiceId, 'c');
  await assert.rejects(f.live(first, 'lead', 'b', { keepVoice: true }), { code: 'voice_pin_mismatch' });
  await assert.rejects(f.job(second, { preferredVoiceId: 'a', keepVoice: true }), { code: 'voice_pin_mismatch' });
  assert.equal((await f.live(anchor(2, 9), 'lead', 'b', { keepVoice: true })).audio.actualVoiceId, 'b');
  f.group.routing = 'manual';
  f.group.manualVoiceId = 'a';
  assert.equal((await f.job(anchor(2, 12))).actualVoiceId, 'a');
  f.denied.add('a');
  await assert.rejects(f.job(anchor(2, 15)), { code: 'no_candidate' });
  f.group.routing = 'order';
  assert.equal((await f.job(anchor(2, 15))).actualVoiceId, 'b');
  assert.deepEqual(f.sent, ['a', 'b', 'b', 'a', 'b']);
  assert.equal(f.store.lookup(first)?.account_id, 'a');
  assert.equal(f.store.lookup(second)?.account_id, 'b');
  assert.equal(f.store.chapterVoice(first, roleKey)?.actual_voice_id, 'c');
});

test('a busy same-voice account yields to an idle instance while live and background share one dispatch per clip',
  { timeout: 3000 }, async t => {
    const f = fixture(t);
    f.group.sameVoice = true;
    f.accounts[0]!.maxConcurrency = 1;
    const gate = Promise.withResolvers<void>();
    f.holds.set('abc', gate.promise);
    const first = f.job(anchor(1));
    const join = f.live(anchor(1));
    try {
      const second = await f.live(anchor(1, 3), 'lead', undefined, { text: 'def' });
      assert.equal(second.audio.actualVoiceId, 'b');
      assert.deepEqual(f.sent, ['a', 'b']);
      gate.resolve();
      assert.equal((await first).actualVoiceId, 'a');
      assert.equal((await join).audio.actualVoiceId, 'a');
      assert.deepEqual(f.sent, ['a', 'b']);
      assert.equal(f.store.chapterVoice(anchor(1), roleKey), null);
      assert.equal(f.store.lookup(anchor(1))?.actual_voice_id, 'a');
      assert.equal(f.store.lookup(anchor(1, 3))?.actual_voice_id, 'b');
    } finally {
      gate.resolve();
      await Promise.allSettled([first, join]);
    }
  });

test('a capacity waiter cannot send under a withdrawn same-voice declaration', { timeout: 2000 }, async t => {
  const f = fixture(t);
  f.group.sameVoice = true;
  f.accounts[0]!.maxConcurrency = 1;
  f.denied.add('b');
  f.denied.add('c');
  const gate = Promise.withResolvers<void>();
  f.holds.set('abc', gate.promise);
  const active = f.job(anchor(1));
  const waiting = f.live(anchor(1, 3));
  try {
    await nextTurn();
    assert.deepEqual(f.sent, ['a']);
    f.group.sameVoice = false;
    gate.resolve();
    await active;
    await assert.rejects(waiting, { code: 'no_candidate' });
    assert.deepEqual(f.sent, ['a']);
    assert.equal(f.store.lookup(anchor(1, 3)), null);
  } finally {
    gate.resolve();
    await Promise.allSettled([active, waiting]);
  }
});

test('same-voice delivery falls back on a known rejection and recovers after an unknown charge', async t => {
  const f = fixture(t, new DatabaseSync(':memory:'), true);
  f.group.sameVoice = true;
  f.failures.set('a', new TtsProviderError('quota'));
  assert.equal((await f.job(anchor(1))).actualVoiceId, 'b');
  f.failures.set('b', new TtsProviderError('timeout', { delivery: 'unknown', scope: 'network' }));
  // Stable listening first: an unknown receipt does not strand the clip when bounded
  // uncertain retry is enabled; the next same-voice member takes over.
  assert.equal((await f.live(anchor(1, 3))).audio.actualVoiceId, 'c');
  assert.deepEqual(f.sent, ['a', 'b', 'b', 'c']);
  assert.equal(f.store.lookup(anchor(1, 3))?.actual_voice_id, 'c');
  assert.equal(f.store.lookup(anchor(1))?.actual_voice_id, 'b');
  // The recovered clip is cached: asking for the same anchor again sends nothing.
  assert.equal((await f.live(anchor(1, 3))).audio.actualVoiceId, 'c');
  assert.deepEqual(f.sent, ['a', 'b', 'b', 'c']);
});

test('same-voice uncertain resend respects the switch, book grants and the per-call attempt cap', async t => {
  await t.test('switch off', async t => {
    const f = fixture(t, new DatabaseSync(':memory:'), false);
    f.group.sameVoice = true;
    f.failures.set('a', new TtsProviderError('timeout', { delivery: 'unknown', scope: 'network' }));
    await assert.rejects(f.job(anchor(1)), { code: 'timeout', uncertain: true });
    assert.deepEqual(f.sent, ['a'], 'no member switch after an unknown receipt when retry is off');
    assert.equal(f.store.lookup(anchor(1)), null);
  });
  await t.test('fallback members without a book grant are not used', async t => {
    const f = fixture(t, new DatabaseSync(':memory:'), true);
    f.group.sameVoice = true;
    f.denied.add('b');
    f.denied.add('c');
    f.failures.set('a', new TtsProviderError('timeout', { delivery: 'unknown', scope: 'network' }));
    await assert.rejects(f.job(anchor(1)), { code: 'timeout', uncertain: true });
    assert.deepEqual(f.sent, ['a'], 'uncertain recovery must not bypass the book grant');
    assert.equal(f.store.lookup(anchor(1)), null);
  });
  await t.test('every member uncertain stops at MAX_ATTEMPTS sends', async t => {
    const f = fixture(t, new DatabaseSync(':memory:'), true);
    f.group.sameVoice = true;
    for (const id of ['a', 'b', 'c']) {
      f.failures.set(id, new TtsProviderError('timeout', { delivery: 'unknown', scope: 'network' }));
    }
    await assert.rejects(f.job(anchor(1)), { code: 'timeout', uncertain: true });
    assert.deepEqual(f.sent, ['a', 'b', 'c'], 'one call sends at most MAX_ATTEMPTS=3 times');
    assert.equal(f.store.lookup(anchor(1)), null);
  });
});

test('only the adjacent chapter in the same book, content version, cast and role supplies a preference', t => {
  const { store, put } = fixture(t);
  put(anchor(2), 'b');
  const next = anchor(3);
  assert.equal(store.previousChapterVoiceId(next, roleKey), 'b');
  assert.equal(store.previousChapterVoiceId(next, 'null'), undefined);
  assert.equal(store.previousChapterVoiceId(next, JSON.stringify('other')), undefined);
  for (const key of [anchor(1), anchor(4), { ...next, book_id: 'other' }, { ...next, content_version: 2 },
    { ...next, cast_revision_id: 'other' }]) assert.equal(store.previousChapterVoiceId(key, roleKey), undefined);
});

test('narration follows the active manifest across publication, ignoring staging and retained voices', async t => {
  const db = createDatabase(loadConfig({ PBS_DB_PATH: ':memory:', PBS_DEMO_MODE: '1' }));
  const f = fixture(t, db);
  const book = createBook(db, { title: '测试', language: 'zh-CN', chapters: [1, 2].map(n => ({ title: `第${n}章`, text: 'abc' })) });
  const plans = new ReadingPlanStore(db, f.store, { getCastAnalysis: () => null });
  const first = plans.ensureCurrent(book.id, 1, 'cast');
  const second = plans.ensureCurrent(book.id, 2, 'cast');
  const next = plans.key(second.manifest!, second.plan.parts.find(p => p.source === 'text')!);
  const part = first.plan.parts.find(p => p.source === 'text')!;
  f.put(plans.key(first.manifest!, part), 'b', null);
  const stage = plans.createManifest(first.plan, 'cast', 'staging', first.manifest!.id);
  const stagedKey = plans.key(stage, part);
  const lease = f.store.reserve(stagedKey)!;
  try { assert.ok(f.store.put(stagedKey, { ...clip, actualVoiceId: 'c', roleKey: 'null' }, lease)); }
  finally { lease.release(); }
  assert.equal(f.store.previousChapterVoiceId(next, 'null'), 'b');
  withImmediateTransaction(db, () => plans.activate(stage, first.manifest));
  assert.equal((await f.live(next, null)).audio.actualVoiceId, 'c');
  assert.equal(f.store.chapterVoice(next, 'null')?.actual_voice_id, 'c');
});

test('explicit choices, current pins, manual routing, exclusions and independent regeneration take precedence', async t => {
  const f = fixture(t);
  for (const n of [1, 3, 5, 7, 9]) f.put(anchor(n), 'b');
  await f.live(anchor(2), 'lead', 'c');
  await f.job(anchor(2, 3));
  await f.job(anchor(4), { preferredVoiceId: 'c', keepVoice: true });
  await f.job(anchor(6), { excludedVoiceId: 'b' });
  await f.job(anchor(8), { voiceIndependent: true });
  assert.equal(f.store.chapterVoice(anchor(8), roleKey), null);
  f.group.routing = 'manual';
  f.group.manualVoiceId = 'c';
  await f.live(anchor(10));
  assert.deepEqual(f.sent, ['c', 'c', 'c', 'a', 'a', 'c']);
});

test('ineligible members are skipped before dispatch under book grants, account status and group membership', async t => {
  const f = fixture(t);
  for (const n of [1, 3, 5]) f.put(anchor(n), 'b');
  f.denied.add('b');
  await f.live(anchor(2));
  f.denied.clear();
  f.accounts[1]!.enabled = false;
  await f.job(anchor(4));
  f.accounts[1]!.enabled = true;
  f.group.members = [{ voiceId: 'a' }];
  await f.live(anchor(6));
  assert.deepEqual(f.sent, ['a', 'a', 'a']);
});

test('a concurrent foreground commit wins even when it differs from the background preference', async t => {
  const f = fixture(t);
  f.put(anchor(1), 'b');
  const next = anchor(2);
  const pending = f.job(next);
  assert.deepEqual(f.sent, ['b']);
  assert.equal(f.store.chapterVoice(next, roleKey), null);
  f.put(next, 'c');
  assert.equal((await pending).actualVoiceId, 'c');
  assert.equal(f.store.chapterVoice(next, roleKey)?.actual_voice_id, 'c');
  assert.equal(f.store.isWriting(next), false);
});

test('live and background wait for the same clip in either direction without blocking another clip', { timeout: 2000 }, async (t) => {
  for (const liveFirst of [false, true]) {
    await t.test(liveFirst ? 'live starts first' : 'background starts first', async (t) => {
      const f = fixture(t);
      const key = anchor(1);
      const gate = Promise.withResolvers<void>();
      f.holds.set('abc', gate.promise);
      const startLive = () => f.live(key);
      const startJob = () => f.job(key, { automatic: true });
      const first = liveFirst ? startLive() : startJob();
      await nextTurn();
      const second = liveFirst ? startJob() : startLive();
      try {
        await nextTurn();
        assert.deepEqual(f.sent, ['a']);
        assert.equal(f.store.isWriting(key), !liveFirst, 'waiting background has no write lease');
        const different = await f.job(anchor(1, 3), { text: 'def' });
        assert.equal(different.actualVoiceId, 'a');
        assert.deepEqual(f.sent, ['a', 'a']);
        gate.resolve();
        const results = await Promise.all([first, second]);
        const result = results.find((response) => 'cacheHit' in response)!;
        assert.equal(result.cacheHit, false, 'a request that waited for generation missed inventory');
        assert.equal(result.audio.actualVoiceId, 'a');
        const stored = await startLive();
        assert.equal(stored.cacheHit, true, 'a later request hits the finished inventory');
        assert.deepEqual(stored.audio.audio, result.audio.audio);
        assert.equal(f.store.lookup(key)?.actual_voice_id, 'a');
        assert.equal(f.store.isWriting(key), false);
        assert.deepEqual(f.sent, ['a', 'a']);
        assert.equal(f.router.listUsage().attempts.length, 2);
      } finally {
        gate.resolve();
        await Promise.allSettled([first, second]);
      }
    });
  }
});

test('a waiting reader keeps a different hard pin and does not pay for another voice', { timeout: 2000 }, async t => {
  const f = fixture(t);
  const gate = Promise.withResolvers<void>();
  f.holds.set('abc', gate.promise);
  const key = anchor(1);
  const job = f.job(key, { preferredVoiceId: 'a', keepVoice: true });
  const live = f.live(key, 'lead', 'b', { keepVoice: true });
  const rejected = assert.rejects(live, { code: 'voice_pin_mismatch' });
  try {
    await nextTurn();
    assert.deepEqual(f.sent, ['a']);
    gate.resolve();
    await Promise.all([job, rejected]);
    assert.equal(f.store.lookup(key)?.actual_voice_id, 'a');
    assert.equal(f.router.listUsage().attempts.length, 1);
  } finally {
    gate.resolve();
    await Promise.allSettled([job, rejected]);
  }
});

test('an uncertain pinned attempt cannot trigger a second send, and a waiting reader may cancel', { timeout: 2000 }, async (t) => {
  const f = fixture(t, new DatabaseSync(':memory:'), true);
  const gate = Promise.withResolvers<void>();
  f.holds.set('abc', gate.promise);
  const key = anchor(1);
  const job = f.job(key, { preferredVoiceId: 'a', keepVoice: true });
  const rejectedJob = assert.rejects(job, { code: 'timeout', uncertain: true });
  const live = f.live(key, 'lead', 'a', { keepVoice: true });
  const rejectedLive = assert.rejects(live, { code: 'timeout', uncertain: true });
  const controller = new AbortController();
  const canceled = f.live(key, 'lead', undefined, { signal: controller.signal });
  const rejectedCanceled = assert.rejects(canceled, { name: 'AbortError' });
  try {
    await nextTurn();
    controller.abort();
    await rejectedCanceled;
    f.failures.set('a', new TtsProviderError('timeout', { uncertain: true }));
    gate.resolve();
    await Promise.all([rejectedJob, rejectedLive]);
    assert.deepEqual(f.sent, ['a']);
    assert.deepEqual(f.router.listUsage().attempts.map(({ status }) => status), ['uncertain']);
    assert.equal(f.store.lookup(key), null);
  } finally {
    gate.resolve();
    await Promise.allSettled([rejectedJob, rejectedLive, rejectedCanceled]);
  }
});

test('a clip found during uncertain-dispatch recovery is live and avoids a resend', { timeout: 4000 }, async t => {
  const f = fixture(t);
  const key = anchor(1);
  f.failures.set('a', new TtsProviderError('unavailable', { uncertain: true }));
  const recovered = await f.live(key, 'lead', undefined, { observeDispatch: () => f.put(key, 'a') });
  assert.equal(recovered.cacheHit, false);
  assert.equal(recovered.audio.recoveredFromInventory, true);
  assert.deepEqual(recovered.audio.audio, clip.audio);
  assert.equal((await f.live(key)).cacheHit, true);
  assert.deepEqual(f.sent, ['a']);
  assert.deepEqual(f.router.listUsage().attempts.map(({ status }) => status), ['uncertain']);
});

test('a chapter pin added during a capacity wait constrains the next send', { timeout: 2000 }, async t => {
  const f = fixture(t);
  for (const account of f.accounts) account.maxConcurrency = 1;
  const gate = Promise.withResolvers<void>();
  f.holds.set('abc', gate.promise);
  const active = f.job(anchor(2), { preferredVoiceId: 'a', keepVoice: true });
  const other = f.job(anchor(3), { preferredVoiceId: 'b', keepVoice: true });
  f.denied.add('c');
  const live = f.live(anchor(1));
  try {
    await nextTurn();
    f.put(anchor(1, 3), 'b');
    gate.resolve();
    const [, , result] = await Promise.all([active, other, live]);
    assert.equal(result.audio.actualVoiceId, 'b');
    assert.deepEqual(f.sent, ['a', 'b', 'b']);
  } finally {
    gate.resolve();
    await Promise.allSettled([active, other, live]);
  }
});

test('a same-clip waiter cannot take a shared result after reader access is revoked', { timeout: 2000 }, async (t) => {
  const f = fixture(t);
  const gate = Promise.withResolvers<void>();
  f.holds.set('abc', gate.promise);
  const key = anchor(1);
  const job = f.job(key);
  let canRead = true;
  const live = f.live(key, 'lead', undefined, { beforeAttempt() {
    if (!canRead) throw new Error('reader revoked');
  } });
  const rejected = assert.rejects(live, /reader revoked/);
  try {
    await nextTurn();
    canRead = false;
    gate.resolve();
    await Promise.all([job, rejected]);
    assert.deepEqual(f.sent, ['a']);
    assert.equal(f.store.lookup(key)?.actual_voice_id, 'a');
  } finally {
    gate.resolve();
    await Promise.allSettled([job, rejected]);
  }
});

test('provider rejection can fall back without a rebuild, uncertain delivery never resends or pins', async t => {
  const f = fixture(t);
  const replacement = t.mock.method(f.router, 'canReplacePinnedVoice');
  f.put(anchor(1), 'b');
  f.failures.set('b', new TtsProviderError('voice_unavailable'));
  assert.equal((await f.job(anchor(2))).actualVoiceId, 'a');
  assert.equal(f.store.chapterVoice(anchor(2), roleKey)?.actual_voice_id, 'a');
  f.failures.set('a', new TtsProviderError('timeout', { uncertain: true }));
  await assert.rejects(f.job(anchor(3)), { code: 'timeout' });
  assert.equal(f.store.chapterVoice(anchor(3), roleKey), null);
  assert.equal(replacement.mock.callCount(), 0);
  assert.deepEqual(f.sent, ['b', 'a', 'a']);
});
