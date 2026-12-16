import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  audioOutputTime, capturePlaybackDiagnosticEmitter, emitPlaybackDiagnostic, mediaBufferMs, PlaybackQuality,
} from '@/services/privateBookshelf/playbackQuality';
import type { QualityBatch } from '@/services/privateBookshelf/qualityTypes';

const deliveryId = '00000000-0000-4000-8000-000000000001';

function fixture() {
  const send = vi.fn<(batch: QualityBatch, keepalive?: boolean) => Promise<void>>(async () => {});
  let now = 0;
  let hidden = false;
  let position = 0;
  let rate = 1;
  const quality = new PlaybackQuality(2, send, () => now, () => hidden);
  const batches = () => send.mock.calls.map(([batch]) => batch);
  return { quality, send, batches, events: () => batches().flatMap(batch => batch.events),
    time: (time: number, mediaPosition?: number) => { now = time; if (mediaPosition !== undefined) position = mediaPosition; },
    hide: () => { hidden = true; document.dispatchEvent(new Event('visibilitychange')); },
    show: () => { hidden = false; document.dispatchEvent(new Event('visibilitychange')); },
    rate: (nextRate: number) => { rate = nextRate; quality.setRate(rate); },
    bind: (unit: NonNullable<ReturnType<PlaybackQuality['media']>>) => {
      unit.clock(() => ({ position, rate, bufferMs: 900 }));
    },
  };
}

async function settle() { await vi.advanceTimersByTimeAsync(0); }

describe('playback quality', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('waits for media advancement, de-duplicates repeated waiting and counts a consumed shared unit once', async () => {
    const f = fixture();
    f.quality.start(5, 'cast', 1);
    f.time(600);
    const unit = f.quality.media({ mode: 'cast', source: 'shared', deliveryId, countInventory: true })!;
    f.bind(unit);
    unit.playing();
    f.time(800);
    unit.sample();
    expect(f.send).not.toHaveBeenCalled();
    f.time(950, 0.15);
    unit.sample();
    unit.waiting();
    f.time(1100, 0.3); // A download stall while buffered audio is still advancing.
    unit.sample();
    unit.waiting();
    f.time(1450);
    unit.waiting();
    unit.waiting();
    f.time(1950, 0.4);
    unit.playing();
    unit.sample();
    unit.finish(true);
    f.quality.end('completed');
    await settle();
    expect(f.batches()).toHaveLength(1);
    expect(f.batches()[0]).toMatchObject({ played_ms: 400, observed_ms: 400, hits: 1, misses: 0, source: 'shared' });
    expect(f.events().filter(event => event.kind === 'stall')).toEqual([
      expect.objectContaining({ offset_ms: 1100, duration_ms: 750, delivery_id: deliveryId, recovered: true }),
    ]);
    expect(f.events().find(event => event.kind === 'first_audio')).toMatchObject({ duration_ms: 800, delivery_id: deliveryId });
  });

  it('flushes lock-screen playback from a media event alone and reconciles five minutes of advancement', async () => {
    const f = fixture();
    f.quality.start(1, 'chapter', 1);
    const unit = f.quality.media({ mode: 'chapter' })!;
    f.bind(unit);
    f.time(500, 0.5);
    unit.sample();
    f.hide();
    await settle();
    f.time(300_500, 300.5);
    unit.sample(); // No fake interval advanced while hidden.
    await settle();
    expect(f.batches().at(-1)).toMatchObject({ played_ms: 300_000, observed_ms: 300_000 });
    f.time(360_500, 305.5);
    f.show();
    f.quality.end('completed');
    await settle();
    expect(f.batches().at(-1)).toMatchObject({ played_ms: 5000, observed_ms: 0 });
    expect(f.events()).toContainEqual(expect.objectContaining({ kind: 'gap', duration_ms: 55_000 }));
    expect(f.events().some(event => event.kind === 'stall')).toBe(false);
  });

  it('scopes diagnostic callbacks to the captured session and emits metadata only', async () => {
    const a = fixture();
    const b = fixture();
    expect(capturePlaybackDiagnosticEmitter()).toBeUndefined();
    a.quality.start(1, 'single', 1);
    const emitA = capturePlaybackDiagnosticEmitter()!;
    a.time(50);
    emitPlaybackDiagnostic('web_audio_fallback');
    b.quality.start(2, 'chapter', 1);
    emitA('prefetch_failure');
    a.quality.end('canceled');
    b.time(100);
    emitPlaybackDiagnostic('media_state_desync');
    emitPlaybackDiagnostic('prefetch_failure');
    capturePlaybackDiagnosticEmitter()?.('inventory_recovery');
    b.quality.end('canceled');
    emitPlaybackDiagnostic('prefetch_failure');
    await settle();
    expect(a.events().map(event => event.kind)).toEqual(['start', 'web_audio_fallback', 'end']);
    const diagnostics = b.events().slice(1, -1);
    expect(diagnostics.map(event => event.kind)).toEqual(['media_state_desync', 'prefetch_failure', 'inventory_recovery']);
    for (const event of diagnostics) {
      expect(Object.keys(event).sort()).toEqual(['duration_ms', 'event_id', 'kind', 'offset_ms']);
      expect(event).toMatchObject({ offset_ms: 100, duration_ms: 0 });
    }
    expect(capturePlaybackDiagnosticEmitter()).toBeUndefined();
  });

  it('de-duplicates visibility changes and reports transitions while paused', async () => {
    const f = fixture();
    f.hide();
    f.quality.start(1, 'web_audio', 1);
    f.hide();
    f.time(100);
    f.show();
    f.show();
    f.quality.pause();
    f.time(200);
    f.hide();
    f.hide();
    f.time(300);
    f.show();
    f.show();
    await settle();
    expect(f.events().filter(event => event.kind === 'background' || event.kind === 'foreground')
      .map(event => [event.kind, event.offset_ms])).toEqual([
        ['background', 0], ['foreground', 100], ['background', 200], ['foreground', 300],
      ]);
    f.quality.end('completed');
    await settle();
  });

  it('excludes pause and seek time, splits rates once and rejects the old media generation', async () => {
    const f = fixture();
    f.quality.start(1, 'chapter', 1);
    const old = f.quality.media({ mode: 'chapter' })!;
    f.bind(old);
    f.time(1000, 1);
    f.quality.pause();
    f.time(30_000, 200);
    f.quality.seek();
    old.sample();
    f.quality.resume();
    f.rate(2);
    const current = f.quality.media({ mode: 'chapter' })!;
    f.bind(current);
    f.time(30_500, 201);
    current.sample();
    f.quality.end('user');
    await settle();
    expect(f.batches().map(batch => [batch.generation, batch.played_ms])).toEqual([[1, 1000], [2, 500]]);
    expect(f.events().map(event => event.kind)).toEqual(['start', 'first_audio', 'pause', 'seek', 'resume', 'end']);
  });

  it('attributes natural handoffs separately from chapters and subtracts planned silence', async () => {
    const f = fixture();
    f.quality.start(1, 'cast', 1);
    const first = f.quality.media({ mode: 'cast' })!;
    f.bind(first);
    f.time(1000, 1);
    first.finish(true);
    f.quality.plannedGap(200);
    f.time(1250, 0);
    const second = f.quality.media({ mode: 'cast' })!;
    f.bind(second);
    f.time(1350, 0.1);
    second.sample();
    f.time(2250, 1);
    second.finish(true);
    f.quality.setChapter(2);
    f.time(2700, 0);
    const next = f.quality.media({ mode: 'chapter', prefetched: true, deliveryId })!;
    f.bind(next);
    f.time(2900, 0.2);
    next.sample();
    f.quality.end('completed');
    await settle();
    expect(f.events()).toContainEqual(expect.objectContaining({ kind: 'handover', duration_ms: 50, planned_ms: 200 }));
    expect(f.events()).toContainEqual(expect.objectContaining({ kind: 'chapter_change', duration_ms: 450, reason: 'ready', delivery_id: deliveryId }));
    expect(new Set(f.batches().map(batch => batch.quality_session_id)).size).toBe(1);
  });

  it('bounds the queue behind a slow report and sends the most recent terminal batch', async () => {
    const f = fixture();
    let complete!: () => void;
    f.send.mockImplementationOnce(() => new Promise<void>(resolve => { complete = resolve; }));
    f.quality.start(1, 'single', 1);
    for (let index = 1; index <= 7; index++) {
      f.time(index * 1000);
      f.quality.pause();
      f.quality.resume();
    }
    f.quality.end('canceled');
    await settle();
    expect(f.send).toHaveBeenCalledTimes(1);
    complete();
    await settle();
    expect(f.batches().map(batch => batch.batch_seq)).toEqual([1, 6, 7, 8]);
    expect(f.batches().slice(1).reduce((sum, batch) => sum + batch.dropped, 0)).toBe(4);
    expect(f.batches().at(-1)?.state).toBe('ended');
  });

  it('rotates a long pause and uses keepalive on pagehide without retrying failed reports', async () => {
    const f = fixture();
    f.send.mockRejectedValueOnce(new Error('offline'));
    f.quality.start(1, 'single', 1);
    f.quality.pause();
    await settle();
    expect(f.send).toHaveBeenCalledTimes(1);
    f.time(30 * 60_000);
    f.quality.resume();
    window.dispatchEvent(new Event('pagehide'));
    await settle();
    expect(f.batches().map(batch => [batch.batch_seq, batch.dropped])).toEqual([[1, 0], [2, 1], [1, 0]]);
    expect(f.batches().at(-1)?.quality_session_id).not.toBe(f.batches()[0]?.quality_session_id);
    expect(f.send.mock.calls.at(-1)?.[1]).toBe(true);
    f.quality.end('canceled');
    await settle();
  });
});

it('reads contiguous buffered time and prefers the supported audio output timestamp', () => {
  const sample = { currentTime: 2, playbackRate: 2, buffered: {
    length: 3, start: (i: number) => [0, 3, 7][i], end: (i: number) => [3, 4, 10][i],
  } } as HTMLMediaElement;
  expect(mediaBufferMs(sample)).toBe(1000);
  expect(audioOutputTime({ currentTime: 5, getOutputTimestamp: () => ({ performanceTime: 10, contextTime: 4.9 }) } as AudioContext)).toBe(4.9);
  expect(audioOutputTime({ currentTime: 5, getOutputTimestamp: () => ({ contextTime: 4.9 }) } as AudioContext)).toBe(5);
});
