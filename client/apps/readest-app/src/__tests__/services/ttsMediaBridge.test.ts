import { expect, it, vi } from 'vitest';
import { TTSMediaBridge } from '@/services/tts/ttsMediaBridge';
import type { PlaybackSource } from '@/services/playback/playbackSource';

vi.mock('@/utils/image', () => ({ fetchImageAsBase64: vi.fn().mockResolvedValue('data:image/png;base64,AA==') }));
vi.mock('@/services/tts/carPlaySession', () => ({ notifyCarPlayState: vi.fn() }));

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
    bookKey: 'book-view', title: 'Book', author: 'Author', coverImageUrl: null, metadataMode: 'chapter',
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
