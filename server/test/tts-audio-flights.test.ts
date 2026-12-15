import assert from 'node:assert/strict';
import test from 'node:test';
import { AudioFlights } from '../src/tts/audio-flights.ts';
import type { ManagedSynthesisResult } from '../src/tts/managed-router.ts';
import type { SharedAudioKey } from '../src/tts/shared-audio.ts';

const key: SharedAudioKey = {
  book_id: 'book', content_version: 1, cast_revision_id: 'cast', chapter_ordinal: 1,
  source: 'text', start: 0, end: 3,
};

function audio(text: string): ManagedSynthesisResult {
  return { audio: Buffer.from(text), contentType: 'audio/x-wav', provider: 'mock',
    actualVoiceId: 'voice', accountId: 'account', storageAllowed: true };
}

function waiter(controller = new AbortController(), authorize: () => void = () => {}) {
  return { signal: controller.signal, authorize };
}

function deferred() {
  const result = Promise.withResolvers<void>();
  return { promise: result.promise, resolve: result.resolve };
}

test('same-channel calls share one dispatch while different channels stay independent', async () => {
  const flights = new AudioFlights();
  const gate = deferred();
  let liveCalls = 0;
  let backgroundCalls = 0;
  const generate = (channel: string) => async () => {
    if (channel === 'live') liveCalls++;
    else backgroundCalls++;
    await gate.promise;
    return audio(channel);
  };
  const live = Promise.all([
    flights.run(key, waiter(), generate('live'), { channel: 'live' }),
    flights.run(key, waiter(), generate('live'), 'live'),
  ]);
  const background = flights.run(key, waiter(), generate('background'), { channel: 'background' });
  await Promise.resolve();
  assert.equal(liveCalls, 1);
  assert.equal(backgroundCalls, 1);
  gate.resolve();
  const [liveResults, backgroundResult] = await Promise.all([live, background]);
  assert.deepEqual(liveResults.map(({ audio: bytes }) => bytes.toString()), ['live', 'live']);
  assert.equal(backgroundResult.audio.toString(), 'background');
});

test('variants within one channel do not merge incompatible targets', async () => {
  const flights = new AudioFlights();
  const gate = deferred();
  let calls = 0;
  const generate = (name: string) => async () => {
    calls++;
    await gate.promise;
    return audio(name);
  };
  const first = flights.run(key, waiter(), generate('first'), { channel: 'live', variant: 'voice-a' });
  const second = flights.run(key, waiter(), generate('second'), { channel: 'live', variant: 'voice-b' });
  await Promise.resolve();
  assert.equal(calls, 2);
  gate.resolve();
  assert.equal((await first).audio.toString(), 'first');
  assert.equal((await second).audio.toString(), 'second');
});

test('canceling all callers of one channel does not cancel another channel', async () => {
  const flights = new AudioFlights();
  const gate = deferred();
  const controller = new AbortController();
  const live = flights.run(key, waiter(controller), async (signal) => {
    await gate.promise;
    signal.throwIfAborted();
    return audio('live');
  }, { channel: 'live' });
  const background = flights.run(key, waiter(), async (signal) => {
    await gate.promise;
    signal.throwIfAborted();
    return audio('background');
  }, { channel: 'background' });
  const failed = assert.rejects(live, { name: 'AbortError' });
  controller.abort();
  gate.resolve();
  await failed;
  assert.equal((await background).audio.toString(), 'background');
});

test('one revoked waiter rejects independently while the other reader keeps the result', async () => {
  const flights = new AudioFlights();
  const gate = deferred();
  let calls = 0;
  let firstRevoked = false;
  const first = flights.run(key, waiter(undefined, () => { if (firstRevoked) throw new Error('access revoked'); }), async () => {
    calls++;
    await gate.promise;
    return audio('shared');
  }, { channel: 'live' });
  const second = flights.run(key, waiter(), async () => {
    calls++;
    await gate.promise;
    return audio('shared');
  }, { channel: 'live' });
  firstRevoked = true;
  gate.resolve();
  await assert.rejects(first, /access revoked/);
  assert.equal((await second).audio.toString(), 'shared');
  assert.equal(calls, 1);
});
