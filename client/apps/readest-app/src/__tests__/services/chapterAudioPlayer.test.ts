import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMediaRanges } from '@/services/privateBookshelf/castAnchor';
import { ChapterAudioPlayer } from '@/services/privateBookshelf/chapterAudioPlayer';
import type { PlaybackSession } from '@/services/privateBookshelf/playbackSession';
import { PlaybackQuality } from '@/services/privateBookshelf/playbackQuality';
import type { QualityBatch } from '@/services/privateBookshelf/qualityTypes';
import type { Chapter, VirtualPart } from '@/services/privateBookshelf/types';

const HZ = 24_000;
const sec = (value: number) => Math.round(value * HZ);

function makeParts(spec: Array<{ seconds: number; sentence: number; source?: 'text' | 'heading' }>): VirtualPart[] {
  let sample = 0;
  return spec.map((item, index) => {
    const end = sample + sec(item.seconds);
    const part: VirtualPart = {
      index,
      source: item.source ?? 'text',
      start: item.sentence * 10,
      end: item.sentence * 10 + 5,
      sentence_start: item.sentence,
      start_sample: sample,
      end_sample: end,
    };
    sample = end;
    return part;
  });
}

function makeMedia(parts: VirtualPart[], start = 0) {
  const expires = Date.now() + 360_000;
  return {
    expiresAt: () => expires,
    audio: new Blob([new Uint8Array([0, 1, 2])], { type: 'audio/wav' }),
    parts,
    sid: 'sid-1',
    duration: parts.at(-1)!.end_sample / HZ,
    start,
  };
}

function makeAudio() {
  const element = document.createElement('audio');
  let paused = true;
  let ended = false;
  let currentTime = 0;
  const play = vi.fn(async () => {
    paused = false;
  });
  const pause = vi.fn(() => {
    paused = true;
  });
  const load = vi.fn(() => {
    paused = true;
    ended = false;
  });
  Object.defineProperties(element, {
    paused: { configurable: true, get: () => paused },
    ended: { configurable: true, get: () => ended },
    currentTime: {
      configurable: true,
      get: () => currentTime,
      set: (value: number) => {
        currentTime = value;
      },
    },
    play: { configurable: true, writable: true, value: play },
    pause: { configurable: true, writable: true, value: pause },
    load: { configurable: true, writable: true, value: load },
  });
  return {
    element,
    play,
    pause,
    load,
    setPosition(seconds: number) {
      currentTime = seconds;
    },
    setEnded(value: boolean) {
      ended = value;
    },
    emit(name: string) {
      element.dispatchEvent(new Event(name));
    },
  };
}

function setupPlayer(options: { parts?: VirtualPart[]; start?: number; rate?: number; quality?: PlaybackQuality } = {}) {
  const parts = options.parts ?? makeParts([
    { seconds: 1, sentence: 0 },
    { seconds: 1, sentence: 10 },
    { seconds: 1, sentence: 20 },
    { seconds: 1, sentence: 30 },
  ]);
  const media = makeMedia(parts, options.start ?? 0);
  const audio = makeAudio();
  const createAudio = vi.fn((url: string) => {
    audio.element.src = url;
    return audio.element;
  });
  const activity = vi.fn<PlaybackSession['activity']>(async () => undefined);
  const session = { activity } as unknown as PlaybackSession;
  const mark = vi.fn();
  const state = vi.fn();
  const player = new ChapterAudioPlayer(session, media, createAudio, options.rate ?? 1, mark, state, undefined, options.quality);
  return { player, media, audio, createAudio, activity, mark, state };
}

let createObjectURL: ReturnType<typeof vi.fn>;
let revokeObjectURL: ReturnType<typeof vi.fn>;
let originalCreateObjectURL: PropertyDescriptor | undefined;
let originalRevokeObjectURL: PropertyDescriptor | undefined;

beforeEach(() => {
  createObjectURL = vi.fn(() => 'blob:chapter-audio');
  revokeObjectURL = vi.fn();
  originalCreateObjectURL = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
  originalRevokeObjectURL = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true, writable: true, value: createObjectURL,
  });
  Object.defineProperty(URL, 'revokeObjectURL', {
    configurable: true, writable: true, value: revokeObjectURL,
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  if (originalCreateObjectURL) Object.defineProperty(URL, 'createObjectURL', originalCreateObjectURL);
  else delete (URL as unknown as { createObjectURL?: unknown }).createObjectURL;
  if (originalRevokeObjectURL) Object.defineProperty(URL, 'revokeObjectURL', originalRevokeObjectURL);
  else delete (URL as unknown as { revokeObjectURL?: unknown }).revokeObjectURL;
});

describe('ChapterAudioPlayer', () => {
  it('does not start native playback when paused before chapter preparation finishes', async () => {
    const { player, audio, activity } = setupPlayer();
    const controller = new AbortController();
    player.pause();
    const running = player.run(controller.signal);
    expect(audio.play).not.toHaveBeenCalled();
    expect(activity).not.toHaveBeenCalled();
    expect(await player.resume()).toBe(true);
    expect(audio.play).toHaveBeenCalledOnce();
    audio.emit('playing');
    expect(activity).toHaveBeenCalledOnce();
    controller.abort();
    await expect(running).rejects.toBe(controller.signal.reason);
  });

  it('batches a hidden chapter from timeupdate even when no interval runs', async () => {
    const report = vi.fn<(batch: QualityBatch) => Promise<void>>().mockRejectedValue(new Error('offline'));
    let now = 0;
    const quality = new PlaybackQuality(1, report, () => now, () => true);
    const { player, audio, activity } = setupPlayer({ parts: makeParts([{ seconds: 360, sentence: 0 }]), quality });
    const signal = new AbortController();
    quality.start(1, 'chapter', 1);
    const run = player.run(signal.signal);
    audio.emit('playing');
    now = 30_000;
    audio.setPosition(30);
    audio.emit('timeupdate');
    await vi.waitFor(() => expect(report).toHaveBeenCalledOnce());
    expect(report.mock.calls[0]?.[0]).toMatchObject({ played_ms: 30_000, observed_ms: 30_000 });
    now = 360_000;
    audio.setPosition(360);
    audio.setEnded(true);
    audio.emit('ended');
    await run;
    expect(activity).toHaveBeenLastCalledWith('completed', sec(360), 360_000, [[0, sec(360)]], 1, 'sid-1');
    quality.end('completed');
    await vi.waitFor(() => expect(report).toHaveBeenCalledTimes(2));
    expect(report.mock.calls.flatMap(([batch]) => batch.events).some(event => event.kind === 'stall')).toBe(false);
  });

  it('keeps one object URL and audio element across pause and resume', async () => {
    const { player, media, audio, createAudio, activity, mark, state } = setupPlayer();

    expect(createObjectURL).toHaveBeenCalledExactlyOnceWith(media.audio);
    expect(createAudio).toHaveBeenCalledExactlyOnceWith('blob:chapter-audio');
    expect(audio.element.getAttribute('src')).toBe('blob:chapter-audio');
    expect(audio.element.playbackRate).toBe(1);
    expect(player.info()).toEqual({
      sessionId: 'sid-1', position: 0, duration: 4, measuredFraction: 1, playbackRate: 1,
    });

    const running = player.run(new AbortController().signal);
    expect(audio.play).toHaveBeenCalledOnce();
    audio.emit('playing');
    expect(state).toHaveBeenLastCalledWith(true);
    expect(mark).toHaveBeenCalledWith(media.parts[0]);
    expect(activity).toHaveBeenLastCalledWith('playing', 0, 0, [], 1, media.sid);

    audio.setPosition(1);
    audio.emit('timeupdate');
    player.pause();
    audio.emit('pause');
    expect(state).toHaveBeenLastCalledWith(false);
    expect(activity).toHaveBeenLastCalledWith('paused', sec(1), 1000, [[0, sec(1)]], 1, media.sid);

    expect(await player.resume()).toBe(true);
    expect(audio.play).toHaveBeenCalledTimes(2);
    audio.emit('playing');
    expect(state).toHaveBeenLastCalledWith(true);
    expect(activity).toHaveBeenLastCalledWith('playing', sec(1), 1000, [], 1, media.sid);

    audio.setPosition(2);
    audio.emit('timeupdate');
    player.pause();
    audio.emit('pause');
    expect(activity).toHaveBeenLastCalledWith('paused', sec(2), 2000, [[sec(1), sec(2)]], 1, media.sid);
    expect(createObjectURL).toHaveBeenCalledOnce();
    expect(createAudio).toHaveBeenCalledOnce();
    expect(audio.element.getAttribute('src')).toBe('blob:chapter-audio');
    expect(revokeObjectURL).not.toHaveBeenCalled();

    expect(await player.resume()).toBe(true);
    audio.emit('playing');
    audio.setPosition(4);
    audio.setEnded(true);
    audio.emit('ended');
    expect((await running)?.existingOnly).toBe(true);
    expect(activity).toHaveBeenLastCalledWith(
      'completed', sec(4), 4000, [[sec(2), sec(4)]], 1, media.sid,
    );
    expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:chapter-audio');
  });

  it.each(['reopen', 'fallback'])('keeps the latest seek while waiting for %s', async mode => {
    const parts = makeParts([{ seconds: 6, sentence: 0 }]);
    const audio = makeAudio();
    const session = { activity: vi.fn(async () => undefined) } as unknown as PlaybackSession;
    const gate = Promise.withResolvers<void>();
    const media = makeMedia(parts);
    const source = mode === 'reopen' ? {
      ...media, reopen: async () => { await gate.promise; return makeMedia(parts); },
    } : {
      ...media, audio: { url: 'blob:first', release: vi.fn(), fallback: async () => { await gate.promise; return media.audio; } },
    };
    const player = new ChapterAudioPlayer(session, source, () => audio.element, 1, vi.fn(), vi.fn());
    const controller = new AbortController();
    const running = player.run(controller.signal);
    audio.emit('playing');
    audio.setPosition(1);
    if (mode === 'reopen') {
      player.pause();
      audio.emit('pause');
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 360_000);
      void player.resume();
    } else audio.emit('error');
    expect(player.seek(2)).toBe(true);
    expect(player.seek(4)).toBe(true);
    gate.resolve();
    await vi.waitFor(() => expect(audio.element.currentTime).toBe(4));
    controller.abort();
    await expect(running).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('reacquires an expired lease before resuming, preserving the media offset', async () => {
    const parts = makeParts([{ seconds: 6, sentence: 0 }]);
    const audio = makeAudio();
    const session = { activity: vi.fn(async () => undefined) } as unknown as PlaybackSession;
    const reopen = vi.fn(async () => ({ ...makeMedia(parts), sid: 'renewed' }));
    const player = new ChapterAudioPlayer(session, { ...makeMedia(parts), reopen }, () => audio.element, 1, vi.fn(), vi.fn());
    const controller = new AbortController();
    const running = player.run(controller.signal);
    audio.emit('playing');
    audio.setPosition(3.25);
    player.pause();
    audio.emit('pause');
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 360_000);
    expect(await player.resume()).toBe(true);
    expect(reopen).toHaveBeenCalledOnce();
    expect(player.info()).toMatchObject({ position: 3.25, sessionId: 'renewed' });
    controller.abort();
    await expect(running).rejects.toMatchObject({ name: 'AbortError' });
    expect(revokeObjectURL).toHaveBeenCalledTimes(2);
  });

  it('changes playback rate without reloading and accounts media time at each rate', async () => {
    const { player, audio, activity, createAudio } = setupPlayer();
    const running = player.run(new AbortController().signal);
    audio.emit('playing');

    audio.setPosition(1);
    audio.emit('timeupdate');
    player.setRate(2);
    expect(audio.element.playbackRate).toBe(2);
    expect(player.info().playbackRate).toBe(2);

    audio.setPosition(3);
    audio.emit('timeupdate');
    player.pause();
    audio.emit('pause');
    expect(activity).toHaveBeenLastCalledWith('paused', sec(3), 2000, [[0, sec(3)]], 2, 'sid-1');
    expect(createAudio).toHaveBeenCalledOnce();
    expect(audio.element.getAttribute('src')).toBe('blob:chapter-audio');

    audio.setPosition(4);
    audio.setEnded(true);
    audio.emit('ended');
    await expect(running).resolves.toBeUndefined();
  });

  it('does not count skipped audio as covered when seeking', async () => {
    const parts = makeParts([
      { seconds: 1, sentence: 0 },
      { seconds: 1, sentence: 10 },
      { seconds: 1, sentence: 20 },
      { seconds: 1, sentence: 30 },
    ]);
    const { player, audio, activity, mark } = setupPlayer({ parts });
    const running = player.run(new AbortController().signal);
    audio.emit('playing');

    audio.setPosition(0.5);
    audio.emit('timeupdate');
    expect(player.seek(2.5)).toBe(true);
    expect(audio.element.currentTime).toBe(2.5);
    expect(player.info().position).toBe(2.5);
    audio.emit('seeking');
    audio.emit('seeked');
    expect(mark).toHaveBeenLastCalledWith(parts[2]);
    expect(activity).toHaveBeenLastCalledWith('playing', sec(2.5), 500, [[0, sec(0.5)]], 1, 'sid-1');

    audio.setPosition(3);
    audio.emit('timeupdate');
    player.pause();
    audio.emit('pause');
    expect(activity).toHaveBeenLastCalledWith(
      'paused', sec(3), 1000, [[sec(2.5), sec(3)]], 1, 'sid-1',
    );

    audio.setPosition(4);
    audio.setEnded(true);
    audio.emit('ended');
    await expect(running).resolves.toBeUndefined();
  });

  it('reports only advancing heartbeats and commits a paused seek without playing', async () => {
    vi.useFakeTimers();
    const { player, audio, activity } = setupPlayer({ rate: 2 });
    const stop = new AbortController();
    const running = player.run(stop.signal).catch(() => undefined);
    try {
      audio.emit('playing');
      await vi.advanceTimersByTimeAsync(30_000);
      expect(activity).toHaveBeenCalledOnce();
      audio.setPosition(1);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(activity).toHaveBeenLastCalledWith('playing', sec(1), 500, [[0, sec(1)]], 2, 'sid-1');
      player.pause();
      audio.emit('pause');
      expect(player.seek(3)).toBe(true);
      audio.emit('seeked');
      expect(activity).toHaveBeenLastCalledWith('paused', sec(3), 500, [], 2, 'sid-1');
      await vi.advanceTimersByTimeAsync(30_000);
      expect(activity).toHaveBeenCalledTimes(4);
    } finally {
      stop.abort();
      await running;
      vi.useRealTimers();
    }
  });

  it('steps by sentence across grouped parts without counting skipped audio', async () => {
    const parts = makeParts([
      { seconds: 1, sentence: 0 },
      { seconds: 1, sentence: 0 },
      { seconds: 1, sentence: 10 },
      { seconds: 1, sentence: 10 },
    ]);
    const { player, audio, activity } = setupPlayer({ parts });
    const running = player.run(new AbortController().signal);
    audio.emit('playing');

    audio.setPosition(0.4);
    audio.emit('timeupdate');
    expect(player.step(1)).toBe(true);
    expect(audio.element.currentTime).toBe(2);
    audio.emit('seeking');
    audio.emit('seeked');

    audio.setPosition(2.2);
    audio.emit('timeupdate');
    expect(player.step(-1)).toBe(true);
    expect(audio.element.currentTime).toBe(0);
    audio.emit('seeking');
    audio.emit('seeked');
    expect(player.step(-1)).toBe(false);
    expect(audio.element.currentTime).toBe(0);
    expect(activity).toHaveBeenLastCalledWith('playing', 0, 600, [[sec(2), sec(2.2)]], 1, 'sid-1');

    player.pause();
    audio.emit('pause');
    expect(activity).toHaveBeenLastCalledWith(
      'paused', 0, 600, [], 1, 'sid-1',
    );

    audio.setPosition(4);
    audio.setEnded(true);
    audio.emit('ended');
    await expect(running).resolves.toBeUndefined();
  });

  it('reports completed on ended and releases the audio resource', async () => {
    const parts = makeParts([
      { seconds: 1, sentence: 0 },
      { seconds: 1, sentence: 10 },
    ]);
    const { player, audio, activity, mark } = setupPlayer({ parts });
    const running = player.run(new AbortController().signal);
    audio.emit('playing');
    audio.setPosition(1.5);
    audio.emit('timeupdate');
    audio.setPosition(2);
    audio.setEnded(true);
    audio.emit('ended');

    expect((await running)?.existingOnly).toBe(true);
    expect(activity).toHaveBeenLastCalledWith(
      'completed', sec(2), 2000, [[0, sec(2)]], 1, 'sid-1',
    );
    expect(mark).toHaveBeenCalledTimes(2);
    expect(audio.pause).toHaveBeenCalled();
    expect(audio.load).toHaveBeenCalledOnce();
    expect(audio.element.hasAttribute('src')).toBe(false);
    expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:chapter-audio');
    expect(player.seek(1)).toBe(false);
    expect(await player.resume()).toBe(false);

    const calls = activity.mock.calls.length;
    audio.setPosition(2);
    audio.emit('ended');
    await Promise.resolve();
    expect(activity.mock.calls.length).toBe(calls);
  });

  it('aborts playback, rejects with the abort reason, and releases the resource', async () => {
    const { player, audio, activity } = setupPlayer();
    const controller = new AbortController();
    const running = player.run(controller.signal);
    audio.emit('playing');
    audio.setPosition(0.5);
    audio.emit('timeupdate');

    const reason = new DOMException('stopped', 'AbortError');
    controller.abort(reason);
    await expect(running).rejects.toBe(reason);
    expect(audio.pause).toHaveBeenCalled();
    expect(audio.load).toHaveBeenCalledOnce();
    expect(audio.element.hasAttribute('src')).toBe(false);
    expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:chapter-audio');
    expect(activity.mock.calls.some(([state]) => state === 'completed')).toBe(false);
    expect(player.seek(1)).toBe(false);
    expect(await player.resume()).toBe(false);

    const calls = activity.mock.calls.length;
    audio.setPosition(1);
    audio.emit('timeupdate');
    audio.emit('pause');
    audio.emit('ended');
    await Promise.resolve();
    expect(activity.mock.calls.length).toBe(calls);
  });

  it('rejects run and releases resources when activity submission is refused', async () => {
    const { player, audio, activity } = setupPlayer();
    activity.mockRejectedValueOnce(new Error('activity refused'));
    const running = player.run(new AbortController().signal);
    audio.emit('playing');

    await expect(running).rejects.toThrow('activity refused');
    expect(activity).toHaveBeenCalledOnce();
    expect(activity).toHaveBeenCalledWith('playing', 0, 0, [], 1, 'sid-1');
    expect(audio.pause).toHaveBeenCalled();
    expect(audio.load).toHaveBeenCalledOnce();
    expect(audio.element.hasAttribute('src')).toBe(false);
    expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:chapter-audio');
  });

  it('does not report completed when the completed activity is refused', async () => {
    const parts = makeParts([
      { seconds: 1, sentence: 0 },
      { seconds: 1, sentence: 10 },
    ]);
    const { player, audio, activity } = setupPlayer({ parts });
    const running = player.run(new AbortController().signal);
    audio.emit('playing');
    activity.mockRejectedValueOnce(new Error('completed refused'));
    audio.setPosition(2);
    audio.setEnded(true);
    audio.emit('ended');

    const end = await running;
    await end!.settled;
    expect(end!.denied.reason.message).toBe('completed refused');
    expect(end!.completed).toBeUndefined();
    expect(audio.element.hasAttribute('src')).toBe(false);
    expect(audio.load).toHaveBeenCalledOnce();
    expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:chapter-audio');
  });

  it('keeps the player usable after autoplay unlock is refused, then resumes on a gesture', async () => {
    const { player, audio, activity, mark, state } = setupPlayer();
    audio.play
      .mockRejectedValueOnce(new DOMException('gesture required', 'NotAllowedError'))
      .mockRejectedValueOnce(new DOMException('gesture required', 'NotAllowedError'));
    let settled = false;
    const running = player.run(new AbortController().signal);
    void running.then(() => { settled = true; }, () => { settled = true; });

    await vi.waitFor(() => expect(state).toHaveBeenCalledWith(false));
    expect(settled).toBe(false);
    expect(mark).not.toHaveBeenCalled();
    expect(activity).not.toHaveBeenCalled();
    expect(player.info().position).toBe(0);

    expect(await player.resume()).toBe(false);
    expect(audio.play).toHaveBeenCalledTimes(2);
    expect(state).toHaveBeenLastCalledWith(false);
    expect(activity).not.toHaveBeenCalled();
    expect(player.info().position).toBe(0);

    expect(await player.resume()).toBe(true);
    expect(audio.play).toHaveBeenCalledTimes(3);
    audio.emit('playing');
    expect(state).toHaveBeenLastCalledWith(true);
    expect(activity).toHaveBeenLastCalledWith('playing', 0, 0, [], 1, 'sid-1');

    audio.setPosition(2);
    audio.setEnded(true);
    audio.emit('ended');
    expect((await running)?.existingOnly).toBe(true);
  });

  it.each([true, false])('releases media before the server decides coverage (%s)', async completed => {
    const { player, audio, activity } = setupPlayer();
    const pending = Promise.withResolvers<{ ok: true; completed: boolean }>();
    const running = player.run(new AbortController().signal);
    audio.emit('playing');
    activity.mockReturnValueOnce(pending.promise);
    audio.setPosition(4);
    audio.setEnded(true);
    audio.emit('ended');
    audio.emit('ended');
    const end = (await running)!;
    expect(audio.load).toHaveBeenCalledOnce();
    expect(activity.mock.calls.map(([state]) => state)).toEqual(['playing', 'completed']);
    expect(end.existingOnly).toBe(true);
    expect(end.completed).toBeUndefined();
    pending.resolve({ ok: true, completed });
    await end.settled;
    expect(end.completed).toBe(completed);
    expect(end.existingOnly).toBe(false);
  });

  it('stops even buffered media at the last acknowledged expiry without another playback event', async () => {
    vi.useFakeTimers();
    try {
      const { player, audio, media } = setupPlayer();
      const expires = Date.now() + 500;
      media.expiresAt = () => expires;
      const running = player.run(new AbortController().signal);
      audio.emit('playing');
      const expired = expect(running).rejects.toMatchObject({ code: 'session_expired' });
      await vi.advanceTimersByTimeAsync(500);
      await expired;
      expect(audio.pause).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it('rejects run on a non-autoplay play error and releases the resource', async () => {
    const { player, audio } = setupPlayer();
    audio.play.mockRejectedValueOnce(new DOMException('invalid audio format', 'NotSupportedError'));
    await expect(player.run(new AbortController().signal)).rejects.toThrow('invalid audio format');
    expect(audio.load).toHaveBeenCalledOnce();
    expect(audio.element.hasAttribute('src')).toBe(false);
    expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:chapter-audio');
  });
});

function makeChapter(title: string, text: string): Chapter {
  return { id: 'c1', ordinal: 1, title, text, word_count: text.length };
}

function html(body: string): Document {
  return new DOMParser().parseFromString(`<!doctype html><html><body>${body}</body></html>`, 'text/html');
}

describe('createMediaRanges', () => {
  it('maps repeated dialogue to distinct DOM ranges and ignores reader decorations', () => {
    const document = html('<div cfi-inert="">跳到位置</div><p>好。</p><p>好。</p><p>第二句。</p>');
    const source = '  好。\n\n好。\n第二句。';
    const locate = createMediaRanges(document, makeChapter('标题', source));
    const paragraphs = Array.from(document.querySelectorAll('p'));

    const first = locate({ source: 'text', start: 2, end: 4 });
    const second = locate({ source: 'text', start: 6, end: 8 });
    const third = locate({ source: 'text', start: 9, end: 13 });
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(first!.startContainer).toBe(paragraphs[0]!.firstChild);
    expect(first!.startOffset).toBe(0);
    expect(first!.endOffset).toBe(2);
    expect(first!.toString()).toBe('好。');
    expect(second!.startContainer).toBe(paragraphs[1]!.firstChild);
    expect(second!.startOffset).toBe(0);
    expect(second!.endOffset).toBe(2);
    expect(second!.toString()).toBe('好。');
    expect(first!.startContainer).not.toBe(second!.startContainer);
    expect(third!.toString()).toBe('第二句。');
  });

  it('maps a range across paragraphs and inline elements with whitespace alignment', () => {
    const document = html('<p><em>甲</em></p><p>乙<strong>丙</strong></p>');
    const source = '  甲\n\n乙\n丙  ';
    const locate = createMediaRanges(document, makeChapter('目录名', source));
    const range = locate({ source: 'text', start: 2, end: 8 });
    expect(range).not.toBeNull();
    expect(range!.startContainer).toBe(document.querySelector('em')!.firstChild);
    expect(range!.startOffset).toBe(0);
    expect(range!.endContainer).toBe(document.querySelector('strong')!.firstChild);
    expect(range!.endOffset).toBe(1);
    expect(range!.toString().replace(/\s/gu, '')).toBe('甲乙丙');
  });

  it('rejects ranges splitting a surrogate pair and maps complete astral characters', () => {
    const document = html('<p>甲 😀 乙</p>');
    const source = '甲\n😀\n乙';
    const locate = createMediaRanges(document, makeChapter('目录', source));
    const node = document.querySelector('p')!.firstChild as Text;

    const emoji = locate({ source: 'text', start: 2, end: 4 });
    expect(emoji).not.toBeNull();
    expect(emoji!.startContainer).toBe(node);
    expect(emoji!.startOffset).toBe(2);
    expect(emoji!.endOffset).toBe(4);
    expect(emoji!.toString()).toBe('😀');
    expect(locate({ source: 'text', start: 2, end: 3 })).toBeNull();
    expect(locate({ source: 'text', start: 3, end: 4 })).toBeNull();
    expect(locate({ source: 'text', start: 1, end: 3 })).toBeNull();
    expect(locate({ source: 'text', start: 0, end: 6 })?.toString()).toBe('甲 😀 乙');
  });

  it('maps generated headings, shifts body offsets, and rejects unmatched title layouts', () => {
    const document = html('<div cfi-inert="">跳到位置</div><h1>第一章 标题</h1><p>正文开始。</p>');
    const chapter = makeChapter('第一章 标题', '正文开始。');
    const locate = createMediaRanges(document, chapter);

    const heading = locate({ source: 'heading', start: 0, end: 3 });
    expect(heading).not.toBeNull();
    expect(heading!.startContainer).toBe(document.querySelector('h1')!.firstChild);
    expect(heading!.startOffset).toBe(0);
    expect(heading!.endOffset).toBe(3);
    expect(heading!.toString()).toBe('第一章');
    expect(locate({ source: 'heading', start: 0, end: 6 })?.toString()).toBe('第一章 标题');
    expect(locate({ source: 'heading', start: 3, end: 4 })).toBeNull();

    const body = locate({ source: 'text', start: 0, end: 2 });
    expect(body).not.toBeNull();
    expect(body!.startContainer).toBe(document.querySelector('p')!.firstChild);
    expect(body!.startOffset).toBe(0);
    expect(body!.endOffset).toBe(2);
    expect(body!.toString()).toBe('正文');

    const withoutHeading = html('<p>正文开始。</p>');
    const locateWithoutHeading = createMediaRanges(withoutHeading, chapter);
    expect(locateWithoutHeading({ source: 'heading', start: 0, end: 3 })).toBeNull();
    expect(locateWithoutHeading({ source: 'text', start: 0, end: 2 })?.toString()).toBe('正文');

    const wrongHeading = html('<h1>另一个标题</h1><p>正文开始。</p>');
    const locateWrong = createMediaRanges(wrongHeading, chapter);
    expect(locateWrong({ source: 'text', start: 0, end: 2 })).toBeNull();
  });
});
