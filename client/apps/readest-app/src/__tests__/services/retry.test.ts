import { describe, it, expect, vi } from 'vitest';
import { isRetryableStatus, isSafeToRetry, withRetry } from '@/services/privateBookshelf/retry';
import {
  attachMediaSession, mediaSessionAvailable, setPlaybackState, updateMediaMetadata,
} from '@/services/privateBookshelf/mediaSession';

describe('retry policy', () => {
  it('retries only idempotent requests and only retryable statuses', () => {
    expect(isSafeToRetry('GET', '/api/books')).toBe(true);
    expect(isSafeToRetry('HEAD', '/api/books')).toBe(true);
    expect(isSafeToRetry('POST', '/api/books')).toBe(false);
    expect(isSafeToRetry('GET', '/api/tts/speak')).toBe(false);
    expect(isRetryableStatus(429)).toBe(true);
    expect(isRetryableStatus(503)).toBe(true);
    expect(isRetryableStatus(400)).toBe(false);
    expect(isRetryableStatus(401)).toBe(false);
  });

  it('retries transient failures with bounded backoff', async () => {
    const sleep = vi.fn().mockResolvedValue(undefined);
    const work = vi.fn()
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce('ok');
    const result = await withRetry(work, { path: '/api/books', method: 'GET', sleep });
    expect(result).toBe('ok');
    expect(work).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(sleep.mock.calls[0]![0]).toBe(200);
  });

  it('does not retry POST /api/tts/speak (would double provider budget)', async () => {
    const work = vi.fn().mockRejectedValue(new TypeError('fetch failed'));
    await expect(withRetry(work, {
      path: '/api/tts/speak', method: 'POST', sleep: vi.fn(),
    })).rejects.toThrow('fetch failed');
    expect(work).toHaveBeenCalledTimes(1);
  });

  it('does not retry a non-retryable status and stops on abort', async () => {
    const work = vi.fn().mockRejectedValue(Object.assign(new Error('bad'), { status: 400 }));
    const getStatus = (e: unknown) => (e as { status?: number }).status ?? null;
    await expect(withRetry(work, { path: '/api/books', method: 'GET', getStatus })).rejects.toThrow('bad');
    expect(work).toHaveBeenCalledTimes(1);

    const controller = new AbortController();
    controller.abort();
    await expect(withRetry(vi.fn(), { path: '/api/books', method: 'GET', signal: controller.signal }))
      .rejects.toThrow('aborted');
  });
});

describe('media session', () => {
  it('is feature-detected and degrades to no-ops without support', () => {
    // jsdom has no navigator.mediaSession.
    if (mediaSessionAvailable()) return;
    expect(() => updateMediaMetadata({ title: '章节' })).not.toThrow();
    expect(() => setPlaybackState('playing')).not.toThrow();
    const audio = new Audio();
    const dispose = attachMediaSession(audio, { onPause: () => undefined });
    expect(typeof dispose).toBe('function');
    expect(() => dispose()).not.toThrow();
  });
});
