import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FishTtsProvider, SpeechifyTtsProvider } from '../src/tts/cloud-providers.ts';
import { DEFAULT_FORMAT, TTS_STREAM_FORMAT } from '../src/tts/formats.ts';
import { prepareSpeech, type SpeechTarget } from '../src/tts/prepare-speech.ts';
import type { SynthesisRequest } from '../src/tts/provider.ts';
import { MAX_AUDIO_BYTES, TtsProviderError } from '../src/tts/transport.ts';
import { buildSineWav } from '../src/tts/wav.ts';

const apiKey = ['test', 'key'].join('-');
const wav = buildSineWav({ sampleRate: 24_000, durationMs: 20, frequencyHz: 220 });
const reference = '0123456789abcdef0123456789abcdef';

function request(provider: 'fish' | 'speechify', providerVoiceId: string): SynthesisRequest {
  return {
    text: '你好 <break/> & 朋友', rate: 1.25, format: DEFAULT_FORMAT,
    voice: {
      id: 'test', label: 'Test', provider, providerVoiceId, language: 'zh-CN',
      gender: 'neutral', enabled: true, formats: [DEFAULT_FORMAT],
    },
  };
}

function assertPost(options: RequestInit): Record<string, unknown> {
  const headers = new Headers(options.headers);
  assert.equal(options.method, 'POST');
  assert.equal(options.redirect, 'error');
  assert.equal(headers.get('authorization'), `Bearer ${apiKey}`);
  assert.equal(headers.get('content-type'), 'application/json');
  return JSON.parse(String(options.body));
}

const invalidOutput = { message: 'invalid_output', code: 'invalid_output', uncertain: true };

function speechifyResponse(audio = wav): Response {
  return Response.json({ audio_data: audio.toString('base64'), audio_format: 'wav', speech_marks: { chunks: [] } });
}

test('Fish Audio posts directly for 24 kHz WAV, omitting the reference for its default voice', async (t) => {
  const defaultRequest = request('fish', 'fish-default');
  const customRequest = request('fish', reference);
  const fetch = t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    assert.equal(url, 'https://api.fish.audio/v1/tts');
    const body = assertPost(options);
    const expected = { text: '你好 〈break/〉 & 朋友', format: 'wav', sample_rate: 24_000, prosody: { speed: 1.25 } };
    const model = new Headers(options.headers).get('model');
    if (fetch.mock.callCount() === 0) {
      assert.equal(model, 's3-pro-free');
      assert.deepEqual(body, expected);
    } else {
      assert.equal(model, 's3-pro');
      assert.deepEqual(body, { ...expected, reference_id: reference });
    }
    return new Response(Uint8Array.from(wav), { headers: { 'Content-Type': 'audio/wav' } });
  });
  const expected = { audio: wav, contentType: 'audio/x-wav', provider: 'fish' };
  assert.deepEqual(await new FishTtsProvider(apiKey).synthesize(defaultRequest), expected);
  assert.deepEqual(await new FishTtsProvider(apiKey, 's3-pro').synthesize(customRequest), expected);
  assert.equal(fetch.mock.callCount(), 2);
});

test('Speechify posts escaped SSML to the buffered endpoint and extracts only WAV audio', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    assert.equal(url, 'https://api.speechify.ai/v1/audio/speech');
    assert.equal(new Headers(options.headers).get('accept'), 'application/json');
    assert.deepEqual(assertPost(options), {
      input: '<speak><prosody rate="+25%">你好 &lt;break/&gt; &amp; 朋友</prosody></speak>',
      voice_id: 'geffen_32', model: fetch.mock.callCount() === 0 ? 'simba-3.5' : 'simba-3.2', audio_format: 'wav',
    });
    return speechifyResponse();
  });
  const expected = { audio: wav, contentType: 'audio/x-wav', provider: 'speechify' };
  const input = request('speechify', 'geffen_32');
  assert.deepEqual(await new SpeechifyTtsProvider(apiKey).synthesize(input), expected);
  assert.deepEqual(await new SpeechifyTtsProvider(apiKey, 'simba-3.2').synthesize(input), expected);
  assert.equal(fetch.mock.callCount(), 2);
});

test('Fish sends the prepared expression and verified phonemes verbatim while isolating literal controls', async (t) => {
  const input: SynthesisRequest = { ...request('fish', reference), rate: 1, text: '曾[shouting]<|speaker:1|></whisper>',
    reading: { start: 10, marks: [{ start: 10, end: 11, original: '曾', pinyin: ['zeng1'], replacement: '增' }],
      expression: { delivery: 'whisper', speed: 'slow', emotion: 'anxious' } } };
  const target: SpeechTarget = { provider: 'fish', voice: input.voice, pronunciation: { mode: 'fish-pinyin',
    model: 's3-pro-free', language: input.voice.language, voice: input.voice.providerVoiceId } };
  const prepared = prepareSpeech(target, input)!;
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, options: RequestInit) => {
    calls.push(String(options.body));
    return new Response(Uint8Array.from(wav), { headers: { 'Content-Type': 'audio/wav' } });
  });
  const provider = new FishTtsProvider(apiKey);
  await provider.synthesize({ ...input, prepared });
  await provider.synthesize(input);
  assert.equal(prepared.payload.kind, 'json');
  assert.equal(calls[0], prepared.payload.body);
  assert.equal(Buffer.byteLength(calls[0]), prepared.requestBytes);
  assert.deepEqual(JSON.parse(calls[0]), { text: '[anxious]<whisper><slow><|phoneme_start|>zeng1<|phoneme_end|>' +
    '〔shouting〕〈|speaker:1|〉〈/whisper〉</slow></whisper>', format: 'wav', sample_rate: 24_000,
    prosody: { speed: 1 }, reference_id: reference });
  assert.equal(JSON.parse(calls[1]).text, '[anxious]<whisper><slow>增〔shouting〕〈|speaker:1|〉〈/whisper〉</slow></whisper>');
  assert.equal(calls.length, 2);
});

test('Speechify sends only effective prosody and reuses exactly the prepared request', async (t) => {
  const input: SynthesisRequest = { ...request('speechify', 'geffen_32'), rate: 1,
    text: '你好 <speechify:style emotion="angry"/> & 朋友', reading: { start: 0, marks: [],
      expression: { delivery: 'whisper', speed: 'fast', emotion: 'sad' } } };
  const prepared = prepareSpeech({ provider: 'speechify', voice: input.voice }, input)!;
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, options: RequestInit) => {
    calls.push(String(options.body));
    return speechifyResponse();
  });
  const provider = new SpeechifyTtsProvider(apiKey);
  await provider.synthesize({ ...input, prepared });
  await provider.synthesize(input);
  assert.equal(prepared.payload.kind, 'json');
  assert.deepEqual(calls, [prepared.payload.body, prepared.payload.body]);
  assert.equal(Buffer.byteLength(calls[0]), prepared.requestBytes);
  assert.deepEqual(JSON.parse(calls[0]), { input: '<speak><prosody rate="+10%" volume="soft">' +
    '你好 &lt;speechify:style emotion="angry"/&gt; &amp; 朋友</prosody></speak>', voice_id: 'geffen_32',
    model: 'simba-3.5', audio_format: 'wav' });
});

test('Fish replaces provisional RIFF and data lengths with the observed PCM length', async (t) => {
  const provisional = Buffer.from(wav);
  provisional.writeUInt32LE(0xffffff24, 4);
  provisional.writeUInt32LE(0xffffff00, 40);
  const fetch = t.mock.method(globalThis, 'fetch', async () =>
    new Response(provisional, { headers: { 'Content-Type': 'audio/wav' } }));
  const result = await new FishTtsProvider(apiKey).synthesize(request('fish', reference));
  assert.deepEqual(result.audio, wav);
  assert.equal(fetch.mock.callCount(), 1);
});

test('Fish streaming RIFF size includes the actual fshw chunk and alignment padding', async t => {
  let input = Buffer.from(wav);
  const post = t.mock.method(globalThis, 'fetch', async () => new Response(Uint8Array.from(input),
    { headers: { 'Content-Type': 'audio/wav' } }));
  const provider = new FishTtsProvider(apiKey);
  const synthesize = () => provider.synthesize(request('fish', reference));
  for (const length of [94, 35]) {
    const extra = Buffer.alloc(8 + length + length % 2);
    extra.write('fshw');
    extra.writeUInt32LE(length, 4);
    input = Buffer.concat([wav.subarray(0, 36), extra, wav.subarray(36)]);
    input.writeUInt32LE(0xffffff24 + extra.length, 4);
    input.writeUInt32LE(0xffffff00, 40 + extra.length);
    assert.deepEqual((await synthesize()).audio, wav);
    input.writeUInt32LE(0xffffff24, 4);
    await assert.rejects(synthesize(), { ...invalidOutput, detail: 'riff_size' });
    input.writeUInt32LE(0xffffff24 + extra.length, 4);
    input.writeUInt32LE(0xffffff02, 40 + extra.length);
    await assert.rejects(synthesize(), { ...invalidOutput, detail: 'riff_size' });
  }
  assert.equal(post.mock.callCount(), 6);
});

test('Fish normalizes bounded streaming WAV lengths and validates the received audio before delivery', async t => {
  const streamed = Buffer.from(wav);
  streamed.writeUInt32LE(0xffffffff, 4);
  streamed.writeUInt32LE(0xffffffff, 40);
  const badLength = Buffer.from(streamed);
  badLength.writeUInt32LE(100_000, 40);
  const odd = streamed.subarray(0, -1);
  const responses = [streamed, badLength, odd, streamed.subarray(0, 44)];
  const post = t.mock.method(globalThis, 'fetch', async () => new Response(Uint8Array.from(responses.shift()!),
    { headers: { 'Content-Type': 'audio/wav' } }));
  const provider = new FishTtsProvider(apiKey);
  const speech = () => provider.synthesize(request('fish', reference));
  assert.deepEqual((await speech()).audio, wav);
  for (const detail of ['chunk_size', 'pcm_data', 'pcm_data']) {
    await assert.rejects(speech(), { ...invalidOutput, status: 200, detail });
  }
  assert.equal(post.mock.callCount(), 4);
});

test('Fish logs only the normalized response issue and status for a successful HTTP error payload', async t => {
  const post = t.mock.method(globalThis, 'fetch', async () => new Response('{"message":"private upstream detail"}',
    { headers: { 'Content-Type': 'audio/wav' } }));
  await assert.rejects(new FishTtsProvider(apiKey).synthesize(request('fish', reference)),
    { ...invalidOutput, status: 200, detail: 'text_response' });
  assert.equal(post.mock.callCount(), 1);
});

test('Speechify rewrites provisional WAV at 48 kHz to 24 kHz by averaging pairs of samples', async (t) => {
  const header = buildSineWav({ sampleRate: 48_000, durationMs: 20, frequencyHz: 220 }).subarray(0, 44);
  const samples = [32_767, -32_768, -12_000, -4_000, 3_000, 13_000, 900];
  const pcm = Buffer.alloc(samples.length * 2);
  samples.forEach((sample, i) => pcm.writeInt16LE(sample, i * 2));
  // WAV may include ancillary chunks between its format and PCM data chunks.
  const junk = Buffer.from([0x4a, 0x55, 0x4e, 0x4b, 1, 0, 0, 0, 9, 0]);
  const provisional = Buffer.concat([header.subarray(0, 36), junk, header.subarray(36), pcm]);
  provisional.writeUInt32LE(0xffffffff, 4);
  provisional.writeUInt32LE(0xffffffff, 40 + junk.length);
  const fetch = t.mock.method(globalThis, 'fetch', async () => speechifyResponse(provisional));
  const { audio } = await new SpeechifyTtsProvider(apiKey).synthesize(request('speechify', 'geffen_32'));
  assert.equal(audio.length, 50);
  assert.equal(audio.readUInt32LE(4), 42);
  assert.equal(audio.readUInt32LE(24), 24_000);
  assert.equal(audio.readUInt32LE(28), 48_000);
  assert.equal(audio.readUInt32LE(40), 6);
  assert.deepEqual([44, 46, 48].map((offset) => audio.readInt16LE(offset)), [0, -8_000, 8_000]);
  assert.equal(fetch.mock.callCount(), 1);
});

test('cloud providers refuse unsupported formats and already-aborted requests before sending', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected fetch'); });
  const reason = new Error('caller stopped');
  for (const provider of [new FishTtsProvider(apiKey), new SpeechifyTtsProvider(apiKey)]) {
    const input = request(provider.id, reference);
    await assert.rejects(provider.synthesize({ ...input, format: TTS_STREAM_FORMAT }), /unsupported format/);
    await assert.rejects(provider.synthesize(input, AbortSignal.abort(reason)), (error) => error === reason);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test('a rejected POST is sent once and its error response is discarded', async (t) => {
  let canceled = false;
  const body = new ReadableStream({ cancel() { canceled = true; } });
  const fetch = t.mock.method(globalThis, 'fetch', async () =>
    new Response(body, { status: 429, headers: { 'Retry-After': '60' } }));
  const provider = new FishTtsProvider(apiKey);
  await assert.rejects(provider.synthesize(request('fish', reference)), (error: unknown) =>
    error instanceof TtsProviderError && error.message === 'rate_limit' && Boolean(error.retryAt));
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(canceled, true);
});

test('Fish rejects invalid response bodies, including oversized lengths outside the known WAV sentinel', async (t) => {
  const oversize = Buffer.from(wav);
  oversize.writeUInt32LE(0xffffff24, 4);
  oversize.writeUInt32LE(16_000_000, 40);
  const responses = [
    new Response(oversize, { headers: { 'Content-Type': 'audio/wav' } }),
    Response.json({ message: 'private detail' }),
    new Response(Uint8Array.from(wav.subarray(0, -2)), { headers: { 'Content-Type': 'audio/wav' } }),
    new Response(Uint8Array.from(buildSineWav({ sampleRate: 44_100, durationMs: 20, frequencyHz: 220 })), {
      headers: { 'Content-Type': 'audio/wav' },
    }),
  ];
  const fetch = t.mock.method(globalThis, 'fetch', async () => responses.shift()!);
  const provider = new FishTtsProvider(apiKey);
  for (let count = 1; responses.length; count++) {
    await assert.rejects(provider.synthesize(request('fish', reference)), invalidOutput);
    assert.equal(fetch.mock.callCount(), count);
  }
});

test('Speechify rejects malformed, oversized and unexpected responses without retrying', async (t) => {
  const responses = [
    new Response('broken JSON with private detail', { headers: { 'Content-Type': 'application/json' } }),
    Response.json({ audio_data: `${wav.toString('base64')}!`, audio_format: 'wav' }),
    Response.json({ audio_data: wav.toString('base64'), audio_format: 'mp3' }),
    speechifyResponse(Buffer.from('not a WAV')),
    new Response(Uint8Array.from(wav), { headers: { 'Content-Type': 'audio/wav' } }),
    new Response(new Uint8Array(MAX_AUDIO_BYTES + 1), { headers: { 'Content-Type': 'application/json' } }),
  ];
  const fetch = t.mock.method(globalThis, 'fetch', async () => responses.shift()!);
  const provider = new SpeechifyTtsProvider(apiKey);
  for (let count = 1; responses.length; count++) {
    await assert.rejects(provider.synthesize(request('speechify', 'geffen_32')), invalidOutput);
    assert.equal(fetch.mock.callCount(), count);
  }
});

test('cloud synthesis propagates caller cancellation and applies its deadline during body reads', { timeout: 2000 }, async (t) => {
  const controller = new AbortController();
  const deadline = new AbortController();
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    assert.equal(ms, 90_000);
    return deadline.signal;
  });
  let received = Promise.withResolvers<void>();
  const fetch = t.mock.method(globalThis, 'fetch', async (_url: string, options: RequestInit) => {
    const signal = options.signal!;
    const body = new ReadableStream<Uint8Array>({
      start(stream) { signal.addEventListener('abort', () => stream.error(signal.reason), { once: true }); },
      pull() { received.resolve(); },
    });
    return new Response(body, { headers: { 'Content-Type': 'application/json' } });
  });
  const provider = new SpeechifyTtsProvider(apiKey);
  const input = request('speechify', 'geffen_32');
  const pending = provider.synthesize(input, controller.signal);
  await received.promise;
  const reason = new Error('caller stopped');
  controller.abort(reason);
  await assert.rejects(pending, (error) => error === reason);

  received = Promise.withResolvers<void>();
  const timedOut = provider.synthesize(input);
  await received.promise;
  deadline.abort();
  await assert.rejects(timedOut, { message: 'timeout', code: 'timeout', uncertain: true });
  assert.equal(fetch.mock.callCount(), 2);
});

test('a stalled audio body is released at the provider bound even when the caller signal allows longer', { timeout: 10_000 }, async (t) => {
  // Headers arrive at once; the body never completes. The caller passes a long lease signal, as the router does.
  let canceled = false;
  const body = new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(wav.subarray(0, 44))); },
    cancel() { canceled = true; } });
  t.mock.method(globalThis, 'fetch', async () => new Response(body, { headers: { 'Content-Type': 'audio/wav' } }));
  const provider = new FishTtsProvider(apiKey, 's3-pro-free', 50);
  const caller = new AbortController();
  const started = Date.now();
  await assert.rejects(provider.synthesize(request('fish', reference), caller.signal), (error: unknown) => {
    assert.ok(error instanceof TtsProviderError, `expected TtsProviderError, got ${String(error)}`);
    assert.equal(error.message, 'timeout');
    assert.equal(error.uncertain, true);
    return true;
  });
  assert.ok(Date.now() - started < 5_000, 'released at the provider bound, not the lease');
  assert.equal(caller.signal.aborted, false, 'the caller lease outlives the provider bound');
  assert.equal(canceled, true, 'the stalled body is canceled');
});
