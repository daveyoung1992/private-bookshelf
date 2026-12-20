import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { createBook } from '../src/admin.ts';
import { loadConfig } from '../src/config.ts';
import { createDatabase, withImmediateTransaction } from '../src/db.ts';
import { segmentId } from '../src/tts/audio-identity.ts';
import type { AudioJobAnchor, AudioJobRenderRequest } from '../src/tts/audio-jobs.ts';
import { CastAudio } from '../src/tts/cast-audio.ts';
import { DEFAULT_FORMAT } from '../src/tts/formats.ts';
import { ManagedTtsRouter, type ManagedRoutingGroup, type ManagedRoutingVoice } from '../src/tts/managed-router.ts';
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

function fixture(t: TestContext, db = new DatabaseSync(':memory:')) {
  t.after(() => db.close());
  const store = new SharedAudio(db, ':memory:', { capacityBytes: 16_777_216, minimumFreeBytes: 0 });
  const accounts = ['a', 'b', 'c'].map(id => ({ id, enabled: true, local: true, maxConcurrency: 2,
    connectionKey: id, billing: 'auto' as const, allowStorage: true }));
  const voices: ManagedRoutingVoice[] = accounts.map(({ id }) => ({ id, accountId: id, enabled: true,
    label: id, provider: 'mock', providerVoiceId: id, visibility: 'standalone', gender: 'neutral',
    language: 'zh-CN', formats: [DEFAULT_FORMAT] }));
  const group: ManagedRoutingGroup = { id: 'group:cast', listed: false, enabled: true, routing: 'order',
    members: voices.map(({ id }) => ({ voiceId: id })) };
  const denied = new Set<string>();
  const exhausted = new Set<string>();
  const failures = new Map<string, TtsProviderError>();
  const sent: string[] = [];
  const router = new ManagedTtsRouter(db, {
    listRoutingAccounts: () => accounts,
    getRoutingVoice: id => voices.find(v => v.id === id),
    getRoutingGroup: id => id === group.id ? group : null,
    canSendBook: (_book, account) => !denied.has(account),
  }, {
    officialQuota: id => exhausted.has(id) ? { as_of: new Date(Date.now() - 1000).toISOString(),
      windows: [{ period: '5h', unit: 'characters', exhausted: true, reset_at: new Date(Date.now() + 60_000).toISOString() }] } : null,
    async synthesize(_account, { voice }) {
      sent.push(voice.id);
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
  const live = (key: SharedAudioKey, role: string | null = 'lead', preferredVoiceId?: string) =>
    cast.generateShared(key, role, { ...request, bookId: key.book_id, preferredVoiceId }, () => {});
  const job = (key: AudioJobAnchor, overrides: Partial<AudioJobRenderRequest> = {}) =>
    cast.renderJob({ ...request, anchor: key, bookId: key.book_id, role: key.character_id, jobId: 'job',
      workKey: segmentId(key), keepVoice: false, background: true, requireStorage: true, beforeCommit() {}, ...overrides });
  return { store, router, group, accounts, denied, exhausted, failures, sent, put, live, job };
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

test('ineligible members are skipped before dispatch under book grants, storage policy and group membership', async t => {
  const f = fixture(t);
  for (const n of [1, 3, 5]) f.put(anchor(n), 'b');
  f.denied.add('b');
  await f.live(anchor(2));
  f.denied.clear();
  f.accounts[1]!.allowStorage = false;
  await f.job(anchor(4));
  f.accounts[1]!.allowStorage = true;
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
