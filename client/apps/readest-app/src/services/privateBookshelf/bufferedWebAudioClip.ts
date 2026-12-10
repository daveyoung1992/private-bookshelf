/** A decoded clip owns its source nodes, while the Reader owns the shared context. */
export class BufferedWebAudioClip {
  private source?: AudioBufferSourceNode;
  private startedAt = 0;

  constructor(
    private readonly context: AudioContext,
    private readonly buffer: AudioBuffer,
    private readonly rate: number,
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
      this.source = undefined;
      source.disconnect();
      this.onEnded();
    };
    this.startedAt = this.context.currentTime;
    source.start(this.startedAt, this.offset);
  }

  pause(): void {
    if (!this.source) return;
    this.offset += (this.context.currentTime - this.startedAt) * this.rate;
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
