export const FISH_TTS_ENDPOINT = 'https://api.fish.audio/v1/tts';
export const SPEECHIFY_TTS_ENDPOINT = 'https://api.speechify.ai/v1/audio/speech';
export const MAX_AUDIO_BYTES = 16 * 1024 * 1024;
/** Local floor so a provider's zero/past Retry-After cannot create a tight retry loop. */
export const MIN_RETRY_DELAY_MS = 1_000;

export type TtsFailure = 'rate_limit' | 'quota' | 'auth' | 'unavailable' | 'timeout' | 'invalid_output' |
  'pronunciation_unsupported' | 'invalid_input' | 'invalid_request' | 'voice_unavailable' | 'model_unavailable';
export type TtsFailureScope = 'input' | 'voice' | 'model' | 'account' | 'provider' | 'network' | 'storage';
export type TtsDelivery = 'not_sent' | 'rejected' | 'unknown';
export type RetryAfterKind = 'missing' | 'zero' | 'past' | 'invalid' | 'future';
export type RetryAfterInfo = { kind: RetryAfterKind; retryAt?: string };
export const FAILURE_DETAILS = [
  'media_type', 'empty', 'too_large', 'text_response', 'wave_header', 'riff_size', 'format', 'sample_rate',
  'byte_rate', 'chunk_size', 'pcm_data', 'missing_data', 'json', 'base64', 'encoding', 'container',
  'dns', 'connect', 'tls', 'timeout', 'connection_reset', 'network', 'body_read', 'http',
] as const;
export type FailureDetail = typeof FAILURE_DETAILS[number];
export type TtsErrorOptions = {
  detail?: FailureDetail;
  retryAt?: string;
  uncertain?: boolean;
  scope?: TtsFailureScope;
  delivery?: TtsDelivery;
  status?: number;
  retryAfter?: RetryAfterInfo;
};

const PRONUNCIATION_CODES = {
  azure: ['InvalidPhoneme', 'UnsupportedPhoneme'],
  fish: ['invalid_phoneme', 'unsupported_phoneme'],
  speechify: ['invalid_pronunciation', 'unsupported_pronunciation'],
} as const;
type PronunciationProvider = keyof typeof PRONUNCIATION_CODES;

const VOICE_CODES = /(?:voice|speaker)(?:[_\-.]|$).*(?:not[_\-]?found|invalid|unsupported|unknown|unavailable|not[_\-]?allowed)|(?:invalid|unsupported|unknown|missing)[_\-](?:voice|speaker)/iu;
const MODEL_CODES = /(?:model)(?:[_\-.]|$).*(?:not[_\-]?found|invalid|unsupported|unknown|unavailable|not[_\-]?allowed)|(?:invalid|unsupported|unknown|missing)[_\-]model/iu;
const INPUT_CODES = new Set([
  'invalid_request', 'invalid_input', 'invalid_text', 'text_too_long', 'input_too_long', 'unsupported_format',
  'invalid_format', 'unsupported_language', 'invalid_language', 'invalid_voice_settings', 'invalid_rate',
]);

function defaultScope(code: TtsFailure): TtsFailureScope {
  switch (code) {
    case 'pronunciation_unsupported':
    case 'invalid_input':
    case 'invalid_request': return 'input';
    case 'voice_unavailable': return 'voice';
    case 'model_unavailable': return 'model';
    case 'quota':
    case 'auth':
    case 'rate_limit': return 'account';
    case 'timeout':
    case 'unavailable': return 'network';
    case 'invalid_output': return 'provider';
  }
}

function defaultDelivery(code: TtsFailure, uncertain: boolean): TtsDelivery {
  if (uncertain) return 'unknown';
  if (code === 'unavailable' || code === 'timeout') return 'not_sent';
  return 'rejected';
}

export class TtsProviderError extends Error {
  readonly code: TtsFailure;
  readonly detail?: FailureDetail;
  readonly retryAt?: string;
  readonly uncertain: boolean;
  readonly scope: TtsFailureScope;
  readonly delivery: TtsDelivery;
  readonly status?: number;
  readonly retryAfter?: RetryAfterInfo;

  constructor(code: TtsFailure, options: TtsErrorOptions = {}) {
    super(code);
    this.code = code;
    this.detail = options.detail;
    this.retryAt = options.retryAt;
    this.uncertain = options.uncertain ?? false;
    this.scope = options.scope ?? defaultScope(code);
    this.delivery = options.delivery ?? defaultDelivery(code, this.uncertain);
    this.status = options.status;
    this.retryAfter = options.retryAfter;
  }
}

export function parseRetryAfter(value: string | null, now = Date.now()): RetryAfterInfo {
  if (value === null) return { kind: 'missing' };
  const trimmed = value.trim();
  if (!trimmed) return { kind: 'invalid' };
  if (/^\d+$/u.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isSafeInteger(seconds)) return { kind: 'invalid' };
    if (seconds === 0) {
      return { kind: 'zero', retryAt: new Date(now + MIN_RETRY_DELAY_MS).toISOString() };
    }
    const time = Math.min(now + seconds * 1_000, now + 7 * 86_400_000);
    return { kind: 'future', retryAt: new Date(Math.max(time, now + MIN_RETRY_DELAY_MS)).toISOString() };
  }
  const time = Date.parse(trimmed);
  if (!Number.isFinite(time)) return { kind: 'invalid' };
  if (time <= now) {
    return { kind: 'past', retryAt: new Date(now + MIN_RETRY_DELAY_MS).toISOString() };
  }
  return { kind: 'future', retryAt: new Date(Math.max(time, now + MIN_RETRY_DELAY_MS)).toISOString() };
}

function responseCodes(body: unknown): string[] {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return [];
  const value = body as Record<string, unknown>;
  const candidates = [value.code, (value.error as Record<string, unknown> | undefined)?.code,
    (value.detail as Record<string, unknown> | undefined)?.code];
  return candidates.filter((code): code is string => typeof code === 'string' && code.length <= 128);
}

async function rejectedBody(response: Response, provider?: PronunciationProvider): Promise<TtsFailure | null> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  const deadline = AbortSignal.timeout(250);
  const stop = () => { void reader.cancel().catch(() => undefined); };
  deadline.addEventListener('abort', stop, { once: true });
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 4_096) return null;
      chunks.push(value);
    }
    if (deadline.aborted) return null;
    const parsed = JSON.parse(Buffer.concat(chunks, size).toString('utf8')) as unknown;
    const codes = responseCodes(parsed);
    if (provider && codes.some((code) => (PRONUNCIATION_CODES[provider] as readonly string[]).includes(code))) {
      return 'pronunciation_unsupported';
    }
    if (codes.some((code) => VOICE_CODES.test(code))) return 'voice_unavailable';
    if (codes.some((code) => MODEL_CODES.test(code))) return 'model_unavailable';
    if (codes.some((code) => INPUT_CODES.has(code.toLowerCase()))) return 'invalid_input';
    return null;
  } catch {
    return null;
  } finally {
    deadline.removeEventListener('abort', stop);
    stop();
    reader.releaseLock();
  }
}

async function failureForResponse(response: Response, provider?: PronunciationProvider): Promise<TtsProviderError> {
  const now = Date.now();
  let rejection: TtsFailure | null = null;
  if (response.status === 400 || response.status === 404 || response.status === 422) {
    rejection = await rejectedBody(response, provider);
  } else {
    void response.body?.cancel().catch(() => undefined);
  }
  const retryAfter = parseRetryAfter(response.headers.get('retry-after'), now);
  const status = response.status;
  const base = { retryAt: retryAfter.retryAt, status, retryAfter };
  if (status === 429) return new TtsProviderError('rate_limit', { ...base, delivery: 'rejected', scope: 'account' });
  if (status === 402) return new TtsProviderError('quota', { ...base, delivery: 'rejected', scope: 'account' });
  if (status === 401 || status === 403) return new TtsProviderError('auth', { ...base, delivery: 'rejected', scope: 'account' });
  if (status === 408 || status === 504) {
    return new TtsProviderError('timeout', { ...base, uncertain: true, delivery: 'unknown', scope: 'network' });
  }
  if (status >= 500) {
    return new TtsProviderError('unavailable', { ...base, uncertain: true, delivery: 'unknown', scope: 'provider' });
  }
  if (rejection) {
    const scope: TtsFailureScope = rejection === 'pronunciation_unsupported' || rejection === 'invalid_input' ? 'input'
      : rejection === 'voice_unavailable' ? 'voice' : rejection === 'model_unavailable' ? 'model' : 'input';
    return new TtsProviderError(rejection, { ...base, delivery: 'rejected', scope });
  }
  if (status >= 400) {
    // Unknown 4xx values may identify an input, voice or model problem. Isolate the target
    // instead of cooling the account or triggering an unnecessary whole-chapter voice change.
    return new TtsProviderError(status === 400 || status === 422 ? 'invalid_input' : 'invalid_request',
      { ...base, delivery: 'rejected', scope: 'input' });
  }
  return new TtsProviderError('unavailable', { ...base, delivery: 'rejected', scope: 'provider' });
}

function errorCode(error: unknown): string | undefined {
  if (error === null || typeof error !== 'object') return undefined;
  const value = error as { code?: unknown; cause?: unknown };
  if (typeof value.code === 'string') return value.code;
  if (value.cause) {
    const cause = value.cause as { code?: unknown; errors?: unknown };
    if (typeof cause.code === 'string') return cause.code;
    if (Array.isArray(cause.errors)) {
      for (const nested of cause.errors) {
        const code = errorCode(nested);
        if (code) return code;
      }
    }
  }
  return undefined;
}

function networkDetail(code?: string): FailureDetail {
  if (!code) return 'network';
  if (['ENOTFOUND', 'EAI_AGAIN', 'EAI_NONAME', 'EAI_NODATA', 'ENODATA'].includes(code)) return 'dns';
  if (/CERT|TLS|SSL|SELF_SIGNED|VERIFY_LEAF/.test(code)) return 'tls';
  if (code.includes('TIMEOUT') || code === 'ETIMEDOUT') return 'timeout';
  if (['ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET'].includes(code)) return 'connection_reset';
  return NOT_SENT_CODES.has(code) ? 'connect' : 'network';
}

const NOT_SENT_CODES = new Set([
  'ENOTFOUND', 'EAI_AGAIN', 'EAI_NONAME', 'EAI_NODATA', 'ENODATA', 'ECONNREFUSED', 'EHOSTUNREACH',
  'ENETUNREACH', 'EHOSTDOWN', 'ENETDOWN', 'CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'ERR_TLS_CERT_ALTNAME_INVALID',
]);

export async function fetchAudio(
  url: string, request: RequestInit, signal?: AbortSignal, timeout = AbortSignal.timeout(90_000),
  provider?: PronunciationProvider,
): Promise<Response> {
  try {
    const response = await fetch(url, { ...request, redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    if (!response.ok) throw await failureForResponse(response, provider);
    return response;
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof TtsProviderError) throw error;
    if (timeout.aborted) {
      throw new TtsProviderError('timeout', { uncertain: true, delivery: 'unknown', scope: 'network' });
    }
    const code = errorCode(error);
    if (code && NOT_SENT_CODES.has(code)) {
      throw new TtsProviderError('unavailable', { uncertain: false, delivery: 'not_sent', scope: 'network', detail: networkDetail(code) });
    }
    // A connection dropped after dispatch may already have consumed provider quota.
    throw new TtsProviderError('unavailable', { uncertain: true, delivery: 'unknown', scope: 'network', detail: networkDetail(code) });
  }
}

export const AUDIO_MIME_TYPES = {
  wav: ['audio/wav', 'audio/x-wav', 'audio/wave', 'audio/vnd.wave'],
  mp3: ['audio/mpeg', 'audio/mp3', 'audio/mpeg3', 'audio/x-mpeg', 'audio/x-mp3'],
  webm: ['audio/webm'],
  ogg: ['audio/ogg', 'application/ogg'],
  pcm: ['audio/raw', 'audio/pcm', 'audio/x-pcm', 'audio/l16', 'audio/pcm;rate=24000'],
  json: ['application/json'],
} as const;
export type AudioFormat = keyof typeof AUDIO_MIME_TYPES;
const GENERIC_BINARY_TYPES = new Set(['application/octet-stream', 'binary/octet-stream', 'application/binary']);

function mediaType(response: Response): string {
  return response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() ?? '';
}

function isAllowedMediaType(type: string, format: AudioFormat): boolean {
  if (!type) return false;
  if (GENERIC_BINARY_TYPES.has(type)) return format !== 'json';
  if (format === 'pcm' && type.startsWith('audio/')) return true;
  return (AUDIO_MIME_TYPES[format] as readonly string[]).some((allowed) => allowed === type);
}

export function looksTextual(bytes: Uint8Array): boolean {
  let start = 0;
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) start = 3;
  while (start < bytes.length && bytes[start] !== undefined && /[ \t\r\n]/u.test(String.fromCharCode(bytes[start]!))) start++;
  if (start >= bytes.length) return false;
  const sample = bytes.subarray(start, Math.min(bytes.length, start + 64));
  let printable = 0;
  for (const byte of sample) {
    if (byte < 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d) return false;
    if (byte < 0x7f) printable++;
  }
  if (printable / sample.length < 0.9) return false;
  const prefix = Buffer.from(sample).toString('utf8').trimStart();
  const first = prefix[0];
  if (first !== '<' && first !== '{' && first !== '[') return false;
  if (prefix.length < 2) return false;
  if (first === '<') return /^<(?:!doctype\s+html|html[\s>]|\?xml|head[\s>]|body[\s>]|error[\s>])/iu.test(prefix);
  return /^[[{]\s*["}\]a-z0-9]/iu.test(prefix);
}

function invalidOutput(detail: FailureDetail = 'container'): TtsProviderError {
  return new TtsProviderError('invalid_output', { uncertain: true, delivery: 'unknown', scope: 'provider', detail });
}

// A successful HTTP exchange can still deliver an unusable or interrupted response.
export function responseFailure(error: unknown, response: Response): never {
  if (!(error instanceof TtsProviderError) || error.status !== undefined) throw error;
  throw new TtsProviderError(error.code, { ...error, status: response.status });
}

export async function readBody(response: Response, format: AudioFormat, signal?: AbortSignal): Promise<Buffer> {
  if (!isAllowedMediaType(mediaType(response), format)) {
    void response.body?.cancel().catch(() => undefined);
    throw invalidOutput('media_type');
  }
  const reader = response.body?.getReader();
  if (!reader) throw invalidOutput('empty');
  // A stalled stream never rejects on its own. Abort the read as soon as the bound passes so the
  // caller learns the outcome instead of waiting for the socket to give up.
  let abort!: () => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    abort = () => reject(signal!.reason instanceof Error ? signal!.reason : new Error('aborted'));
  });
  if (signal) {
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  }
  const buffers: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await (signal ? Promise.race([reader.read(), aborted]) : reader.read());
      if (done) break;
      size += value.length;
      if (size > MAX_AUDIO_BYTES) throw invalidOutput('too_large');
      buffers.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    signal?.throwIfAborted();
    if (error instanceof TtsProviderError) throw error;
    throw new TtsProviderError('unavailable', { uncertain: true, delivery: 'unknown', scope: 'network', detail: 'body_read' });
  } finally {
    signal?.removeEventListener('abort', abort);
  }
  const bytes = Buffer.concat(buffers, size);
  if (!size) throw invalidOutput('empty');
  if (format !== 'json' && looksTextual(bytes)) throw invalidOutput('text_response');
  return bytes;
}

function validateWav(bytes: Buffer): void {
  if (bytes.length < 44 || bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WAVE') {
    throw invalidOutput('wave_header');
  }
  const riffSize = bytes.readUInt32LE(4);
  if (riffSize < 36 || riffSize + 8 > bytes.length) throw invalidOutput('riff_size');
  let format = false;
  let data = false;
  for (let offset = 12; offset + 8 <= bytes.length;) {
    const tag = bytes.toString('ascii', offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    const start = offset + 8;
    const remaining = bytes.length - start;
    if (size > remaining) throw invalidOutput('chunk_size');
    if (tag === 'fmt ') {
      if (format || size < 16 || bytes.readUInt16LE(start) !== 1 || bytes.readUInt16LE(start + 2) < 1 ||
          bytes.readUInt16LE(start + 14) !== 16) throw invalidOutput('format');
      format = true;
    } else if (tag === 'data') {
      if (size === 0 || size % 2 !== 0) throw invalidOutput('pcm_data');
      data = true;
    }
    offset = start + size + (size % 2);
  }
  if (!format || !data) throw invalidOutput('missing_data');
}

const MP3_BITRATES = [
  [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
  [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
  [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
  [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
];
const MP3_SAMPLE_RATES = [44_100, 48_000, 32_000];

function mp3FrameLength(header: Buffer, offset: number): number | null {
  if (offset + 4 > header.length) return null;
  const b1 = header[offset + 1]!;
  const b2 = header[offset + 2]!;
  if (header[offset] !== 0xff || (b1 & 0xe0) !== 0xe0) return null;
  const version = (b1 >> 3) & 3;
  const layer = (b1 >> 1) & 3;
  if (version === 1 || layer === 0) return null;
  const bitrateIndex = (b2 >> 4) & 0xf;
  const sampleIndex = (b2 >> 2) & 3;
  if (bitrateIndex === 0 || bitrateIndex === 15 || sampleIndex === 3) return null;
  const mpeg1 = version === 3;
  const layerIndex = layer === 3 ? 0 : layer === 2 ? 1 : layer === 1 ? 2 : 3;
  const tableIndex = mpeg1 ? layerIndex : layerIndex + 1;
  const bitrate = MP3_BITRATES[tableIndex]![bitrateIndex]! * 1_000;
  const sampleRate = MP3_SAMPLE_RATES[sampleIndex]! / (mpeg1 ? 1 : version === 2 ? 2 : 4);
  const padding = (b2 >> 1) & 1;
  if (layer === 3) return Math.floor((mpeg1 ? 12 : 72) * bitrate / sampleRate + padding * 4);
  if (layer === 1 && !mpeg1) return Math.floor(72 * bitrate / sampleRate + padding);
  return Math.floor((mpeg1 ? 144 : 72) * bitrate / sampleRate + padding);
}

function validateMp3(bytes: Buffer): void {
  if (bytes.length < 4) throw invalidOutput();
  let offset = 0;
  if (bytes.toString('ascii', 0, 3) === 'ID3') {
    if (bytes.length < 10) throw invalidOutput();
    const sizeBytes = bytes.subarray(6, 10);
    if ([...sizeBytes].some((byte) => (byte & 0x80) !== 0)) throw invalidOutput();
    const tagSize = ((sizeBytes[0]! & 0x7f) << 21) | ((sizeBytes[1]! & 0x7f) << 14) |
      ((sizeBytes[2]! & 0x7f) << 7) | (sizeBytes[3]! & 0x7f);
    offset = 10 + tagSize + ((bytes[5]! & 0x10) ? 10 : 0);
    if (offset >= bytes.length) throw invalidOutput();
  }
  const limit = Math.min(bytes.length - 4, offset + 4_096);
  for (let position = offset; position <= limit; position++) {
    const length = mp3FrameLength(bytes, position);
    if (length === null) continue;
    if (length < 4 || position + length > bytes.length) throw invalidOutput();
    return;
  }
  throw invalidOutput();
}

function validateWebm(bytes: Buffer): void {
  if (bytes.length < 16 || bytes[0] !== 0x1a || bytes[1] !== 0x45 || bytes[2] !== 0xdf || bytes[3] !== 0xa3) {
    throw invalidOutput();
  }
}

function validateOgg(bytes: Buffer): void {
  if (bytes.length < 27 || bytes.toString('ascii', 0, 4) !== 'OggS' || bytes[4] !== 0) throw invalidOutput();
  const segments = bytes[26]!;
  if (27 + segments > bytes.length) throw invalidOutput();
}

export function validateAudioBytes(bytes: Buffer, format: Exclude<AudioFormat, 'json' | 'pcm'>): void {
  if (!bytes.length || looksTextual(bytes)) throw invalidOutput();
  if (format === 'wav') validateWav(bytes);
  else if (format === 'mp3') validateMp3(bytes);
  else if (format === 'webm') validateWebm(bytes);
  else if (format === 'ogg') validateOgg(bytes);
}

export async function readAudio(response: Response, format: 'wav' | 'mp3' | 'webm' | 'ogg', signal?: AbortSignal): Promise<Buffer> {
  try {
    const bytes = await readBody(response, format, signal);
    validateAudioBytes(bytes, format);
    return bytes;
  } catch (error) {
    signal?.throwIfAborted();
    responseFailure(error, response);
  }
}

export function assertPcmResponse(response: Response): void {
  if (!isAllowedMediaType(mediaType(response), 'pcm')) {
    void response.body?.cancel().catch(() => undefined);
    responseFailure(invalidOutput('media_type'), response);
  }
}
