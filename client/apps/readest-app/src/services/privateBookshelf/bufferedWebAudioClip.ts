import { audioOutputTime } from './playbackQuality';

/** A decoded clip owns its source nodes, while the Reader owns the shared context. */
export class BufferedWebAudioClip {
  private source?: AudioBufferSourceNode;
  private startedAt = 0;

  constructor(
    private readonly context: AudioContext,
    private readonly buffer: AudioBuffer,
    private rate: number,
    private offset: number,
    private readonly onEnded: () => void,
  ) {}

  start(): void {
    if (this.source) return;
    if (this.offset >= this.buffer.duration) {
      this.onEnded();
      return;
    }
    if (this.context.state !== 'running') throw new Error('buffered audio context interrupted');
    const source = this.context.createBufferSource();
    this.source = source;
    source.buffer = this.buffer;
    source.playbackRate.value = this.rate;
    source.connect(this.context.destination);
    source.onended = () => {
      if (this.source !== source) return;
      this.offset = this.buffer.duration;
      this.source = undefined;
      source.disconnect();
      this.onEnded();
    };
    this.startedAt = this.context.currentTime;
    source.start(this.startedAt, this.offset);
  }

  position(): number {
    const elapsed = this.source ? (this.context.currentTime - this.startedAt) * this.rate : 0;
    return Math.min(this.buffer.duration, this.offset + elapsed);
  }

  qualityReading() {
    const clock = audioOutputTime(this.context);
    const elapsed = this.source ? Math.max(0, clock - this.startedAt) * this.rate : 0;
    const position = Math.min(this.buffer.duration, this.offset + elapsed);
    return { position, rate: this.rate, bufferMs: (this.buffer.duration - position) * 1000 / this.rate,
      interrupted: this.context.state !== 'running' };
  }

  setRate(rate: number): void {
    this.offset = this.position();
    this.startedAt = this.context.currentTime;
    this.rate = rate;
    if (this.source) this.source.playbackRate.value = rate;
  }

  pause(): void {
    if (!this.source) return;
    this.offset = this.position();
    this.stop();
  }

  stop(): void {
    const source = this.source;
    if (!source) return;
    this.source = undefined;
    source.onended = null;
    try {
      source.stop();
    } catch {
      // The source may have failed before it started.
    }
    source.disconnect();
  }
}
