import { expect, it, vi } from 'vitest';
import { TTSMediaBridge } from '@/services/tts/ttsMediaBridge';
import type { PlaybackSource } from '@/services/playback/playbackSource';
import { emitPlaybackDiagnostic } from '@/services/privateBookshelf/playbackQuality';

vi.mock('@/services/tts/carPlaySession', () => ({ notifyCarPlayState: vi.fn() }));
vi.mock('@/services/privateBookshelf/playbackQuality', () => ({ emitPlaybackDiagnostic: vi.fn() }));

it('pushes the first virtual clock, uses a positive paused rate and clears it on fallback', async () => {
  const handlers = new Map<string, MediaSessionActionHandler | null>();
  const mediaSession = {
    setActionHandler: (action: string, handler: MediaSessionActionHandler | null) => handlers.set(action, handler),
    setPositionState: vi.fn(),
    playbackState: 'none',
    metadata: null,
  };
  const bridge = new TTSMediaBridge(() => mediaSession as unknown as MediaSession);
  let info: { sessionId: string; duration: number; position: number; playbackRate: number; measuredFraction: number } | null = null;
  const controller = Object.assign(new EventTarget(), {
    state: 'paused',
    getPlaybackInfo: () => info,
    supportsPlaybackInfo: () => info !== null,
    ensureTimeline: vi.fn().mockResolvedValue(null),
    start: vi.fn().mockResolvedValue(undefined),
    pause: vi.fn().mockResolvedValue(undefined),
    seekToTime: vi.fn().mockResolvedValue(undefined),
  });
  await bridge.bind(controller as unknown as PlaybackSource, {
    bookKey: 'book-view', title: 'Book', author: 'Author', loadArtwork: async () => '', metadataMode: 'chapter',
  });
  try {
    info = { sessionId: 'chapter', duration: 101, position: 23, playbackRate: 1.5, measuredFraction: 1 };
    controller.dispatchEvent(new Event('tts-playback-info-change'));
    expect(mediaSession.setPositionState).toHaveBeenLastCalledWith({ duration: 101, position: 23, playbackRate: 1.5 });
    expect(mediaSession.playbackState).toBe('paused');
    handlers.get('seekbackward')?.({ action: 'seekbackward', seekOffset: 2 });
    expect(controller.seekToTime).toHaveBeenCalledWith(21);

    handlers.get('pause')?.({ action: 'pause' });
    expect(controller.pause).not.toHaveBeenCalled();
    handlers.get('play')?.({ action: 'play' });
    handlers.get('play')?.({ action: 'play' });
    expect(controller.start).toHaveBeenCalledTimes(1);
    controller.state = 'playing';
    handlers.get('pause')?.({ action: 'pause' });
    handlers.get('pause')?.({ action: 'pause' });
    expect(controller.pause).toHaveBeenCalledTimes(1);

    info = null;
    controller.dispatchEvent(new Event('tts-playback-info-change'));
    await Promise.resolve();
    expect(mediaSession.setPositionState).toHaveBeenLastCalledWith();
  } finally {
    bridge.unbind();
  }
  expect(mediaSession.playbackState).toBe('none');
  expect(handlers.get('play')).toBeNull();
});

it('freezes the measured continuous clock on Pause and keeps it separate from virtual seeking', async () => {
  const handlers = new Map<string, MediaSessionActionHandler | null>();
  const session = {
    playbackState: 'none',
    setPositionState: vi.fn(),
    setActionHandler: (action: string, handler: MediaSessionActionHandler | null) => handlers.set(action, handler),
  };
  const bridge = new TTSMediaBridge(() => session as unknown as MediaSession);
  let clock = { duration: 17.5, position: 8, playbackRate: 1.2, measuredFraction: 1 };
  const controller = Object.assign(new EventTarget(), {
    state: 'waiting',
    getPlaybackInfo: () => null,
    getContinuousPlaybackInfo: () => clock,
    supportsPlaybackInfo: () => false,
    ensureTimeline: vi.fn(),
    seekToTime: vi.fn(),
    pause: vi.fn(async () => {
      clock = { ...clock, position: 8.75 };
      controller.state = 'paused';
      controller.dispatchEvent(new Event('tts-state-change'));
    }),
  });
  await bridge.bind(controller as unknown as PlaybackSource, {
    bookKey: 'book-view', title: 'Book', author: 'Author', loadArtwork: async () => '', metadataMode: 'chapter',
    privateWebPlayback: true,
  });
  try {
    expect(session.playbackState).toBe('paused');
    expect(session.setPositionState).toHaveBeenLastCalledWith({ duration: 17.5, position: 8, playbackRate: 1.2 });
    handlers.get('pause')?.({ action: 'pause' });
    expect(controller.pause).toHaveBeenCalledOnce();
    expect(session.setPositionState).toHaveBeenLastCalledWith({ duration: 17.5, position: 8.75, playbackRate: 1.2 });
    handlers.get('seekto')?.({ action: 'seekto', seekTime: 12 });
    expect(controller.ensureTimeline).not.toHaveBeenCalled();
    expect(controller.seekToTime).not.toHaveBeenCalled();
  } finally {
    bridge.unbind();
  }
});

it('keeps text across clock changes, applies the chosen frequency and rejects late artwork', async () => {
  vi.stubGlobal('MediaMetadata', class { constructor(data: MediaMetadataInit) { Object.assign(this, data); } });
  const session = { setActionHandler: vi.fn(), setPositionState: vi.fn(), metadata: null as MediaMetadata | null };
  const bridge = new TTSMediaBridge(() => session as unknown as MediaSession);
  const controller = () => Object.assign(new EventTarget(), {
    state: 'playing', supportsPlaybackInfo: () => true,
    getPlaybackInfo: () => ({ sessionId: 'sid', duration: 1200, position: 45, playbackRate: 1 }),
  });
  const first = controller();
  const artwork = Promise.withResolvers<string>();
  const meta = {
    bookKey: 'a-view', title: 'Book', author: 'Writer', loadArtwork: () => artwork.promise,
    metadataMode: 'sentence' as const, getSectionLabel: () => 'Previous page',
  };
  const mark = (text: string, sectionLabel = 'Chapter 1', paragraphStart = false) =>
    first.dispatchEvent(new CustomEvent('tts-speak-mark', { detail: { text, sectionLabel, paragraphStart } }));
  try {
    const binding = bridge.bind(first as unknown as PlaybackSource, meta);
    mark('Spoken text');
    expect(session.metadata).toMatchObject({ title: 'Spoken text', artist: 'Book · Writer', album: 'Chapter 1' });
    artwork.resolve('data:image/jpeg;base64,AA==');
    await binding;
    expect(session.metadata).toMatchObject({ title: 'Spoken text', artwork: [{ type: 'image/jpeg' }] });
    const current = session.metadata;
    first.state = 'paused';
    first.dispatchEvent(new Event('tts-state-change'));
    first.dispatchEvent(new Event('tts-playback-info-change'));
    mark('   ');
    expect(session.metadata).toBe(current);
    first.state = 'playing';
    mark('Next sentence');
    expect(session.metadata?.title).toBe('Next sentence');
    await bridge.bind(first as unknown as PlaybackSource, { ...meta, metadataMode: 'paragraph' });
    mark('Opening', 'Chapter 2', true);
    mark('Same paragraph', 'Chapter 2');
    expect(session.metadata?.title).toBe('Opening');
    await bridge.bind(first as unknown as PlaybackSource, { ...meta, metadataMode: 'chapter' });
    mark('Do not display', 'Chapter 3', true);
    expect(session.metadata?.title).toBe('Chapter 3');
    const pending = Promise.withResolvers<string>();
    const secondBinding = bridge.bind(controller() as unknown as PlaybackSource,
      { ...meta, title: 'Second', loadArtwork: () => pending.promise });
    await bridge.bind(controller() as unknown as PlaybackSource,
      { ...meta, title: 'Third', loadArtwork: async () => 'data:image/jpeg;base64,Ag==' });
    pending.resolve('data:image/jpeg;base64,AQ==');
    await secondBinding;
    mark('Late mark');
    expect(session.metadata).toMatchObject({ artist: 'Third · Writer', artwork: [{ src: 'data:image/jpeg;base64,Ag==' }] });
  } finally {
    bridge.unbind();
    vi.unstubAllGlobals();
  }
  expect(session.metadata).toBeNull();
});

it('keeps private web playback paused after interruption until a directional Play command', async () => {
  const handlers = new Map<string, MediaSessionActionHandler | null>();
  const session = {
    playbackState: 'none',
    setPositionState: vi.fn(),
    setActionHandler: (action: string, handler: MediaSessionActionHandler | null) => {
      if (action === 'seekforward') throw new Error('unsupported');
      handlers.set(action, handler);
    },
  };
  const audioSession = Object.assign(new EventTarget(), { type: 'auto', state: 'active' });
  const bridge = new TTSMediaBridge(() => session as unknown as MediaSession);
  const controller = Object.assign(new EventTarget(), {
    state: 'playing',
    refreshAfterForeground: vi.fn(),
    pause: vi.fn(async () => {
      controller.state = 'paused';
      controller.dispatchEvent(new Event('tts-state-change'));
    }),
    start: vi.fn(async () => {
      controller.state = 'playing';
      controller.dispatchEvent(new Event('tts-state-change'));
    }),
    forward: vi.fn().mockResolvedValue(undefined),
    getPlaybackInfo: () => null,
    ensureTimeline: vi.fn().mockResolvedValue(null),
  });
  const stopPlayback = vi.fn(async () => bridge.unbind());
  Object.defineProperty(navigator, 'audioSession', { configurable: true, value: audioSession });
  try {
    await bridge.bind(controller as unknown as PlaybackSource, {
      bookKey: 'book-view', title: 'Book', author: 'Author', loadArtwork: async () => '', metadataMode: 'chapter',
      privateWebPlayback: true, stopPlayback,
    });
    expect(audioSession.type).toBe('playback');
    controller.state = 'waiting';
    controller.dispatchEvent(new Event('tts-state-change'));
    expect(session.playbackState).toBe('playing');
    audioSession.state = 'interrupted';
    audioSession.dispatchEvent(new Event('statechange'));
    expect(controller.pause).toHaveBeenCalledExactlyOnceWith('system');
    expect(emitPlaybackDiagnostic).toHaveBeenCalledExactlyOnceWith('system_interruption');
    expect(session.playbackState).toBe('paused');
    audioSession.state = 'active';
    audioSession.dispatchEvent(new Event('statechange'));
    window.dispatchEvent(new Event('pageshow'));
    await Promise.resolve();
    expect(controller.refreshAfterForeground).toHaveBeenCalledOnce();
    handlers.get('pause')?.({ action: 'pause' });
    handlers.get('nexttrack')?.({ action: 'nexttrack' });
    expect(controller.pause).toHaveBeenCalledOnce();
    expect(controller.forward).toHaveBeenCalledOnce();
    expect(controller.start).not.toHaveBeenCalled();
    expect(emitPlaybackDiagnostic).toHaveBeenCalledTimes(1);
    expect(session.playbackState).toBe('paused');
    handlers.get('play')?.({ action: 'play' });
    expect(controller.start).toHaveBeenCalledOnce();
    expect(session.playbackState).toBe('playing');
    handlers.get('stop')?.({ action: 'stop' });
    expect(stopPlayback).toHaveBeenCalledOnce();
    expect(audioSession.type).toBe('auto');
    expect(session.playbackState).toBe('none');
    audioSession.state = 'interrupted';
    audioSession.dispatchEvent(new Event('statechange'));
    expect(controller.pause).toHaveBeenCalledOnce();
  } finally {
    bridge.unbind();
    Reflect.deleteProperty(navigator, 'audioSession');
  }
});
