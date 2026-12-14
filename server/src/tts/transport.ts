export const FISH_TTS_ENDPOINT = 'https://api.fish.audio/v1/tts';
export const SPEECHIFY_TTS_ENDPOINT = 'https://api.speechify.ai/v1/audio/speech';
export const MAX_AUDIO_BYTES = 16 * 1024 * 1024;

export type TtsFailure = 'rate_limit' | 'quota' | 'auth' | 'unavailable' | 'timeout' | 'invalid_output' | 'pronunciation_unsupported';

const PRONUNCIATION_CODES = {
  azure: ['InvalidPhoneme', 'UnsupportedPhoneme'],
  fish: ['invalid_phoneme', 'unsupported_phoneme'],
  speechify: ['invalid_pronunciation', 'unsupported_pronunciation'],
} as const;
type PronunciationProvider = keyof typeof PRONUNCIATION_CODES;

async function pronunciationRejected(response: Response, provider: PronunciationProvider): Promise<boolean> {
  const codes: readonly string[] = PRONUNCIATION_CODES[provider];
  const reader = response.body?.getReader();
  if (!reader) return false;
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
      if (size > 4_096) return false;
      chunks.push(value);
    }
    if (deadline.aborted) return false;
    const body = JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
    return [body?.code, body?.error?.code, body?.detail?.code].some((code) => codes.includes(code));
  } catch {
    return false;
  } finally {
    deadline.removeEventListener('abort', stop);
    stop();
    reader.releaseLock();
  }
}

export class TtsProviderError extends Error {
  readonly code: TtsFailure;
  readonly retryAt?: string;
  readonly uncertain: boolean;

  constructor(code: TtsFailure, options: { retryAt?: string; uncertain?: boolean } = {}) {
    super(code);
    this.code = code;
    this.retryAt = options.retryAt;
    this.uncertain = options.uncertain ?? false;
  }
}

async function failureForResponse(response: Response, provider?: PronunciationProvider): Promise<TtsProviderError> {
  if (provider && (response.status === 400 || response.status === 422)) {
    if (await pronunciationRejected(response, provider)) return new TtsProviderError('pronunciation_unsupported');
  } else {
    void response.body?.cancel().catch(() => undefined);
  }
  const after = response.headers.get('retry-after');
  const time = after && (/^\d+$/u.test(after) ? Date.now() + Number(after) * 1000 : Date.parse(after));
  const retryAt = typeof time === 'number' && Number.isFinite(time) && time > Date.now()
    ? new Date(Math.min(time, Date.now() + 7 * 86_400_000)).toISOString() : undefined;
  if (response.status === 429) return new TtsProviderError('rate_limit', { retryAt });
  if (response.status === 402) return new TtsProviderError('quota', { retryAt });
  if (response.status === 401 || response.status === 403) return new TtsProviderError('auth');
  if (response.status === 408 || response.status === 504) return new TtsProviderError('timeout', { uncertain: true });
  return new TtsProviderError('unavailable', { retryAt, uncertain: response.status >= 500 });
}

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
    throw new TtsProviderError(timeout.aborted ? 'timeout' : 'unavailable', { uncertain: true });
  }
}

export async function readAudio(response: Response, wav: boolean, signal?: AbortSignal): Promise<Buffer> {
  const reader = response.body?.getReader();
  if (!reader) throw new TtsProviderError('invalid_output', { uncertain: true });
  const buffers: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_AUDIO_BYTES) throw new TtsProviderError('invalid_output', { uncertain: true });
      buffers.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    signal?.throwIfAborted();
    if (error instanceof TtsProviderError) throw error;
    throw new TtsProviderError('unavailable', { uncertain: true });
  }
  const bytes = Buffer.concat(buffers, size);
  if (!size || (wav && (size < 44 || bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WAVE'))) {
    throw new TtsProviderError('invalid_output', { uncertain: true });
  }
  return bytes;
}
