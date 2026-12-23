import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_FORMAT, TTS_STREAM_FORMAT } from '../src/tts/formats.ts';
import { AzureTtsProvider, TtsProviderError } from '../src/tts/provider.ts';
import { fetchAudio, MIN_RETRY_DELAY_MS, parseRetryAfter, readAudio } from '../src/tts/transport.ts';
import { buildSineWav } from '../src/tts/wav.ts';

const audioRequest = {
  text: '测试', rate: 1, format: 'audio-24khz-96kbitrate-mono-mp3',
  voice: { id: 'voice', label: 'Voice', provider: 'azure' as const, providerVoiceId: 'zh-CN-Test', language: 'zh-CN',
    gender: 'neutral' as const, enabled: true, formats: [DEFAULT_FORMAT] },
};
const streamRequest = { ...audioRequest, format: TTS_STREAM_FORMAT };
const provider = () => new AzureTtsProvider({ azureSpeechKey: 'test-placeholder', azureSpeechRegion: 'testregion' });

function mp3Frame(): Buffer {
  const frame = Buffer.alloc(417);
  frame.set([0xff, 0xfb, 0x90, 0x00]);
  return frame;
}

test('R5 parses missing, zero, past, invalid and future Retry-After values and keeps a local minimum delay', async (t) => {
  const now = Date.parse('2026-05-01T00:00:00Z');
  assert.deepEqual(parseRetryAfter(null, now), { kind: 'missing' });
  assert.deepEqual(parseRetryAfter('', now), { kind: 'invalid' });
  assert.deepEqual(parseRetryAfter('not-a-date', now), { kind: 'invalid' });
  assert.deepEqual(parseRetryAfter('0', now), { kind: 'zero', retryAt: new Date(now + MIN_RETRY_DELAY_MS).toISOString() });
  assert.deepEqual(parseRetryAfter(new Date(now - 5_000).toUTCString(), now),
    { kind: 'past', retryAt: new Date(now + MIN_RETRY_DELAY_MS).toISOString() });
  assert.deepEqual(parseRetryAfter('5', now), { kind: 'future', retryAt: new Date(now + 5_000).toISOString() });
  assert.deepEqual(parseRetryAfter(new Date(now + 9_000).toUTCString(), now),
    { kind: 'future', retryAt: new Date(now + 9_000).toISOString() });

  t.mock.timers.enable({ apis: ['Date'], now });
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 429, headers: { 'Retry-After': '0' } }));
  await assert.rejects(fetchAudio('https://provider.invalid', { method: 'POST' }), (error) => {
    assert.ok(error instanceof TtsProviderError && error.code === 'rate_limit');
    assert.equal(error.retryAfter?.kind, 'zero');
    assert.equal(error.retryAt, new Date(now + MIN_RETRY_DELAY_MS).toISOString());
    return true;
  });
  assert.equal(fetch.mock.callCount(), 1);
  const missing = t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 429, headers: { 'Retry-After': 'invalid' } }));
  await assert.rejects(fetchAudio('https://provider.invalid', { method: 'POST' }), (error) => {
    assert.ok(error instanceof TtsProviderError && error.code === 'rate_limit');
    assert.equal(error.retryAfter?.kind, 'invalid');
    assert.equal(error.retryAt, undefined);
    return true;
  });
  assert.equal(missing.mock.callCount(), 1);
  t.mock.timers.reset();
});

test('R3 distinguishes definite non-delivery from post-dispatch uncertainty', async (t) => {
  const dns = t.mock.method(globalThis, 'fetch', async () => {
    throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
  });
  await assert.rejects(fetchAudio('https://provider.invalid', { method: 'POST' }), (error) => {
    assert.ok(error instanceof TtsProviderError);
    assert.equal(error.code, 'unavailable');
    assert.equal(error.uncertain, false);
    assert.equal(error.delivery, 'not_sent');
    assert.equal(error.scope, 'network');
    assert.equal(error.detail, 'dns');
    assert.equal(error.status, undefined);
    return true;
  });
  assert.equal(dns.mock.callCount(), 1);

  for (const failure of [
    Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }),
    new TypeError('socket closed after request'),
  ]) {
    t.mock.method(globalThis, 'fetch', async () => { throw failure; });
    await assert.rejects(fetchAudio('https://provider.invalid', { method: 'POST' }), (error) => {
      assert.ok(error instanceof TtsProviderError);
      assert.equal(error.code, 'unavailable');
      assert.equal(error.uncertain, true);
      assert.equal(error.delivery, 'unknown');
      assert.equal(error.detail, failure.cause ? 'connection_reset' : 'network');
      return true;
    });
  }
});

test('R4 classifies input, voice, model, account and provider rejections with local scopes', async (t) => {
  const cases: Array<{ response: Response; provider?: 'fish' | 'speechify'; code: string; scope: string; delivery: string; uncertain: boolean }> = [
    { response: Response.json({ code: 'invalid_phoneme' }, { status: 422 }), provider: 'fish',
      code: 'pronunciation_unsupported', scope: 'input', delivery: 'rejected', uncertain: false },
    { response: Response.json({ code: 'invalid_pronunciation' }, { status: 400 }), provider: 'speechify',
      code: 'pronunciation_unsupported', scope: 'input', delivery: 'rejected', uncertain: false },
    { response: Response.json({ error: { code: 'voice_not_found' } }, { status: 400 }), provider: 'fish',
      code: 'voice_unavailable', scope: 'voice', delivery: 'rejected', uncertain: false },
    { response: Response.json({ detail: { code: 'model_not_found' } }, { status: 422 }), provider: 'fish',
      code: 'model_unavailable', scope: 'model', delivery: 'rejected', uncertain: false },
    { response: Response.json({ code: 'invalid_text' }, { status: 400 }), provider: 'fish',
      code: 'invalid_input', scope: 'input', delivery: 'rejected', uncertain: false },
    { response: Response.json({ code: 'unrecognized_4xx_code' }, { status: 400 }), provider: 'fish',
      code: 'invalid_input', scope: 'input', delivery: 'rejected', uncertain: false },
    { response: Response.json({ code: 'unrecognized_4xx_code' }, { status: 404 }), provider: 'fish',
      code: 'invalid_request', scope: 'input', delivery: 'rejected', uncertain: false },
    { response: Response.json({ code: 'invalid_phoneme' }, { status: 400 }), provider: 'speechify',
      code: 'invalid_input', scope: 'input', delivery: 'rejected', uncertain: false },
    { response: new Response('', { status: 401 }), code: 'auth', scope: 'account', delivery: 'rejected', uncertain: false },
    { response: new Response('', { status: 402 }), code: 'quota', scope: 'account', delivery: 'rejected', uncertain: false },
    { response: new Response('', { status: 429 }), code: 'rate_limit', scope: 'account', delivery: 'rejected', uncertain: false },
    { response: new Response('', { status: 502 }), code: 'unavailable', scope: 'provider', delivery: 'unknown', uncertain: true },
    { response: new Response('', { status: 504 }), code: 'timeout', scope: 'network', delivery: 'unknown', uncertain: true },
  ];
  for (const entry of cases) {
    t.mock.method(globalThis, 'fetch', async () => entry.response);
    await assert.rejects(fetchAudio('https://provider.invalid', { method: 'POST' }, undefined, undefined, entry.provider),
      (error) => {
        assert.ok(error instanceof TtsProviderError);
        assert.equal(error.code, entry.code);
        assert.equal(error.scope, entry.scope);
        assert.equal(error.delivery, entry.delivery);
        assert.equal(error.uncertain, entry.uncertain);
        return true;
      });
  }
});

test('V5 rejects HTML, JSON, empty, truncated and mismatched audio with HTTP 200', async (t) => {
  const responses = [
    new Response('<!DOCTYPE html><html><body>login</body></html>', { status: 200, headers: { 'content-type': 'text/html' } }),
    new Response('<!DOCTYPE html><html></html>', { status: 200, headers: { 'content-type': 'audio/mpeg' } }),
    new Response(JSON.stringify({ error: 'not audio' }), { status: 200, headers: { 'content-type': 'audio/mpeg' } }),
    new Response('', { status: 200, headers: { 'content-type': 'audio/mpeg' } }),
    new Response(Uint8Array.of(0xff, 0xfb), { status: 200, headers: { 'content-type': 'audio/mpeg' } }),
    new Response(Uint8Array.of(0xff, 0xfb, 0x90, 0x00), { status: 200, headers: { 'content-type': 'audio/mpeg' } }),
    new Response(JSON.stringify({ audio: 'missing' }), { status: 200, headers: { 'content-type': 'application/json' } }),
    new Response(Uint8Array.from(mp3Frame()), { status: 200 }),
  ];
  const fetch = t.mock.method(globalThis, 'fetch', async () => responses.shift()!);
  for (let count = 1; responses.length; count++) {
    await assert.rejects(provider().synthesize(audioRequest), (error) => {
      assert.ok(error instanceof TtsProviderError);
      assert.equal(error.code, 'invalid_output');
      assert.equal(error.uncertain, true);
      return true;
    });
    assert.equal(fetch.mock.callCount(), count);
  }

  const validMp3 = mp3Frame();
  t.mock.method(globalThis, 'fetch', async () => new Response(Uint8Array.from(validMp3), { status: 200, headers: { 'content-type': 'application/octet-stream' } }));
  const result = await provider().synthesize(audioRequest);
  assert.equal(result.contentType, 'audio/mpeg');
  assert.deepEqual(result.audio, validMp3);

  const wav = Buffer.from(buildSineWav({ sampleRate: 24_000, durationMs: 20, frequencyHz: 220 }));
  const truncated = Buffer.from(wav);
  truncated.writeUInt32LE(truncated.length * 2, 40);
  t.mock.method(globalThis, 'fetch', async () => new Response(Uint8Array.from(truncated), { headers: { 'content-type': 'audio/wav' } }));
  await assert.rejects(provider().synthesize({ ...audioRequest, format: DEFAULT_FORMAT }),
    (error) => error instanceof TtsProviderError && error.code === 'invalid_output');

  t.mock.method(globalThis, 'fetch', async () => new Response(Uint8Array.from(wav), { headers: { 'content-type': 'application/octet-stream' } }));
  const wavResult = await provider().synthesize({ ...audioRequest, format: DEFAULT_FORMAT });
  assert.deepEqual(wavResult.audio, wav);

  const missingHeader = new Response(wav);
  await assert.rejects(readAudio(missingHeader, 'wav'), (error) => error instanceof TtsProviderError && error.code === 'invalid_output');
});

test('V5 validates PCM stream content type and rejects textual bodies while accepting generic binary', async (t) => {
  const responses = [
    new Response('<html></html>', { headers: { 'content-type': 'text/html' } }),
    new Response('{"error":"x"}', { headers: { 'content-type': 'application/json' } }),
    new Response(Uint8Array.of(1, 2)),
  ];
  t.mock.method(globalThis, 'fetch', async () => responses.shift()!);
  await assert.rejects(provider().synthesizeStream(streamRequest),
    (error) => error instanceof TtsProviderError && error.code === 'invalid_output');
  await assert.rejects(provider().synthesizeStream(streamRequest),
    (error) => error instanceof TtsProviderError && error.code === 'invalid_output');
  await assert.rejects(provider().synthesizeStream(streamRequest),
    (error) => error instanceof TtsProviderError && error.code === 'invalid_output');

  const html = '<!DOCTYPE html><html><body>bad gateway</body></html>';
  t.mock.method(globalThis, 'fetch', async () => new Response(html, { headers: { 'content-type': 'application/octet-stream' } }));
  const textual = await provider().synthesizeStream(streamRequest);
  await assert.rejects(new Response(textual.stream).arrayBuffer(),
    (error) => error instanceof TtsProviderError && error.code === 'invalid_output');

  t.mock.method(globalThis, 'fetch', async () => new Response(Uint8Array.of(1, 0, 2, 0), {
    headers: { 'content-type': 'application/octet-stream' },
  }));
  const valid = await provider().synthesizeStream(streamRequest);
  assert.deepEqual(await new Response(valid.stream).bytes(), Uint8Array.of(1, 0, 2, 0));
});
