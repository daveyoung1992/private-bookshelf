import { DEFAULT_FORMAT } from './formats.ts';
import type { SynthesisRequest, SynthesisResult, TtsProvider } from './provider.ts';
import { speechPayload, TTS_WAV_SAMPLE_RATE as SAMPLE_RATE } from './prepare-speech.ts';
import { FISH_TTS_ENDPOINT, SPEECHIFY_TTS_ENDPOINT, TtsProviderError, fetchAudio, readBody, responseFailure, type FailureDetail } from './transport.ts';

const WAV_HEADER_BYTES = 44;
const FISH_STREAM_DATA_SIZE = 0xffffff00;
const STREAMING_CHUNK_SIZE = 0xffffffff;
function invalidOutput(detail: FailureDetail): TtsProviderError {
  return new TtsProviderError('invalid_output', { uncertain: true, detail });
}

async function postAudio(
  provider: 'fish' | 'speechify', url: string, headers: Record<string, string>, body: string, wav: boolean, signal?: AbortSignal,
  timeoutMs = 90_000,
): Promise<SynthesisResult> {
  signal?.throwIfAborted();
  const timeout = AbortSignal.timeout(timeoutMs);
  const response = await fetchAudio(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body,
  }, signal, timeout, provider);
  const mediaType = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  // readBody validates WAV MIME types, including generic binary transports.
  if (!wav && mediaType !== 'application/json') {
    void response.body?.cancel().catch(() => undefined);
    signal?.throwIfAborted();
    responseFailure(invalidOutput('media_type'), response);
  }
  try {
    // The body must answer within the same bound as the headers: a stalled audio stream cannot hold its slot until the lease ends.
    const bytes = await readBody(response, wav ? 'wav' : 'json', signal ? AbortSignal.any([signal, timeout]) : timeout);
    signal?.throwIfAborted();
    return wavResult(wav ? bytes : speechifyWav(bytes), provider);
  } catch (error) {
    signal?.throwIfAborted();
    if (timeout.aborted) {
      throw new TtsProviderError('timeout', { uncertain: true, delivery: 'unknown', scope: 'network', status: response.status });
    }
    responseFailure(error, response);
  }
}

function encodeWav(pcm: Buffer, sampleRate: number): Buffer {
  const downsample = sampleRate === SAMPLE_RATE * 2;
  const dataBytes = downsample ? Math.floor(pcm.length / 4) * 2 : pcm.length;
  if (dataBytes === 0) throw invalidOutput('pcm_data');

  const wav = Buffer.alloc(WAV_HEADER_BYTES + dataBytes);
  wav.write('RIFF', 0, 'ascii');
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8, 'ascii');
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); // PCM
  wav.writeUInt16LE(1, 22); // Mono
  wav.writeUInt32LE(SAMPLE_RATE, 24);
  wav.writeUInt32LE(SAMPLE_RATE * 2, 28);
  wav.writeUInt16LE(2, 32); // One 16-bit sample per frame
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36, 'ascii');
  wav.writeUInt32LE(dataBytes, 40);
  if (downsample) {
    for (let output = 0; output < dataBytes; output += 2) {
      const input = output * 2;
      const sample = Math.trunc((pcm.readInt16LE(input) + pcm.readInt16LE(input + 2)) / 2);
      wav.writeInt16LE(sample, WAV_HEADER_BYTES + output);
    }
  } else {
    pcm.copy(wav, WAV_HEADER_BYTES);
  }
  return wav;
}

function wavResult(audio: Buffer, provider: 'fish' | 'speechify'): SynthesisResult {
  if (audio.length < WAV_HEADER_BYTES || audio.toString('latin1', 0, 4) !== 'RIFF' ||
      audio.toString('latin1', 8, 12) !== 'WAVE') throw invalidOutput('wave_header');
  const riffSize = audio.readUInt32LE(4);
  const provisional = riffSize === STREAMING_CHUNK_SIZE;
  const mismatch = riffSize !== audio.length - 8 && !provisional;
  if (mismatch && provider !== 'fish') throw invalidOutput('riff_size');

  let sampleRate = 0;
  for (let offset = 12; offset + 8 <= audio.length;) {
    const tag = audio.toString('latin1', offset, offset + 4);
    const size = audio.readUInt32LE(offset + 4);
    const start = offset + 8;
    const remaining = audio.length - start;
    if (tag === 'data') {
      // Fish declares a fixed streaming data length. The RIFF length also counts
      // all preceding chunks (including optional fshw and word padding).
      const fishHeader = provider === 'fish' && riffSize === FISH_STREAM_DATA_SIZE + start - 8;
      const fishStream = fishHeader && (size === FISH_STREAM_DATA_SIZE || size === STREAMING_CHUNK_SIZE);
      if (mismatch && !fishStream && !(fishHeader && size === remaining)) throw invalidOutput('riff_size');
      const provisionalData = provisional && (size === riffSize - (start - 8) || size === STREAMING_CHUNK_SIZE);
      if (provider === 'fish' && provisional && !provisionalData && size !== remaining) throw invalidOutput('chunk_size');
      const dataBytes = provisionalData || fishStream ? remaining : size;
      if (sampleRate === 0 || dataBytes === 0 || dataBytes > remaining || dataBytes % 2 !== 0) throw invalidOutput('pcm_data');
      const normalized = encodeWav(audio.subarray(start, start + dataBytes), sampleRate);
      return { audio: normalized, contentType: 'audio/x-wav', provider };
    }
    if (size + size % 2 > remaining) throw invalidOutput('chunk_size');
    if (tag === 'fmt ') {
      if (sampleRate !== 0 || size < 16 || audio.readUInt16LE(start) !== 1 || audio.readUInt16LE(start + 2) !== 1 ||
          audio.readUInt16LE(start + 12) !== 2 || audio.readUInt16LE(start + 14) !== 16) throw invalidOutput('format');
      sampleRate = audio.readUInt32LE(start + 4);
      const supportedRate = sampleRate === SAMPLE_RATE || (provider === 'speechify' && sampleRate === SAMPLE_RATE * 2);
      if (!supportedRate) throw invalidOutput('sample_rate');
      if (audio.readUInt32LE(start + 8) !== sampleRate * 2) throw invalidOutput('byte_rate');
    }
    offset = start + size + size % 2;
  }
  throw invalidOutput('missing_data');
}

function speechifyWav(bytes: Buffer): Buffer {
  let payload: { audio_format?: unknown; audio_data?: unknown } | null;
  try {
    payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw invalidOutput('json');
  }
  if (payload?.audio_format !== 'wav' || typeof payload.audio_data !== 'string') throw invalidOutput('encoding');
  const audio = Buffer.from(payload.audio_data, 'base64');
  // Buffer's decoder otherwise silently accepts malformed or noncanonical Base64.
  if (audio.toString('base64') !== payload.audio_data) throw invalidOutput('base64');
  return audio;
}

export class FishTtsProvider implements TtsProvider {
  readonly id = 'fish';
  readonly #apiKey: string;
  readonly #model: string;
  readonly #timeoutMs: number;

  constructor(apiKey: string, model = 's3-pro-free', timeoutMs = 90_000) {
    this.#apiKey = apiKey;
    this.#model = model;
    this.#timeoutMs = timeoutMs;
  }

  async synthesize(request: SynthesisRequest, signal?: AbortSignal): Promise<SynthesisResult> {
    if (request.format !== DEFAULT_FORMAT) throw new Error('unsupported format for Fish Audio');
    const payload = speechPayload('fish', request, this.#model);
    if (payload.kind !== 'json') throw new Error('invalid prepared Fish payload');
    return postAudio(this.id, FISH_TTS_ENDPOINT, {
      Authorization: `Bearer ${this.#apiKey}`,
      model: this.#model,
    }, payload.body, true, signal, this.#timeoutMs);
  }
}

export class SpeechifyTtsProvider implements TtsProvider {
  readonly id = 'speechify';
  readonly #apiKey: string;
  readonly #model: string;

  constructor(apiKey: string, model = 'simba-3.5') {
    this.#apiKey = apiKey;
    this.#model = model;
  }

  async synthesize(request: SynthesisRequest, signal?: AbortSignal): Promise<SynthesisResult> {
    if (request.format !== DEFAULT_FORMAT) throw new Error('unsupported format for Speechify');
    const payload = speechPayload('speechify', request, this.#model);
    if (payload.kind !== 'json') throw new Error('invalid prepared Speechify payload');
    return postAudio(this.id, SPEECHIFY_TTS_ENDPOINT, {
      Authorization: `Bearer ${this.#apiKey}`,
      Accept: 'application/json',
    }, payload.body, false, signal);
  }
}
