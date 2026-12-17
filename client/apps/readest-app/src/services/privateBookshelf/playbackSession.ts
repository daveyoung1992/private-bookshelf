import { ApiError, MAX_VIRTUAL_AUDIO_BYTES, PrivateBookshelfApi, VirtualAudioLimitError, type PlaybackSessionCreateResponse } from './api';
import type { VirtualPart } from './types';
import type { ProgressiveAudio } from './progressiveAudio';
import { waitForSpeech } from './speechLookahead';

const MAX_DURATION_SECONDS = (MAX_VIRTUAL_AUDIO_BYTES - 44) / 48_000;
const ACTIVITY_TIMEOUT_MS = 10_000;
const CLOSE_TIMEOUT_MS = 8_000;
const OPEN_SETTLE_TIMEOUT_MS = 8_000;

type Revision = { plan_revision_id: string; manifest_id: string };
type PlaybackResult = {
  audio: Blob | ProgressiveAudio; parts: VirtualPart[]; sid: string; duration: number; start: number;
  expiresAt: () => number;
  deliveryId?: string;
  prefetched?: boolean;
  requestMs?: number;
  nextBufferedSeconds?: () => number;
  prepareNext?: () => void;
  cancelPreparation?: () => void;
  reopen?: (part: VirtualPart, signal: AbortSignal) => Promise<PlaybackResult | null>;
};
type PlaybackState = 'playing' | 'paused' | 'completed' | 'ended';

function uuid(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
  if (typeof globalThis.crypto?.getRandomValues !== 'function') throw new Error('secure UUID support is required');
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function numericContentVersion(readerVersion: string): number | null {
  const match = /^v(\d+):(.+)$/u.exec(readerVersion);
  if (!match || !match[2]) return null;
  const version = Number(match[1]);
  return Number.isSafeInteger(version) && version > 0 ? version : null;
}

function validPart(part: VirtualPart): boolean {
  return Number.isSafeInteger(part.index) && part.index >= 0 &&
    (part.source === 'heading' || part.source === 'text') &&
    Number.isSafeInteger(part.start) && part.start >= 0 && Number.isSafeInteger(part.end) && part.end >= part.start &&
    Number.isSafeInteger(part.sentence_start) && part.sentence_start >= 0 &&
    Number.isSafeInteger(part.start_sample) && part.start_sample >= 0 &&
    Number.isSafeInteger(part.end_sample) && part.end_sample >= part.start_sample;
}

function withTimeout<T>(work: (signal: AbortSignal) => Promise<T>, timeoutMs: number): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort(new DOMException('operation timed out', 'TimeoutError'));
      reject(new DOMException('operation timed out', 'TimeoutError'));
    }, timeoutMs);
  });
  return Promise.race([work(controller.signal), timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

type ActivityInput = Parameters<PrivateBookshelfApi['postPlaybackActivity']>[1];
type Receipt = Awaited<ReturnType<PrivateBookshelfApi['postPlaybackActivity']>>;
const PAGE_SIZE = 256;
const MAX_RANGES = 4096;

// Coverage is a union, while played_ms is a cumulative clock (including replays).
// If the queue fills, under-report rather than fill a gap the reader skipped.
function coverage(ranges: number[][]) {
  const result: number[][] = [];
  for (const [start, end] of ranges.sort((a, b) => a[0]! - b[0]!)) {
    const last = result.at(-1);
    if (last && start! <= last[1]!) last[1] = Math.max(last[1]!, end!);
    else if (result.length < MAX_RANGES) result.push([start!, end!]);
  }
  return result;
}

// Each resource owns one request and one coalesced successor. A slow old
// chapter must never serialize a new chapter's first heartbeat behind it.
class ActivityQueue {
  private sequence = 0;
  private ranges: number[][] = [];
  private pending?: ActivityInput;
  private queued?: Promise<Receipt | undefined>;
  private request?: AbortController;
  private terminal?: PlaybackState;
  private completionDeadline?: number;
  private failure?: unknown;
  private canceled = false;
  replacement?: AbortSignal;
  tail: Promise<Receipt | undefined> = Promise.resolve(undefined);

  constructor(private readonly api: PrivateBookshelfApi, readonly sid: string, readonly chapter: number,
    public expires: number, private readonly cooldown: { until: number }) {}

  cancel(closing = false) {
    if (this.terminal === 'ended' || (closing && this.terminal === 'completed')) return;
    this.canceled = true;
    this.request?.abort();
  }

  report(input: Omit<ActivityInput, 'sequence'>) {
    if (this.failure) return Promise.reject(this.failure);
    if (this.canceled || this.terminal) return Promise.resolve(undefined);
    if (input.state === 'completed' || input.state === 'ended') this.terminal = input.state;
    if (input.state === 'completed') this.completionDeadline = Date.now() + ACTIVITY_TIMEOUT_MS;
    if (input.state === 'ended') this.request?.abort();
    this.ranges = coverage([...this.ranges, ...input.intervals]);
    this.pending = { ...input, intervals: [], sequence: ++this.sequence };
    if (this.queued) return this.queued;
    this.queued = this.tail.then(() => {
      const payload = this.pending!;
      this.pending = undefined;
      this.queued = undefined;
      if (this.canceled) return;
      return this.send(payload);
    });
    return this.tail = this.queued;
  }

  private async send(payload: ActivityInput): Promise<Receipt | undefined> {
    const controller = this.request = new AbortController();
    const terminal = payload.state === 'completed' || payload.state === 'ended';
    try {
      if (Date.now() >= this.expires) throw new ApiError(409, 'lease expired', 'session_expired');
      // Time spent behind a heartbeat counts against the chapter-end deadline.
      const deadline = this.completionDeadline ?? Date.now() + ACTIVITY_TIMEOUT_MS;
      const remaining = deadline - Date.now();
      if (remaining <= 0 || Date.now() < this.cooldown.until) return;
      payload.intervals = this.ranges.splice(0, PAGE_SIZE);
      const receipt = await withTimeout(timeout => {
        const signal = AbortSignal.any([controller.signal, timeout]);
        return waitForSpeech(this.api.postPlaybackActivity(this.sid, payload, signal), signal);
      }, remaining);
      if (controller.signal.aborted) return;
      // Background timers may fire after a late fetch response.
      if (Date.now() >= deadline) throw new DOMException('activity timed out', 'TimeoutError');
      if (receipt?.ok !== true || (receipt.sequence !== undefined && receipt.sequence !== payload.sequence)) {
        throw new SyntaxError('invalid activity receipt');
      }
      if (terminal) return typeof receipt.completed === 'boolean' ? receipt : undefined;
      if (receipt.sequence !== payload.sequence || !Number.isSafeInteger(receipt.expires_at)) {
        throw new SyntaxError('missing lease receipt');
      }
      this.expires = receipt.expires_at!;
      if (Date.now() >= this.expires) throw new ApiError(409, 'lease expired', 'session_expired');
      return receipt;
    } catch (error) {
      if (controller.signal.aborted) {
        if (this.terminal === 'ended') this.ranges = coverage([...payload.intervals, ...this.ranges]);
        return;
      }
      // activate() can release this lease before the authorized successor's
      // response arrives. Drop only the outgoing queue, never acknowledge it.
      if (this.terminal === 'completed' && this.replacement && !this.replacement.aborted &&
          error instanceof ApiError && error.status === 409 && error.code === 'session_expired' && Date.now() < this.expires) {
        this.cancel();
        return;
      }
      const transient = error instanceof ApiError ? error.status === 408 || error.status === 429 || error.status >= 500
        : error instanceof TypeError || error instanceof SyntaxError ||
          ((error instanceof DOMException || error instanceof Error) && error.name === 'TimeoutError');
      if (!transient || Date.now() >= this.expires) {
        this.failure = error;
        throw error;
      }
      if (error instanceof ApiError) {
        const until = error.retryAtMs ?? Date.now() + (error.retryAfterSeconds ?? 0) * 1000;
        this.cooldown.until = Math.max(this.cooldown.until, until);
      }
      if (!terminal) this.ranges = coverage([...payload.intervals, ...this.ranges]);
      return;
    } finally {
      this.request = undefined;
    }
  }
}

export class PlaybackSession {
  private readonly playbackId = uuid();
  private readonly api: PrivateBookshelfApi;
  private readonly bookId: string;
  private readonly readerVersion: string;
  private processGeneration: string | undefined;
  private currentSid: string | undefined;
  private activities?: ActivityQueue;
  private readonly cooldown = { until: 0 };
  private readonly loginId: string | null;
  private openEpoch = 0;
  private openController: AbortController | undefined;
  private openTask: Promise<PlaybackResult | null> | undefined;
  private readonly openTasks = new Set<Promise<PlaybackResult | null>>();
  private closeTask: Promise<void> | undefined;
  private createAttempted = false;
  private closed = false;
  private isDisabled = false;
  private prepared?: {
    chapter: number; cast: string; request: AbortController;
    ready?: Awaited<ReturnType<PrivateBookshelfApi['nextChapterAudio']>>;
  };

  private discardPrepared() {
    this.prepared?.request.abort();
    this.prepared = undefined;
  }

  private prepareNext(sid: string, chapter: number, cast: string) {
    if (this.closed || sid !== this.currentSid || this.prepared) return;
    const request = new AbortController();
    // This endpoint only reads published audio. It cannot start synthesis or change the active chapter.
    this.prepared = { chapter: chapter + 1, cast, request };
    void this.api.nextChapterAudio(sid, AbortSignal.any([request.signal, AbortSignal.timeout(90_000)]))
      .then(result => { if (this.prepared?.request === request) this.prepared.ready = result; })
      .catch(() => undefined);
  }

  constructor(api: PrivateBookshelfApi, bookId: string, readerVersion: string) {
    this.api = api;
    this.loginId = api.playbackLoginId();
    this.bookId = bookId;
    this.readerVersion = readerVersion;
  }

  get processId(): string {
    return this.playbackId;
  }

  get disabled(): boolean {
    return this.isDisabled;
  }

  noteGeneration(generation: string): void {
    if (typeof generation === 'string' && generation.length > 0) this.processGeneration = generation;
  }

  async open(
    chapter: number,
    castRevision: string,
    source: 'heading' | 'text',
    offset: number,
    signal: AbortSignal,
    requireRevision = false,
    revision?: Revision,
    measureQuality = false,
    canOpen?: () => boolean,
  ): Promise<PlaybackResult | null> {
    const contentVersion = numericContentVersion(this.readerVersion);
    if (this.loginId && this.api.playbackLoginId() !== this.loginId) throw new ApiError(401, 'login changed');
    if (this.closed || !contentVersion || !Number.isSafeInteger(chapter) || chapter < 1 ||
      !Number.isSafeInteger(offset) || offset < 0 || !castRevision || signal.aborted ||
      !this.loginId || typeof navigator === 'undefined' || !navigator.locks?.request) return null;

    if (this.prepared && (this.prepared.chapter !== chapter || this.prepared.cast !== castRevision)) this.discardPrepared();
    this.openController?.abort();
    const epoch = ++this.openEpoch;
    const controller = new AbortController();
    const abortFromCaller = () => controller.abort(signal.reason);
    signal.addEventListener('abort', abortFromCaller, { once: true });
    this.openController = controller;

    const operation = this.api.withPlaybackLock(this.playbackId, async () => {
      if (this.closed || epoch !== this.openEpoch || controller.signal.aborted || (canOpen && !canOpen())) return null;
      const requestId = uuid();
      let sid: string | undefined;
      let previousSid: string | undefined;
      let keepSid = false;
      this.createAttempted = true;
      const requestedAt = measureQuality ? performance.now() : undefined;
      const outgoing = this.activities && this.activities.sid === this.currentSid && chapter === this.activities.chapter + 1
        ? this.activities : undefined;
      if (outgoing) outgoing.replacement = controller.signal;
      try {
        const created: PlaybackSessionCreateResponse & { expires_at?: number } = await this.api.createPlaybackSession(this.bookId, {
          playback_id: this.playbackId,
          request_id: requestId,
          ...revision,
          chapter_ordinal: chapter,
          content_version: contentVersion,
          reader_version: this.readerVersion,
          cast_revision_id: castRevision,
          source,
          offset,
        }, controller.signal);
        if (epoch === this.openEpoch && !this.closed && created.process_generation) {
          this.noteGeneration(created.process_generation);
        }
        sid = typeof created.sid === 'string' && created.sid.length > 0 ? created.sid : undefined;
        if (this.closed || epoch !== this.openEpoch || controller.signal.aborted) return null;
        if (this.api.playbackLoginId() !== this.loginId) throw new ApiError(401, 'login changed');
        previousSid = this.currentSid;
        if (created.mode !== 'virtual') {
          // A segmented reply did not replace the previous server lease. Its
          // terminal receipt can still authorize the normal fallback policy.
          this.currentSid = undefined;
          if (created.mode === 'segmented' && created.reason === 'mode_disabled') this.isDisabled = true;
          return null;
        }
        if (!sid || sid === previousSid || created.playback_id !== this.playbackId || created.book_id !== this.bookId ||
          created.chapter_ordinal !== chapter || created.content_version !== contentVersion ||
          created.cast_revision_id !== castRevision) throw new Error('playback session binding mismatch');
        this.activities?.cancel();
        this.currentSid = sid;
        const expires = created.expires_at;
        if (typeof expires !== 'number' || !Number.isSafeInteger(expires) || expires <= Date.now()) {
          throw new ApiError(409, 'lease expired', 'session_expired');
        }
        const activities = this.activities = new ActivityQueue(this.api, sid, chapter, expires, this.cooldown);
        this.isDisabled = false;
        if (!Number.isFinite(created.duration_ms) || created.duration_ms! < 0 ||
          created.duration_ms! / 1000 > MAX_DURATION_SECONDS || !Number.isFinite(created.start_position_ms) ||
          created.start_position_ms! < 0) return null;

        const { plan_revision_id, manifest_id } = created;
        if (requireRevision && (!plan_revision_id || !manifest_id ||
            (revision && (revision.plan_revision_id !== plan_revision_id || revision.manifest_id !== manifest_id)))) {
          throw new Error('播放版本已变化，请重新打开本章。');
        }
        const parts: VirtualPart[] = [];
        let cursor: number | undefined;
        const seenCursors = new Set<number>();
        for (let page = 0; page < 500; page++) {
          const timeline = await this.api.playbackTimeline(sid, cursor, controller.signal);
          if (!Array.isArray(timeline.parts) || !timeline.parts.every(validPart)) throw new Error('invalid playback timeline');
          parts.push(...timeline.parts);
          if (timeline.next_cursor === null) break;
          if (!Number.isSafeInteger(timeline.next_cursor) || timeline.next_cursor < 0 || seenCursors.has(timeline.next_cursor)) {
            throw new Error('invalid playback timeline cursor');
          }
          seenCursors.add(timeline.next_cursor);
          cursor = timeline.next_cursor;
          if (page === 499) throw new Error('playback timeline page limit exceeded');
        }
        if (controller.signal.aborted || this.closed || epoch !== this.openEpoch) return null;
        // Always open and authorize the next chapter normally. Consume the prefetched bytes only if
        // their ordered audio objects and cuts still match the newly pinned publication.
        const prepared = this.prepared;
        const cached = prepared?.ready;
        if (this.prepared === prepared) this.discardPrepared();
        if (controller.signal.aborted || this.closed || epoch !== this.openEpoch) return null;
        const size = 44 + Math.round(created.duration_ms! * 24) * 2;
        const audio = cached && cached.revision === created.media_revision ? cached.audio
          : requireRevision ? await this.api.playbackSource(sid, size, controller.signal)
          : await this.api.playbackAudio(sid, controller.signal);
        if (controller.signal.aborted || this.closed || epoch !== this.openEpoch) {
          if (!(audio instanceof Blob)) audio.release();
          return null;
        }
        if (requireRevision && audio instanceof Blob && audio.size !== size) {
          throw new Error('章节音频长度与时间轴不一致。');
        }
        keepSid = true;
        const activeSid = sid;
        return {
          expiresAt: () => activities.expires,
          reopen: plan_revision_id && manifest_id ? (part: VirtualPart, nextSignal: AbortSignal) =>
            this.open(chapter, castRevision, part.source, part.start, nextSignal, requireRevision, { plan_revision_id, manifest_id }, measureQuality) : undefined,
          prepareNext: created.media_revision ? () => this.prepareNext(activeSid, chapter, castRevision) : undefined,
          cancelPreparation: () => {
            // Pause and in-chapter seeking keep a completed download. Handover rechecks its revision.
            if (activeSid === this.currentSid && !this.prepared?.ready) this.discardPrepared();
          },
          audio, parts, sid, duration: created.duration_ms! / 1000, start: created.start_position_ms! / 1000,
          deliveryId: created.delivery_id ?? (audio as { delivery_id?: string }).delivery_id,
          prefetched: cached?.revision === created.media_revision && cached?.audio === audio,
          requestMs: requestedAt === undefined ? undefined : performance.now() - requestedAt,
          nextBufferedSeconds: measureQuality ? () => {
            const next = this.prepared?.ready?.audio;
            if (activeSid !== this.currentSid || !next || next.size <= 44 || next.size % 2 !== 0) return 0;
            return (next.size - 44) / 48_000;
          } : undefined,
        };
      } catch (error) {
        if (controller.signal.aborted || this.closed || epoch !== this.openEpoch || error instanceof VirtualAudioLimitError) return null;
        throw error;
      } finally {
        if (outgoing?.replacement === controller.signal) outgoing.replacement = undefined;
        if (sid && sid !== previousSid && !keepSid && !this.closed) {
          if (this.currentSid === sid) this.currentSid = undefined;
          await withTimeout((timeoutSignal) => this.api.deletePlaybackSession(sid!, timeoutSignal), CLOSE_TIMEOUT_MS).catch(() => undefined);
        }
      }
    });
    this.openTask = operation;
    this.openTasks.add(operation);
    try {
      return await operation;
    } finally {
      this.openTasks.delete(operation);
      signal.removeEventListener('abort', abortFromCaller);
      if (this.openController === controller) this.openController = undefined;
      if (this.openTask === operation) this.openTask = undefined;
    }
  }

  activity(state: PlaybackState, positionSample: number, playedMs: number, intervals: number[][],
    rate = 1, sid = this.currentSid): Promise<Receipt | undefined> {
    if (!sid || sid !== this.currentSid || this.closed || this.activities?.sid !== sid) return Promise.resolve(undefined);
    if (this.api.playbackLoginId() !== this.loginId) return Promise.reject(new ApiError(401, 'login changed'));
    if (!Number.isSafeInteger(positionSample) || positionSample < 0 || !Number.isFinite(playedMs) || playedMs < 0 ||
      !Number.isFinite(rate) || rate < 0.5 || rate > 2 ||
      !intervals.every((range) => range.length === 2 && Number.isSafeInteger(range[0]) && range[0]! >= 0 &&
        Number.isSafeInteger(range[1]) && range[1]! > range[0]!)) return Promise.reject(new Error('invalid playback activity'));
    return this.activities.report({ state, position_sample: positionSample, played_ms: playedMs, rate, intervals });
  }

  close(): Promise<void> {
    if (this.closeTask) return this.closeTask;
    if (this.closed) return Promise.resolve();
    this.closed = true;
    this.discardPrepared();
    this.openEpoch++;
    this.openController?.abort();
    this.activities?.cancel(true);
    this.currentSid = undefined;
    this.closeTask = this.finishClose();
    return this.closeTask;
  }

  private async finishClose(): Promise<void> {
    await Promise.race([
      Promise.allSettled([...this.openTasks]),
      new Promise<void>((resolve) => setTimeout(resolve, OPEN_SETTLE_TIMEOUT_MS)),
    ]);
    await Promise.race([
      this.activities?.tail.catch(() => undefined),
      new Promise<void>((resolve) => setTimeout(resolve, ACTIVITY_TIMEOUT_MS)),
    ]);
    if (!this.createAttempted) return;

    await Promise.race([
      this.api.withPlaybackLock(this.playbackId, async () => {
        try {
          // One state read resolves a late create; closing by generation is atomic and idempotent.
          const process = await withTimeout((signal) => this.api.playbackProcessState(this.bookId, this.playbackId, signal), CLOSE_TIMEOUT_MS);
          const generation = process.process_generation || this.processGeneration;
          if (process.state !== 'closed' && generation) {
            await withTimeout((signal) => this.api.closePlaybackProcess(this.bookId, this.playbackId, generation, signal), CLOSE_TIMEOUT_MS);
          }
        } catch {
          // Closing is bounded and best effort when auth, ACL, or transport state is unknown.
        }
        return undefined;
      }),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), CLOSE_TIMEOUT_MS * 2 + 500)),
    ]);
  }
}
