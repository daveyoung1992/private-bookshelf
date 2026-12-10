import { once } from 'node:events';
import type { ServerResponse } from 'node:http';
import { finished } from 'node:stream/promises';
import { TtsProviderError, type SynthesisStreamResult } from './provider.ts';

export const PCM_STREAM_FORMAT = 'pcm_s16le_24000_mono';
const MAX_BYTES = 16 * 1024 * 1024;

/** Backpressure and authorization apply throughout the response, including cache-free playback. */
export async function relayPcm(res: ServerResponse, audio: SynthesisStreamResult, signal: AbortSignal, authorize: () => void) {
  const reader = audio.stream.getReader();
  const abort = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener('abort', abort, { once: true });
  let bytes = 0;
  let finishedReading = false;
  try {
    signal.throwIfAborted();
    authorize();
    while (true) {
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      authorize();
      if (done) {
        finishedReading = true;
        break;
      }
      if (!value.length) continue;
      if (bytes + value.length > MAX_BYTES) throw new TtsProviderError('invalid_output', { uncertain: true });
      if (!bytes) {
        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Accel-Buffering', 'no');
        res.setHeader('X-PBS-Audio-Format', PCM_STREAM_FORMAT);
        res.setHeader('X-TTS-Provider', audio.provider);
      }
      bytes += value.length;
      if (!res.write(value)) await once(res, 'drain', { signal });
    }
    if (!bytes || bytes % 2 !== 0) throw new TtsProviderError('invalid_output', { uncertain: true });
    const delivered = finished(res, { cleanup: true });
    res.end();
    await delivered;
  } finally {
    signal.removeEventListener('abort', abort);
    if (!finishedReading) void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
