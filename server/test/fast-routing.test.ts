import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { DEFAULT_FORMAT } from '../src/tts/formats.ts';
import {
  ManagedTtsRouter, type ManagedRoutingAccount, type ManagedRoutingGroup, type ManagedRoutingVoice,
  type ManagedSpeakRequest,
} from '../src/tts/managed-router.ts';
import { TtsProviderError, type SynthesisResult } from '../src/tts/provider.ts';

const START = Date.parse('2026-04-03T10:00:00Z');
const audio: SynthesisResult = { audio: Buffer.from('audio'), contentType: 'audio/x-wav', provider: 'mock' };
const request: ManagedSpeakRequest = {
  voiceId: 'group:fast', bookId: 'book', userId: 'reader', text: '示例文本',
  format: DEFAULT_FORMAT, rate: 1, beforeAttempt: () => {},
};

function fixture(t: TestContext, ids = ['a', 'b']) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const accounts = new Map(ids.map((id): [string, ManagedRoutingAccount] => [id, {
    id, enabled: true, local: false, connectionKey: `private-${id}`, billing: 'auto', maxConcurrency: 1,
  }]));
  const voices = new Map(ids.map((id): [string, ManagedRoutingVoice] => [`voice-${id}`, {
    id: `voice-${id}`, label: id, provider: 'mock', providerVoiceId: `provider-${id}`,
    accountId: id, visibility: 'standalone', enabled: true, gender: 'neutral', language: 'zh-CN', formats: [DEFAULT_FORMAT],
  }]));
  const group: ManagedRoutingGroup = {
    id: request.voiceId, listed: true, enabled: true, routing: 'fast',
    members: [...voices.keys()].map((voiceId) => ({ voiceId, weight: 1 })),
  };
  const grants = new Set(ids);
  const clock = { now: START };
  const calls: string[] = [];
  const texts: string[] = [];
  const settings = {
    listRoutingAccounts: () => [...accounts.values()],
    getRoutingVoice: (id: string) => voices.get(id),
    getRoutingGroup: (id: string) => id === group.id ? group : null,
    canSendBook: (bookId: string, accountId: string) => bookId === 'book' && grants.has(accountId),
  };
  const makeRouter = (onSynthesize?: (account: ManagedRoutingAccount, text: string) => Promise<SynthesisResult>) => (
    new ManagedTtsRouter(db, settings, {
      now: () => clock.now,
      async synthesize(account, input) {
        calls.push(input.voice.id);
        texts.push(input.text);
        return onSynthesize ? onSynthesize(account, input.text) : audio;
      },
    })
  );
  return { db, accounts, voices, group, clock, calls, texts, makeRouter };
}

const errorCode = (code: string) => (error: unknown) =>
  error instanceof Error && 'code' in error && (error as { code: string }).code === code;

test('fast picks the lowest rolling latency and respects real sample expiry', async t => {
  const f = fixture(t);
  let latencies: Record<string, number> = { a: 100, b: 30 };
  const router = f.makeRouter(async (account) => {
    f.clock.now += latencies[account.id];
    return audio;
  });
  await router.speak({ ...request, voiceId: 'voice-a' });
  await router.speak({ ...request, voiceId: 'voice-b' });
  f.calls.length = 0;
  assert.equal((await router.speak(request)).actualVoiceId, 'voice-b');
  assert.deepEqual(f.calls, ['voice-b']);
  f.clock.now += 25 * 60 * 60_000;
  latencies = { a: 20, b: 200 };
  f.calls.length = 0;
  assert.equal((await router.speak(request)).actualVoiceId, 'voice-a', 'expired samples are not reused');
  for (let index = 0; index < 4; index++) await router.speak(request);
  assert.ok(f.calls.includes('voice-b'), 'the expired candidate is explored again within a bounded run');
});

test('fast rotates unsampled candidates and then uses the fresh rolling samples', async t => {
  const f = fixture(t, ['a', 'b', 'c']);
  const latencies: Record<string, number> = { a: 100, b: 10, c: 50 };
  const router = f.makeRouter(async (account) => {
    f.clock.now += latencies[account.id];
    return audio;
  });
  const chosen = [];
  for (let index = 0; index < 4; index++) chosen.push((await router.speak(request)).actualVoiceId);
  assert.deepEqual(chosen, ['voice-a', 'voice-b', 'voice-c', 'voice-b']);
});

test('fast bounds exploration of a failing unsampled account instead of retrying it every time', async t => {
  const f = fixture(t);
  const router = f.makeRouter(async (account) => {
    if (account.id === 'b') throw new TtsProviderError('unavailable');
    f.clock.now += 50;
    return audio;
  });
  await router.speak({ ...request, voiceId: 'voice-a' });
  f.calls.length = 0;
  for (let index = 0; index < 12; index++) {
    assert.equal((await router.speak(request)).actualVoiceId, 'voice-a');
    f.clock.now += 16_000;
  }
  const badCalls = f.calls.filter((voiceId) => voiceId === 'voice-b').length;
  const goodCalls = f.calls.filter((voiceId) => voiceId === 'voice-a').length;
  assert.ok(badCalls >= 1, 'the unsampled account gets a bounded trial');
  assert.ok(badCalls <= 3, `expected bounded exploration, got ${badCalls} probes`);
  assert.ok(goodCalls > badCalls, 'known rolling samples remain the default route');
});

test('fast avoids a failing account after cooldown until its exploration slot returns', async t => {
  const f = fixture(t, ['a', 'b', 'c']);
  const router = f.makeRouter(async (account) => {
    if (account.id === 'b') throw new TtsProviderError('unavailable');
    f.clock.now += account.id === 'c' ? 20 : 50;
    return audio;
  });
  await router.speak({ ...request, voiceId: 'voice-a' });
  f.calls.length = 0;
  assert.equal((await router.speak(request)).actualVoiceId, 'voice-c');
  assert.deepEqual(f.calls, ['voice-b', 'voice-c']);
  f.calls.length = 0;
  f.clock.now += 16_000;
  for (let index = 0; index < 3; index++) {
    assert.equal((await router.speak(request)).actualVoiceId, 'voice-c');
    f.clock.now += 16_000;
  }
  assert.deepEqual(f.calls, ['voice-c', 'voice-c', 'voice-c'], 'cooldown recovery does not retry the bad account every time');
  await router.speak(request);
  assert.deepEqual(f.calls, ['voice-c', 'voice-c', 'voice-c', 'voice-b', 'voice-c']);
});

test('fast uses the real request text for exploration without extra provider probes', async t => {
  const f = fixture(t);
  const router = f.makeRouter(async (account) => {
    f.clock.now += account.id === 'a' ? 20 : 80;
    return audio;
  });
  await router.speak({ ...request, voiceId: 'voice-a' });
  f.calls.length = 0;
  f.texts.length = 0;
  const inputs = ['短', '长'.repeat(180), '中等长度文本'];
  for (const text of inputs) await router.speak({ ...request, text });
  assert.deepEqual(f.texts, inputs);
  assert.equal(f.calls.length, inputs.length);
  assert.equal(f.calls[0], 'voice-b');
  assert.ok(f.calls.slice(1).every((voiceId) => voiceId === 'voice-a'));
});

test('fast keeps held voice preferences and free-only account constraints', async t => {
  const f = fixture(t);
  f.accounts.get('a')!.free = true;
  f.accounts.get('a')!.connection = { provider: 'fish', model: 's3-pro' };
  f.voices.get('voice-a')!.provider = 'fish';
  const router = f.makeRouter(async (account) => {
    f.clock.now += account.id === 'a' ? 10 : 40;
    return audio;
  });
  await router.speak({ ...request, voiceId: 'voice-b' });
  f.calls.length = 0;
  assert.equal((await router.speak(request)).actualVoiceId, 'voice-b', 'paid model on a free-only account is excluded');
  assert.deepEqual(f.calls, ['voice-b']);
  f.accounts.get('a')!.connection = { provider: 'fish', model: 's3-pro-free' };
  const fixed = await router.speak({ ...request, castAssigned: true, preferredVoiceId: 'voice-a', keepVoice: true });
  assert.equal(fixed.actualVoiceId, 'voice-a', 'free model remains eligible and can be pinned');
  f.accounts.get('a')!.connection = { provider: 'fish', model: 's3-pro' };
  f.calls.length = 0;
  await assert.rejects(router.speak({ ...request, castAssigned: true, preferredVoiceId: 'voice-a', keepVoice: true }),
    errorCode('no_candidate'));
  assert.deepEqual(f.calls, [], 'a pinned paid voice never falls back to another voice');
});
