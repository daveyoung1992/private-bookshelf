export const PCM_STREAM_PATH = '/api/tts/stream';
export const MAX_VIRTUAL_AUDIO_BYTES = 96 * 1024 * 1024;
const LOWER_ERROR_CODE = /^[a-z_]{1,40}$/u;
const IMPORT_ERROR_CODE = /^(?:EPUB|DOCUMENT)_[A-Z_]{1,40}$/u;

export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;
  deliveryId?: string;
  retryAfterSeconds?: number;
  retryAtMs?: number;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export class VirtualAudioLimitError extends Error {
  constructor() {
    super('virtual audio exceeds the allowed size');
  }
}

export type AdminPreviewAudio = Blob & { actualVoiceLabel?: string };

export async function readAdminPreviewAudio(response: Response): Promise<AdminPreviewAudio> {
  const audio = await response.blob();
  const header = response.headers.get('X-PBS-Preview-Voice-Label');
  if (!header) return audio;
  try {
    const actualVoiceLabel = decodeURIComponent(header).trim();
    return actualVoiceLabel ? Object.assign(audio, { actualVoiceLabel }) : audio;
  } catch (error) {
    if (error instanceof URIError) return audio;
    throw error;
  }
}

export async function readBoundedWav(response: Response): Promise<Blob> {
  const expected = Number(response.headers.get('content-length'));
  const type = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
  if (response.status !== 200 || type !== 'audio/wav' || !Number.isSafeInteger(expected) ||
      expected <= 0 || expected > MAX_VIRTUAL_AUDIO_BYTES || !response.body) {
    void response.body?.cancel().catch(() => undefined);
    if (expected > MAX_VIRTUAL_AUDIO_BYTES) throw new VirtualAudioLimitError();
    throw new Error('invalid chapter audio response');
  }
  let bytes = 0;
  const bounded = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      bytes += chunk.byteLength;
      if (bytes > expected) throw new VirtualAudioLimitError();
      controller.enqueue(chunk);
    },
    flush() { if (bytes !== expected) throw new Error('incomplete chapter audio'); },
  }));
  return new Response(bounded, { headers: { 'Content-Type': 'audio/wav' } }).blob();
}

export async function apiError(response: Response, operation: string, path = ''): Promise<ApiError> {
  const message = `${operation}: ${response.status}`;
  const body: { error?: unknown; code?: unknown } | null = await response.json().catch(() => null);
  const missingBook = response.status === 404 && (path.startsWith('/api/books/') || path.startsWith('/api/me/books/'));
  if (missingBook && body?.error === 'book not found') return new ApiError(404, 'book not found');
  if (response.status === 409 && body?.error === 'book content version changed') return new ApiError(409, body.error);
  const readerState = /^\/api\/me\/books\/[^/]+\/reader-state$/u.test(path);
  if (readerState && response.status === 404 && body?.error === 'not found') return new ApiError(404, 'not found');
  if (response.status === 400 && body?.error === 'invalid speech anchor' && (path === '/api/tts/speak' || path === PCM_STREAM_PATH)) {
    return new ApiError(400, message, 'invalid_anchor');
  }
  const code = typeof body?.code === 'string' && (LOWER_ERROR_CODE.test(body.code) || IMPORT_ERROR_CODE.test(body.code))
    ? body.code
    : typeof body?.error === 'string' && (LOWER_ERROR_CODE.test(body.error) || IMPORT_ERROR_CODE.test(body.error))
      ? body.error : undefined;
  return new ApiError(response.status, message, code);
}

export function withRetryAfter(error: ApiError, response: Response): ApiError {
  const value = response.headers.get('retry-after')?.trim();
  if (value && /^\d+$/.test(value)) {
    const seconds = Number(value);
    if (Number.isSafeInteger(seconds) && Number.isSafeInteger(seconds * 1000)) {
      error.retryAfterSeconds = seconds;
      error.retryAtMs = Date.now() + seconds * 1000;
    }
  }
  return error;
}
