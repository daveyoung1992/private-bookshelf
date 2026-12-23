import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PrivateBookshelfApi } from '@/services/privateBookshelf/api';
import { ChapterEnd } from '@/services/privateBookshelf/chapterAudioPlayer';
import {
  BOOK_CAST_VOICE, PrivateBookshelfTTSClient, type CastMark,
} from '@/services/privateBookshelf/PrivateBookshelfTTSClient';
import {
  registerPrivateBookshelfTTSClient, unregisterPrivateBookshelfTTSClient,
} from '@/services/privateBookshelf/registerTTSClient';
import { TTSController } from '@/services/tts/TTSController';
import type { TTSMessageEvent } from '@/services/tts/TTSClient';
import type { FoliateView } from '@/types/view';
import * as playbackQuality from '@/services/privateBookshelf/playbackQuality';

type ContinuousClock = NonNullable<ReturnType<TTSController['getContinuousPlaybackInfo']>>;

async function setup(mode: 'cast' | 'single', html: string, continuous = true, clock?: () => ContinuousClock | null) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const overlayer = { add: vi.fn(), remove: vi.fn() };
  const nextDoc = new DOMParser().parseFromString('<p>第二章标题。</p>', 'text/html');
  const view = {
    tts: null,
    book: { sections: [doc, nextDoc].map((chapterDoc, i) => ({
      id: `OPS/chapter-${i + 1}.xhtml`, createDocument: async () => chapterDoc,
    })) },
    language: { isCJK: true },
    renderer: { primaryIndex: 0, getContents: () => [{ index: 0, doc, overlayer }] },
    getCFI: (_index: number, range: Range) => range.toString(),
    resolveCFI: (cfi: string) => ({ anchor: () => ({ toString: () => cfi }) }),
  } as unknown as FoliateView;
  const client = new PrivateBookshelfTTSClient({} as PrivateBookshelfApi);
  Object.defineProperty(client, 'supportsContinuousMarks', { value: continuous });
  if (clock) Object.defineProperty(client, 'getContinuousPlaybackInfo', { value: clock });
  vi.spyOn(client, 'init').mockResolvedValue(true);
  vi.spyOn(client, 'getAllVoices').mockResolvedValue([
    { id: 'v1', name: 'Voice', lang: 'zh-CN' }, { id: 'v2', name: 'Alternate', lang: 'zh-CN' },
  ]);
  vi.spyOn(client, 'usesBookCast').mockReturnValue(mode === 'cast');
  vi.spyOn(client, 'usesSpeechAnchor').mockReturnValue(mode === 'single');
  vi.spyOn(client, 'stop').mockResolvedValue(undefined);
  vi.spyOn(client, 'pause').mockResolvedValue(true);
  vi.spyOn(client, 'resume').mockResolvedValue(true);
  registerPrivateBookshelfTTSClient(async () => client);
  const controller = new TTSController(null, view);
  await controller.init();
  await controller.initViewTTS();
  const positions: string[] = [];
  controller.addEventListener('tts-position', (event) => {
    positions.push((event as CustomEvent<{ cfi: string }>).detail.cfi);
  });
  const initialSSML = view.tts?.start();
  return { client, controller, view, positions, initialSSML, overlayer };
}

function captureBatches(client: PrivateBookshelfTTSClient) {
  const batches: {
    marks: CastMark[];
    signal: AbortSignal;
    onMark: (id: string) => void;
    lookahead: () => Promise<CastMark | undefined>;
    end: () => void;
  }[] = [];
  async function* speak(
    marks: CastMark[], signal: AbortSignal, onMark: (id: string) => void,
    lookahead?: CastMark | (() => Promise<CastMark | undefined>),
  ): AsyncGenerator<TTSMessageEvent> {
    const finished = Promise.withResolvers<void>();
    batches.push({ marks, signal, onMark, lookahead: async () => typeof lookahead === 'function' ? lookahead() : lookahead, end: () => finished.resolve() });
    signal.addEventListener('abort', () => finished.resolve(), { once: true });
    await finished.promise;
    if (!signal.aborted) yield { code: 'end' };
  }
  vi.spyOn(client, 'speakBookCast').mockImplementation(speak);
  vi.spyOn(client, 'speakAnchored').mockImplementation(speak);
  return batches;
}

const speakAll = (batch: ReturnType<typeof captureBatches>[number]) => {
  for (const { mark } of batch.marks) batch.onMark(mark);
  batch.end();
};

afterEach(() => unregisterPrivateBookshelfTTSClient());

describe('private controller continuous marks', () => {
  it.each(['single', 'cast'] as const)('keeps %s errors visible and respects the remaining cooldown', async (mode) => {
    const { client, controller, initialSSML } = await setup(mode, '<p>继续朗读。</p>');
    const retryAt = Date.now() + 15000;
    const run = vi.spyOn(client, mode === 'cast' ? 'speakBookCast' : 'speakAnchored');
    run.mockImplementation(async function* (marks: CastMark[]): AsyncGenerator<TTSMessageEvent> {
      client.playbackRetryAt = retryAt;
      yield { code: 'error', message: '服务正忙', mark: marks[0]?.mark };
    });
    try {
      await controller.speak(initialSSML!);
      await vi.waitFor(() => expect(controller.state).toBe('stop-paused'));
      expect(controller.playbackFailure).toEqual({ message: '服务正忙', retryAt });
      controller.refreshAfterForeground();
      await controller.start();
      expect(run).toHaveBeenCalledOnce();
      const now = vi.spyOn(Date, 'now').mockReturnValue(retryAt + 1);
      try {
        expect(run).toHaveBeenCalledOnce();
        await controller.start();
        await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
      } finally {
        now.mockRestore();
      }
      await controller.stop();
      expect(controller.playbackFailure).toBeUndefined();
    } finally {
      await controller.shutdown();
    }
  });

  it('preserves the failed sentence when changing voice without replaying the earlier batch', async () => {
    const { client, controller, initialSSML } = await setup('cast', '<p>已经听过。</p><p>从这里恢复。</p><p>下一句。</p>');
    let voice = BOOK_CAST_VOICE;
    vi.spyOn(client, 'getVoiceId').mockImplementation(() => voice);
    vi.mocked(client.usesBookCast).mockImplementation(() => voice === BOOK_CAST_VOICE);
    vi.mocked(client.usesSpeechAnchor).mockReturnValue(true);
    vi.spyOn(client, 'setVoice').mockImplementation(async id => { voice = id; });
    const batches = captureBatches(client);
    vi.mocked(client.speakBookCast).mockImplementationOnce(async function* (marks, _signal, onMark) {
      onMark(marks[0]!.mark);
      client.playbackRetryAt = Date.now() + 15000;
      yield { code: 'error', message: '无有效音频', mark: marks[1]!.mark };
    });
    try {
      await controller.speak(initialSSML!);
      await vi.waitFor(() => expect(controller.state).toBe('stop-paused'));
      await controller.setVoice('v1', 'zh-CN');
      await controller.setVoice('v2', 'zh-CN');
      expect(voice).toBe('v2');
      expect(batches).toHaveLength(0);
      await controller.start();
      await vi.waitFor(() => expect(batches).toHaveLength(1));
      expect(batches[0]!.marks[0]!.range?.toString()).toBe('从这里恢复。');
      expect(client.speakBookCast).toHaveBeenCalledOnce();
    } finally {
      await controller.shutdown();
    }
  });

  it('binds a pending end to just the next chapter, defers navigation, and requires Play after a miss', async () => {
    const { client, controller, initialSSML, positions } = await setup('cast', '<p>本章。</p>');
    const receipt = Promise.withResolvers<{ ok: true; completed: boolean }>();
    const end = new ChapterEnd(receipt.promise);
    const follow = vi.fn(async () => {});
    controller.onSectionChange = follow;
    const speak = vi.spyOn(client, 'speakBookCast').mockImplementationOnce(async function* (
      _marks, _signal, _mark, _lookahead, _virtualMark, finish,
    ) {
      finish!(end);
      finish!(end);
      yield { code: 'end' };
    }).mockImplementationOnce(async function* (marks) {
      yield { code: 'error', message: '请点播放继续。', mark: marks[0]!.mark };
    }).mockImplementation(async function* (_marks, signal) {
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
      yield { code: 'end' };
    });
    try {
      await controller.speak(initialSSML!);
      await vi.waitFor(() => expect(controller.state).toBe('stop-paused'));
      expect(speak).toHaveBeenCalledTimes(2);
      const second = speak.mock.calls[1]!;
      expect(second[3]).toBeUndefined();
      expect(second[7]?.chapter).toBe(2);
      expect(second[7]?.end).toBe(end);
      expect(second[7]?.current()).toBe(false);
      expect(follow).not.toHaveBeenCalled();
      expect(positions).toEqual([]);
      receipt.resolve({ ok: true, completed: true });
      await end.settled;
      expect(speak).toHaveBeenCalledTimes(2);
      expect(controller.playbackFailure?.message).toContain('点播放');
      await controller.start();
      await vi.waitFor(() => expect(speak).toHaveBeenCalledTimes(3));
      expect(speak.mock.calls[2]?.[7]).toBeUndefined();
      expect(speak.mock.calls[2]?.[0][0]?.chapter).toBe(2);
    } finally { await controller.shutdown(); }
  });

  it.each(['timer', 'manual', 'stop'] as const)('cancels automatic chapter handoff on %s even with a late receipt', async action => {
    const { client, controller, initialSSML, view } = await setup('cast', '<p>第一段。</p><p>第二段。</p>');
    const receipt = Promise.withResolvers<{ ok: true; completed: boolean }>();
    const end = new ChapterEnd(receipt.promise);
    const next = view.book.sections[1]!;
    const gate = Promise.withResolvers<void>();
    const create = next.createDocument.bind(next);
    const prepare = vi.spyOn(next, 'createDocument').mockImplementation(async () => { await gate.promise; return create(); });
    const speak = vi.spyOn(client, 'speakBookCast').mockImplementationOnce(async function* (
      _marks, _signal, _mark, _lookahead, _virtualMark, finish,
    ) {
      finish!(end);
      yield { code: 'end' };
    }).mockImplementation(async function* (_marks, signal) {
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
      yield { code: 'end' };
    });
    try {
      controller.stopAtChapterEnd = action === 'timer';
      await controller.speak(initialSSML!);
      if (action === 'timer') {
        await vi.waitFor(() => expect(controller.state).toBe('forward-paused'));
        expect(prepare).not.toHaveBeenCalled();
      } else {
        await vi.waitFor(() => expect(prepare).toHaveBeenCalledOnce());
        if (action === 'manual') await controller.forward(true);
        else await controller.stop();
      }
      receipt.resolve({ ok: true, completed: true });
      gate.resolve();
      await end.settled;
      if (action === 'manual') await vi.waitFor(() => expect(speak).toHaveBeenCalledTimes(2));
      expect(speak.mock.calls.map(([marks]) => marks[0]?.chapter)).toEqual(action === 'manual' ? [1, 1] : [1]);
    } finally { gate.resolve(); await controller.shutdown(); }
  });

  it('distinguishes an unsuccessful resume from a manual pause', async () => {
    const { client, controller } = await setup('single', '<p>继续朗读。</p>');
    try {
      controller.state = 'playing';
      await controller.pause();
      expect(controller.playbackFailure).toBeUndefined();
      vi.mocked(client.resume).mockResolvedValueOnce(false);
      await controller.start();
      expect(controller.playbackFailure?.message).toContain('未能恢复');
      await controller.start();
      expect(controller.playbackFailure).toBeUndefined();
    } finally {
      await controller.shutdown();
    }
  });

  it('uses engine state, preserves pause on foreground and resumes the same batch', async () => {
    const clock = { position: 4.25, duration: 8.5, playbackRate: 1.25, measuredFraction: 1 };
    const { client, controller, initialSSML, positions } = await setup(
      'single', '<p>第一句。</p><p>第二句。</p>', true, () => clock,
    );
    const engine = client as typeof client & { onContinuousState?: (state: 'playing' | 'waiting' | 'paused') => void };
    const diagnostic = vi.spyOn(playbackQuality, 'emitPlaybackDiagnostic');
    const batches = captureBatches(client);
    try {
      await controller.speak(initialSSML!);
      await vi.waitFor(() => expect(batches).toHaveLength(1));
      expect(controller.state).toBe('waiting');
      expect(positions).toEqual([]);
      expect(controller.getContinuousPlaybackInfo()).toEqual(clock);
      expect(controller.getPlaybackInfo()).toBeNull();
      expect(controller.supportsPlaybackInfo()).toBe(false);
      engine.onContinuousState?.('playing');
      batches[0]!.onMark(batches[0]!.marks[0]!.mark);
      engine.onContinuousState?.('waiting');
      await controller.pause();
      engine.onContinuousState?.('playing');
      controller.refreshAfterForeground();
      expect(controller.state).toBe('paused');
      expect(positions.at(-1)).toBe('第一句。');
      expect(client.resume).not.toHaveBeenCalled();
      expect(diagnostic).not.toHaveBeenCalled();
      await controller.start();
      expect(client.resume).toHaveBeenCalledOnce();
      expect(controller.state).toBe('paused');
      engine.onContinuousState?.('playing');
      expect(controller.state).toBe('playing');
      engine.onContinuousState?.('paused');
      expect(controller.state).toBe('paused');
      expect(diagnostic).toHaveBeenCalledExactlyOnceWith('media_state_desync');
      expect(batches).toHaveLength(1);
      expect(batches[0]!.signal.aborted).toBe(false);
    } finally {
      diagnostic.mockRestore();
      await controller.shutdown();
    }
  });

  it.each(['cast', 'single'] as const)('advances %s only on audio marks and respects rewritten blocks', async (mode) => {
    const { client, controller, view, positions, initialSSML, overlayer } = await setup(mode,
      '<title>本章</title><p>雨夜……</p><p>第二句。第三句。</p><p>第四句。</p><p>待纠音的句子。</p>');
    controller.preprocessCallback = async (ssml) => ssml.replace('待纠音', '改写');
    const batches = captureBatches(client);
    try {
      await controller.speak(initialSSML!);
      await vi.waitFor(() => expect(batches).toHaveLength(1));
      const batch = batches[0]!;
      expect(batch.marks.map(({ range, gapBeforeSec }) => [range?.toString(), gapBeforeSec])).toEqual([
        ['雨夜……', undefined], ['第二句。', 0.3], ['第三句。', undefined], ['第四句。', 0.3],
      ]);
      expect(new Set(batch.marks.map(({ mark }) => mark)).size).toBe(4);
      expect(view.tts?.getLastRange()).toBeUndefined();
      expect(await batch.lookahead()).toBeUndefined();
      expect(positions).toEqual([]);
      expect(overlayer.add).not.toHaveBeenCalled();
      for (const [i, { mark, range }] of batch.marks.entries()) {
        batch.onMark(mark);
        batch.onMark(mark);
        expect(view.tts?.getLastRange()?.toString()).toBe(range?.toString());
        expect(overlayer.add.mock.lastCall?.[1]?.toString()).toBe(range?.toString());
        expect(positions).toHaveLength(i + 1);
      }
      batch.end();
      await vi.waitFor(() => expect(batches).toHaveLength(2));
      expect(batches[1]?.marks[0]?.range?.toString()).toBe('待纠音的句子。');
    } finally {
      await controller.shutdown();
    }
  });

  it.each(['waiting', 'paused'] as const)(
    'advances naturally when a drained 24-mark batch reports %s during handoff', async (tailState) => {
      const html = Array.from({ length: 28 }, (_, index) => `<p>第 ${index + 1} 句。</p>`).join('');
      let clock: ContinuousClock | null = { position: 0, duration: 24, playbackRate: 1, measuredFraction: 1 };
      const { client, controller, positions, initialSSML } = await setup('single', html, true, () => clock);
      const engine = client as typeof client & { onContinuousState?: (state: 'playing' | 'waiting' | 'paused') => void };
      const batches = captureBatches(client);
      try {
        await controller.speak(initialSSML!);
        await vi.waitFor(() => expect(batches).toHaveLength(1));
        const first = batches[0]!;
        expect(first.marks).toHaveLength(24);
        engine.onContinuousState?.('playing');
        for (const { mark } of first.marks) first.onMark(mark);
        clock = null;
        engine.onContinuousState?.(tailState);
        expect(controller.state).toBe('waiting');
        first.end();
        await vi.waitFor(() => expect(batches).toHaveLength(2));
        expect(positions.at(-1)).toBe('第 24 句。');
        expect(batches[1]!.marks[0]?.range?.toString()).toBe('第 25 句。');
        expect(client.resume).not.toHaveBeenCalled();
      } finally {
        await controller.shutdown();
      }
    },
  );

  it('bounds the batch and resumes after the last audible block when paused in the gap', async () => {
    const html = Array.from({ length: 28 }, (_, index) => `<p>第 ${index + 1} 句。</p>`).join('');
    const { client, controller, positions, initialSSML } = await setup('cast', html);
    const batches = captureBatches(client);
    vi.mocked(client.pause).mockResolvedValue(false);
    const gap = vi.spyOn(client, 'planQualityGap');
    try {
      await controller.speak(initialSSML!);
      await vi.waitFor(() => expect(batches).toHaveLength(1));
      const batch = batches[0]!;
      expect(batch.marks).toHaveLength(24);
      expect((await batch.lookahead())?.range?.toString()).toBe('第 25 句。');
      speakAll(batch);
      await vi.waitFor(() => expect(gap).toHaveBeenCalledWith(300));
      expect(positions.at(-1)).toBe('第 24 句。');
      await controller.pause();
      expect(controller.state).toBe('stop-paused');
      expect(batches).toHaveLength(1);
      await controller.start();
      await vi.waitFor(() => expect(batches).toHaveLength(2));
      expect(batches[1]?.marks[0]?.range?.toString()).toBe('第 25 句。');
    } finally {
      await controller.shutdown();
    }
  });

  it('keeps the current block on pause and invalidates old callbacks on a paused jump and stop', async () => {
    const { client, controller, view, positions, initialSSML } = await setup('single',
      '<p>第一句。第二句。</p><p>第三句。</p><p>第四句。</p>');
    const batches = captureBatches(client);
    try {
      await controller.speak(initialSSML!);
      await vi.waitFor(() => expect(batches).toHaveLength(1));
      const first = batches[0]!;
      first.onMark(first.marks[1]!.mark);
      await controller.pause();
      client.onVirtualState?.(true);
      expect(controller.state).toBe('paused');
      expect(view.tts?.getLastRange()?.toString()).toBe('第二句。');
      await controller.start();
      expect(client.resume).toHaveBeenCalledOnce();
      expect(batches).toHaveLength(1);
      await controller.pause();
      await controller.forward(true);
      expect(controller.state).toBe('forward-paused');
      expect(view.tts?.getLastRange()?.toString()).toBe('第三句。');
      expect(first.signal.aborted).toBe(true);
      first.onMark(first.marks.at(-1)!.mark);
      expect(positions.at(-1)).toBe('第三句。');
      await controller.start();
      await vi.waitFor(() => expect(batches).toHaveLength(2));
      const second = batches[1]!;
      await controller.stop();
      second.onMark(second.marks[0]!.mark);
      expect(second.signal.aborted).toBe(true);
      expect(positions).toEqual(['第二句。', '第三句。']);
    } finally {
      await controller.shutdown();
    }
  });

  it.each([false, true])('respeaks the last paragraph after switching a paused cast voice (old batch ended: %s)', async (ended) => {
    const { client, controller, initialSSML, positions } = await setup('cast',
      '<p>雨夜……</p><p>小秋答：请跟我来。</p>');
    const batches = captureBatches(client);
    let voice = BOOK_CAST_VOICE;
    vi.spyOn(client, 'getVoiceId').mockImplementation(() => voice);
    vi.mocked(client.usesBookCast).mockImplementation(() => voice === BOOK_CAST_VOICE);
    vi.mocked(client.usesSpeechAnchor).mockReturnValue(true);
    const gap = vi.spyOn(client, 'planQualityGap');
    const changeVoice = vi.spyOn(client, 'setVoice').mockImplementation(async (nextVoice) => {
      expect(batches[0]?.signal.aborted).toBe(true);
      batches[0]?.end();
      voice = nextVoice;
    });
    try {
      await controller.speak(initialSSML!);
      await vi.waitFor(() => expect(batches).toHaveLength(1));
      const first = batches[0]!;
      for (const { mark } of first.marks) first.onMark(mark);
      expect(positions.at(-1)).toBe('小秋答：请跟我来。');
      if (ended) {
        first.end();
        await vi.waitFor(() => expect(gap).toHaveBeenCalled());
      }
      await controller.pause();
      await controller.setVoice('v1', 'zh-CN');
      expect(changeVoice).toHaveBeenCalledWith('v1');
      expect(controller.state).toBe('setvoice-paused');
      expect(batches).toHaveLength(1);
      await controller.start();
      await vi.waitFor(() => expect(batches).toHaveLength(2));
      expect(client.speakAnchored).toHaveBeenCalledOnce();
      expect(batches[1]?.marks.map(({ chapter, range }) => [chapter, range?.toString()])).toEqual([
        [1, '小秋答：请跟我来。'],
      ]);
    } finally {
      await controller.shutdown();
    }
  });

  it('leaves non-opting-in clients with one block and the original mark IDs', async () => {
    const { client, controller, initialSSML } = await setup('cast', '<p>第一句。</p><p>第二句。</p>', false);
    const batches = captureBatches(client);
    try {
      await controller.speak(initialSSML!);
      await vi.waitFor(() => expect(batches).toHaveLength(1));
      expect(batches[0]?.marks.map(({ mark }) => mark)).toEqual(['0']);
      expect((await batches[0]?.lookahead())?.range?.toString()).toBe('第二句。');
    } finally {
      await controller.shutdown();
    }
  });
});
