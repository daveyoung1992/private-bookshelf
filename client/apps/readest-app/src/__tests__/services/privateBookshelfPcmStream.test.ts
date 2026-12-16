import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PrivateBookshelfApi } from '@/services/privateBookshelf/api';
import { PrivateBookshelfTTSClient } from '@/services/privateBookshelf/PrivateBookshelfTTSClient';
import { registerPrivateBookshelfTTSClient, unregisterPrivateBookshelfTTSClient } from '@/services/privateBookshelf/registerTTSClient';
import { TTSController } from '@/services/tts/TTSController';
import { getRunningPcmContext } from '@/services/privateBookshelf/pcmStream';
import type { QualityBatch } from '@/services/privateBookshelf/qualityTypes';
import { PCM_STREAM_FORMAT, type Voice } from '@/services/privateBookshelf/types';
import { ensureSharedAudioContext } from '@/services/tts/WebAudioPlayer';

vi.mock('@/services/privateBookshelf/pcmStream', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/services/privateBookshelf/pcmStream')>(),
  getRunningPcmContext: vi.fn(),
}));

const voice: Voice = {
  id: 'test-voice', provider: 'azure', kind: 'voice', enabled: true, formats: ['audio/wav'],
  label: '测试音色', language: 'zh-CN', gender: 'unknown', stream_format: PCM_STREAM_FORMAT,
};
const headers = { 'content-type': 'application/octet-stream', 'x-pbs-audio-format': PCM_STREAM_FORMAT };
const waitFor = (assertion: () => void) => vi.waitFor(assertion, { interval: 5 });

class FakeSource {
  playbackRate = { value: 1 };
  onended: (() => void) | null = null;
  connect = vi.fn();
  disconnect = vi.fn();
  start = vi.fn<(when: number, offset: number) => void>();
  stop = vi.fn();
}

class FakeContext extends EventTarget {
  state = 'running';
  currentTime = 0;
  destination = {};
  sources: FakeSource[] = [];
  buffers: Float32Array[] = [];

  createBufferSource() {
    const source = new FakeSource();
    this.sources.push(source);
    return source;
  }

  createBuffer(channels: number, length: number, sampleRate: number) {
    expect([channels, sampleRate]).toEqual([1, 24000]);
    return { length, duration: length / sampleRate, copyToChannel: (samples: Float32Array) => this.buffers.push(samples) };
  }
}

function feed() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({
    start: (value) => { controller = value; },
    cancel,
  });
  return { body, controller, cancel };
}

async function setup(
  respond: (url: URL) => Response,
  options: { catalog?: Voice[]; contentVersion?: string; chapterText?: string; readingPlan?: boolean; quality?: boolean } = {},
) {
  const context = new FakeContext();
  vi.mocked(getRunningPcmContext).mockResolvedValue(context as unknown as AudioContext);
  const requests = vi.fn((url: URL, _init: RequestInit | undefined) => respond(url));
  const plans = vi.fn<(input: Record<string, unknown>) => void>();
  const api = new PrivateBookshelfApi({
    host: { baseUrl: 'https://books.example.org' },
    session: () => ({ accessToken: 'test-token', refreshToken: 'test-refresh' }),
    fetchImpl: async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/voices') return Response.json({ voices: options.catalog ?? [voice] });
      if (url.pathname === '/api/capabilities') {
        return Response.json({ capabilities: {
          anchor_speech: options.chapterText !== undefined, reading_plan_v1: options.readingPlan,
          playback_quality_v1: options.quality,
        } });
      }
      if (url.pathname === '/api/books/test-book/chapters/7') {
        expect(url.searchParams.get('content_version')).toBe('v1:test');
        return Response.json({ chapter: { ordinal: 7, title: '测试', text: options.chapterText, content_version: 'v1:test' } });
      }
      if (options.readingPlan && url.pathname === '/api/books/test-book/speech-plan') {
        const input = JSON.parse(String(init?.body));
        plans(input);
        return Response.json({
          content_version: input.content_version, chapter_ordinal: 7, source: 'text',
          plan_revision_id: 'plan-7', parts: [{ start: input.start, end: input.end }], next_offset: null,
        });
      }
      return requests(url, init);
    },
  });
  const onAudioStarted = vi.fn();
  const buffered = {
    currentTime: 0, playbackRate: 1, src: '', paused: false,
    onplaying: null as (() => void) | null,
    onended: null as (() => void) | null,
    play: vi.fn(async () => { buffered.onplaying?.(); }),
    pause: vi.fn(),
  };
  const client = new PrivateBookshelfTTSClient(api, {
    bookId: 'test-book', contentVersion: options.contentVersion ?? 'v1:test', onAudioStarted,
    createAudio: () => buffered as unknown as HTMLAudioElement,
  });
  expect(await client.init()).toBe(true);
  return { client, context, onAudioStarted, requests, plans, buffered };
}

describe('PrivateBookshelf native PCM', () => {
  beforeEach(() => vi.resetAllMocks());

  it('probes the shared context already unlocked by the Reader gesture', async () => {
    const pcm = await vi.importActual<typeof import('@/services/privateBookshelf/pcmStream')>(
      '@/services/privateBookshelf/pcmStream',
    );
    const context = {
      state: 'suspended',
      resume: vi.fn(async () => { context.state = 'running'; }),
    };
    const AudioContext = vi.fn(function () { return context; });
    const userActivation = { hasBeenActive: false };
    vi.stubGlobal('navigator', { userActivation });
    vi.stubGlobal('AudioContext', AudioContext);
    try {
      expect(await pcm.getRunningPcmContext()).toBeUndefined();
      expect(AudioContext).not.toHaveBeenCalled();
      userActivation.hasBeenActive = true;
      await ensureSharedAudioContext();
      expect(await pcm.getRunningPcmContext()).toBe(context);
      expect(AudioContext).toHaveBeenCalledOnce();
      expect(context.resume).toHaveBeenCalledOnce();

      context.state = 'suspended';
      const unlocked = Promise.withResolvers<void>();
      context.resume.mockImplementationOnce(async () => {
        await unlocked.promise;
        context.state = 'running';
      });
      const ready = pcm.getRunningPcmContext(1200);
      await new Promise(resolve => setTimeout(resolve, 200));
      expect(pcm.getAlreadyRunningPcmContext()).toBeUndefined();
      unlocked.resolve();
      expect(await ready).toBe(context);

      context.state = 'suspended';
      const lateUnlock = Promise.withResolvers<void>();
      context.resume.mockImplementationOnce(async () => {
        await lateUnlock.promise;
        context.state = 'running';
      });
      expect(await pcm.getRunningPcmContext(10)).toBeUndefined();
      lateUnlock.resolve();
      await waitFor(() => expect(pcm.getAlreadyRunningPcmContext()).toBe(context));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('measures scheduled PCM output once and excludes underflow from played time', async () => {
    const { body, controller } = feed();
    const deliveryId = crypto.randomUUID();
    const { client, context, requests } = await setup((url) => url.pathname.endsWith('/stream')
      ? new Response(body, { headers: { ...headers, 'x-pbs-delivery-id': deliveryId } })
      : new Response(null, { status: 202 }), { quality: true });
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    try {
      client.beginQuality(1);
      const result = client.speak('甲', new AbortController().signal).next();
      controller.enqueue(new Uint8Array(4800));
      await waitFor(() => expect(context.sources).toHaveLength(1));
      expect(requests).toHaveBeenCalledTimes(1);
      context.currentTime = 0.14;
      clock.mockReturnValue(140);
      context.sources[0]!.onended?.();
      clock.mockReturnValue(940);
      context.currentTime = 0.94;
      controller.enqueue(new Uint8Array(4800));
      controller.close();
      await waitFor(() => expect(context.sources).toHaveLength(2));
      context.currentTime = 1.08;
      clock.mockReturnValue(1080);
      context.sources[1]!.onended?.();
      await expect(result).resolves.toMatchObject({ value: { code: 'end' } });
      client.finishQuality('completed');
      await waitFor(() => expect(requests).toHaveBeenCalledTimes(2));
      const batch = JSON.parse(String(requests.mock.calls[1]?.[1]?.body)) as QualityBatch;
      expect(batch).toMatchObject({ mode: 'pcm', played_ms: 200, observed_ms: 200, hits: 0, misses: 0 });
      expect(batch.events).toContainEqual(expect.objectContaining({ kind: 'first_audio', duration_ms: 40, delivery_id: deliveryId }));
      expect(batch.events).toContainEqual(expect.objectContaining({ kind: 'stall', duration_ms: 840, recovered: true }));
    } finally {
      await client.shutdown();
      clock.mockRestore();
    }
  });

  it('decodes a sample split across reads and starts before upstream EOF', async () => {
    const { body, controller } = feed();
    const { client, context, onAudioStarted, requests, buffered } = await setup((url) =>
      url.pathname.endsWith('/stream') ? new Response(body, { headers }) : new Response(Uint8Array.of(1)));
    await client.setRate(1.25);
    const settled = vi.fn();
    const result = client.speakWithLookahead('<speak>甲</speak>', new AbortController().signal, '<speak>乙</speak>')
      .next().then(settled);
    controller.enqueue(Uint8Array.of(0x00));
    await waitFor(() => expect(body.locked).toBe(true));
    expect(context.sources).toHaveLength(0);
    controller.enqueue(Uint8Array.of(0x80, 0x00, 0x40, 0xff));
    await waitFor(() => expect(context.sources[0]?.start).toHaveBeenCalled());
    expect(Array.from(context.buffers[0]!)).toEqual([-1, 0.5]);
    expect(onAudioStarted).not.toHaveBeenCalled();
    context.currentTime = 0.05;
    await waitFor(() => expect(onAudioStarted).toHaveBeenCalledOnce());
    expect(settled).not.toHaveBeenCalled();
    expect(buffered.play).not.toHaveBeenCalled();
    expect(requests).toHaveBeenCalledTimes(2);
    controller.enqueue(Uint8Array.of(0x7f));
    controller.close();
    await waitFor(() => expect(context.sources).toHaveLength(2));
    expect(Array.from(context.buffers[1]!)).toEqual([32767 / 32768]);
    expect(settled).not.toHaveBeenCalled();
    for (const source of context.sources) source.onended?.();
    await result;
    expect(settled).toHaveBeenCalledWith({ done: false, value: { code: 'end' } });
    expect(body.locked).toBe(false);
    expect(requests.mock.calls[1]?.[0].pathname).toBe('/api/tts/speak');
    const next = client.speak('乙', new AbortController().signal).next();
    await waitFor(() => expect(buffered.play).toHaveBeenCalledOnce());
    expect(requests).toHaveBeenCalledTimes(2);
    buffered.onended?.();
    expect((await next).value).toEqual({ code: 'end' });
    const [url, request] = requests.mock.calls[0]!;
    expect(url.pathname).toBe('/api/tts/stream');
    expect(request?.method).toBe('POST');
    expect(new Headers(request?.headers).get('authorization')).toBe('Bearer test-token');
    expect(JSON.parse(String(request?.body))).toEqual({
      text: '甲', rate: 1.25, voice_id: voice.id, book_id: 'test-book', content_version: 'v1:test',
    });
  });

  it('uses the negotiated PCM plan and submits its anchored clip once', async () => {
    const { body, controller } = feed();
    const chapterText = '𠀀'.repeat(121) + '。';
    const { client, context, onAudioStarted, requests, plans } = await setup(() => new Response(body, { headers }), {
      chapterText, readingPlan: true,
    });
    const document = new DOMParser().parseFromString(`<p>${chapterText}</p>`, 'text/html');
    const range = document.createRange();
    range.selectNodeContents(document.querySelector('p')!);
    const onMark = vi.fn();
    const pending = client.speakAnchored([{ chapter: 7, mark: 'pcm', range }], new AbortController().signal, onMark).next();
    controller.enqueue(Uint8Array.of(0, 1));
    controller.close();
    await waitFor(() => expect(context.sources[0]?.start).toHaveBeenCalledOnce());
    expect(onMark).not.toHaveBeenCalled();
    const playbackId = plans.mock.lastCall?.[0]['playback_id'];
    expect(playbackId).toMatch(/^[0-9a-f-]{36}$/i);
    const bounds = { content_version: 'v1:test', chapter_ordinal: 7, source: 'text', start: 0, end: chapterText.length,
      playback_id: playbackId, voice_id: voice.id };
    expect(plans.mock.calls).toEqual([[{ ...bounds, mode: 'pcm' }]]);
    expect(requests.mock.calls.map(([url, init]) => [url.pathname, JSON.parse(String(init?.body))])).toEqual([
      ['/api/tts/stream', { ...bounds, book_id: 'test-book', plan_revision_id: 'plan-7', rate: 1 }],
    ]);
    context.currentTime = 0.05;
    await waitFor(() => expect(onMark).toHaveBeenCalledWith('pcm'));
    expect(onMark.mock.invocationCallOrder[0]).toBeLessThan(onAudioStarted.mock.invocationCallOrder[0]!);
    expect((await pending).value?.code).toBe('end');
    await client.shutdown();
  });

  it('starts planned PCM before EOF and joins the prefetched next mark on the same clock', async () => {
    const { body, controller } = feed();
    const { client, context, requests, buffered } = await setup(url => url.pathname.endsWith('/stream')
      ? new Response(body, { headers }) : new Response(Uint8Array.of(1)), { chapterText: '甲。乙。', readingPlan: true });
    Object.assign(context, { decodeAudioData: async () => ({ duration: 1 }) });
    const doc = new DOMParser().parseFromString('<p>甲。乙。</p>', 'text/html');
    const text = doc.querySelector('p')!.firstChild!;
    const marks = [0, 2].map(start => {
      const range = doc.createRange();
      range.setStart(text, start);
      range.setEnd(text, start + 2);
      return { chapter: 7, range, mark: `s${start}` };
    });
    const onMark = vi.fn();
    const result = client.speakAnchored(marks, new AbortController().signal, onMark).next();
    controller.enqueue(new Uint8Array(4800));
    await waitFor(() => expect(context.sources[0]?.start).toHaveBeenCalledWith(0.04, 0));
    await waitFor(() => expect(requests).toHaveBeenCalledTimes(2));
    expect(body.locked).toBe(true);
    expect(onMark).not.toHaveBeenCalled();
    context.currentTime = 0.05;
    await waitFor(() => expect(onMark).toHaveBeenCalledExactlyOnceWith('s0'));
    controller.close();
    await waitFor(() => expect(context.sources[1]?.start).toHaveBeenCalledWith(0.14, 0));
    expect(requests.mock.calls.map(([url]) => url.pathname)).toEqual(['/api/tts/stream', '/api/tts/speak']);
    expect(buffered.play).not.toHaveBeenCalled();
    expect(onMark).toHaveBeenCalledOnce();
    context.currentTime = 0.14;
    context.sources[0]!.onended?.();
    expect(onMark.mock.calls).toEqual([['s0'], ['s2']]);
    context.currentTime = 1.141;
    context.sources[1]!.onended?.();
    expect((await result).value?.code).toBe('end');
    await client.shutdown();
  });

  it('cancels a planned PCM reader and all queued sources when playback stops', async () => {
    const { body, controller, cancel } = feed();
    const { client, context, requests } = await setup(() => new Response(body, { headers }), {
      chapterText: '甲。', readingPlan: true,
    });
    const doc = new DOMParser().parseFromString('<p>甲。</p>', 'text/html');
    const range = doc.createRange();
    range.selectNodeContents(doc.querySelector('p')!);
    const onMark = vi.fn();
    const result = client.speakAnchored([{ chapter: 7, range, mark: 's0' }], new AbortController().signal, onMark).next();
    controller.enqueue(new Uint8Array(9600));
    await waitFor(() => expect(context.sources).toHaveLength(2));
    await client.stop();
    expect(await result).toEqual({ done: true, value: undefined });
    expect(cancel).toHaveBeenCalledOnce();
    expect(body.locked).toBe(false);
    expect(requests).toHaveBeenCalledOnce();
    expect(requests.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(context.sources.every(source => source.stop.mock.calls.length === 1)).toBe(true);
    expect(onMark).not.toHaveBeenCalled();
  });

  it.each(['stop', 'voice', 'chapter'] as const)('cancels an open reader and scheduled sources on %s', async (action) => {
    const { body, controller, cancel } = feed();
    const otherVoice = { ...voice, id: 'second-voice' };
    const options = { catalog: [voice, otherVoice] };
    const { client, context, requests } = await setup(() => new Response(body, { headers }), options);
    const chapter = new AbortController();
    const result = client.speak('<speak>正在播</speak>', chapter.signal).next();
    controller.enqueue(new Uint8Array(9600));
    await waitFor(() => expect(context.sources).toHaveLength(2));
    if (action === 'stop') await client.stop();
    else if (action === 'voice') await client.setVoice(otherVoice.id);
    else chapter.abort();
    expect(await result).toEqual({ done: true, value: undefined });
    expect(cancel).toHaveBeenCalledOnce();
    expect(body.locked).toBe(false);
    for (const source of context.sources) {
      expect(source.stop).toHaveBeenCalledOnce();
      expect(source.disconnect).toHaveBeenCalledOnce();
    }
    expect(requests).toHaveBeenCalledOnce();
    expect(requests.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  });

  it('restarts the failed Foliate sentence at its first anchor only when Play is pressed', async () => {
    const previous = '上一句。';
    const sentence = `${'𠀀'.repeat(121)}。`;
    const text = previous + sentence;
    const doc = new DOMParser().parseFromString(`<p>${text}</p><p>下一段。</p>`, 'text/html');
    const retry = feed();
    const responses = [
      new Response(Uint8Array.of(0, 0), { headers }),
      new Response(Uint8Array.of(1)),
      new Response(null, { status: 503 }),
      new Response(retry.body, { headers }),
    ];
    const { client, context, requests, buffered } = await setup(() => responses.shift()!, { chapterText: `${text}\n下一段。` });
    const view = {
      tts: null,
      book: { sections: [{ id: 'OPS/chapter-7.xhtml', createDocument: async () => doc }] },
      language: { isCJK: true },
      renderer: { primaryIndex: 0, getContents: () => [{ index: 0, doc }] },
      getCFI: (_index: number, range: Range) => range.toString(),
    };
    const tts = new TTSController(null, view as never);
    registerPrivateBookshelfTTSClient(async () => client);
    try {
      await tts.init();
      await tts.start();
      await waitFor(() => expect(context.sources).toHaveLength(1));
      context.sources[0]!.onended?.();
      await waitFor(() => expect(buffered.play).toHaveBeenCalledOnce());
      buffered.onended?.();
      await waitFor(() => expect(tts.state).toBe('stop-paused'));
      expect(tts.getSpokenSentence()?.text).toBe(sentence);
      expect(tts.terminated).toBe(false);
      expect(requests).toHaveBeenCalledTimes(3);

      await tts.start();
      await waitFor(() => expect(retry.body.locked).toBe(true));
      const expected = { book_id: 'test-book', content_version: 'v1:test', voice_id: voice.id, rate: 1, chapter_ordinal: 7, source: 'text' };
      expect(requests.mock.calls.map(([url, init]) => [url.pathname, JSON.parse(String(init?.body))])).toEqual([
        ['/api/tts/stream', { ...expected, start: 0, end: previous.length }],
        ['/api/tts/speak', { ...expected, start: previous.length, end: previous.length + 240 }],
        ['/api/tts/speak', { ...expected, start: previous.length + 240, end: text.length }],
        ['/api/tts/stream', { ...expected, start: previous.length, end: previous.length + 240 }],
      ]);
    } finally {
      await tts.shutdown();
      unregisterPrivateBookshelfTTSClient();
    }
  });

  it('holds backpressure and resumes at the offset of the paused slice', async () => {
    const { body, controller } = feed();
    const { client, context } = await setup(() => new Response(body, { headers }));
    const result = client.speak('<speak>正在播</speak>', new AbortController().signal).next();
    controller.enqueue(new Uint8Array(4800 * 12));
    await waitFor(() => expect(context.sources).toHaveLength(8));
    context.currentTime = 0.06;
    expect(await client.pause()).toBe(true);
    const pausedSources = context.sources.slice();
    for (const source of pausedSources) expect(source.stop).toHaveBeenCalledOnce();
    context.currentTime = 2;
    expect(await client.resume()).toBe(true);
    expect(context.sources).toHaveLength(16);
    const [when, offset] = context.sources[8]!.start.mock.calls[0]!;
    expect(when).toBeGreaterThan(2);
    expect(offset).toBeCloseTo(0.02, 3);
    context.currentTime = 2.15;
    context.sources[8]!.onended?.();
    await waitFor(() => expect(context.sources).toHaveLength(17));
    await client.stop();
    await result;
  });

  it('prefetches one buffered chunk while the first 240 code points stream', async () => {
    const { client, context, requests, buffered } = await setup((url) => url.pathname.endsWith('/stream')
      ? new Response(Uint8Array.of(0, 0), { headers }) : new Response(Uint8Array.of(1)));
    const result = client.speak('𠀀'.repeat(241), new AbortController().signal).next();
    await waitFor(() => expect(context.sources).toHaveLength(1));
    expect(requests).toHaveBeenCalledOnce();
    context.currentTime = 0.05;
    await waitFor(() => expect(requests).toHaveBeenCalledTimes(2));
    expect(buffered.play).not.toHaveBeenCalled();
    context.sources[0]!.onended?.();
    await waitFor(() => expect(buffered.play).toHaveBeenCalledOnce());
    buffered.onended?.();
    expect((await result).value).toEqual({ code: 'end' });
    expect(requests.mock.calls.map(([url, init]) => [url.pathname, Array.from(JSON.parse(String(init?.body)).text).length]))
      .toEqual([['/api/tts/stream', 240], ['/api/tts/speak', 1]]);
  });

  it.each(['missing-context', 'missing-version', 'qwen', 'group', 'no-advertisement'] as const)(
    'selects WAV before posting with %s', async (condition) => {
      const catalogVoice = { ...voice };
      if (condition === 'qwen') catalogVoice.provider = 'qwen';
      if (condition === 'group') catalogVoice.kind = 'group';
      if (condition === 'no-advertisement') delete catalogVoice.stream_format;
      const options = { catalog: [catalogVoice], contentVersion: condition === 'missing-version' ? '' : undefined };
      const { client, requests } = await setup(() => new Response(null, { status: 503 }), options);
      if (condition === 'missing-context') vi.mocked(getRunningPcmContext).mockResolvedValue(undefined);
      expect((await client.speak('甲', new AbortController().signal).next()).value).toMatchObject({ code: 'error' });
      expect(requests.mock.calls.map(([url]) => url.pathname)).toEqual(['/api/tts/speak']);
    },
  );

  it.each([401, 503, 200])('does not submit twice after a bad stream response (%s)', async (status) => {
    const { body, cancel } = feed();
    const { client, requests } = await setup(() => new Response(status === 200 ? body : null, { status }));
    expect((await client.speak('甲', new AbortController().signal).next()).value).toMatchObject({ code: 'error' });
    expect(requests.mock.calls.map(([url]) => url.pathname)).toEqual(['/api/tts/stream']);
    if (status === 200) expect(cancel).toHaveBeenCalledOnce();
  });

  it('reports context interruption and cancels without offering WAV', async () => {
    const { body, controller, cancel } = feed();
    const { client, context, requests } = await setup(() => new Response(body, { headers }));
    const result = client.speak('甲', new AbortController().signal).next();
    controller.enqueue(new Uint8Array(4800));
    await waitFor(() => expect(context.sources).toHaveLength(1));
    context.state = 'suspended';
    context.dispatchEvent(new Event('statechange'));
    expect((await result).value).toMatchObject({ code: 'error', message: '音频播放已中断。请在播放器上再按播放。' });
    expect(context.sources[0]?.stop).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
    expect(requests).toHaveBeenCalledOnce();
  });
});
