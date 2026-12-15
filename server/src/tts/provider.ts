import type { Config } from "../config.ts";
import type { ProviderVoice } from "../types.ts";
import { speechPayload, type Prepared, type SpeechReading } from './prepare-speech.ts';
import { contentTypeFor, DEFAULT_FORMAT, TTS_STREAM_CONTENT_TYPE, TTS_STREAM_FORMAT } from "./formats.ts";
import { buildSineWav } from "./wav.ts";
import { FishTtsProvider, SpeechifyTtsProvider } from './cloud-providers.ts';
import type { TtsConnection } from './managed-settings.ts';
import { assertPcmResponse, fetchAudio, looksTextual, MAX_AUDIO_BYTES, readAudio, TtsProviderError, type AudioFormat } from './transport.ts';

export { TtsProviderError, type TtsFailure } from './transport.ts';

export type SynthesisRequest = {
  text: string;
  voice: ProviderVoice;
  rate: number;
  format: string;
  prepared?: Prepared;
  reading?: SpeechReading;
};

export type SynthesisResult = {
  audio: Buffer;
  contentType: string;
  provider: string;
};

export type SynthesisStreamResult = {
  stream: ReadableStream<Uint8Array>;
  contentType: string;
  provider: string;
};

function bufferedFormat(format: string): Exclude<AudioFormat, 'json' | 'pcm'> {
  if (format.startsWith('riff-')) return 'wav';
  if (format.includes('mp3')) return 'mp3';
  if (format.startsWith('webm-')) return 'webm';
  if (format.startsWith('ogg-')) return 'ogg';
  throw new Error(`unsupported format: ${format}`);
}

function readPcmStream(response: Response, timeout: AbortSignal, signal?: AbortSignal): ReadableStream<Uint8Array> {
  const body = response.body;
  if (!body) throw new TtsProviderError('invalid_output', { uncertain: true, delivery: 'unknown', scope: 'provider' });
  const reader = body.getReader();
  const lifetime = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let size = 0;
  let stopped = false;
  let onAbort: () => void;
  const prefix: number[] = [];

  function stop(cancel: boolean): void {
    stopped = true;
    lifetime.removeEventListener('abort', onAbort);
    if (cancel) void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }

  return new ReadableStream<Uint8Array>({
    start(controller) {
      onAbort = () => {
        controller.error(signal?.aborted ? signal.reason : new TtsProviderError('timeout', { uncertain: true }));
        stop(true);
      };
      if (lifetime.aborted) onAbort();
      else lifetime.addEventListener('abort', onAbort, { once: true });
    },
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (stopped) return;
        if (done) {
          if (size === 0 || size % 2 !== 0 || looksTextual(Uint8Array.from(prefix))) {
            throw new TtsProviderError('invalid_output', { uncertain: true, delivery: 'unknown', scope: 'provider' });
          }
          controller.close();
          stop(false);
          return;
        }
        if (prefix.length < 64) {
          for (const byte of value) {
            prefix.push(byte);
            if (prefix.length >= 64) break;
          }
        }
        size += value.byteLength;
        if (size > MAX_AUDIO_BYTES || (prefix.length >= 16 && looksTextual(Uint8Array.from(prefix)))) {
          throw new TtsProviderError('invalid_output', { uncertain: true, delivery: 'unknown', scope: 'provider' });
        }
        controller.enqueue(value);
      } catch (error) {
        if (stopped) return;
        controller.error(error instanceof TtsProviderError ? error
          : new TtsProviderError('unavailable', { uncertain: true, delivery: 'unknown', scope: 'network' }));
        stop(true);
      }
    },
    cancel() { stop(true); },
  }, { highWaterMark: 0 });
}

export interface TtsProvider {
  readonly id: string;
  synthesize(request: SynthesisRequest, signal?: AbortSignal): Promise<SynthesisResult>;
  synthesizeStream?(request: SynthesisRequest, signal?: AbortSignal): Promise<SynthesisStreamResult>;
}

export function supportsNativeStream(provider: TtsProvider): provider is TtsProvider & {
  synthesizeStream: NonNullable<TtsProvider['synthesizeStream']>;
} {
  return typeof provider.synthesizeStream === 'function';
}

/**
 * PoC provider: a decodable sine WAV. Exercises the protocol, ACL and response
 * sanitization without any network, credentials or real speech.
 */
export class MockTtsProvider implements TtsProvider {
  readonly id = "mock";

  async synthesize(request: SynthesisRequest, signal?: AbortSignal): Promise<SynthesisResult> {
    if (signal?.aborted) throw new Error("synthesis cancelled");
    const contentType = contentTypeFor(request.format);
    if (!contentType) throw new Error(`unsupported format: ${request.format}`);
    // Only WAV is generated locally; other formats require a real provider.
    if (!contentType.startsWith("audio/x-wav")) {
      throw new Error(`format ${request.format} requires a real provider`);
    }
    const rateHz = Number(/riff-(\d+)khz/.exec(request.format)?.[1] ?? 24) * 1000;
    // Deterministic pitch per voice so different cast bindings sound distinct.
    let hash = 0;
    for (const char of request.voice.providerVoiceId) hash = (hash * 31 + char.codePointAt(0)!) % 1000;
    const durationMs = Math.min(4000, Math.max(250, [...request.text].length * 90));
    const audio = buildSineWav({
      sampleRate: rateHz,
      durationMs,
      frequencyHz: 220 + (hash % 220) * request.rate,
    });
    return { audio, contentType, provider: this.id };
  }
}

/**
 * Real Azure Speech provider, adapted from TTS core's WS-based `synthesis.ts`
 * to the documented REST endpoint. The key and region are read ONLY from
 * server-side config and are never serialized into responses or logs.
 */
export class AzureTtsProvider implements TtsProvider {
  readonly id = "azure";
  private readonly config: Pick<Config, 'azureSpeechKey' | 'azureSpeechRegion'>;

  constructor(config: Pick<Config, 'azureSpeechKey' | 'azureSpeechRegion'>) {
    this.config = config;
  }

  async synthesize(request: SynthesisRequest, signal?: AbortSignal): Promise<SynthesisResult> {
    const contentType = contentTypeFor(request.format);
    if (!contentType) throw new Error(`unsupported format: ${request.format}`);
    const format = bufferedFormat(request.format);
    const response = await this.#requestAudio(request, signal);
    const audio = await readAudio(response, format, signal);
    return { audio, contentType, provider: this.id };
  }

  async synthesizeStream(request: SynthesisRequest, signal?: AbortSignal): Promise<SynthesisStreamResult> {
    if (request.format !== TTS_STREAM_FORMAT || request.voice.provider !== 'azure') {
      throw new Error('unsupported Azure stream request');
    }
    const timeout = AbortSignal.timeout(90_000);
    const response = await this.#requestAudio(request, signal, timeout);
    try {
      assertPcmResponse(response);
    } catch (error) {
      void response.body?.cancel().catch(() => undefined);
      throw error;
    }
    return { stream: readPcmStream(response, timeout, signal), contentType: TTS_STREAM_CONTENT_TYPE, provider: this.id };
  }

  #requestAudio(request: SynthesisRequest, signal?: AbortSignal, timeout?: AbortSignal): Promise<Response> {
    const region = this.config.azureSpeechRegion;
    const url = `https://${region}.tts.speech.microsoft.com/cognitiveservices/v1`;
    const payload = speechPayload('azure', request);
    if (payload.kind !== 'ssml') throw new Error('invalid prepared Azure payload');
    return fetchAudio(url, {
      method: "POST",
      headers: {
        // Credential stays in the outbound request headers only.
        "Ocp-Apim-Subscription-Key": this.config.azureSpeechKey,
        "Content-Type": "application/ssml+xml",
        "X-Microsoft-OutputFormat": request.format,
        "User-Agent": "private-bookshelf/0.1",
      },
      body: payload.xml,
    }, signal, timeout, 'azure');
  }
}

export class QwenTtsProvider implements TtsProvider {
  readonly id = 'qwen';
  private readonly config: Pick<Config, 'qwenUrl' | 'qwenToken'>;

  constructor(config: Pick<Config, 'qwenUrl' | 'qwenToken'>) {
    this.config = config;
  }

  async synthesize(request: SynthesisRequest, signal?: AbortSignal): Promise<SynthesisResult> {
    if (request.format !== DEFAULT_FORMAT) throw new Error('unsupported format for Qwen');
    if ([...request.text].length > 240) throw new Error('Qwen text exceeds 240 characters');
    const payload = speechPayload('qwen', request);
    if (payload.kind !== 'json') throw new Error('invalid prepared Qwen payload');
    const response = await fetchAudio(`${this.config.qwenUrl}/api/synthesis`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(this.config.qwenToken ? { Authorization: `Bearer ${this.config.qwenToken}` } : {}),
      },
      body: payload.body,
    }, signal);
    const audio = await readAudio(response, 'wav', signal);
    return { audio, contentType: 'audio/x-wav', provider: this.id };
  }
}

export function providerForAccount(connection: TtsConnection): TtsProvider {
  if (connection.provider === 'qwen') {
    return new QwenTtsProvider({ qwenUrl: connection.baseUrl, qwenToken: connection.apiKey ?? '' });
  }
  if (connection.provider === 'azure') {
    return new AzureTtsProvider({ azureSpeechKey: connection.apiKey, azureSpeechRegion: connection.region });
  }
  if (connection.provider === 'fish') return new FishTtsProvider(connection.apiKey, connection.model);
  if (connection.provider === 'speechify') return new SpeechifyTtsProvider(connection.apiKey, connection.model);
  return new MockTtsProvider();
}

export async function synthesizeStreamForAccount(
  connection: TtsConnection, request: SynthesisRequest, signal?: AbortSignal,
): Promise<SynthesisStreamResult> {
  if (connection.provider !== 'azure') throw new Error('stream synthesis requires Azure');
  return new AzureTtsProvider({ azureSpeechKey: connection.apiKey, azureSpeechRegion: connection.region })
    .synthesizeStream(request, signal);
}

/** Describes which provider actually serves a voice in this deployment. */
export function providerForVoice(voice: ProviderVoice, config: Config): TtsProvider {
  if (config.ttsProvider === 'qwen') {
    if (voice.provider !== 'qwen') throw new Error('voice not available in Qwen mode');
    return new QwenTtsProvider(config);
  }
  if (config.ttsProvider === "azure") {
    if (voice.provider !== "azure" && voice.provider !== "mock") {
      throw new Error(`voice ${voice.id} is not available in azure mode`);
    }
    return new AzureTtsProvider(config);
  }
  if (voice.provider !== "mock" && voice.provider !== "azure" && voice.provider !== "qwen") {
    throw new Error(`voice ${voice.id} has an unknown provider`);
  }
  return new MockTtsProvider();
}

export { DEFAULT_FORMAT };
