import {
  CLOCK_UPDATE_MS, MAX_QUEUED_CLIPS, TARGET_SECONDS,
  type ClipEvents, type ContinuousPlayback, type ContinuousPlaybackInfo, type ContinuousState,
} from './continuousAudio';
import { emitPlaybackDiagnostic } from './playbackQuality';
import { waitForSpeech } from './speechLookahead';

const SAMPLE_RATE = 24_000;
const BYTES_PER_FRAME = 2;
const STALL_MS = 8_000;
const TITLE_JOIN_MS = 1_200;
const PLAY_CONFIRMATION_MS = 750;
const END_TOLERANCE = 0.025;
const MEDIA_EVENTS = ['timeupdate', 'playing', 'waiting', 'stalled', 'pause', 'ended', 'seeked', 'loadedmetadata', 'error'];

function tag(view: DataView, offset: number) { return view.getUint32(offset); }

// The own-server WAV format is mono PCM16/24 kHz. Preserve its samples and
// rebuild the container once per block, including any requested paragraph gap.
function wavSamples(audio: ArrayBuffer): Uint8Array<ArrayBuffer> | undefined {
  const view = new DataView(audio);
  if (view.byteLength < 12 || tag(view, 0) !== 0x52494646 || tag(view, 8) !== 0x57415645 ||
      view.getUint32(4, true) !== view.byteLength - 8) return;
  let format = false;
  let samples: Uint8Array<ArrayBuffer> | undefined;
  for (let at = 12; at < view.byteLength;) {
    if (at + 8 > view.byteLength) return;
    const length = view.getUint32(at + 4, true);
    const start = at + 8;
    const next = start + length + (length % 2);
    if (next > view.byteLength) return;
    if (tag(view, at) === 0x666d7420) {
      if (format || length < 16 || view.getUint16(start, true) !== 1 || view.getUint16(start + 2, true) !== 1 ||
          view.getUint32(start + 4, true) !== SAMPLE_RATE || view.getUint32(start + 8, true) !== SAMPLE_RATE * BYTES_PER_FRAME ||
          view.getUint16(start + 12, true) !== BYTES_PER_FRAME || view.getUint16(start + 14, true) !== 16) return;
      format = true;
    } else if (tag(view, at) === 0x64617461) {
      if (samples || !length || length % BYTES_PER_FRAME) return;
      samples = new Uint8Array(audio, start, length);
    }
    at = next;
  }
  return format ? samples : undefined;
}

function wavBlob(parts: BlobPart[], frames: number) {
  const bytes = frames * BYTES_PER_FRAME;
  const header = new DataView(new ArrayBuffer(44));
  header.setUint32(0, 0x52494646); // RIFF
  header.setUint32(4, bytes + 36, true);
  header.setUint32(8, 0x57415645); // WAVE
  header.setUint32(12, 0x666d7420); // fmt
  header.setUint32(16, 16, true);
  header.setUint16(20, 1, true);
  header.setUint16(22, 1, true);
  header.setUint32(24, SAMPLE_RATE, true);
  header.setUint32(28, SAMPLE_RATE * BYTES_PER_FRAME, true);
  header.setUint16(32, BYTES_PER_FRAME, true);
  header.setUint16(34, 16, true);
  header.setUint32(36, 0x64617461); // data
  header.setUint32(40, bytes, true);
  return new Blob([header.buffer, ...parts], { type: 'audio/wav' });
}

export function prefersNativeContinuousAudio(): boolean {
  if (typeof navigator === 'undefined') return false;
  const { userAgent, maxTouchPoints } = navigator;
  return /iPhone|iPad|iPod/i.test(userAgent) || (/Macintosh/i.test(userAgent) && maxTouchPoints > 1);
}

type Clip = {
  samples: Uint8Array<ArrayBuffer>;
  gapFrames: number;
  duration: number;
  localRate: boolean;
  events: ClipEvents;
  decodeMs: number;
  afterPlayed?: () => void;
};
type Span = { clip: Clip; start: number; end: number; heard: boolean; playing: boolean; measured: number };
type Block = {
  spans: Span[];
  blob: Blob;
  localRate: boolean;
  duration: number;
  position: number;
  resumeAt: number;
  retries: number;
  url?: string;
};

/** One native output element. JS reconciles marks and hands off only between buffered WAV blocks. */
export class NativeContinuousAudio implements ContinuousPlayback {
  readonly signal: AbortSignal;
  private readonly failed = new AbortController();
  private readonly pending: Clip[] = [];
  private readonly waiters = new Set<() => void>();
  private element?: HTMLAudioElement;
  private block?: Block;
  private completedSeconds = 0;
  private duration = 0;
  private lastRate = 1;
  private lastProgressAt = 0;
  private lastNotifyAt = -Infinity;
  private state?: ContinuousState;
  private timer?: ReturnType<typeof setTimeout>;
  private playAttempt?: AbortController;
  private paused = false;
  private disposed = false;
  private updating = false;
  private stallReported = false;
  private startDeadline?: number;

  constructor(private readonly createAudio: (url: string) => HTMLAudioElement, signal: AbortSignal,
    private rate: number, private readonly onInterrupted: () => void,
    private readonly onState: (state: ContinuousState) => void, private holdTitle = false) {
    this.signal = AbortSignal.any([signal, this.failed.signal]);
    this.signal.addEventListener('abort', this.dispose, { once: true });
    document.addEventListener('visibilitychange', this.update);
    window.addEventListener('pageshow', this.update);
  }

  get empty() { return !this.block && !this.pending.length; }

  private rateFor(localRate: boolean) { return localRate ? this.rate : 1; }

  private mediaPosition(block: Block) {
    const audio = this.element;
    if (!audio || audio.currentSrc !== block.url || audio.readyState < 1 || audio.seeking ||
        !Number.isFinite(audio.currentTime) || this.paused) return block.position;
    return Math.min(block.duration, Math.max(block.position, audio.currentTime));
  }

  info(): ContinuousPlaybackInfo | null {
    if (this.disposed || !this.duration) return null;
    const block = this.block;
    return {
      position: this.completedSeconds + (block ? this.mediaPosition(block) : 0),
      duration: this.duration,
      playbackRate: block ? this.rateFor(block.localRate) : this.lastRate,
      measuredFraction: 1,
    };
  }

  private remaining(block = this.block) {
    const queued = this.pending.reduce((seconds, clip) =>
      seconds + (clip.duration + clip.gapFrames / SAMPLE_RATE) / this.rateFor(clip.localRate), 0);
    return queued + (block ? (block.duration - this.mediaPosition(block)) / this.rateFor(block.localRate) : 0);
  }

  async append(audio: ArrayBuffer, localRate: boolean, gap: number, events: ClipEvents): Promise<boolean> {
    this.signal.throwIfAborted();
    const startedAt = performance.now();
    const samples = wavSamples(audio);
    if (!samples) return false;
    const gapFrames = Math.round(Math.max(0, gap) * this.rateFor(localRate) * SAMPLE_RATE);
    const duration = samples.length / BYTES_PER_FRAME / SAMPLE_RATE;
    this.pending.push({ samples, gapFrames, duration, localRate, events, decodeMs: performance.now() - startedAt });
    this.duration += duration + gapFrames / SAMPLE_RATE;
    if (this.holdTitle) this.startDeadline ??= performance.now() + TITLE_JOIN_MS;
    this.update();
    return true;
  }

  private wake() {
    for (const waiter of this.waiters) waiter();
    this.waiters.clear();
  }

  private async waitWhile(blocked: () => boolean) {
    while (blocked()) {
      this.signal.throwIfAborted();
      await new Promise<void>(resolve => this.waiters.add(resolve));
    }
    this.signal.throwIfAborted();
  }

  waitForCapacity() {
    return this.waitWhile(() => this.paused || this.remaining() >= TARGET_SECONDS ||
      this.pending.length + (this.block?.spans.length ?? 0) >= MAX_QUEUED_CLIPS);
  }

  releaseTitle() {
    if (!this.holdTitle) return;
    this.holdTitle = false;
    this.startDeadline = undefined;
    this.update();
  }

  drain() {
    this.releaseTitle();
    return this.waitWhile(() => !this.empty || this.paused);
  }

  afterPlayed(callback: () => void) {
    this.signal.throwIfAborted();
    const last = this.pending.at(-1) ?? this.block?.spans.at(-1)?.clip;
    if (last) last.afterPlayed = callback;
    else callback();
  }

  private notify(state: ContinuousState) {
    const now = performance.now();
    if (this.state === state && now - this.lastNotifyAt < CLOCK_UPDATE_MS) return;
    this.state = state;
    this.lastNotifyAt = now;
    this.onState(state);
  }

  private startBlock() {
    const { localRate } = this.pending[0]!;
    const parts: BlobPart[] = [];
    const spans: Span[] = [];
    let frames = 0;
    // Keep clips with provider-side rate and client-side rate in separate blocks.
    while (this.pending[0]?.localRate === localRate) {
      const clip = this.pending.shift()!;
      if (clip.gapFrames) parts.push(new Uint8Array(clip.gapFrames * BYTES_PER_FRAME));
      frames += clip.gapFrames;
      const start = frames / SAMPLE_RATE;
      parts.push(clip.samples);
      frames += clip.samples.length / BYTES_PER_FRAME;
      spans.push({ clip, start, end: frames / SAMPLE_RATE, heard: false, playing: false, measured: 0 });
    }
    const block = this.block = {
      spans, blob: wavBlob(parts, frames), localRate, duration: frames / SAMPLE_RATE,
      position: 0, resumeAt: 0, retries: 0,
    };
    this.load(block);
  }

  private load(block: Block) {
    this.playAttempt?.abort();
    const oldUrl = block.url;
    const url = block.url = URL.createObjectURL(block.blob);
    try {
      if (this.element) {
        this.element.src = url;
      } else {
        const audio = this.element = this.createAudio(url);
        audio.loop = false;
        audio.preload = 'auto';
        for (const event of MEDIA_EVENTS) audio.addEventListener(event, this.update);
      }
      const audio = this.element;
      audio.playbackRate = this.rateFor(block.localRate);
      if (block.resumeAt > 0) audio.currentTime = block.resumeAt;
      this.lastProgressAt = performance.now();
      this.notify('waiting');
      if (!this.disposed && !this.paused) void this.play();
    } finally {
      if (oldUrl) URL.revokeObjectURL(oldUrl);
    }
  }

  private async play() {
    const audio = this.element;
    if (!audio || !this.block || this.paused || this.disposed) return false;
    this.playAttempt?.abort();
    const attempt = this.playAttempt = new AbortController();
    try {
      await waitForSpeech(Promise.resolve(audio.play()), attempt.signal);
      return !attempt.signal.aborted && this.playAttempt === attempt;
    } catch (error) {
      if (attempt.signal.aborted || this.playAttempt !== attempt) return false;
      if (error instanceof DOMException && error.name === 'NotAllowedError') this.interrupt();
      else this.recover(error);
      return false;
    }
  }

  private recover(error: unknown) {
    const block = this.block;
    if (!block || this.paused || this.disposed) return;
    if (block.retries >= 1) {
      this.fail(error);
      return;
    }
    block.retries++;
    block.resumeAt = block.position;
    try { this.load(block); } catch (loadError) { this.fail(loadError); }
  }

  private clipPosition(span: Span, position: number) {
    return Math.round(Math.max(0, Math.min(span.clip.duration, position - span.start)) * SAMPLE_RATE) / SAMPLE_RATE;
  }

  private advance(span: Span, position: number) {
    const played = this.clipPosition(span, position);
    span.clip.events.advance(Math.max(0, played - span.measured) * 1000 / this.rateFor(span.clip.localRate));
    span.measured = played;
  }

  private reconcile(block: Block): void {
    const position = block.position;
    for (let span = block.spans[0]; span && position > span.start; span = block.spans[0]) {
      const { clip } = span;
      if (!span.playing) {
        const firstStart = !span.heard;
        span.heard = span.playing = true;
        clip.events.playing(() => ({ position: this.clipPosition(span, this.mediaPosition(block)),
          rate: this.rateFor(clip.localRate), bufferMs: this.remaining(block) * 1000 }), clip.decodeMs, firstStart);
        if (this.disposed || this.paused) return;
      }
      this.advance(span, position);
      clip.events.sample();
      if (position < span.end) break;
      clip.events.ended(true);
      block.spans.shift();
      clip.afterPlayed?.();
      if (this.disposed || this.paused) return;
    }
  }

  private readonly update = (event?: Event) => {
    if (this.updating || this.disposed || this.paused) return;
    this.updating = true;
    clearTimeout(this.timer);
    try {
      if (this.block && this.element) {
        const { block, element: audio } = this;
        if (event?.type === 'loadedmetadata' && audio.currentSrc === block.url && audio.currentTime < block.resumeAt) {
          audio.currentTime = block.resumeAt;
        }
        const position = this.mediaPosition(block);
        const atEnd = position >= block.duration || (audio.currentSrc === block.url && audio.ended &&
          position > block.resumeAt && position >= block.duration - END_TOLERANCE);
        if (position > block.position || atEnd) {
          block.position = atEnd ? block.duration : position;
          this.lastProgressAt = performance.now();
          this.reconcile(block);
          if (this.disposed || this.paused) return;
        }
        if (atEnd) {
          this.completedSeconds += block.duration;
          this.lastRate = this.rateFor(block.localRate);
          this.playAttempt?.abort();
          if (block.url) URL.revokeObjectURL(block.url);
          this.block = undefined;
        } else if (audio.currentSrc === block.url && audio.paused && !audio.ended &&
            block.position > block.resumeAt && !audio.seeking) {
          this.interrupt();
          return;
        } else if (event?.type === 'error' && audio.error) {
          this.recover(new Error('audio playback failed'));
          return;
        } else if (performance.now() - this.lastProgressAt >= STALL_MS) {
          if (!this.stallReported) {
            this.stallReported = true;
            emitPlaybackDiagnostic('clock_stall');
          }
          this.recover(new Error('buffered audio stalled'));
          return;
        }
      }
      const startIn = (this.startDeadline ?? 0) - performance.now();
      if (!this.block && this.pending.length && startIn <= 0) {
        this.holdTitle = false;
        this.startDeadline = undefined;
        this.startBlock();
      }
      const span = this.block?.spans[0];
      const moving = this.block && span?.playing && performance.now() - this.lastProgressAt < PLAY_CONFIRMATION_MS;
      this.notify(moving ? 'playing' : 'waiting');
    } catch (error) {
      this.fail(error);
    } finally {
      this.updating = false;
      this.wake();
      if (!this.disposed && !this.paused) {
        if (this.block) this.timer = setTimeout(this.update, CLOCK_UPDATE_MS);
        else if (this.startDeadline !== undefined) {
          this.timer = setTimeout(this.update, Math.max(1, Math.ceil(this.startDeadline - performance.now())));
        }
      }
    }
  };

  measure() { this.update(); }

  private interrupt() {
    this.pause();
    if (!this.disposed) this.onInterrupted();
  }

  pause() {
    if (this.paused || this.disposed) return;
    // Account for the last rendered samples, even if Safari omitted timeupdate.
    const block = this.block;
    if (block) {
      block.position = this.mediaPosition(block);
      const span = block.spans[0];
      if (span?.heard) this.advance(span, block.position);
      if (span) span.playing = false;
    }
    this.paused = true;
    clearTimeout(this.timer);
    this.playAttempt?.abort();
    this.element?.pause();
    this.notify('paused');
  }

  async resume() {
    if (this.signal.aborted || this.disposed) return false;
    this.paused = false;
    this.lastProgressAt = performance.now();
    if (this.block) {
      this.block.resumeAt = this.block.position;
      const playing = this.play();
      this.update();
      try {
        return await waitForSpeech(playing, AbortSignal.any([this.signal, AbortSignal.timeout(STALL_MS)]));
      } catch {
        this.pause();
        return false;
      }
    }
    this.update();
    return !this.signal.aborted;
  }

  setRate(rate: number) {
    this.update();
    if (this.disposed) return;
    this.rate = rate;
    if (this.block && this.element) this.element.playbackRate = this.rateFor(this.block.localRate);
    this.lastNotifyAt = -Infinity;
    this.notify(this.state ?? 'waiting');
    this.wake();
  }

  fail(error: unknown) { this.failed.abort(error); }

  readonly dispose = () => {
    if (this.disposed) return;
    this.disposed = true;
    clearTimeout(this.timer);
    this.playAttempt?.abort();
    this.signal.removeEventListener('abort', this.dispose);
    document.removeEventListener('visibilitychange', this.update);
    window.removeEventListener('pageshow', this.update);
    const block = this.block;
    const position = block ? this.mediaPosition(block) : 0;
    this.block = undefined;
    this.pending.length = 0;
    const audio = this.element;
    if (audio) {
      for (const event of MEDIA_EVENTS) audio.removeEventListener(event, this.update);
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
    }
    if (block?.url) URL.revokeObjectURL(block.url);
    for (const span of block?.spans ?? []) {
      if (span.heard) {
        this.advance(span, position);
        span.clip.events.ended(false);
      }
    }
    this.wake();
  };
}
