import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_FORMAT, TTS_STREAM_FORMAT } from '../src/tts/formats.ts';
import { appliedExpression, prepareSpeech, type SpeechInput, type SpeechTarget } from '../src/tts/prepare-speech.ts';
import type { Expression } from '../src/tts/expression.ts';
import { DOMParser } from '../vendor/xmldom/lib/index.js';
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

test('expressive dialogue softens exclamation runs only in synthesis and preserves mixed questions', () => {
  const original = '“好！！曾牛! Go!? 真的吗？！……！”';
  const start = 100;
  const markStart = start + original.indexOf('曾');
  const marks = [{ start: markStart, end: markStart + 1, original: '曾', pinyin: ['zeng1'], replacement: '增' }];
  const expressions: Expression[] = [{ emotion: 'calm' }, { emotion: 'angry' }, { delivery: 'shout' }, { volume: 'soft' }];
  for (const provider of ['fish', 'azure', 'qwen', 'speechify']) {
    const target = { provider, voice: azureVoice };
    const prepare = (expression?: Expression, softenExclamations?: true) => prepareSpeech(target, {
      text: original, rate: 1, format: DEFAULT_FORMAT, reading: { start, marks, expression, softenExclamations },
    })!;
    const natural = prepare();
    assert.ok(payload(natural).includes('好！！增牛! Go!? 真的吗？！……！'));
    const softenedNarration = prepare(undefined, true);
    assert.ok(payload(softenedNarration).includes('好。增牛. Go? 真的吗？……'));
    assert.doesNotMatch(payload(softenedNarration), /[!！]/u);
    assert.equal(softenedNarration.appliedExpression, undefined);
    assert.equal(softenedNarration.appliedDigest, natural.appliedDigest);
    assert.notEqual(softenedNarration.renderDigest, natural.renderDigest);
    for (const expression of expressions) {
      const softened = prepare(expression, true);
      const unsoftened = prepare(expression);
      assert.ok(payload(softened).includes('好。增牛. Go? 真的吗？……'));
      assert.doesNotMatch(payload(softened), /[!！]/u);
      assert.ok(payload(unsoftened).includes('好！！增牛! Go!? 真的吗？！……！'));
      assert.deepEqual(softened.appliedExpression, unsoftened.appliedExpression);
      assert.equal(softened.appliedDigest, unsoftened.appliedDigest);
      assert.notEqual(softened.renderDigest, unsoftened.renderDigest);
      assert.equal(softened.originalChars, [...original].length);
      assert.deepEqual(softened.unresolved, []);
    }
  }
});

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
  assert.deepEqual(JSON.parse(payload(prepared)), {
    text: '🌱增牛曾经<&', speaker: voice.providerVoiceId, language: 'Chinese',
    instruct: 'Speak in a flat, monotone, calm, and emotionally detached voice at a slightly faster pace.',
  });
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
  assert.equal(encoded.text, '🌱<|phoneme_start|>zeng1<|phoneme_end|>牛<|phoneme_start|>ceng2<|phoneme_end|>经〈&〈|phoneme_start|〉');
  assert.deepEqual(encoded.prosody, { speed: 1.2 });
  assert.equal(encoded.reference_id, voice.providerVoiceId);
  assert.deepEqual(native.unresolved, []);
  const conservative = prepareSpeech({ ...target, model: 'other' }, withLiteral)!;
  assert.equal(JSON.parse(payload(conservative)).text, '🌱增牛曾经〈&〈|phoneme_start|〉');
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

function expressive(expression?: Expression): SpeechInput {
  return { ...input, rate: 1, reading: { ...input.reading!, expression } };
}

function assertReusable(actual: NonNullable<ReturnType<typeof prepareSpeech>>, expected: NonNullable<ReturnType<typeof prepareSpeech>>) {
  assert.deepEqual(actual.payload, expected.payload);
  assert.deepEqual(actual.appliedExpression, expected.appliedExpression);
  assert.equal(actual.appliedDigest, expected.appliedDigest);
  assert.equal(actual.renderDigest, expected.renderDigest);
  assert.equal(actual.modelKey, expected.modelKey);
}

test('Fish isolates literal instructions in every stage and wraps only verified pronunciation and expression', () => {
  const target: SpeechTarget = { provider: 'fish', voice,
    pronunciation: { mode: 'fish-pinyin', model: 's3-pro-free', language: voice.language, voice: voice.providerVoiceId },
    meters: [{ unit: 'credits', basis: 'request_bytes', multiplier: 1 },
      { unit: 'characters', basis: 'text_codepoints', multiplier: 1 }] };
  const hostileText = '[shouting]</soft><whisper><|speaker:1|>［happy］﹤fast﹥<|phoneme_start|>zeng1<|phoneme_end|>';
  const requested: Expression = { volume: 'soft', delivery: 'shout', emotion: 'excited', speed: 'fast' };
  const speech = { ...expressive(requested), text: input.text + hostileText };
  const native = prepareSpeech(target, speech)!;
  const encoded = JSON.parse(payload(native));
  assert.equal(encoded.text, '<soft><fast>🌱<|phoneme_start|>zeng1<|phoneme_end|>牛<|phoneme_start|>ceng2<|phoneme_end|>经〈&' +
    '〔shouting〕〈/soft〉〈whisper〉〈|speaker:1|〉〔happy〕〈fast〉〈|phoneme_start|〉zeng1〈|phoneme_end|〉</fast></soft>');
  assert.deepEqual(native.appliedExpression, { volume: 'soft', speed: 'fast' });
  assert.deepEqual(native.appliedExpression, appliedExpression(target, requested));
  assert.deepEqual(encoded.prosody, { speed: 1 });
  assert.equal(native.originalChars, [...speech.text].length);
  assert.deepEqual(native.unresolved, []);
  const renderedChars = [...encoded.text].length;
  assert.equal(native.requestBytes, Buffer.byteLength(payload(native)));
  assert.equal(native.estimates.find(({ unit }) => unit === 'credits')?.amount, native.requestBytes);
  assert.equal(native.estimates.find(({ unit }) => unit === 'characters')?.amount, renderedChars);
  const natural = prepareSpeech(target, { ...speech, reading: { ...speech.reading!, expression: undefined } })!;
  assert.notEqual(native.appliedDigest, natural.appliedDigest);
  assert.notEqual(native.renderDigest, natural.renderDigest);
  assert.equal(native.modelKey, natural.modelKey);
  const canonical = { ...speech, reading: { ...speech.reading!, expression: { volume: 'soft', speed: 'fast' } as Expression } };
  assertReusable(prepareSpeech(target, canonical)!, native);
  assertReusable(prepareSpeech({ ...target, maxOriginalChars: native.originalChars, maxRenderedChars: renderedChars,
    maxRequestBytes: native.requestBytes }, speech)!, native);
  const fallback = prepareSpeech({ ...target, pronunciation: undefined }, speech)!;
  const fallbackText = JSON.parse(payload(fallback)).text;
  assert.match(fallbackText, /^<soft><fast>🌱增牛曾经/u);
  assert.doesNotMatch(fallbackText.normalize('NFKC'), /\[|<\|/u);
  assert.deepEqual(fallback.unresolved, [104]);
  assertReusable(prepareSpeech({ ...target, maxRequestBytes: fallback.requestBytes }, speech)!, fallback);
  assertReusable(prepareSpeech({ ...target, maxRenderedChars: [...fallbackText].length }, speech)!, fallback);
  assert.equal(prepareSpeech({ ...target, maxRequestBytes: fallback.requestBytes - 1 }, speech), null);
  assert.equal(prepareSpeech({ ...target, maxRenderedChars: [...fallbackText].length - 1 }, speech), null);
  assert.equal(prepareSpeech({ ...target, maxOriginalChars: native.originalChars - 1 }, speech), null);
});

test('Fish uses fixed cues for both S3 Pro models, with one delivery control and no expression on an unknown model', () => {
  for (const model of ['s3-pro', 's3-pro-free']) {
    const target: SpeechTarget = { provider: 'fish', voice, model };
    const whisper = prepareSpeech(target, expressive({ delivery: 'whisper', volume: 'soft', speed: 'slow', emotion: 'anxious' }))!;
    assert.match(JSON.parse(payload(whisper)).text, /^\[anxious\]<whisper><slow>.*<\/slow><\/whisper>$/u);
    assertReusable(whisper, prepareSpeech(target, expressive({ delivery: 'whisper', speed: 'slow', emotion: 'anxious' }))!);
    const shout = prepareSpeech(target, expressive({ delivery: 'shout', volume: 'loud', emotion: 'angry' }))!;
    assert.match(JSON.parse(payload(shout)).text, /^\[angry\]\[shouting\]/u);
    assertReusable(shout, prepareSpeech(target, expressive({ delivery: 'shout', emotion: 'angry' }))!);
    const restrained = prepareSpeech(target, expressive({ delivery: 'restrained', emotion: 'sad', volume: 'soft' }))!;
    assert.match(JSON.parse(payload(restrained)).text, /^\[sad\]\[restrained tone\]<soft>/u);
    const loud = prepareSpeech(target, expressive({ volume: 'loud' }))!;
    assert.match(JSON.parse(payload(loud)).text, /^\[loud tone\]/u);
  }
  const target = { provider: 'fish', model: 'other', voice };
  assertReusable(prepareSpeech(target, expressive({ speed: 'slow', delivery: 'whisper' }))!, prepareSpeech(target, expressive())!);
});

const azureVoice = { ...voice, providerVoiceId: 'zh-CN-XiaoxiaoNeural' };

test('Azure only selects styles verified for the actual Mandarin Neural voice', () => {
  const stylesByVoice = [
    ['Xiaoxiao', ['whispering', 'gentle', 'calm', 'angry', 'cheerful', 'sad', 'excited', 'fearful']],
    ['Xiaoyi', ['gentle', 'angry', 'cheerful', 'sad', 'fearful']],
    ['Yunxi', ['angry', 'cheerful', 'sad', 'fearful']],
    ['Yunjian', ['angry', 'cheerful', 'sad']],
    ['Yunxia', ['angry', 'calm', 'cheerful', 'sad', 'fearful']],
    ['Unknown', []],
  ] as const;
  const emotions = [['calm', 'calm'], ['angry', 'angry'], ['happy', 'cheerful'], ['sad', 'sad'],
    ['excited', 'excited'], ['fearful', 'fearful'], ['anxious', 'anxious']] as const;
  for (const [name, styles] of stylesByVoice) {
    const target: SpeechTarget = { provider: 'azure', voice: { ...voice, providerVoiceId: `zh-CN-${name}Neural` } };
    const natural = prepareSpeech(target, expressive())!;
    for (const [emotion, style] of emotions) {
      const desired = { emotion };
      const prepared = prepareSpeech(target, expressive(desired))!;
      assert.deepEqual(prepared.appliedExpression, appliedExpression(target, desired));
      if ((styles as readonly string[]).includes(style)) {
        assert.match(payload(prepared), new RegExp(`<mstts:express-as style="${style}">`));
        assert.deepEqual(prepared.appliedExpression, desired);
        assert.notEqual(prepared.appliedDigest, natural.appliedDigest);
        assert.notEqual(prepared.renderDigest, natural.renderDigest);
      } else assertReusable(prepared, natural);
    }
    const whisper = prepareSpeech(target, expressive({ delivery: 'whisper', emotion: 'excited' }))!;
    if (name === 'Xiaoxiao') {
      assert.match(payload(whisper), /<mstts:express-as style="whispering">/u);
      assert.deepEqual(whisper.appliedExpression, { delivery: 'whisper' });
    } else {
      assert.doesNotMatch(payload(whisper), /express-as/u);
      assertReusable(whisper, prepareSpeech(target, expressive({ volume: 'soft' }))!);
    }
    if (name !== 'Unknown') {
      const controlled = prepareSpeech(target, expressive({ delivery: 'restrained', emotion: 'angry' }))!;
      assert.deepEqual(controlled.appliedExpression, { emotion: 'angry', volume: 'soft' });
      assert.match(payload(controlled), /express-as style="angry"><prosody [^>]*volume="soft"/);
    }
    const restrained = prepareSpeech(target, expressive({ delivery: 'restrained' }))!;
    if (name === 'Xiaoxiao' || name === 'Xiaoyi') {
      assert.match(payload(restrained), /<mstts:express-as style="gentle">/u);
    } else if (name === 'Yunxia') assertReusable(restrained, prepareSpeech(target, expressive({ emotion: 'calm' }))!);
    else assertReusable(restrained, natural);
  }
  for (const target of [{ provider: 'azure', voice: { ...azureVoice, language: 'en-US' } },
    { provider: 'azure', model: 'unknown', voice: azureVoice }]) {
    assertReusable(prepareSpeech(target, expressive({ emotion: 'happy' }))!, prepareSpeech(target, expressive())!);
  }
});

test('Azure expression SSML escapes source text, keeps phonemes and measures the final XML', () => {
  const target: SpeechTarget = { provider: 'azure', voice: azureVoice, pronunciation: { mode: 'azure-ipa', model: 'default',
    language: azureVoice.language, voice: azureVoice.providerVoiceId }, meters: [{ unit: 'credits', basis: 'request_bytes', multiplier: 2 }] };
  const literal = '</prosody><mstts:express-as style="angry">&\u0000';
  const speech = { ...expressive({ volume: 'soft', emotion: 'calm', speed: 'slow' }), text: input.text + literal };
  const prepared = prepareSpeech(target, speech)!;
  const xml = payload(prepared);
  const doc = new DOMParser({ onError: (level, message) => {
    if (level !== 'warning' || !message.includes('Unicode replacement character detected')) assert.fail(message);
  } }).parseFromString(xml, 'application/xml');
  assert.equal(doc.getElementsByTagNameNS('https://www.w3.org/2001/mstts', 'express-as').length, 1);
  assert.match(xml, /<mstts:express-as style="calm"><prosody rate="-10%" volume="soft">/u);
  assert.match(xml, /<phoneme alphabet="ipa" ph="tsəŋ˥">曾<\/phoneme>/u);
  assert.deepEqual(prepared.unresolved, []);
  assert.equal(doc.getElementsByTagName('prosody')[0]!.textContent, speech.text.replaceAll('\u0000', '\uFFFD'));
  assert.equal(prepared.requestBytes, Buffer.byteLength(xml));
  assert.equal(prepared.estimates.find(({ unit }) => unit === 'credits')?.amount, prepared.requestBytes * 2);
  assertReusable(prepareSpeech({ ...target, maxRequestBytes: prepared.requestBytes }, speech)!, prepared);
  const withoutPronunciation = prepareSpeech({ ...target, pronunciation: undefined }, speech)!;
  assert.equal(prepareSpeech({ ...target, maxRequestBytes: withoutPronunciation.requestBytes - 1 }, speech), null);
  assert.equal(prepareSpeech({ ...target, maxRenderedChars: prepared.originalChars - 1 }, speech), null);
});

test('Speechify uses basic SSML and reuses requests for unsupported, neutral or redundant attributes', () => {
  const target: SpeechTarget = { provider: 'speechify', voice, pronunciation: { mode: 'speechify-sub', model: 'simba-3.5',
    language: voice.language, voice: voice.providerVoiceId } };
  const natural = prepareSpeech(target, expressive())!;
  for (const expression of [{ emotion: 'sad' }, { emotion: 'neutral', volume: 'normal', speed: 'normal', delivery: 'normal' },
    { volume: '"/><break/>', emotion: '[shouting]', delivery: '</prosody>' }] as Expression[]) {
    assert.equal(appliedExpression(target, expression), undefined);
    assertReusable(prepareSpeech(target, expressive(expression))!, natural);
  }
  const soft = prepareSpeech(target, expressive({ volume: 'soft', speed: 'slow', emotion: 'sad' }))!;
  assert.equal(JSON.parse(payload(soft)).input,
    '<speak><prosody rate="-10%" volume="soft">🌱<sub alias="增">曾</sub>牛曾经&lt;&amp;</prosody></speak>');
  assert.deepEqual(soft.appliedExpression, { volume: 'soft', speed: 'slow' });
  assertReusable(soft, prepareSpeech(target, expressive({ delivery: 'whisper', speed: 'slow' }))!);
  assert.notEqual(soft.appliedDigest, natural.appliedDigest);
  assert.notEqual(soft.renderDigest, natural.renderDigest);
  assert.equal(soft.modelKey, natural.modelKey);
  for (const provider of ['azure', 'speechify']) {
    const target = { provider, voice };
    assertReusable(prepareSpeech(target, expressive({ delivery: 'shout' }))!, prepareSpeech(target, expressive({ volume: 'loud' }))!);
    for (const [rate, speed] of [[0.5, 'slow'], [2, 'fast']] as const) {
      assertReusable(prepareSpeech(target, { ...expressive({ speed }), rate })!, prepareSpeech(target, { ...expressive(), rate })!);
    }
  }
  const unsupported = { ...target, model: 'simba-3.2' };
  assertReusable(prepareSpeech(unsupported, expressive({ speed: 'slow', volume: 'soft' }))!, prepareSpeech(unsupported, expressive())!);
});

test('Qwen maps bounded expression to instruct and mock drops expression', () => {
  const qwenTarget: SpeechTarget = { provider: 'qwen', voice };
  const natural = prepareSpeech(qwenTarget, expressive())!;
  assert.equal(JSON.parse(payload(natural)).instruct, 'Speak in a flat, monotone, calm, and emotionally detached voice.');
  assert.equal(natural.appliedExpression, undefined);

  const whisper = prepareSpeech(qwenTarget, expressive({ delivery: 'whisper', volume: 'soft', speed: 'slow', emotion: 'sad' }))!;
  assert.deepEqual(whisper.appliedExpression, { delivery: 'whisper', speed: 'slow', emotion: 'sad' });
  assert.equal(JSON.parse(payload(whisper)).instruct, '用耳语轻声、低落悲伤的语气朗读，语速偏慢，情绪保持连贯稳定');
  assert.notEqual(whisper.appliedDigest, natural.appliedDigest);
  assert.notEqual(whisper.renderDigest, natural.renderDigest);

  const quietExcited = prepareSpeech(qwenTarget, expressive({ delivery: 'restrained', emotion: 'excited' }))!;
  assert.deepEqual(quietExcited.appliedExpression, { delivery: 'restrained' });
  assert.equal(JSON.parse(payload(quietExcited)).instruct, '用克制压抑的语气朗读，情绪保持连贯稳定');

  const mockTarget: SpeechTarget = { provider: 'mock', voice };
  const expression: Expression = { delivery: 'whisper', speed: 'slow', emotion: 'sad' };
  assert.equal(appliedExpression(mockTarget, expression), undefined);
  assertReusable(prepareSpeech(mockTarget, expressive(expression))!, prepareSpeech(mockTarget, expressive())!);
});

test('Azure buffered and raw PCM send the prepared expression XML verbatim', async (t) => {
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
  const target: SpeechTarget = { provider: 'azure', voice: azureVoice, pronunciation: { mode: 'azure-ipa', model: 'default',
    language: azureVoice.language, voice: azureVoice.providerVoiceId } };
  const speech = expressive({ delivery: 'whisper', speed: 'slow' });
  const prepared = prepareSpeech(target, speech)!;
  const streamInput = { ...speech, format: TTS_STREAM_FORMAT };
  const streamPrepared = prepareSpeech(target, streamInput)!;
  assert.match(payload(prepared), /<mstts:express-as style="whispering"><prosody rate="-10%">/u);
  await provider.synthesize({ ...speech, voice: azureVoice, prepared });
  const response = await provider.synthesizeStream({ ...streamInput, voice: azureVoice, prepared: streamPrepared });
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
