import { audioOutputTime, emitPlaybackDiagnostic } from './playbackQuality';
import { waitForSpeech } from './speechLookahead';

export const TARGET_SECONDS = 18;
export const MAX_QUEUED_CLIPS = 24;
export const CLOCK_UPDATE_MS = 250;
const START_LEAD_SECONDS = 0.04;
const CLOCK_STALL_MS = 8_000;

export type AudioReading = { position: number; rate: number; bufferMs: number };
export type ContinuousState = 'playing' | 'waiting' | 'paused';
export type ContinuousPlaybackInfo = {
  position: number;
  duration: number;
  playbackRate: number;
  measuredFraction: number;
};
export type ClipEvents = {
  playing(read: () => AudioReading, decodeMs: number, firstStart: boolean): void;
  advance(playedMs: number): void;
  sample(): void;
  ended(natural: boolean): void;
};
export interface ContinuousPlayback {
  readonly signal: AbortSignal;
  readonly empty: boolean;
  info(): ContinuousPlaybackInfo | null;
  append(audio: ArrayBuffer, localRate: boolean, gap: number, events: ClipEvents): Promise<boolean>;
  waitForCapacity(): Promise<void>;
  drain(): Promise<void>;
  afterPlayed(callback: () => void): void;
  pause(): void;
  resume(): Promise<boolean>;
  setRate(rate: number): void;
  measure(): void;
  fail(error: unknown): void;
  dispose(): void;
}

type Clip = {
  buffer: AudioBuffer;
  events: ClipEvents;
  decodeMs: number;
  localRate: boolean;
  rate: number;
  offset: number;
  measured: number;
  start: number;
  gap: number;
  source?: AudioBufferSourceNode;
  heard: boolean;
  playing: boolean;
  afterPlayed?: () => void;
};

/** A queue for one run of adjacent clips on the Reader's unlocked audio context. */
export class ContinuousAudio implements ContinuousPlayback {
  readonly signal: AbortSignal;
  private readonly failed = new AbortController();
  private readonly clips: Clip[] = [];
  private paused = false;
  private pauseEpoch = 0;
  private disposed = false;
  private timer?: ReturnType<typeof setTimeout>;
  private waiters = new Set<() => void>();
  private completedSeconds = 0;
  private duration = 0;
  private playbackRate = 1;
  private lastClock?: { position: number; at: number };

  constructor(private readonly context: AudioContext, signal: AbortSignal, private rate: number,
    private readonly onInterrupted: () => void, private readonly onState?: (state: ContinuousState) => void) {
    this.signal = AbortSignal.any([signal, this.failed.signal]);
    this.signal.addEventListener('abort', this.dispose, { once: true });
    this.context.addEventListener('statechange', this.stateChanged);
  }

  private readonly stateChanged = () => {
    if (this.context.state === 'closed') {
      this.fail(new Error('PCM audio context interrupted'));
    } else if (this.context.state !== 'running' && !this.paused) {
      this.pause();
      this.onInterrupted();
    }
  };

  get empty() { return this.clips.length === 0; }

  info(): ContinuousPlaybackInfo | null {
    if (this.disposed || !this.duration) return null;
    const clip = this.clips[0];
    const position = this.completedSeconds + (clip ? this.position(clip, audioOutputTime(this.context)) : 0);
    return { position, duration: this.duration, playbackRate: clip?.rate ?? this.playbackRate, measuredFraction: 1 };
  }

  private tail(clip: Clip) {
    return clip.start + (clip.buffer.duration - clip.offset) / clip.rate;
  }

  private position(clip: Clip, now: number) {
    return clip.source ? Math.min(clip.buffer.duration, clip.offset + Math.max(0, now - clip.start) * clip.rate) : clip.offset;
  }

  private seconds(now: number) {
    return this.clips.reduce((seconds, clip) => seconds + (clip.buffer.duration - this.position(clip, now)) / clip.rate, 0);
  }

  private reading(clip: Clip): AudioReading {
    const now = audioOutputTime(this.context);
    return { position: this.position(clip, now), rate: clip.rate, bufferMs: this.seconds(now) * 1000 };
  }

  private advance(clip: Clip, now: number) {
    const position = this.position(clip, now);
    clip.events.advance(Math.max(0, position - clip.measured) * 1000 / clip.rate);
    clip.measured = position;
  }

  measure(): void {
    const clip = this.clips[0];
    if (!clip?.heard) return;
    this.advance(clip, audioOutputTime(this.context));
    clip.events.sample();
  }

  private schedule(clip: Clip, previous?: Clip) {
    const now = this.context.currentTime;
    const tail = previous?.source ? this.tail(previous) : 0;
    clip.start = Math.max(tail + clip.gap, now + (tail > now ? 0 : Math.max(START_LEAD_SECONDS, clip.gap)));
    const source = this.context.createBufferSource();
    clip.source = source;
    source.buffer = clip.buffer;
    source.playbackRate.value = clip.rate;
    source.connect(this.context.destination);
    source.onended = this.update;
    source.start(clip.start, clip.offset);
  }

  private unschedule(clip: Clip, stop: boolean) {
    const source = clip.source;
    if (!source) return;
    clip.source = undefined;
    source.onended = null;
    if (stop) {
      try { source.stop(); } catch { /* The source may have failed to start. */ }
    }
    source.disconnect();
  }

  private wake() {
    for (const waiter of this.waiters) waiter();
    this.waiters.clear();
  }

  private readonly update = () => {
    clearTimeout(this.timer);
    if (this.disposed || this.paused) return;
    try {
      const now = audioOutputTime(this.context);
      if (this.clips[0]?.source && this.context.state === 'running') {
        const at = performance.now();
        if (!this.lastClock || now !== this.lastClock.position) this.lastClock = { position: now, at };
        else if (at - this.lastClock.at >= CLOCK_STALL_MS) {
          emitPlaybackDiagnostic('clock_stall');
          this.fail(new Error('buffered audio stalled'));
          return;
        }
      } else {
        this.lastClock = undefined;
      }
      for (let clip = this.clips[0]; clip?.source && now >= clip.start; clip = this.clips[0]) {
        if (!clip.playing) {
          const firstStart = !clip.heard;
          clip.heard = clip.playing = true;
          const current = clip;
          clip.events.playing(() => this.reading(current), clip.decodeMs, firstStart);
          if (this.disposed || this.paused) return;
        }
        if (now < this.tail(clip)) break;
        this.advance(clip, now);
        clip.events.ended(true);
        if (this.disposed) return;
        this.unschedule(clip, false);
        this.clips.shift();
        this.completedSeconds += clip.buffer.duration;
        this.playbackRate = clip.rate;
        clip.afterPlayed?.();
        if (this.disposed || this.paused) return;
      }
      this.wake();
      const clip = this.clips[0];
      if (!clip) this.lastClock = undefined;
      this.onState?.(clip?.playing ? 'playing' : 'waiting');
      if (!clip?.source || this.disposed || this.paused) return;
      const boundary = clip.playing ? this.tail(clip) : clip.start;
      const refill = this.seconds(now) - TARGET_SECONDS;
      const delay = refill > 0 ? Math.min(boundary - now, refill) : boundary - now;
      // onended also drives the clock when background timers are throttled.
      this.timer = setTimeout(this.update, Math.max(4, Math.min(Math.ceil(delay * 1000), this.onState ? CLOCK_UPDATE_MS : Infinity)));
    } catch (error) {
      this.fail(error);
    }
  };

  private async waitWhile(blocked: () => boolean) {
    while (blocked()) {
      this.signal.throwIfAborted();
      await new Promise<void>(resolve => this.waiters.add(resolve));
    }
    this.signal.throwIfAborted();
  }

  waitForCapacity() {
    return this.waitWhile(() => this.paused || this.clips.length >= MAX_QUEUED_CLIPS ||
      this.seconds(audioOutputTime(this.context)) >= TARGET_SECONDS);
  }

  drain() { return this.waitWhile(() => !this.empty); }

  afterPlayed(callback: () => void) {
    this.signal.throwIfAborted();
    const last = this.clips.at(-1);
    if (last) last.afterPlayed = callback;
    else callback();
  }

  /** Returns false when the existing response needs the media-element decoder. */
  async append(audio: ArrayBuffer, localRate: boolean, gap: number, events: ClipEvents): Promise<boolean> {
    const started = performance.now();
    let buffer: AudioBuffer;
    try {
      // Safari can detach the input. Keep the response for a decoder fallback.
      buffer = await waitForSpeech(this.context.decodeAudioData(audio.slice(0)), this.signal);
    } catch {
      this.signal.throwIfAborted();
      return false;
    }
    if (!Number.isFinite(buffer.duration) || buffer.duration <= 0) return false;
    this.appendBuffer(buffer, localRate, gap, events, performance.now() - started);
    return true;
  }

  appendBuffer(buffer: AudioBuffer, localRate: boolean, gap: number, events: ClipEvents, decodeMs = 0): void {
    this.signal.throwIfAborted();
    const previous = this.clips.at(-1);
    const clip: Clip = {
      buffer, events, decodeMs, localRate, rate: localRate ? this.rate : 1,
      offset: 0, measured: 0, start: 0, gap, heard: false, playing: false,
    };
    this.clips.push(clip);
    this.duration += buffer.duration;
    try {
      if (!this.paused) this.schedule(clip, previous);
    } catch (error) {
      this.fail(error);
      throw error;
    }
    this.update();
  }

  pause(notify = true): void {
    this.pauseEpoch++;
    if (this.paused || this.disposed) return;
    this.update();
    if (this.paused || this.disposed) return;
    this.paused = true;
    clearTimeout(this.timer);
    this.measure();
    const now = audioOutputTime(this.context);
    for (const [index, clip] of this.clips.entries()) {
      if (index === 0) clip.gap = Math.min(clip.gap, Math.max(0, clip.start - now));
      clip.offset = this.position(clip, now);
      clip.playing = false;
      this.unschedule(clip, true);
    }
    if (notify) this.onState?.('paused');
  }

  private restart() {
    this.lastClock = undefined;
    this.paused = false;
    try {
      for (const [index, clip] of this.clips.entries()) this.schedule(clip, this.clips[index - 1]);
    } catch (error) {
      this.fail(error);
    }
    this.update();
  }

  async resume(): Promise<boolean> {
    if (this.signal.aborted || this.disposed) return false;
    const epoch = this.pauseEpoch;
    try {
      if (this.context.state !== 'running') {
        await waitForSpeech(this.context.resume(), AbortSignal.any([this.signal, AbortSignal.timeout(750)]));
      }
      if (this.context.state !== 'running' || this.disposed || epoch !== this.pauseEpoch) return false;
      if (this.paused) this.restart();
      return !this.signal.aborted;
    } catch {
      return false;
    }
  }

  setRate(rate: number) {
    this.rate = rate;
    if (!this.clips.some(clip => clip.localRate && clip.rate !== rate)) return;
    const wasPaused = this.paused;
    if (!wasPaused) this.pause(false);
    for (const clip of this.clips) if (clip.localRate) clip.rate = rate;
    if (!wasPaused && !this.disposed) this.restart();
  }

  fail(error: unknown) { this.failed.abort(error); }

  readonly dispose = () => {
    if (this.disposed) return;
    this.disposed = true;
    clearTimeout(this.timer);
    this.signal.removeEventListener('abort', this.dispose);
    this.context.removeEventListener('statechange', this.stateChanged);
    this.measure();
    for (const clip of this.clips.splice(0)) {
      this.unschedule(clip, true);
      if (clip.heard) clip.events.ended(false);
    }
    this.wake();
  };
}
