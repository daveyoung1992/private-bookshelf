import { WebAudioPlayer } from '../tts/WebAudioPlayer';
import { waitForSpeech } from './speechLookahead';
import { audioOutputTime, type QualityMedia } from './playbackQuality';

export const SAMPLE_RATE = 24_000;
const SLICE_FRAMES = SAMPLE_RATE / 10;
const MAX_SCHEDULED_SLICES = 8;
const START_LEAD_SECONDS = 0.04;

let sharedPlayer: WebAudioPlayer | undefined;
let sharedPcmContext: AudioContext | undefined;

export function getAlreadyRunningPcmContext(): AudioContext | undefined {
  return sharedPcmContext?.state === 'running' ? sharedPcmContext : undefined;
}

/** Reader's play gesture already warms this context via ensureSharedAudioContext. */
export async function getRunningPcmContext(timeoutMs = 150): Promise<AudioContext | undefined> {
  if (typeof AudioContext === 'undefined' || typeof ReadableStream === 'undefined' ||
    typeof navigator === 'undefined' || !navigator.userActivation?.hasBeenActive) return undefined;
  try {
    sharedPlayer ??= new WebAudioPlayer();
    // A browser that blocks autoplay can leave resume() pending indefinitely.
    const ready = sharedPlayer.ensureContext().then(context => {
      sharedPcmContext = context as AudioContext;
    });
    await waitForSpeech(ready, AbortSignal.timeout(timeoutMs));
    return getAlreadyRunningPcmContext();
  } catch {
    return undefined;
  }
}

export class PcmDecoder {
  private lowByte?: number;

  *decode(bytes: Uint8Array): Generator<Float32Array<ArrayBuffer>> {
    let offset = 0;
    while (offset < bytes.length) {
      const availableBytes = bytes.length - offset + Number(this.lowByte !== undefined);
      const frames = Math.min(SLICE_FRAMES, Math.floor(availableBytes / 2));
      if (frames === 0) {
        this.lowByte = bytes[offset];
        return;
      }
      const samples = new Float32Array(frames);
      for (let i = 0; i < frames; i++) {
        const low = this.lowByte ?? bytes[offset++]!;
        this.lowByte = undefined;
        const bits = low | (bytes[offset++]! << 8);
        samples[i] = ((bits << 16) >> 16) / 32768;
      }
      yield samples;
    }
  }

  finish(): void {
    if (this.lowByte !== undefined) throw new Error('incomplete PCM sample');
  }
}

type Slice = {
  buffer: AudioBuffer;
  offset: number;
  startTime: number;
  source?: AudioBufferSourceNode;
};

/** One response. Keep a small audio-clock queue and release each played slice. */
export class PcmStreamPlayer {
  private readonly interruption = new AbortController();
  private readonly slices: Slice[] = [];
  private paused = false;
  private started = false;
  private startTimer?: ReturnType<typeof setTimeout>;
  private wake?: () => void;
  private outputSeconds = 0;

  constructor(private readonly context: AudioContext, private readonly onStarted: () => void,
    private readonly quality?: QualityMedia) {
    quality?.clock(() => this.readQuality());
  }

  private sliceOutput(slice: Slice, clock: number) {
    return Math.min((slice.buffer.length - slice.offset) / SAMPLE_RATE, Math.max(0, clock - slice.startTime));
  }

  private readQuality() {
    const clock = audioOutputTime(this.context);
    let position = this.outputSeconds;
    let tail = clock;
    for (const slice of this.slices) {
      if (!slice.source) continue;
      position += this.sliceOutput(slice, clock);
      if (slice.startTime <= tail + 0.00001) {
        tail = Math.max(tail, slice.startTime + (slice.buffer.length - slice.offset) / SAMPLE_RATE);
      }
    }
    return { position, rate: 1, bufferMs: Math.max(0, tail - clock) * 1000 };
  }

  pause(): void {
    if (this.paused) return;
    this.paused = true;
    clearTimeout(this.startTimer);
    const now = this.context.currentTime;
    const first = this.slices[0];
    if (first && now > first.startTime) this.reportStarted();
    // Keep the shared clock running. Only this response's sources are paused.
    for (const slice of this.slices) {
      if (this.quality) this.outputSeconds += this.sliceOutput(slice, now);
      slice.offset += Math.floor(Math.max(0, now - slice.startTime) * SAMPLE_RATE);
      this.stopSource(slice);
    }
    while (this.slices[0] && this.slices[0].offset >= this.slices[0].buffer.length) this.slices.shift();
  }

  resume(): void {
    if (!this.paused || this.interruption.signal.aborted) return;
    this.paused = false;
    try {
      for (const [index, slice] of this.slices.entries()) this.schedule(slice, this.slices[index - 1]);
    } catch (error) {
      this.interruption.abort(error);
    }
    this.wake?.();
  }

  async play(open: (signal: AbortSignal) => Promise<ReadableStream<Uint8Array>>, playback: AbortSignal): Promise<void> {
    const signal = AbortSignal.any([playback, this.interruption.signal]);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let eof = false;
    let cancelled = false;
    const cancelReader = () => {
      if (!reader || eof || cancelled) return;
      cancelled = true;
      void reader.cancel().catch(() => undefined);
    };
    const onStateChange = () => {
      if (this.context.state !== 'running') this.interruption.abort(new Error('PCM audio context interrupted'));
    };
    const cleanup = () => {
      clearTimeout(this.startTimer);
      for (const slice of this.slices) this.stopSource(slice);
      this.slices.length = 0;
      this.wake?.();
    };
    const onAbort = () => {
      this.quality?.freeze();
      cancelReader();
      cleanup();
    };
    this.context.addEventListener('statechange', onStateChange);
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      onStateChange();
      signal.throwIfAborted();
      const incoming = await waitForSpeech(open(signal).then((body) => {
        if (signal.aborted) {
          void body.cancel().catch(() => undefined);
          signal.throwIfAborted();
        }
        reader = body.getReader();
        return reader;
      }), signal);
      const decoder = new PcmDecoder();
      let hasAudio = false;
      for (;;) {
        await this.waitWhile(() => this.paused || this.slices.length >= MAX_SCHEDULED_SLICES, signal);
        const { done, value } = await incoming.read();
        signal.throwIfAborted();
        if (done) break;
        for (const samples of decoder.decode(value)) {
          await this.waitWhile(() => this.paused || this.slices.length >= MAX_SCHEDULED_SLICES, signal);
          const buffer = this.context.createBuffer(1, samples.length, SAMPLE_RATE);
          buffer.copyToChannel(samples, 0);
          const slice: Slice = { buffer, offset: 0, startTime: 0 };
          const previous = this.slices.at(-1);
          this.slices.push(slice);
          this.schedule(slice, previous);
          hasAudio = true;
        }
      }
      eof = true;
      decoder.finish();
      if (!hasAudio) throw new Error('empty audio response');
      await this.waitWhile(() => this.paused || this.slices.length > 0, signal);
    } catch (error) {
      signal.throwIfAborted();
      throw error;
    } finally {
      signal.removeEventListener('abort', onAbort);
      this.context.removeEventListener('statechange', onStateChange);
      cancelReader();
      if (!eof) this.interruption.abort();
      reader?.releaseLock();
      this.quality?.freeze();
      cleanup();
    }
  }

  private async waitWhile(blocked: () => boolean, signal: AbortSignal): Promise<void> {
    while (!signal.aborted && blocked()) {
      await new Promise<void>((resolve) => { this.wake = resolve; });
      this.wake = undefined;
    }
    signal.throwIfAborted();
  }

  private schedule(slice: Slice, previous?: Slice): void {
    const now = this.context.currentTime;
    const tail = previous ? previous.startTime + (previous.buffer.length - previous.offset) / SAMPLE_RATE : 0;
    slice.startTime = tail > now ? tail : now + START_LEAD_SECONDS;
    const source = this.context.createBufferSource();
    slice.source = source;
    source.buffer = slice.buffer;
    source.connect(this.context.destination);
    source.onended = () => {
      if (slice.source !== source) return;
      source.disconnect();
      const index = this.slices.indexOf(slice);
      if (index >= 0) {
        this.slices.splice(index, 1);
        if (this.quality) this.outputSeconds += this.sliceOutput(slice, this.context.currentTime);
      }
      this.quality?.sample();
      if (!this.slices.length) this.quality?.waiting();
      this.reportStarted();
      this.wake?.();
    };
    source.start(slice.startTime, slice.offset / SAMPLE_RATE);
    if (!previous) this.quality?.playing();
    if (!this.started && !previous) this.observeStart(slice);
  }

  private observeStart(slice: Slice): void {
    const remaining = slice.startTime - this.context.currentTime;
    if (remaining <= 0) this.reportStarted();
    else this.startTimer = setTimeout(() => this.observeStart(slice), Math.max(4, remaining * 1000));
  }

  private reportStarted(): void {
    if (this.started) return;
    this.started = true;
    clearTimeout(this.startTimer);
    try {
      this.onStarted();
    } catch (error) {
      this.interruption.abort(error);
    }
  }

  private stopSource(slice: Slice): void {
    const source = slice.source;
    if (!source) return;
    slice.source = undefined;
    source.onended = null;
    try {
      source.stop();
    } catch {
      // Scheduling may have failed before the source started.
    }
    source.disconnect();
  }
}
