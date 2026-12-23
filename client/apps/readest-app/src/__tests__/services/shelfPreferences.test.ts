import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { saveHostConfig } from '@/services/privateBookshelf/config';
import { saveCurrentUser, saveSession } from '@/services/privateBookshelf/session';
import {
  clampReadingFontSize, getShelfPreferences, MAX_READING_FONT_SIZE, MIN_READING_FONT_SIZE,
  normalizeReadingFontSize, resolveReadingFontSize, setShelfPreferences, subscribeShelfPreferences,
} from '@/services/privateBookshelf/shelfPreferences';
import { TTSMediaBridge } from '@/services/tts/ttsMediaBridge';
import type { PlaybackSource } from '@/services/playback/playbackSource';
import type { PublicUser } from '@/services/privateBookshelf/types';

vi.mock('@/services/tts/carPlaySession', () => ({ notifyCarPlayState: vi.fn() }));
const user: PublicUser = {
  id: 'reader', username: 'reader', display_name: '', role: 'member', policy: 'all', age_limit: null, include_unknown: false,
};
beforeEach(() => {
  saveHostConfig('https://example.test');
  saveCurrentUser(user);
  saveSession({ accessToken: 'fixture', refreshToken: 'fixture', loginId: 'fixture' });
});
afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
});

it('isolates preferences by server and account and listens to reader iframe storage changes', () => {
  expect(getShelfPreferences()).toMatchObject({ highlight: 'sentence', lockScreenTitle: 'chapter' });
  const changed = vi.fn();
  const unsubscribe = subscribeShelfPreferences(changed);
  try {
    setShelfPreferences({ fontSize: 23, highlight: 'off', lockScreenTitle: 'sentence' });
    expect(changed).toHaveBeenCalledTimes(1);
    expect(getShelfPreferences()).toEqual({ fontSize: 23, highlight: 'off', lockScreenTitle: 'sentence' });
    const key = Object.keys(localStorage).find(key => key.startsWith('private-bookshelf:preferences:'))!;
    localStorage.setItem(key, JSON.stringify({ fontSize: 27, highlight: 'paragraph', lockScreenTitle: 'chapter' }));
    window.dispatchEvent(new StorageEvent('storage', { key }));
    expect(changed).toHaveBeenCalledTimes(2);
    expect(getShelfPreferences()).toMatchObject({ fontSize: 27, highlight: 'paragraph' });
    saveCurrentUser({ ...user, id: 'another' });
    expect(getShelfPreferences().fontSize).toBeUndefined();
    expect(getShelfPreferences()).toMatchObject({ highlight: 'sentence', lockScreenTitle: 'chapter' });
    saveCurrentUser(user);
    saveHostConfig('https://another.example.test');
    expect(getShelfPreferences().fontSize).toBeUndefined();
    saveHostConfig('https://example.test');
    expect(getShelfPreferences().fontSize).toBe(27);
  } finally { unsubscribe(); }
});

it('treats an out-of-range stored font size as absent and never persists one', () => {
  const key = `private-bookshelf:preferences:${JSON.stringify(['https://example.test', user.id])}`;
  for (const stored of [1, 9, 121, -16, 0, '18', null, Number.NaN, Number.POSITIVE_INFINITY]) {
    localStorage.setItem(key, JSON.stringify({ fontSize: stored }));
    expect(getShelfPreferences().fontSize).toBeUndefined();
    expect(getShelfPreferences()).toMatchObject({ highlight: 'sentence', lockScreenTitle: 'chapter' });
  }
  for (const valid of [MIN_READING_FONT_SIZE, 16, 18, MAX_READING_FONT_SIZE]) {
    localStorage.setItem(key, JSON.stringify({ fontSize: valid }));
    expect(getShelfPreferences().fontSize).toBe(valid);
  }
  // Reading a poisoned entry never rewrites storage.
  localStorage.setItem(key, JSON.stringify({ fontSize: 1 }));
  getShelfPreferences();
  expect(localStorage.getItem(key)).toBe(JSON.stringify({ fontSize: 1 }));

  setShelfPreferences({ fontSize: 18 });
  setShelfPreferences({ fontSize: 1 });
  expect(getShelfPreferences().fontSize).toBe(18);
  setShelfPreferences({ fontSize: Number.NaN });
  expect(getShelfPreferences().fontSize).toBe(18);
  expect(localStorage.getItem(key)).toBe(JSON.stringify({ fontSize: 18, highlight: 'sentence', lockScreenTitle: 'chapter' }));
});

it('normalizes, clamps and resolves font sizes against the safe range', () => {
  expect(normalizeReadingFontSize(18)).toBe(18);
  expect(normalizeReadingFontSize(1)).toBeUndefined();
  expect(normalizeReadingFontSize('18')).toBeUndefined();
  expect(clampReadingFontSize(1)).toBe(MIN_READING_FONT_SIZE);
  expect(clampReadingFontSize(999)).toBe(MAX_READING_FONT_SIZE);
  expect(clampReadingFontSize(Number.NaN)).toBeUndefined();
  expect(resolveReadingFontSize(1, 21)).toBe(21);
  expect(resolveReadingFontSize(18, 21)).toBe(18);
  expect(resolveReadingFontSize(1, 1)).toBe(16);
  expect(resolveReadingFontSize(undefined, undefined)).toBe(16);
});

it('defaults private media metadata to the chapter and switches an active paused session immediately', async () => {
  vi.stubGlobal('MediaMetadata', class { constructor(data: MediaMetadataInit) { Object.assign(this, data); } });
  const session = { setActionHandler: vi.fn(), setPositionState: vi.fn(), metadata: null as MediaMetadata | null };
  const bridge = new TTSMediaBridge(() => session as unknown as MediaSession);
  const controller = Object.assign(new EventTarget(), {
    state: 'paused', getPlaybackInfo: () => null, supportsPlaybackInfo: () => false,
  });
  const mark = (text: string, sectionLabel = '第一章') => controller.dispatchEvent(new CustomEvent('tts-speak-mark', {
    detail: { text, sectionLabel, paragraphStart: true },
  }));
  try {
    await bridge.bind(controller as unknown as PlaybackSource, {
      bookKey: 'book-view', title: '书名', author: '作者', loadArtwork: async () => '',
      metadataMode: 'sentence', privateWebPlayback: true, getSectionLabel: () => '第一章',
    });
    expect(session.metadata?.title).toBe('第一章');
    const chapterMetadata = session.metadata;
    mark('正文示例');
    expect(session.metadata).toBe(chapterMetadata);
    setShelfPreferences({ lockScreenTitle: 'sentence' });
    expect(session.metadata?.title).toBe('正文示例');
    mark('下一句');
    expect(session.metadata?.title).toBe('下一句');
    setShelfPreferences({ lockScreenTitle: 'chapter' });
    expect(session.metadata?.title).toBe('第一章');
    mark('第二章正文', '第二章');
    expect(session.metadata?.title).toBe('第二章');
    saveCurrentUser({ ...user, id: 'another' });
    setShelfPreferences({ lockScreenTitle: 'sentence' });
    mark('旧会话的正文', '第二章');
    expect(session.metadata?.title).toBe('第二章');
  } finally { bridge.unbind(); }
  expect(session.metadata).toBeNull();
});
