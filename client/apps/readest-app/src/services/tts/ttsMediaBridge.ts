// Session-scoped media-session ownership for TTS.
//
// The lock screen is the primary surface for background TTS: metadata,
// position state, and transport handlers must keep working after the reader
// (and its hooks) unmount. This bridge binds to a PlaybackSource directly —
// its listeners ride controller events, not React lifecycles — and is the
// SOLE owner of media-session handlers from the moment a session starts.
//
// The silent keep-alive element lives here too: it unlocks WebAudio against
// the iOS mute switch, hosts navigator.mediaSession on platforms where a
// playing HTMLMediaElement is required (iOS lock screen, desktop Chromium
// media keys), and must survive hook unmount for a detached session.

import { buildTTSMediaMetadata } from '@/utils/ttsMetadata';
import { fetchImageAsBase64 } from '@/utils/image';
import { getMediaSession, IOSCompositeMediaSession, TauriMediaSession } from '@/libs/mediaSession';
import { isTauriAppPlatform } from '@/services/environment';
import { getOSPlatform } from '@/utils/misc';
import { notifyCarPlayState } from './carPlaySession';
import { SILENCE_DATA } from './TTSData';
import type { PlaybackInfo, PlaybackSource } from '@/services/playback/playbackSource';
import type { TTSMark, TTSMediaMetadataMode } from './types';

export interface TTSMediaBridgeMeta {
  bookKey: string;
  title: string;
  author: string;
  coverImageUrl: string | null;
  metadataMode: TTSMediaMetadataMode;
  // False when this session's audio plays through a WebView media element, so
  // the native media session leaves audio focus alone — see
  // MediaSessionState.ownsAudioFocus. Defaults to true: TTS (WebAudio or the
  // platform engine) and native narration render outside the WebView.
  ownsAudioFocus?: boolean;
  // Live section label while the reader is mounted; returns undefined when
  // the supplying hook is dead (headless) — the bridge then keeps the last
  // known label rather than freezing on a stale store read.
  getSectionLabel?: () => string | undefined;
}

// ---------------------------------------------------------------------------
// Keep-alive element (module-scoped: outlives hooks by design).

let unblockerAudio: HTMLAudioElement | null = null;

// This enables WebAudio to play even when the mute toggle switch is ON.
export const unblockAudio = (): void => {
  // iOS Tauri: never create the element. TTS audio plays NATIVELY there
  // (NativeAudioPlayer -> app-process AVPlayer; AVSpeechSynthesizer for
  // system voices), so the app's own .playback session provides Now Playing
  // and mute-switch immunity, and WebKit must be kept OUT of the media
  // picture: a playing HTMLMediaElement (or a WebAudio page declared
  // 'playback' via navigator.audioSession) makes WebKit register its own
  // now-playing client — a bare "localhost" card with dead buttons that
  // fights the native session.
  if (getOSPlatform() === 'ios' && isTauriAppPlatform()) return;
  if (unblockerAudio) return;
  unblockerAudio = document.createElement('audio');
  unblockerAudio.setAttribute('x-webkit-airplay', 'deny');
  unblockerAudio.preload = 'auto';
  unblockerAudio.loop = true;
  unblockerAudio.src = SILENCE_DATA;
  // jsdom's play() returns undefined; browsers return a promise that rejects
  // under autoplay policy outside a user gesture. The keep-alive is
  // best-effort: the production path calls this inside the tts-speak gesture
  // handler, and a rejection must not surface as an unhandled rejection.
  const playing = unblockerAudio.play() as Promise<void> | undefined;
  playing?.catch((err) => {
    console.warn('Keep-alive audio blocked:', err);
  });
};

// Transfer the element started in the original tap to the book player. WebKit grants playback
// permission per element. Changing its source preserves that permission across chapter changes.
export const takeUnlockedAudio = (): HTMLAudioElement | undefined => {
  const audio = unblockerAudio;
  if (!audio) return;
  unblockerAudio = null;
  audio.loop = false;
  audio.pause();
  return audio;
};

export const releaseUnblockAudio = (): void => {
  if (!unblockerAudio) return;
  const audio = unblockerAudio;
  unblockerAudio = null;
  try {
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
    console.log('Unblock audio released');
  } catch (err) {
    console.warn('Error releasing unblock audio:', err);
  }
};

// ---------------------------------------------------------------------------

type BridgeMediaSession = TauriMediaSession | MediaSession;
type ClockInfo = PlaybackInfo & { sessionId?: string; playbackRate?: number };

export class TTSMediaBridge {
  #resolveMediaSession: () => BridgeMediaSession | null;
  #mediaSession: BridgeMediaSession | null = null;
  #controller: PlaybackSource | null = null;
  #meta: TTSMediaBridgeMeta | null = null;
  // Cover fetched once per bind as a data URL. iOS navigator.mediaSession only
  // renders lock-screen / CarPlay artwork from a fetchable URL, and the book
  // cover is often a blob/tauri URL the media session can't load; a data URL
  // always resolves. The web path re-sends it on every update (each is a full
  // replace); the native path pushes it once — see #pushArtwork.
  #coverArtwork = '/icon.png';
  // Push artwork on the first native metadata write after a bind. Later mark
  // updates omit it: Swift merges into the existing nowPlayingInfo, so the
  // cover survives, and re-decoding a multi-MB base64 image per sentence does
  // not. Sending artwork: '' instead is what used to wipe the cover — empty
  // string is truthy for the WebKit mirror and non-nil for Swift's optional.
  #pushArtwork = true;
  #lastSectionLabel: string | undefined;
  #previousSectionLabel: string | undefined;
  #onSpeakMark: ((e: Event) => void) | null = null;
  #onStateChange: ((e: Event) => void) | null = null;
  #onInfoChange: (() => void) | null = null;
  #binding: object | null = null;
  #starting = false;
  // A nexttrack/previoustrack from the car (or lock screen) makes the
  // controller stop() then advance a paragraph — a ~1s round trip. While it
  // is in flight the controller churns (stop -> transient paused, timeline
  // reset), which otherwise reaches the car as a pause flicker / progress
  // reset with no track change: "the forward button does not work". #skipping
  // holds an optimistic playing state and swallows that churn until the next
  // segment's mark lands (or a safety timeout fires).
  #skipping = false;
  #skipTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(resolveMediaSession: () => BridgeMediaSession | null = getMediaSession) {
    this.#resolveMediaSession = resolveMediaSession;
  }

  get isBound(): boolean {
    return this.#controller !== null;
  }

  async bind(controller: PlaybackSource, meta: TTSMediaBridgeMeta): Promise<void> {
    if (this.#controller === controller) {
      // Re-bind on adopt: refresh the meta (new bookKey / live label source)
      // without re-registering listeners or re-activating the session.
      this.#meta = meta;
      return;
    }
    this.unbind();
    this.#controller = controller;
    this.#meta = meta;
    this.#mediaSession = this.#resolveMediaSession();
    if (!this.#mediaSession) return;
    // bind() awaits below (cover fetch, setActive), during which a concurrent
    // unbind() (e.g. a stop during startup) nulls #mediaSession. Use the
    // captured session for the awaited calls so they can't deref null, then
    // bail before wiring handlers onto a torn-down session (READEST-1A).
    const mediaSession = this.#mediaSession;
    const binding = {};
    this.#binding = binding;
    this.#coverArtwork = '/icon.png';
    this.#onInfoChange = () => {
      void this.#updatePlaybackState();
      if (this.#getClockInfo()?.sessionId) void this.#updateMetadata(undefined);
      void this.#updatePositionState();
    };
    controller.addEventListener('tts-playback-info-change', this.#onInfoChange);
    if (!(mediaSession instanceof TauriMediaSession)) this.#registerActionHandlers();

    // Fetch the cover once as a data URL, reused by the native session and by
    // every navigator.mediaSession metadata refresh (see #coverArtwork).
    let artwork = '';
    try {
      artwork = await fetchImageAsBase64(meta.coverImageUrl || '/icon.png');
    } catch {
      try {
        artwork = await fetchImageAsBase64('/icon.png');
      } catch {
        // The web metadata can still use the static icon.
      }
    }
    if (this.#binding !== binding) return;
    this.#coverArtwork = artwork;
    this.#previousSectionLabel = undefined;
    this.#pushArtwork = true;

    if (mediaSession instanceof TauriMediaSession) {
      await mediaSession.setActive({
        active: true,
        ownsAudioFocus: meta.ownsAudioFocus ?? true,
        // bookKey is `${hash}-${uniqueId()}`; the hash alone addresses the book
        // for a readest://book/{hash} resume deep link from the car.
        bookHash: meta.bookKey.split('-')[0],
        bookTitle: meta.title,
        bookAuthor: meta.author,
      });
      if (this.#binding !== binding) return;
      await mediaSession.updateMetadata({
        title: meta.title,
        artist: meta.author,
        album: meta.title,
        artwork: this.#coverArtwork,
      });
      if (this.#binding !== binding) return;
      this.#pushArtwork = false;
    }

    if (mediaSession instanceof TauriMediaSession) this.#registerActionHandlers();

    // Mirror the session onto CarPlay (iOS only; no-op elsewhere).
    void notifyCarPlayState({ active: true, title: meta.title, author: meta.author });

    this.#onSpeakMark = (e: Event) => {
      const mark = (e as CustomEvent<TTSMark>).detail;
      // Only end the hold once the skipped-to segment is actually playing. A
      // stray mark from the aborted segment (stop() during forward/backward)
      // would otherwise clear the hold early and let the position push below
      // surface a paused/stale state — the residual backward flicker.
      if (this.#controller?.state === 'playing') this.#endSkip();
      void this.#updateMetadata(mark);
      void this.#updatePositionState();
    };
    this.#onStateChange = () => {
      void this.#updatePlaybackState();
      // Pause/resume must also refresh the timeline. The scrubber's playbackRate
      // and frozen position can change between sentence marks. Publish the
      // current position on pause/resume and skip transient paragraph stops.
      const ctrl = this.#controller;
      if (ctrl && !(ctrl.state === 'stopped' && !ctrl.terminated)) {
        void this.#updatePositionState();
      }
    };
    controller.addEventListener('tts-speak-mark', this.#onSpeakMark);
    controller.addEventListener('tts-state-change', this.#onStateChange);
    this.#onInfoChange();
  }

  unbind(): void {
    if (this.#controller) {
      if (this.#onSpeakMark) {
        this.#controller.removeEventListener('tts-speak-mark', this.#onSpeakMark);
      }
      if (this.#onStateChange) {
        this.#controller.removeEventListener('tts-state-change', this.#onStateChange);
      }
      if (this.#onInfoChange) {
        this.#controller.removeEventListener('tts-playback-info-change', this.#onInfoChange);
      }
      void notifyCarPlayState({ active: false });
    }
    const mediaSession = this.#mediaSession;
    if (mediaSession) {
      for (const action of [
        'play',
        'pause',
        'toggle',
        'stop',
        'seekforward',
        'seekbackward',
        'nexttrack',
        'previoustrack',
        'seekto',
      ]) {
        try {
          mediaSession.setActionHandler(action as MediaSessionAction, null);
        } catch {
          // Unsupported actions on this engine.
        }
      }
      const webSession = this.#getWebSession(mediaSession);
      if (webSession) {
        this.#clearPositionState(webSession);
        webSession.metadata = null;
        webSession.playbackState = 'none';
      }
      if (mediaSession instanceof TauriMediaSession) {
        void mediaSession.setActive({ active: false });
      }
    }
    this.#endSkip();
    this.#controller = null;
    this.#meta = null;
    this.#mediaSession = null;
    this.#onSpeakMark = null;
    this.#onStateChange = null;
    this.#onInfoChange = null;
    this.#binding = null;
    this.#starting = false;
    this.#lastSectionLabel = undefined;
    this.#previousSectionLabel = undefined;
    this.#pushArtwork = true;
  }

  #registerActionHandlers(): void {
    const mediaSession = this.#mediaSession;
    if (!mediaSession) return;
    const binding = this.#binding;
    const controller = () => this.#binding === binding ? this.#controller : null;
    const run = (promise: Promise<void>) => void promise.catch((error) => {
      console.warn('Media Session command failed:', error);
    });
    const play = () => {
      const ctrl = controller();
      if (!ctrl?.state.includes('paused') || this.#starting) return;
      this.#starting = true;
      run(ctrl.start().finally(() => {
        if (this.#binding === binding) this.#starting = false;
      }));
    };
    let pausing = false;
    const pause = () => {
      const ctrl = controller();
      if (!ctrl || pausing || (ctrl.state !== 'playing' && !this.#starting)) return;
      pausing = true;
      run(ctrl.pause().finally(() => { pausing = false; }));
    };
    const seek = (seconds: number) => {
      const ctrl = controller();
      if (Number.isFinite(seconds) && ctrl?.supportsPlaybackInfo()) run(ctrl.seekToTime(seconds));
    };

    const togglePlay = () => {
      const ctrl = controller();
      if (!ctrl) return;
      if (ctrl.state === 'playing') {
        pause();
      } else if (ctrl.state.includes('paused')) {
        play();
      }
    };
    // 'play'/'pause' must be DIRECTIONAL, not toggles: audio-focus events
    // reuse them (iOS interruptions / Android focus loss), and a toggle would
    // invert them when state already matches — e.g. headphones unplugged
    // while paused would START speaking from the phone speaker. The
    // single-button toggle surfaces route through the separate 'toggle'
    // action instead.
    mediaSession.setActionHandler('play', play);
    mediaSession.setActionHandler('pause', pause);
    if (mediaSession instanceof TauriMediaSession) {
      // Custom action (not in the web MediaSession vocabulary): iOS
      // togglePlayPauseCommand (lock-screen center button, headset click).
      mediaSession.setActionHandler('toggle', togglePlay);
    }
    // 'stop' keeps its long-standing pause mapping; the hard stop lives in
    // the in-app surfaces (panel, now-playing bar).
    const relativeSeek = (direction: -1 | 1, offset?: number) => {
      const ctrl = controller();
      if (!ctrl) return;
      const info = this.#getClockInfo();
      if (info?.sessionId) {
        seek(Math.min(info.duration, Math.max(0, info.position + direction * (offset ?? 10))));
      } else {
        run(direction === 1 ? ctrl.forward(true) : ctrl.backward(true));
      }
    };
    mediaSession.setActionHandler('stop', pause);
    if (mediaSession instanceof TauriMediaSession) {
      mediaSession.setActionHandler('seekforward', () => relativeSeek(1));
      mediaSession.setActionHandler('seekbackward', () => relativeSeek(-1));
    } else {
      mediaSession.setActionHandler('seekforward', (details) => relativeSeek(1, details.seekOffset));
      mediaSession.setActionHandler('seekbackward', (details) => relativeSeek(-1, details.seekOffset));
    }
    mediaSession.setActionHandler('nexttrack', () => {
      const ctrl = controller();
      if (!ctrl) return;
      if (!this.#getClockInfo()?.sessionId) this.#beginSkip();
      run(ctrl.forward());
    });
    mediaSession.setActionHandler('previoustrack', () => {
      const ctrl = controller();
      if (!ctrl) return;
      if (!this.#getClockInfo()?.sessionId) this.#beginSkip();
      run(ctrl.backward());
    });
    if (mediaSession instanceof TauriMediaSession) {
      mediaSession.setActionHandler('seekto', ((positionMs: number) => {
        seek(positionMs / 1000);
      }) as (position: number) => void);
    } else {
      try {
        mediaSession.setActionHandler('seekto', (details: MediaSessionActionDetails) => {
          if (typeof details.seekTime === 'number') {
            seek(details.seekTime);
          }
        });
      } catch {
        // 'seekto' unsupported on this engine.
      }
    }
  }

  async #updateMetadata(mark: TTSMark | undefined): Promise<void> {
    const mediaSession = this.#mediaSession;
    const meta = this.#meta;
    if (!mediaSession || !meta) return;
    const liveLabel = meta.getSectionLabel?.();
    if (liveLabel) this.#lastSectionLabel = liveLabel;

    const metadataMode = this.#getClockInfo()?.sessionId ? 'chapter' : meta.metadataMode;
    const metadata = buildTTSMediaMetadata({
      markText: mark?.text || '',
      markName: mark?.name || '',
      sectionLabel: this.#lastSectionLabel || '',
      title: meta.title,
      author: meta.author,
      ttsMediaMetadata: metadataMode,
      previousSectionLabel: this.#previousSectionLabel,
    });
    this.#previousSectionLabel = metadataMode === 'chapter' ? this.#lastSectionLabel : undefined;
    if (!metadata.shouldUpdate) return;

    if (mediaSession instanceof TauriMediaSession) {
      // Never send artwork: '' — that wiped the cover on every speak-mark
      // (empty string is truthy for the web mirror and for Swift's optional).
      // Push the cover once after bind; later updates keep title/artist only.
      const payload: {
        title: string;
        artist: string;
        album: string;
        artwork?: string;
      } = {
        title: metadata.title,
        artist: metadata.artist,
        album: metadata.album,
      };
      if (this.#pushArtwork && this.#coverArtwork) {
        payload.artwork = this.#coverArtwork;
        this.#pushArtwork = false;
      }
      await mediaSession.updateMetadata(payload);
    } else if (typeof MediaMetadata === 'function') {
      // Declare the artwork's REAL mime type: fetchImageAsBase64 emits a JPEG
      // data URL by default, and WebKit silently drops mediaSession artwork
      // whose declared type mismatches the data (the lock-screen cover stayed
      // blank with a hardcoded image/png). sizes is a hint; omit rather than lie.
      const artworkSrc = this.#coverArtwork || '/icon.png';
      const artworkType = /^data:(image\/[a-z+]+)/.exec(artworkSrc)?.[1];
      mediaSession.metadata = new MediaMetadata({
        title: metadata.title,
        artist: metadata.artist,
        album: metadata.album,
        artwork: [artworkType ? { src: artworkSrc, type: artworkType } : { src: artworkSrc }],
      });
    }
  }

  #getClockInfo(): ClockInfo | null {
    return this.#controller?.getPlaybackInfo() ?? null;
  }

  #getWebSession(session: BridgeMediaSession): MediaSession | null {
    if (session instanceof IOSCompositeMediaSession) return navigator.mediaSession ?? null;
    return session instanceof TauriMediaSession ? null : session;
  }

  #clearPositionState(session: MediaSession) {
    try {
      session.setPositionState?.();
    } catch {
      // Some engines do not support position state.
    }
  }

  async #updatePositionState(): Promise<void> {
    const mediaSession = this.#mediaSession;
    const ctrl = this.#controller;
    const binding = this.#binding;
    if (!mediaSession || !ctrl || this.#skipping) return;
    if (!this.#getClockInfo()?.sessionId) await ctrl.ensureTimeline();
    if (this.#binding !== binding || this.#skipping) return;
    const webSession = this.#getWebSession(mediaSession);
    const info = this.#getClockInfo();
    if (!info || !Number.isFinite(info.duration) || info.duration <= 0 ||
        !Number.isFinite(info.position) || ctrl.terminated) {
      if (webSession) this.#clearPositionState(webSession);
      if (mediaSession instanceof TauriMediaSession && ctrl.state !== 'stopped') {
        await mediaSession.updatePlaybackState({ playing: ctrl.state === 'playing', duration: 0, position: 0 });
      }
      return;
    }
    if (ctrl.state === 'stopped') return;
    const position = Math.min(Math.max(info.position, 0), info.duration);
    const playing = ctrl.state === 'playing';
    if (mediaSession instanceof TauriMediaSession) {
      // Publish the web mirror below so its position always uses a positive rate.
      const state = {
        playing,
        position: Math.round(position * 1000),
        duration: Math.round(info.duration * 1000),
      };
      if (mediaSession instanceof IOSCompositeMediaSession) {
        void TauriMediaSession.prototype.updatePlaybackState.call(mediaSession, state);
      } else {
        void mediaSession.updatePlaybackState(state);
      }
    }
    if (webSession) {
      try {
        webSession.playbackState = playing ? 'playing' : 'paused';
        const rate = info.playbackRate ?? 1;
        webSession.setPositionState?.({
          duration: info.duration,
          position,
          playbackRate: Number.isFinite(rate) && rate > 0 ? rate : 1,
        });
      } catch {
        // Position state is optional on the web.
      }
    }
  }

  // Enter the skip hold: assert playing at the last-known position right away
  // so the car gets instant, coherent feedback before the round trip lands.
  #beginSkip(): void {
    const mediaSession = this.#mediaSession;
    this.#skipping = true;
    if (mediaSession instanceof TauriMediaSession) {
      void mediaSession.updatePlaybackState({ playing: true });
    } else if (mediaSession) {
      mediaSession.playbackState = 'playing';
    }
    if (this.#skipTimer) clearTimeout(this.#skipTimer);
    // Safety net: if no mark arrives (e.g. the skip failed) stop holding so a
    // later pause/stop can surface.
    this.#skipTimer = setTimeout(() => this.#endSkip(), 4000);
  }

  #endSkip(): void {
    if (this.#skipTimer) {
      clearTimeout(this.#skipTimer);
      this.#skipTimer = null;
    }
    this.#skipping = false;
  }

  async #updatePlaybackState(): Promise<void> {
    const mediaSession = this.#mediaSession;
    const ctrl = this.#controller;
    if (!mediaSession || !ctrl) return;
    // Transit 'stopped' flickers on every paragraph advance; only surface
    // playing/paused flips to the OS.
    if (ctrl.state === 'stopped' && !ctrl.terminated) return;
    // Hold the optimistic playing state through a skip's stop/paused churn; a
    // terminal stop (end of book) still surfaces and ends the hold.
    if (this.#skipping && !ctrl.terminated) return;
    if (ctrl.terminated) this.#endSkip();
    if (mediaSession instanceof TauriMediaSession) {
      await mediaSession.updatePlaybackState({ playing: ctrl.state === 'playing' });
    } else {
      mediaSession.playbackState = ctrl.state === 'playing' ? 'playing' : 'paused';
    }
  }
}

export const ttsMediaBridge = new TTSMediaBridge();
