import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_FORMAT, TTS_STREAM_CONTENT_TYPE, TTS_STREAM_FORMAT } from '../src/tts/formats.ts';
import {
  AzureTtsProvider, providerForAccount, supportsNativeStream, synthesizeStreamForAccount, TtsProviderError,
  type SynthesisRequest,
} from '../src/tts/provider.ts';

const connection = { provider: 'azure', region: 'testregion', apiKey: 'test-key' } as const;
const request: SynthesisRequest = {
  text: '<测试>', rate: 1.25, format: TTS_STREAM_FORMAT,
  voice: {
    id: 'test', label: 'Test', provider: 'azure', providerVoiceId: 'zh-CN-TestNeural',
    language: 'zh-CN', gender: 'neutral', enabled: true, formats: [DEFAULT_FORMAT],
  },
};

const failsWith = (code: TtsProviderError['code']) => (error: unknown) =>
  error instanceof TtsProviderError && error.code === code && error.uncertain;

function upstream() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let canceled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(control) { controller = control; },
    cancel() { canceled = true; },
  });
  return { stream, controller, get canceled() { return canceled; } };
}

test('managed providers expose native streaming only for Azure', () => {
  assert.equal(supportsNativeStream(providerForAccount(connection)), true);
  for (const provider of ['fish', 'speechify'] as const) {
    const adapter = providerForAccount({ provider, apiKey: 'test-key', model: 'test-model' });
    assert.equal(adapter.id, provider);
    assert.equal(supportsNativeStream(adapter), false);
  }
});

test('Azure returns raw PCM as each chunk arrives with server-owned metadata', { timeout: 2000 }, async (t) => {
  const body = upstream();
  const fetch = t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    assert.equal(url, 'https://testregion.tts.speech.microsoft.com/cognitiveservices/v1');
    assert.equal(options.redirect, 'error');
    assert.equal(options.method, 'POST');
    const headers = new Headers(options.headers);
    assert.equal(headers.get('Ocp-Apim-Subscription-Key'), connection.apiKey);
    assert.equal(headers.get('X-Microsoft-OutputFormat'), TTS_STREAM_FORMAT);
    assert.match(String(options.body), /&lt;测试&gt;/u);
    return new Response(body.stream, { headers: { 'Content-Type': 'audio/provider-specific', 'X-Upstream': 'private' } });
  });
  const result = await synthesizeStreamForAccount(connection, request);
  assert.deepEqual(Object.keys(result).sort(), ['contentType', 'provider', 'stream']);
  assert.equal(result.contentType, TTS_STREAM_CONTENT_TYPE);
  assert.equal(result.provider, 'azure');
  const reader = result.stream.getReader();
  // Fetch chunks may split a 16-bit sample across boundaries.
  body.controller.enqueue(Uint8Array.of(1));
  assert.deepEqual(await reader.read(), { done: false, value: Uint8Array.of(1) });
  body.controller.enqueue(Uint8Array.of(2, 3, 4));
  body.controller.close();
  assert.deepEqual(await reader.read(), { done: false, value: Uint8Array.of(2, 3, 4) });
  assert.equal((await reader.read()).done, true);
  assert.equal(fetch.mock.callCount(), 1);
});

test('stream and buffered Azure requests enforce their format and provider before fetching', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected fetch'); });
  const azure = new AzureTtsProvider({ azureSpeechKey: connection.apiKey, azureSpeechRegion: connection.region });
  await assert.rejects(azure.synthesize(request), /unsupported format/);
  await assert.rejects(azure.synthesizeStream({ ...request, format: DEFAULT_FORMAT }), /unsupported Azure stream request/);
  await assert.rejects(synthesizeStreamForAccount({ provider: 'mock' }, request), /stream synthesis requires Azure/);
  assert.equal(fetch.mock.callCount(), 0);
});

test('Azure stops the source on cancellation and enforces the same 90-second deadline after headers', async (t) => {
  const timeout = new AbortController();
  const body = upstream();
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    assert.equal(ms, 90_000);
    return timeout.signal;
  });
  const abort = new AbortController();
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(body.stream, { headers: { 'content-type': 'audio/raw' } }));
  const { stream } = await synthesizeStreamForAccount(connection, request, abort.signal);
  const reader = stream.getReader();
  const pending = reader.read();
  timeout.abort();
  await assert.rejects(pending, failsWith('timeout'));
  assert.equal(body.canceled, true);
  assert.equal(fetch.mock.callCount(), 1);
});

test('Azure propagates caller abort and consumer cancellation to the response body', async (t) => {
  const first = upstream();
  const second = upstream();
  const bodies = [first, second];
  t.mock.method(globalThis, 'fetch', async () => new Response(bodies.shift()!.stream, { headers: { 'content-type': 'audio/raw' } }));
  const abort = new AbortController();
  const { stream } = await synthesizeStreamForAccount(connection, request, abort.signal);
  const pending = stream.getReader().read();
  const reason = new Error('caller stopped');
  abort.abort(reason);
  await assert.rejects(pending, (error) => error === reason);
  assert.equal(first.canceled, true);

  const next = await synthesizeStreamForAccount(connection, request);
  await next.stream.cancel();
  assert.equal(second.canceled, true);
});

test('Azure rejects empty, incomplete, oversized and interrupted PCM', async (t) => {
  for (const example of [
    { name: 'empty', chunks: [], failure: 'invalid_output' },
    { name: 'partial sample', chunks: [Uint8Array.of(1)], failure: 'invalid_output' },
    { name: 'over limit', chunks: [new Uint8Array(16 * 1024 * 1024 + 2)], failure: 'invalid_output' },
    { name: 'upstream I/O error', chunks: [], failure: 'unavailable' },
  ] as const) {
    await t.test(example.name, async (sub) => {
      const body = upstream();
      sub.mock.method(globalThis, 'fetch', async () => new Response(body.stream, { headers: { 'content-type': 'audio/raw' } }));
      const { stream } = await synthesizeStreamForAccount(connection, request);
      for (const chunk of example.chunks) body.controller.enqueue(chunk);
      if (example.failure === 'unavailable') body.controller.error(new Error('private upstream detail'));
      else body.controller.close();
      await assert.rejects(async () => { for await (const _chunk of stream) { /* drain */ } }, failsWith(example.failure));
    });
  }
});
