import { DEFAULT_FORMAT } from './formats.ts';
import type { SynthesisRequest, SynthesisResult, TtsProvider } from './provider.ts';
import { rateToSsml } from './ssml.ts';
import { FISH_TTS_ENDPOINT, SPEECHIFY_TTS_ENDPOINT, TtsProviderError, fetchAudio, readAudio } from './transport.ts';

const SAMPLE_RATE = 24_000;
const WAV_HEADER_BYTES = 44;
const FISH_PROVISIONAL_RIFF_SIZE = 0xffffff24;
const SPEECHIFY_PROVISIONAL_RIFF_SIZE = 0xffffffff;
const WAV_TYPES = ['audio/wav', 'audio/x-wav', 'audio/wave', 'audio/vnd.wave', 'application/octet-stream'];

function invalidOutput(): TtsProviderError {
  return new TtsProviderError('invalid_output', { uncertain: true });
}

async function postAudio(
  url: string, headers: Record<string, string>, body: object, wav: boolean, signal?: AbortSignal,
): Promise<Buffer> {
  signal?.throwIfAborted();
  const timeout = AbortSignal.timeout(90_000);
  const response = await fetchAudio(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  }, signal, timeout);
  const mediaType = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  if (!mediaType || !(wav ? WAV_TYPES.includes(mediaType) : mediaType === 'application/json')) {
    void response.body?.cancel().catch(() => undefined);
    signal?.throwIfAborted();
    throw invalidOutput();
  }
  try {
    const bytes = await readAudio(response, wav, signal);
    signal?.throwIfAborted();
    return bytes;
  } catch (error) {
    signal?.throwIfAborted();
    if (timeout.aborted) throw new TtsProviderError('timeout', { uncertain: true });
    throw error;
  }
}

function encodeWav(pcm: Buffer, sampleRate: number): Buffer {
  const downsample = sampleRate === SAMPLE_RATE * 2;
  const dataBytes = downsample ? Math.floor(pcm.length / 4) * 2 : pcm.length;
  if (dataBytes === 0) throw invalidOutput();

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
      audio.toString('latin1', 8, 12) !== 'WAVE') throw invalidOutput();
  const riffSize = audio.readUInt32LE(4);
  const provisional = riffSize === (provider === 'fish' ? FISH_PROVISIONAL_RIFF_SIZE : SPEECHIFY_PROVISIONAL_RIFF_SIZE);
  if (riffSize !== audio.length - 8 && !provisional) throw invalidOutput();

  let sampleRate = 0;
  for (let offset = 12; offset + 8 <= audio.length;) {
    const tag = audio.toString('latin1', offset, offset + 4);
    const size = audio.readUInt32LE(offset + 4);
    const start = offset + 8;
    const remaining = audio.length - start;
    if (tag === 'data') {
      // A provisional data chunk covers the rest of the bounded response.
      const provisionalData = provisional && (size === riffSize - (start - 8) || size === 0xffffffff);
      const dataBytes = provisionalData ? remaining : size;
      if (sampleRate === 0 || dataBytes === 0 || dataBytes > remaining || dataBytes % 2 !== 0) break;
      const normalized = encodeWav(audio.subarray(start, start + dataBytes), sampleRate);
      return { audio: normalized, contentType: 'audio/x-wav', provider };
    }
    if (size + size % 2 > remaining) break;
    if (tag === 'fmt ') {
      if (sampleRate !== 0 || size < 16 || audio.readUInt16LE(start) !== 1 || audio.readUInt16LE(start + 2) !== 1 ||
          audio.readUInt16LE(start + 12) !== 2 || audio.readUInt16LE(start + 14) !== 16) break;
      sampleRate = audio.readUInt32LE(start + 4);
      const supportedRate = sampleRate === SAMPLE_RATE || (provider === 'speechify' && sampleRate === SAMPLE_RATE * 2);
      if (!supportedRate || audio.readUInt32LE(start + 8) !== sampleRate * 2) break;
    }
    offset = start + size + size % 2;
  }
  throw invalidOutput();
}

function speechifyWav(bytes: Buffer): Buffer {
  let payload: { audio_format?: unknown; audio_data?: unknown } | null;
  try {
    payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw invalidOutput();
  }
  if (payload?.audio_format !== 'wav' || typeof payload.audio_data !== 'string') throw invalidOutput();
  const audio = Buffer.from(payload.audio_data, 'base64');
  // Buffer's decoder otherwise silently accepts malformed or noncanonical Base64.
  if (audio.toString('base64') !== payload.audio_data) throw invalidOutput();
  return audio;
}

export class FishTtsProvider implements TtsProvider {
  readonly id = 'fish';
  readonly #apiKey: string;
  readonly #model: string;

  constructor(apiKey: string, model = 's3-pro-free') {
    this.#apiKey = apiKey;
    this.#model = model;
  }

  async synthesize(request: SynthesisRequest, signal?: AbortSignal): Promise<SynthesisResult> {
    if (request.format !== DEFAULT_FORMAT) throw new Error('unsupported format for Fish Audio');
    const reference = request.voice.providerVoiceId;
    const audio = await postAudio(FISH_TTS_ENDPOINT, {
      Authorization: `Bearer ${this.#apiKey}`,
      model: this.#model,
    }, {
      text: request.text,
      format: 'wav',
      sample_rate: SAMPLE_RATE,
      prosody: { speed: request.rate },
      ...(reference === 'fish-default' ? {} : { reference_id: reference }),
    }, true, signal);
    return wavResult(audio, this.id);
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
    const text = request.text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    const input = `<speak><prosody rate="${rateToSsml(request.rate)}">${text}</prosody></speak>`;
    const bytes = await postAudio(SPEECHIFY_TTS_ENDPOINT, {
      Authorization: `Bearer ${this.#apiKey}`,
      Accept: 'application/json',
    }, {
      input,
      voice_id: request.voice.providerVoiceId,
      model: this.#model,
      audio_format: 'wav',
    }, false, signal);
    return wavResult(speechifyWav(bytes), this.id);
  }
}
