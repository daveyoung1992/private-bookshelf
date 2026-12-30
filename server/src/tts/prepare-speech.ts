import { createHash } from 'node:crypto';
import { buildSsml, rateToSsml, renderProsody, renderSsmlParts, type SpeechPart } from './ssml.ts';
import { normalizeExpression, type Expression } from './expression.ts';
import { azureExpressionStyle, expressionSsmlRate, fishExpressionText, mapExpression, qwenExpressionInstruct } from './expression-mapping.ts';
import type { ProviderVoice } from '../types.ts';
import { validateReading } from '../analysis/reading-hints.ts';

export type ReadingMark = { start: number; end: number; original: string; pinyin: string[]; replacement: string | null };
export type SpeechReading = { start: number; marks: readonly ReadingMark[]; expression?: Expression; softenExclamations?: true };
export type SpeechInput = { text: string; rate: number; format: string; reading?: SpeechReading };
export type SpeechProvider = 'azure' | 'fish' | 'speechify' | 'qwen' | 'mock';
export type PronunciationMode = 'azure-ipa' | 'fish-pinyin' | 'speechify-sub';
export type SpeechUnit = 'characters' | 'seconds' | 'credits' | 'requests' | 'tokens' | 'percent' | 'currency';
export type Estimate = { unit: SpeechUnit; amount: number | null; currency?: string };
export type SpeechMeter = { unit: Exclude<SpeechUnit, 'percent'>; basis: 'text_codepoints' | 'request_bytes' | 'requests';
  multiplier: number; currency?: string };
export type PronunciationCapability = { mode: PronunciationMode; model: string; language: string; voice: string };
export type SpeechTarget = {
  provider: string;
  model?: string;
  voice: Pick<ProviderVoice, 'providerVoiceId' | 'language'>;
  pronunciation?: PronunciationCapability;
  maxOriginalChars?: number;
  maxRenderedChars?: number;
  maxRequestBytes?: number;
  meters?: readonly SpeechMeter[];
};

export type Prepared = {
  provider: string;
  model: string;
  format: string;
  payload: { kind: 'ssml'; xml: string } | { kind: 'json'; body: string } | { kind: 'mock' };
  originalChars: number;
  requestBytes: number;
  estimates: Estimate[];
  appliedDigest: string;
  appliedExpression?: Expression;
  renderDigest: string;
  modelKey: string;
  unresolved: number[];
};

const ADAPTER_VERSION = 1;
const QWEN_LANGUAGES = new Map(Object.entries({
  zh: 'Chinese', en: 'English', de: 'German', it: 'Italian', pt: 'Portuguese', es: 'Spanish',
  ja: 'Japanese', ko: 'Korean', fr: 'French', ru: 'Russian',
}));
const FISH_MODELS = ['s3-pro', 's3-pro-free'];
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const UNITS = ['characters', 'seconds', 'credits', 'requests', 'tokens'] as const;
export const TTS_WAV_SAMPLE_RATE = 24_000;

// A small Mandarin IPA mapping. Unknown syllables use a verified replacement or original text.
const MANDARIN_IPA = new Map([
  ['xiang1', 'ɕjɑŋ˥'], ['xiang4', 'ɕjɑŋ˥˩'], ['liao3', 'ljɑʊ\u02e8\u02e9\u02e6'], ['le5','lə'],
  ['zeng1', 'tsəŋ˥'], ['ceng2', 'tsʰəŋ˧˥'], ['zhong4', 'ʈʂʊŋ˥˩'], ['chong2', 'ʈʂʰʊŋ˧˥'],
]);

export function speechModel(provider: string, model?: string): string {
  return model ?? (provider === 'fish' ? 's3-pro-free' : provider === 'speechify' ? 'simba-3.5' : 'default');
}

/** Candidate-specific expression at the shared synthesis rate (1). */
export function appliedExpression(target: SpeechTarget, expression?: Expression): Expression | undefined {
  return mapExpression(target, speechModel(target.provider, target.model), expression);
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function nativeMode(target: SpeechTarget, model: string): PronunciationMode | undefined {
  const capability = target.pronunciation;
  const language = target.voice.language.toLowerCase();
  if (!capability || capability.model !== model || capability.language.toLowerCase() !== language ||
      capability.voice !== target.voice.providerVoiceId) return;
  if (capability.mode === 'azure-ipa' && target.provider === 'azure' && language === 'zh-cn') return capability.mode;
  if (!/^zh(?:-|$)/u.test(language)) return;
  if (capability.mode === 'fish-pinyin' && target.provider === 'fish' && FISH_MODELS.includes(model)) return capability.mode;
  if (capability.mode === 'speechify-sub' && target.provider === 'speechify' && model === 'simba-3.5') return capability.mode;
}

function checkedMarks(input: SpeechInput): readonly ReadingMark[] {
  if (!input.reading) return [];
  const { start, marks } = input.reading;
  if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(start + input.text.length)) {
    throw new RangeError('invalid TTS reading coordinates');
  }
  if (!marks.length) return [];
  const boundaries = new Set([...graphemes.segment(input.text)].map(({ index }) => index + start));
  boundaries.add(start + input.text.length);
  const sorted = [...marks].sort((a, b) => a.start - b.start);
  let cursor = start;
  for (const mark of sorted) {
    if (mark.start < cursor || mark.end <= mark.start || !boundaries.has(mark.start) || !boundaries.has(mark.end) ||
        mark.original !== input.text.slice(mark.start - start, mark.end - start)) {
      throw new RangeError('invalid TTS reading mark');
    }
    cursor = mark.end;
  }
  return sorted;
}

function isolateFishText(text: string): string {
  // Escape delimiters before inserting trusted cues or phoneme markers. Use punctuation
  // that remains distinct from command delimiters even after Unicode NFKC normalization.
  return text.replace(/[\[［﹇]/gu, '〔').replace(/[\]］﹈]/gu, '〕')
    .replace(/[<＜﹤]/gu, '〈').replace(/[>＞﹥]/gu, '〉');
}

function markedPart(mark: ReadingMark, provider: string, mode: PronunciationMode | undefined, replace: boolean): SpeechPart | undefined {
  if (provider === 'mock' || !validateReading(mark.original, mark.pinyin, null)) return;
  const pinyin = mark.pinyin.map((syllable) => syllable.replaceAll('ü', 'v'));
  if (mode === 'azure-ipa') {
    const ipa = pinyin.map((syllable) => MANDARIN_IPA.get(syllable));
    if (ipa.every(Boolean)) return { text: mark.original, ipa: ipa.join(' ') };
  }
  if (mode === 'fish-pinyin') {
    return { text: pinyin.map((syllable) => `<|phoneme_start|>${syllable}<|phoneme_end|>`).join('') };
  }
  // A local, checked homophone can realize an AI-confirmed surname without trusting model-supplied text.
  const alias = mark.replacement ?? (mark.original.startsWith('曾') && pinyin[0]==='zeng1' ? '增'+mark.original.slice(1) : null);
  if (replace && alias && alias !== mark.original && validateReading(mark.original, pinyin, alias)) {
    return mode === 'speechify-sub' ? { text: mark.original, alias } : { text: alias };
  }
}

function encodeSpeech(provider: string, model: string, voice: SpeechTarget['voice'], input: SpeechInput,
  parts: readonly SpeechPart[], text: string, expression?: Expression,
): Prepared['payload'] {
  switch (provider) {
    case 'azure':
      return { kind: 'ssml', xml: buildSsml(parts, { voiceName: voice.providerVoiceId, language: voice.language,
        rate: expressionSsmlRate(input.rate, expression), volume: expression?.volume, style: azureExpressionStyle(expression) }) };
    case 'fish':
      return { kind: 'json', body: JSON.stringify({ text, format: 'wav', sample_rate: TTS_WAV_SAMPLE_RATE,
        prosody: { speed: input.rate }, ...(voice.providerVoiceId === 'fish-default' ? {} : { reference_id: voice.providerVoiceId }) }) };
    case 'speechify': {
      const escaped = renderSsmlParts(parts, (value) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;'));
      const ssml = `<speak>${renderProsody(escaped, {
        rate: expressionSsmlRate(input.rate, expression), volume: expression?.volume,
      })}</speak>`;
      return { kind: 'json', body: JSON.stringify({ input: ssml, voice_id: voice.providerVoiceId, model, audio_format: 'wav' }) };
    }
    case 'qwen':
      return { kind: 'json', body: JSON.stringify({ text, speaker: voice.providerVoiceId,
        language: QWEN_LANGUAGES.get(voice.language.split('-')[0]!.toLowerCase()) ?? 'Auto',
        instruct: qwenExpressionInstruct(expression, input.rate) }) };
    default:
      return { kind: 'mock' };
  }
}

function estimatesFor(target: SpeechTarget, chars: number, bytes: number): Estimate[] {
  const estimates: Estimate[] = UNITS.map((unit) => ({ unit, amount: unit === 'requests' ? 1 :
    unit === 'characters' && target.provider === 'mock' ? chars : null }));
  const amounts = { text_codepoints: chars, request_bytes: bytes, requests: 1 };
  for (const meter of target.meters ?? []) {
    const estimate = { unit: meter.unit, currency: meter.currency, amount: amounts[meter.basis] * meter.multiplier };
    const index = estimates.findIndex(({ unit, currency }) => unit === meter.unit && currency === meter.currency);
    if (index === -1) estimates.push(estimate);
    else estimates[index] = estimate;
  }
  return estimates;
}

// Keep sentence boundaries while removing emphatic punctuation from expressive dialogue.
// Apply only to literal spans after original pronunciation offsets have been resolved.
function softenPunctuation(text: string) {
  return text.replace(/[!！?？。.…]+/gu, run => {
    const rest = run.replace(/[!！]/gu, '');
    return rest || (run.includes('！') ? '。' : '.');
  });
}

/** Pure preparation. A null result denotes a stable length limit for this candidate. */
export function prepareSpeech(target: SpeechTarget, input: SpeechInput): Prepared | null {
  const originalChars = [...input.text].length;
  if (originalChars > (target.maxOriginalChars ?? Infinity)) return null;
  const { provider, voice } = target;
  const model = speechModel(provider, target.model);
  const mode = nativeMode(target, model);
  let expression = appliedExpression(target, input.reading?.expression);
  // SSML rounds and bounds the effective speed. At a saturated rate there may be no change.
  if (provider !== 'fish' && provider !== 'qwen' && expression?.speed && expressionSsmlRate(input.rate, expression) === rateToSsml(input.rate)) {
    delete expression.speed;
    expression = normalizeExpression(expression);
  }
  const identity = [ADAPTER_VERSION, provider, model, voice.language, voice.providerVoiceId];
  const modelKey = digest(identity);
  const marks = checkedMarks(input);
  const start = input.reading?.start ?? 0;
  const stages = mode ? ['native', 'replacement', 'original'] as const : ['replacement', 'original'] as const;
  for (const stage of stages) {
    const parts: SpeechPart[] = [];
    const applied = [];
    const unresolved: number[] = [];
    let cursor = 0;
    const literal = (text: string) => {
      if (input.reading?.softenExclamations && input.reading.expression) text = softenPunctuation(text);
      return provider === 'fish' ? isolateFishText(text) : text;
    };
    for (const mark of marks) {
      parts.push({ text: literal(input.text.slice(cursor, mark.start - start)) });
      const part = markedPart(mark, provider, stage === 'native' ? mode : undefined, stage !== 'original');
      parts.push(part ?? { text: literal(mark.original) });
      if (part) applied.push([mark.start - start, mark.end - start, part]);
      else unresolved.push(mark.start);
      cursor = mark.end - start;
    }
    parts.push({ text: literal(input.text.slice(cursor)) });
    const rendered = parts.map((part) => part.text).join('');
    const text = provider === 'fish' ? fishExpressionText(rendered, expression) : rendered;
    const renderedChars = [...text].length;
    if (renderedChars > (target.maxRenderedChars ?? Infinity)) continue;
    const payload = encodeSpeech(provider, model, voice, input, parts, text, expression);
    const requestBytes = payload.kind === 'json' ? Buffer.byteLength(payload.body) :
      payload.kind === 'ssml' ? Buffer.byteLength(payload.xml) : 0;
    if (requestBytes > (target.maxRequestBytes ?? Infinity)) continue;
    return { provider, model, format: input.format, payload, originalChars, requestBytes, unresolved, modelKey,
      estimates: estimatesFor(target, renderedChars, requestBytes),
      ...(expression ? { appliedExpression: expression } : {}),
      appliedDigest: digest(expression ? [applied, expression] : applied),
      renderDigest: digest([identity, input.format, payload.kind === 'mock' ? [text, input.rate] : payload]) };
  }
  return null;
}

/** Direct calls and managed calls use the same serializer, with managed bytes sent as prepared. */
export function speechPayload(provider: SpeechProvider, request: SpeechInput & { voice: SpeechTarget['voice']; prepared?: Prepared },
  configuredModel?: string,
): Prepared['payload'] {
  const model = speechModel(provider, configuredModel);
  const prepared = request.prepared ?? prepareSpeech({ provider, voice: request.voice, model }, request)!;
  if (prepared.provider !== provider || prepared.model !== model || prepared.format !== request.format) {
    throw new Error('prepared TTS payload does not match adapter');
  }
  return prepared.payload;
}
