/**
 * Media Session integration for background playback — NEW CODE, not upstream.
 *
 * Sets lock-screen/notification metadata and wires play/pause/stop/seek
 * handlers onto a caller-owned HTMLAudioElement. Feature-detected: browsers
 * without navigator.mediaSession simply get a no-op.
 *
 * No artwork URL is taken from the server (covers are ACL-gated); a neutral
 * generated data-URI icon is used instead, so no book content leaks into the
 * OS media UI beyond title/artist/chapter text supplied by the caller.
 */

const ICON =
  'data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 64 64%22%3E%3Crect width=%2264%22 height=%2264%22 rx=%2212%22 fill=%22%232563eb%22/%3E%3Ctext x=%2232%22 y=%2244%22 font-size=%2236%22 text-anchor=%22middle%22 fill=%22white%22%3E%E4%B9%A6%3C/text%3E%3C/svg%3E';

export type MediaHandlers = {
  onPlay?: () => void;
  onPause?: () => void;
  onStop?: () => void;
};

export function mediaSessionAvailable(): boolean {
  return typeof navigator !== 'undefined' && 'mediaSession' in navigator;
}

export function updateMediaMetadata(options: {
  title: string;
  artist?: string;
  album?: string;
}): void {
  if (!mediaSessionAvailable() || typeof MediaMetadata === 'undefined') return;
  navigator.mediaSession.metadata = new MediaMetadata({
    title: options.title,
    artist: options.artist ?? '私有书架',
    album: options.album ?? 'Private Bookshelf',
    artwork: [{ src: ICON, sizes: '64x64', type: 'image/svg+xml' }],
  });
}

/** Wires handlers once; returns a disposer that removes them. */
export function attachMediaSession(
  audio: HTMLAudioElement,
  handlers: MediaHandlers = {},
): () => void {
  if (!mediaSessionAvailable()) return () => undefined;
  const session = navigator.mediaSession;
  const actions: Array<[MediaSessionAction, MediaSessionActionHandler]> = [
    ['play', () => { void audio.play().then(handlers.onPlay).catch(() => undefined); }],
    ['pause', () => { audio.pause(); handlers.onPause?.(); }],
    ['stop', () => { audio.pause(); handlers.onStop?.(); }],
  ];
  for (const [action, handler] of actions) {
    try { session.setActionHandler(action, handler); } catch { /* unsupported action */ }
  }
  const sync = () => {
    if ('playbackState' in session) session.playbackState = audio.paused ? 'paused' : 'playing';
  };
  audio.addEventListener('play', sync);
  audio.addEventListener('pause', sync);
  audio.addEventListener('ended', sync);
  return () => {
    audio.removeEventListener('play', sync);
    audio.removeEventListener('pause', sync);
    audio.removeEventListener('ended', sync);
    for (const [action] of actions) {
      try { session.setActionHandler(action, null); } catch { /* ignore */ }
    }
  };
}

export function setPlaybackState(state: 'none' | 'paused' | 'playing'): void {
  if (!mediaSessionAvailable() || !('playbackState' in navigator.mediaSession)) return;
  navigator.mediaSession.playbackState = state;
}
