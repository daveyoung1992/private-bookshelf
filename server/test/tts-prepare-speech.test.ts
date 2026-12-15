import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_FORMAT, TTS_STREAM_FORMAT } from '../src/tts/formats.ts';
import { prepareSpeech, type SpeechInput, type SpeechTarget } from '../src/tts/prepare-speech.ts';
import { AzureTtsProvider, TtsProviderError } from '../src/tts/provider.ts';
import { fetchAudio } from '../src/tts/transport.ts';
import { buildSineWav } from '../src/tts/wav.ts';
import type { ProviderVoice } from '../src/types.ts';

const text = '🌱曾牛曾经<&';
const input: SpeechInput = { text, rate: 1.2, format: DEFAULT_FORMAT, reading: { start: 100, marks: [
  { start: 102, end: 103, original: '曾', pinyin: ['zeng1'], replacement: '增' },
  { start: 104, end: 105, original: '曾', pinyin: ['ceng2'], replacement: null },
] } };
const voice: ProviderVoice = { id: 'voice', providerVoiceId: 'zh-CN-Mock', provider: 'azure', language: 'zh-CN',
  label: 'Mock', gender: 'neutral', enabled: true, formats: [DEFAULT_FORMAT] };

function payload(prepared: NonNullable<ReturnType<typeof prepareSpeech>>): string {
  assert.notEqual(prepared.payload.kind, 'mock');
  if (prepared.payload.kind === 'ssml') return prepared.payload.xml;
  if (prepared.payload.kind === 'json') return prepared.payload.body;
  throw new Error('expected serialized request');
}

test('Qwen uses the voice language subtag, falling back to automatic language detection', () => {
  const speech = (language: string) => prepareSpeech({ provider: 'qwen', voice: { ...voice, language } },
    { ...input, text: 'Hello.', reading: undefined })!;
  for (const [tag, expected] of [['zh-Hant-TW', 'Chinese'], ['EN-US', 'English'], ['pt-BR', 'Portuguese'],
    ['ko', 'Korean'], ['ja-JP', 'Japanese'], ['und', 'Auto'], ['nl-NL', 'Auto']] as const) {
    const prepared = speech(tag);
    assert.equal(JSON.parse(payload(prepared)).language, expected);
    assert.equal(prepared.requestBytes, Buffer.byteLength(payload(prepared)));
  }
  assert.notEqual(speech('zh-CN').renderDigest, speech('en-US').renderDigest);
});

test('Qwen applies only the verified occurrence replacement and keeps original accounting', () => {
  const target = { provider: 'qwen', voice, maxOriginalChars: 240, maxRenderedChars: 240 };
  const prepared = prepareSpeech(target, input)!;
  assert.deepEqual(JSON.parse(payload(prepared)), { text: '🌱增牛曾经<&', speaker: voice.providerVoiceId, language: 'Chinese' });
  assert.deepEqual(prepared.unresolved, [104]);
  assert.equal(prepared.originalChars, 7);
  assert.equal(prepared.requestBytes, Buffer.byteLength(payload(prepared)));
  assert.equal(prepared.estimates.find(({ unit }) => unit === 'characters')?.amount, null);
  assert.equal(prepareSpeech(target, { ...input, reading: undefined, text: '🌱'.repeat(240) })?.originalChars, 240);
  assert.equal(prepareSpeech(target, { ...input, reading: undefined, text: '🌱'.repeat(241) }), null);
  for (const start of [101, 103]) {
    assert.throws(() => prepareSpeech(target, { ...input, reading: { start: 100,
      marks: [{ start, end: 103, original: '曾', pinyin: ['zeng1'], replacement: '增' }] } }), /invalid TTS reading mark/);
  }
});

test('Fish opt-in only matches the configured model, language and voice, and isolates literal tags', () => {
  const target: SpeechTarget = { provider: 'fish', voice, model: 's3-pro-free',
    pronunciation: { mode: 'fish-pinyin', model: 's3-pro-free', language: voice.language, voice: voice.providerVoiceId } };
  const withLiteral = { ...input, text: `${input.text}<|phoneme_start|>` };
  const native = prepareSpeech(target, withLiteral)!;
  const encoded = JSON.parse(payload(native));
  assert.equal(encoded.text, '🌱<|phoneme_start|>zeng1<|phoneme_end|>牛<|phoneme_start|>ceng2<|phoneme_end|>经<&＜|phoneme_start|＞');
  assert.deepEqual(encoded.prosody, { speed: 1.2 });
  assert.equal(encoded.reference_id, voice.providerVoiceId);
  assert.deepEqual(native.unresolved, []);
  const conservative = prepareSpeech({ ...target, model: 'other' }, withLiteral)!;
  assert.equal(JSON.parse(payload(conservative)).text, '🌱增牛曾经<&＜|phoneme_start|＞');
  assert.deepEqual(conservative.unresolved, [104]);
  const downgraded = prepareSpeech({ ...target, maxRequestBytes: conservative.requestBytes }, withLiteral)!;
  assert.equal(payload(downgraded), payload(conservative));
  assert.equal(downgraded.appliedDigest, conservative.appliedDigest);
  assert.notEqual(downgraded.renderDigest, native.renderDigest);
  assert.equal(prepareSpeech({ ...target, maxRequestBytes: conservative.requestBytes - 1 }, withLiteral), null);
});

test('Speechify scope is local to the intended occurrence and Azure only emits mapped Mandarin IPA', () => {
  const speechify = prepareSpeech({ provider: 'speechify', voice,
    pronunciation: { mode: 'speechify-sub', model: 'simba-3.5', language: voice.language, voice: voice.providerVoiceId } }, input)!;
  assert.equal(JSON.parse(payload(speechify)).input,
    '<speak><prosody rate="+20%">🌱<sub alias="增">曾</sub>牛曾经&lt;&amp;</prosody></speak>');
  const azureTarget: SpeechTarget = { provider: 'azure', voice, pronunciation: { mode: 'azure-ipa', model: 'default',
    language: voice.language, voice: voice.providerVoiceId } };
  const azure = prepareSpeech(azureTarget, input)!;
  assert.match(payload(azure), /<phoneme alphabet="ipa" ph="tsəŋ˥">曾<\/phoneme>牛<phoneme alphabet="ipa" ph="tsʰəŋ˧˥">曾<\/phoneme>经&lt;&amp;/u);
  assert.deepEqual(azure.unresolved, []);
  const fallback = prepareSpeech(azureTarget, { ...input, reading: { ...input.reading!, marks: [
    { start: 103, end: 104, original: '牛', pinyin: ['niu2'], replacement: null },
  ] } })!;
  assert.doesNotMatch(payload(fallback), /<phoneme/u);
  assert.deepEqual(fallback.unresolved, [103]);
  const mock = prepareSpeech({ provider: 'mock', voice }, input)!;
  assert.deepEqual(mock.unresolved, [102, 104]);
});

test('Azure buffered and raw PCM send the prepared XML verbatim', async (t) => {
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: unknown, options: RequestInit) => {
    calls.push(String(options.body));
    if ((options.headers as Record<string, string>)['X-Microsoft-OutputFormat'] === TTS_STREAM_FORMAT) {
      return new Response(Uint8Array.of(1, 2), { headers: { 'content-type': 'audio/raw' } });
    }
    const wav = buildSineWav({ sampleRate: 24_000, durationMs: 20, frequencyHz: 220 });
    return new Response(Uint8Array.from(wav), { headers: { 'content-type': 'audio/wav' } });
  });
  const provider = new AzureTtsProvider({ azureSpeechKey: 'test-placeholder', azureSpeechRegion: 'invalid' });
  const target: SpeechTarget = { provider: 'azure', voice, pronunciation: { mode: 'azure-ipa', model: 'default',
    language: voice.language, voice: voice.providerVoiceId } };
  const prepared = prepareSpeech(target, input)!;
  const streamInput = { ...input, format: TTS_STREAM_FORMAT };
  const streamPrepared = prepareSpeech(target, streamInput)!;
  await provider.synthesize({ ...input, voice, prepared });
  const response = await provider.synthesizeStream({ ...streamInput, voice, prepared: streamPrepared });
  assert.deepEqual(await new Response(response.stream).bytes(), Uint8Array.of(1, 2));
  assert.deepEqual(calls, [payload(prepared), payload(streamPrepared)]);
});

test('gateway errors retain possible charge, and only a provider-specific rejection code classifies pronunciation', async (t) => {
  const responses = [new Response('upstream', { status: 502 }), new Response('unknown', { status: 503 }),
    new Response(JSON.stringify({ code: 'invalid_phoneme', text: 'never surfaced' }), { status: 422 }),
    new Response(JSON.stringify({ code: 'invalid_phoneme' }), { status: 400 }),
    new Response(JSON.stringify({ code: 'invalid_phoneme', filler: 'x'.repeat(5000) }), { status: 422 })];
  t.mock.method(globalThis, 'fetch', async () => responses.shift()!);
  for (const [provider, code, uncertain, scope] of [
    ['fish', 'unavailable', true, 'provider'], ['fish', 'unavailable', true, 'provider'],
    ['fish', 'pronunciation_unsupported', false, 'input'], ['speechify', 'invalid_input', false, 'input'],
    ['fish', 'invalid_input', false, 'input'],
  ] as const) {
    await assert.rejects(fetchAudio('https://provider.invalid', { method: 'POST' }, undefined, undefined, provider),
      (error) => error instanceof TtsProviderError && error.code === code && error.uncertain === uncertain &&
        error.scope === scope && !error.message.includes('never surfaced'));
  }
});
