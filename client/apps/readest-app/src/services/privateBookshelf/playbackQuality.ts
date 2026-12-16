import {
  playbackDiagnosticKinds, type PlaybackDiagnosticKind, type QualityBatch, type QualityEvent,
  type QualityMode, type QualitySource, type QualityState,
} from './qualityTypes';

export type { PlaybackDiagnosticKind } from './qualityTypes';
type DiagnosticEmitter = (kind: PlaybackDiagnosticKind) => void;
let activeDiagnosticEmitter: DiagnosticEmitter | undefined;

export function emitPlaybackDiagnostic(kind: PlaybackDiagnosticKind): void {
  activeDiagnosticEmitter?.(kind);
}

/** Capture before starting asynchronous work so late results stay scoped to its session. */
export function capturePlaybackDiagnosticEmitter(): DiagnosticEmitter | undefined {
  return activeDiagnosticEmitter;
}

const SAMPLE_MS = 350;
const BATCH_MS = 30_000;
const PAUSE_LIMIT_MS = 30 * 60_000;
const STALL_MS = 500;
const MAX_EVENTS = 32;
const MAX_BATCHES = 4;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu;

type Reason = NonNullable<QualityEvent['reason']>;
type Reading = { position: number; rate: number; bufferMs?: number; blocked?: boolean; interrupted?: boolean };
type Sample = Reading & { at: number; hidden: boolean };
type UnitDetails = { mode: QualityMode; source?: QualitySource; deliveryId?: string; countInventory?: boolean;
  requestMs?: number; prefetched?: boolean };
type Unit = UnitDetails & {
  read?: () => Reading | undefined;
  previous?: Sample;
  started: boolean;
  confirmed: boolean;
  playingAt?: number;
  waitingAt?: number;
  lowBuffer?: boolean;
  recoveredReason?: Reason;
  uncertain?: boolean;
  decodeMs?: number;
};

export type QualityMedia = {
  clock(read: () => Reading | undefined): void;
  sample(): void;
  playing(): void;
  waiting(): void;
  rebuild(reason?: Reason): void;
  seek(): void;
  freeze(): void;
  details(details: Partial<UnitDetails> & { decodeMs?: number }): void;
  finish(natural: boolean): void;
};

function ms(value: number) { return Math.max(0, Math.round(value)); }

/** Only the range contiguous with the playhead can be played without waiting. */
export function mediaBufferMs(media: HTMLMediaElement): number | undefined {
  const { buffered, currentTime, playbackRate } = media;
  if (!buffered || !Number.isFinite(currentTime) || !(playbackRate > 0)) return undefined;
  for (let i = 0; i < buffered.length; i++) {
    if (buffered.start(i) > currentTime) break;
    let end = buffered.end(i);
    if (end < currentTime) continue;
    for (let next = i + 1; next < buffered.length && buffered.start(next) <= end + 0.001; next++) {
      end = Math.max(end, buffered.end(next));
    }
    return ms((end - currentTime) * 1000 / playbackRate);
  }
  return 0;
}

export function mediaReading(media: HTMLMediaElement): Reading {
  return { position: media.currentTime, rate: media.playbackRate, bufferMs: mediaBufferMs(media), blocked: media.seeking };
}

export function audioOutputTime(context: AudioContext): number {
  try {
    const { contextTime, performanceTime } = context.getOutputTimestamp?.() ?? {};
    if (contextTime !== undefined && Number.isFinite(contextTime) && (performanceTime ?? 0) > 0) {
      return Math.max(0, Math.min(context.currentTime, contextTime));
    }
  } catch { /* Some browsers expose an unavailable timestamp. */ }
  return context.currentTime;
}

export function playbackQualityError(error: unknown): Reason {
  const { name, code, status, message } = (error ?? {}) as { name?: string; code?: string; status?: number; message?: string };
  if (status === 401 || status === 403 || code === 'forbidden' || code === 'auth') return 'auth';
  if (status === 402 || code === 'quota') return 'quota';
  if (status === 429 || code === 'rate_limit' || code === 'capacity' || code === 'dispatch_limit') return 'capacity';
  if (code === 'provider_unavailable' || code === 'model_unavailable' || code === 'no_candidate' || code === 'invalid_output') return 'provider';
  if (status === 502 || status === 504) return 'network';
  if (name === 'NotAllowedError' || message === 'buffered audio stalled' || message === 'PCM audio context interrupted') return 'system';
  if (name === 'TimeoutError' || code === 'timeout') return 'timeout';
  if (message === 'PCM stream interrupted' && error instanceof Error && error.cause instanceof Error) {
    const causeReason = playbackQualityError(error.cause);
    return causeReason === 'unknown' ? 'network' : causeReason;
  }
  if (name === 'TypeError' || code === 'network_error' || message === 'PCM stream interrupted') return 'network';
  if (name === 'EncodingError' || name === 'NotSupportedError' || message === 'audio playback failed' || message === 'incomplete PCM sample') return 'decode';
  if (message === 'empty audio response') return 'empty';
  if (status && status >= 500) return 'provider';
  return 'unknown';
}

/** Observes media, with its own bounded queue and no dependency on business activity writes. */
export class PlaybackQuality {
  private id = '';
  private diagnosticEmitter?: DiagnosticEmitter;
  private generation = 1;
  private seq = 0;
  private startedAt = 0;
  private chapter = 1;
  private mode: QualityMode = 'single';
  private state: QualityState = 'starting';
  private rate = 1;
  private source: QualitySource = 'unknown';
  private intent?: { kind: 'first_audio' | 'resume' | 'seek'; at: number };
  private pausedAt?: number;
  private lastEnd?: { at: number; chapter: number; planned: number; uncertain: boolean };
  private unit?: Unit;
  private sampledAt = 0;
  private hiddenAt?: number;
  private timer?: ReturnType<typeof setInterval>;
  private played = 0;
  private observed = 0;
  private heard = false;
  private position?: number;
  private buffer?: number;
  private minBuffer?: number;
  private hits = 0;
  private misses = 0;
  private dropped = 0;
  private events: QualityEvent[] = [];
  private pending: QualityBatch[] = [];
  private sending = false;

  constructor(
    private readonly version: number,
    private readonly send: (batch: QualityBatch, keepalive?: boolean) => Promise<void>,
    private readonly now = () => performance.now(),
    private readonly hidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden',
  ) {}

  start(chapter: number, mode: QualityMode, rate: number, at = this.now()) {
    if (this.id) return;
    try { this.id = crypto.randomUUID(); } catch { return; }
    this.generation = 1;
    this.seq = 0;
    this.startedAt = at;
    this.chapter = chapter;
    this.mode = mode;
    this.rate = rate;
    this.source = 'unknown';
    this.heard = false;
    this.state = 'starting';
    this.position = this.buffer = this.minBuffer = undefined;
    this.intent = { kind: 'first_audio', at };
    this.sampledAt = this.now();
    this.hiddenAt = this.hidden() ? this.sampledAt : undefined;
    this.event('start', at);
    const emit: DiagnosticEmitter = kind => {
      if (activeDiagnosticEmitter === emit && playbackDiagnosticKinds.includes(kind)) this.event(kind, this.now());
    };
    activeDiagnosticEmitter = this.diagnosticEmitter = emit;
    if (this.hiddenAt !== undefined) this.event('background', this.hiddenAt);
    this.arm();
    if (typeof window !== 'undefined' && typeof document !== 'undefined') {
      window.addEventListener('pagehide', this.pagehide);
      document.addEventListener('visibilitychange', this.visibility);
    }
  }

  private arm() {
    if (this.timer !== undefined || !this.id || this.state === 'paused') return;
    this.timer = setInterval(() => {
      if (!this.hidden()) this.sample();
      this.flushIfDue();
    }, SAMPLE_MS);
  }

  private flushIfDue() {
    const now = this.now();
    if (this.lastEnd && !this.intent && !this.hidden() && now - this.lastEnd.at - this.lastEnd.planned >= STALL_MS) {
      this.state = 'waiting';
    }
    if (this.state !== 'paused' && now - this.sampledAt >= BATCH_MS) this.flush();
  }

  private disarm() {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  private readonly visibility = () => {
    const hidden = this.hidden();
    if (!this.id || hidden === (this.hiddenAt !== undefined)) return;
    this.sample();
    const at = this.now();
    this.hiddenAt = hidden ? at : undefined;
    this.event(hidden ? 'background' : 'foreground', at);
    if (hidden || this.state === 'paused') this.flush();
    if (hidden) this.disarm();
    else this.arm();
  };

  private readonly pagehide = () => { this.sample(); this.flush(true); };

  setRate(rate: number) { this.rate = rate; }

  setChapter(chapter: number) {
    if (Number.isSafeInteger(chapter) && chapter > 0) this.scope(chapter, this.mode, this.rate);
  }

  private scope(chapter: number, mode: QualityMode, rate: number) {
    if (!this.id) return;
    if (this.chapter !== chapter || this.mode !== mode) {
      // Keep the opening intent with the first actual source when possible.
      if (this.played >= 1 || this.events.some(event => event.kind !== 'start')) this.flush();
      this.generation++;
      this.position = this.buffer = this.minBuffer = undefined;
      this.chapter = chapter;
      this.mode = mode;
    }
    this.rate = rate;
  }

  media(details: UnitDetails): QualityMedia | undefined {
    if (!this.id) return;
    this.scope(this.chapter, details.mode, this.rate);
    const unit: Unit = { ...details, started: false, confirmed: false };
    const source = details.source ?? 'unknown';
    // Do not attribute earlier playback to a later cache hit or miss.
    if (source !== this.source && (this.played >= 1 || this.hits || this.misses ||
      this.events.some(event => event.kind === 'first_audio'))) this.flush();
    this.unit = unit;
    this.position = this.buffer = undefined;
    this.source = source;
    const current = () => this.unit === unit;
    return {
      clock: read => { if (current()) { unit.read = read; this.baseline(unit); } },
      sample: () => { if (current()) { this.sample(); this.flushIfDue(); } },
      playing: () => {
        if (!current() || this.state === 'paused') return;
        unit.playingAt ??= this.now();
        if (!unit.previous) this.baseline(unit);
      },
      waiting: () => {
        if (!current() || this.state === 'paused') return;
        this.sample();
        if (unit.started && !this.hidden()) unit.waitingAt ??= this.now();
      },
      rebuild: reason => {
        if (!current()) return;
        this.sample();
        unit.recoveredReason = reason;
        this.generation++;
        unit.previous = undefined;
        unit.playingAt = undefined;
        if (unit.started && this.state !== 'paused') unit.waitingAt ??= this.now();
      },
      seek: () => { if (current()) this.seek(true); },
      freeze: () => { if (current()) { this.sample(); unit.read = undefined; } },
      details: detail => {
        if (!current()) return;
        if (detail.mode) this.scope(this.chapter, detail.mode, this.rate);
        Object.assign(unit, detail);
        this.source = unit.source ?? 'unknown';
      },
      finish: natural => {
        if (!current()) return;
        this.sample();
        if (natural && unit.started && this.state !== 'paused') {
          this.lastEnd = { at: unit.previous?.at ?? this.now(), chapter: this.chapter, planned: 0,
            uncertain: unit.uncertain ?? false };
        }
        this.unit = undefined;
      },
    };
  }

  plannedGap(duration: number) {
    if (this.lastEnd) this.lastEnd.planned += duration;
  }

  pause() {
    if (!this.id || this.state === 'paused') return;
    this.sample();
    const at = this.now();
    if (this.unit) this.closeWait(this.unit, this.unit.previous?.at ?? at, { reason: 'user' });
    this.closeHandover(at, 'user', this.unit?.deliveryId);
    this.state = 'paused';
    this.pausedAt = at;
    this.intent = this.lastEnd = undefined;
    if (this.unit) this.unit.previous = undefined;
    this.event('pause', at, 0, { reason: 'user' });
    this.flush();
    this.disarm();
  }

  resume() {
    if (!this.id || this.state !== 'paused') return;
    const at = this.now();
    if (at - (this.pausedAt ?? at) >= PAUSE_LIMIT_MS) {
      const { chapter, mode, rate, unit } = this;
      this.end('user');
      this.start(chapter, mode, rate, at);
      if (unit) {
        this.unit = unit;
        unit.started = unit.confirmed = false;
        unit.waitingAt = unit.playingAt = undefined;
        this.source = unit.source ?? 'unknown';
      }
    } else {
      this.state = 'starting';
      this.intent = { kind: 'resume', at };
    }
    this.pausedAt = undefined;
    if (this.unit) this.baseline(this.unit);
    this.arm();
  }

  seek(keepMedia = false) {
    if (!this.id) return;
    if (!keepMedia) this.sample();
    this.generation++;
    const at = this.now();
    this.lastEnd = undefined;
    if (this.unit) {
      this.unit.previous = undefined;
      this.unit.playingAt = undefined;
      this.unit.waitingAt = undefined;
    }
    if (!keepMedia) this.unit = undefined;
    if (this.state !== 'paused') {
      this.intent = { kind: 'seek', at };
      this.state = 'starting';
    } else {
      this.event('seek', at);
    }
  }

  end(reason: Reason, failed = false, failedDeliveryId?: string) {
    if (!this.id) return;
    this.sample();
    const at = this.now();
    const deliveryId = failedDeliveryId ?? this.unit?.deliveryId;
    if (reason === 'canceled' && this.heard) reason = 'user';
    if (this.unit) this.closeWait(this.unit, this.unit.previous?.at ?? at, { reason, recovered: false, delivery_id: deliveryId });
    if (failed || reason === 'user') this.closeHandover(at, reason, deliveryId);
    this.state = failed ? 'error' : 'ended';
    this.event(failed ? 'interruption' : 'end', at, 0, { reason, delivery_id: deliveryId });
    this.flush();
    if (activeDiagnosticEmitter === this.diagnosticEmitter) activeDiagnosticEmitter = undefined;
    this.diagnosticEmitter = undefined;
    this.id = '';
    this.played = this.observed = 0;
    this.unit = this.lastEnd = this.intent = this.pausedAt = undefined;
    this.disarm();
    if (typeof window !== 'undefined') {
      window.removeEventListener('pagehide', this.pagehide);
      document.removeEventListener('visibilitychange', this.visibility);
    }
  }

  private baseline(unit: Unit) {
    const reading = this.read(unit);
    unit.previous = reading?.blocked ? undefined : reading;
  }

  private read(unit: Unit): Sample | undefined {
    try {
      const reading = unit.read?.();
      if (reading && Number.isFinite(reading.position) && reading.position >= 0 && reading.rate > 0) {
        return { ...reading, at: this.now(), hidden: this.hidden() };
      }
    } catch { /* Optional browser media clock. */ }
    return undefined;
  }

  private sample() {
    const unit = this.unit;
    if (!unit || this.state === 'paused') return;
    const reading = this.read(unit);
    if (!reading) return;
    if (reading.blocked) { unit.previous = undefined; return; }
    const previous = unit.previous;
    unit.previous = reading;
    this.position = ms(reading.position * 1000);
    if (reading.bufferMs !== undefined && Number.isFinite(reading.bufferMs)) {
      this.buffer = ms(reading.bufferMs);
      this.minBuffer = Math.min(this.minBuffer ?? Infinity, this.buffer);
      if (this.buffer > 1000) unit.lowBuffer = false;
      if (this.buffer < STALL_MS && unit.started && !unit.lowBuffer && !reading.hidden) {
        unit.lowBuffer = true;
        this.event('buffer_low', reading.at, 0, { local_buffer_ms: this.buffer, delivery_id: unit.deliveryId });
      }
    }
    if (!previous || reading.rate !== previous.rate) return;
    const elapsed = reading.at - previous.at;
    if (reading.interrupted || previous.interrupted) {
      if (!reading.interrupted) {
        this.unobserved(previous.at, elapsed);
        unit.recoveredReason = 'system';
      }
      unit.waitingAt = undefined;
      return;
    }
    const delta = (reading.position - previous.position) * 1000 / previous.rate;
    const uncertain = reading.hidden || previous.hidden || this.hiddenAt !== undefined || elapsed > 2000;
    // Large jumps with no matching wall time are discontinuities, even if no seek event arrived.
    if (delta < 0 || delta > elapsed + 250) {
      unit.waitingAt = undefined;
      unit.uncertain = true;
      this.unobserved(previous.at, elapsed);
      return;
    }
    if (delta > 0) {
      this.played += delta;
      const covered = !uncertain || Math.abs(elapsed - delta) <= Math.max(500, elapsed * 0.1);
      unit.uncertain = !covered;
      if (covered) this.observed += delta;
      else this.unobserved(previous.at, elapsed - delta);
      const first = Math.min(reading.at, Math.max(previous.at, reading.at - delta, unit.playingAt ?? previous.at));
      if (uncertain) unit.waitingAt = undefined;
      else this.closeWait(unit, first, { recovered: true });
      if (!unit.started || this.intent) this.advance(unit, first, uncertain && !covered);
      if (unit.recoveredReason) {
        this.event('interruption', first, 0, { reason: unit.recoveredReason, recovered: true, delivery_id: unit.deliveryId });
        unit.recoveredReason = undefined;
      }
      this.state = 'playing';
    } else if (uncertain && elapsed > 2000) {
      unit.uncertain = true;
      unit.waitingAt = undefined;
      this.unobserved(previous.at, elapsed);
    } else if (!uncertain && unit.started && !this.intent) {
      unit.waitingAt ??= previous.at;
      if (reading.at - unit.waitingAt >= STALL_MS) this.state = 'waiting';
    }
  }

  private unobserved(at: number, duration: number) {
    this.dropped++;
    if (duration > 0) this.event('gap', at, duration, { reason: 'unknown' });
  }

  private advance(unit: Unit, at: number, uncertain: boolean) {
    unit.started = this.heard = true;
    const delivery = { delivery_id: unit.deliveryId, decode_ms: unit.decodeMs === undefined ? undefined : ms(unit.decodeMs),
      request_ms: unit.requestMs === undefined ? undefined : ms(unit.requestMs) };
    if (this.intent) {
      const intent = this.intent;
      if (uncertain || (this.hiddenAt !== undefined && at - intent.at > 2000)) this.unobserved(intent.at, at - intent.at);
      else this.event(intent.kind, intent.at, at - intent.at, delivery);
    } else if (this.lastEnd) {
      const { at: end, chapter, planned, uncertain: endUncertain } = this.lastEnd;
      const duration = ms(at - end - planned);
      if (uncertain || endUncertain || (this.hiddenAt !== undefined && at - end > 2000)) this.unobserved(end, at - end);
      else this.event(chapter === this.chapter ? 'handover' : 'chapter_change', end, duration, {
        ...delivery, planned_ms: planned ? ms(planned) : undefined, recovered: true,
        reason: unit.prefetched ? 'ready' : undefined,
      });
    }
    this.intent = this.lastEnd = undefined;
    if (!unit.confirmed && unit.countInventory) {
      if (unit.source === 'shared') this.hits++;
      if (unit.source === 'live') this.misses++;
    }
    unit.confirmed = true;
  }

  private closeHandover(at: number, reason: Reason, deliveryId?: string) {
    if (!this.lastEnd || this.lastEnd.uncertain || this.hidden() || this.hiddenAt !== undefined) return;
    const { at: end, planned, chapter } = this.lastEnd;
    const duration = ms(at - end - planned);
    if (duration >= STALL_MS) this.event(chapter === this.chapter ? 'handover' : 'chapter_change', end, duration,
      { reason, recovered: false, delivery_id: deliveryId, planned_ms: planned ? ms(planned) : undefined });
  }

  private closeWait(unit: Unit, at: number, fields: Partial<QualityEvent>) {
    const start = unit.waitingAt;
    unit.waitingAt = undefined;
    if (start === undefined || at - start < STALL_MS) return;
    this.event('stall', start, at - start, { delivery_id: unit.deliveryId, local_buffer_ms: this.buffer, ...fields });
  }

  private event(kind: QualityEvent['kind'], at: number, duration = 0, fields: Partial<QualityEvent> = {}) {
    if (this.events.length >= MAX_EVENTS) {
      const replace = this.events.findIndex(event => event.kind === 'handover' || event.kind === 'buffer_low');
      this.dropped++;
      if (replace < 0 || kind === 'handover' || kind === 'buffer_low') return;
      this.events.splice(replace, 1);
    }
    const { delivery_id, ...rest } = fields;
    let eventId: string;
    try { eventId = crypto.randomUUID(); } catch { this.dropped++; return; }
    this.events.push({ event_id: eventId, kind, offset_ms: ms(at - this.startedAt), duration_ms: ms(duration),
      ...rest, ...(delivery_id && UUID.test(delivery_id) && { delivery_id }) });
  }

  private flush(keepalive = false) {
    if (!this.id) return;
    const at = this.now();
    this.sampledAt = at;
    const played = Math.min(ms(at - this.startedAt), Math.floor(this.played + 1e-6));
    const observed = Math.min(played, Math.floor(this.observed + 1e-6));
    const batch: QualityBatch = {
      quality_session_id: this.id, generation: this.generation, batch_seq: ++this.seq,
      chapter_ordinal: this.chapter, content_version: this.version, mode: this.mode,
      state: this.state, rate: this.rate, source: this.source, offset_ms: ms(at - this.startedAt),
      played_ms: played, observed_ms: observed, hits: this.hits, misses: this.misses, dropped: this.dropped,
      position_ms: this.position, local_buffer_ms: this.buffer, min_buffer_ms: this.minBuffer, events: this.events,
    };
    this.played = Math.max(0, this.played - played);
    this.observed = Math.max(0, this.observed - observed);
    this.events = [];
    this.hits = this.misses = this.dropped = 0;
    this.minBuffer = this.buffer;
    if (keepalive) {
      for (const queued of [...this.pending.splice(0), batch]) void this.deliver(queued, true);
      return;
    }
    if (this.pending.length >= MAX_BATCHES - Number(this.sending)) {
      const summary = this.pending.findIndex(item => item.events.every(event => event.kind === 'buffer_low' || event.kind === 'handover'));
      const [discarded] = this.pending.splice(Math.max(0, summary), 1);
      batch.dropped += 1 + (discarded?.dropped ?? 0);
    }
    this.pending.push(batch);
    if (!this.sending) void this.drain();
  }

  private async deliver(batch: QualityBatch, keepalive?: boolean) {
    try { await Promise.resolve().then(() => this.send(batch, keepalive)); }
    catch { if (batch.quality_session_id === this.id) this.dropped++; }
  }

  private async drain() {
    this.sending = true;
    for (let batch = this.pending.shift(); batch; batch = this.pending.shift()) await this.deliver(batch);
    this.sending = false;
  }
}
