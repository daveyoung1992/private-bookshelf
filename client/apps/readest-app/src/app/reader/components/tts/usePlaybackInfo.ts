import { useCallback, useEffect, useRef, useState } from 'react';
import { eventDispatcher } from '@/utils/event';

export type TTSPlaybackInfo = {
  position: number;
  duration: number;
  measuredFraction: number;
  sessionId?: string;
};

// Suppress poll updates briefly after a seek so the optimistic thumb never
// snaps back while the cold-seek fetch completes.
const SEEK_SUPPRESS_MS = 2000;
// Small backward drifts come from estimate refinement, not playback — hold the
// displayed position monotonic; larger jumps are deliberate (seek, chapter).
const MONOTONIC_SLACK_SEC = 3;

type UsePlaybackInfoOptions = {
  bookKey: string;
  isEink: boolean;
  onGetPlaybackInfo: () => TTSPlaybackInfo | null;
};

export const usePlaybackInfo = ({ bookKey, isEink, onGetPlaybackInfo }: UsePlaybackInfoOptions) => {
  const [info, setInfo] = useState<TTSPlaybackInfo | null>(null);
  const [stale, setStale] = useState(true);
  const [displayTotal, setDisplayTotal] = useState<number | null>(null);
  const pausedRef = useRef(false);
  const suppressUntilRef = useRef(0);
  const lastPositionRef = useRef(0);
  const clockRef = useRef<{ bookKey: string; sessionId?: string }>({ bookKey });
  const seekGeneration = useRef(0);

  const refresh = useCallback(() => {
    const next = onGetPlaybackInfo();
    const changed = clockRef.current.bookKey !== bookKey ||
      clockRef.current.sessionId !== next?.sessionId;
    if (changed) {
      clockRef.current = { bookKey, sessionId: next?.sessionId };
      seekGeneration.current++;
      pausedRef.current = false;
      suppressUntilRef.current = 0;
      lastPositionRef.current = 0;
      setInfo(null);
      setDisplayTotal(null);
    }
    if (pausedRef.current || Date.now() < suppressUntilRef.current) return;
    if (!next) {
      // Keep the last-known values rendered (stale) across chapter
      // transitions and while the lazy timeline builds — no row blink.
      setStale(true);
      return;
    }
    let position = next.position;
    if (
      next.sessionId === undefined && position < lastPositionRef.current &&
      lastPositionRef.current - position < MONOTONIC_SLACK_SEC
    ) {
      position = lastPositionRef.current;
    }
    lastPositionRef.current = position;
    setInfo({ ...next, position });
    setStale(false);
    // Quantize the displayed total: only follow estimate drift when it moves
    // by more than 2%, so the chapter length reads stable, not twitchy.
    setDisplayTotal((prev) =>
      changed || next.sessionId !== undefined || prev === null ||
      Math.abs(next.duration - prev) / prev > 0.02 ? next.duration : prev,
    );
  }, [bookKey, onGetPlaybackInfo]);

  useEffect(() => {
    refresh();
    const handleClockChange = (event: CustomEvent) => {
      if (event.detail?.bookKey === bookKey) refresh();
    };
    const handlePosition = (event: CustomEvent) => {
      if (event.detail?.kind === 'sentence') handleClockChange(event);
    };
    eventDispatcher.on('tts-playback-info-change', handleClockChange);
    if (isEink) eventDispatcher.on('tts-position', handlePosition);
    const interval = isEink ? undefined : setInterval(refresh, 1000);
    return () => {
      eventDispatcher.off('tts-playback-info-change', handleClockChange);
      if (isEink) eventDispatcher.off('tts-position', handlePosition);
      clearInterval(interval);
    };
  }, [refresh, isEink, bookKey]);

  const setRefreshPaused = useCallback((paused: boolean) => {
    pausedRef.current = paused;
  }, []);

  // Optimistic seek: land on the target immediately and hold it while the
  // seek resolves. Returns a rollback for the failure path so a silent
  // snap-back never happens — the caller restores visibly and says why.
  const applySeek = useCallback((seconds: number) => {
    const previous = lastPositionRef.current;
    const generation = ++seekGeneration.current;
    suppressUntilRef.current = clockRef.current.sessionId === undefined
      ? Date.now() + SEEK_SUPPRESS_MS : 0;
    lastPositionRef.current = seconds;
    setInfo((prev) => (prev ? { ...prev, position: seconds } : prev));
    return () => {
      if (generation !== seekGeneration.current) return;
      suppressUntilRef.current = 0;
      lastPositionRef.current = previous;
      setInfo((prev) => (prev ? { ...prev, position: previous } : prev));
    };
  }, []);

  const total = displayTotal ?? info?.duration ?? 0;
  return {
    ready: info !== null && total > 0,
    stale,
    position: info?.position ?? 0,
    total,
    measuredFraction: info?.measuredFraction ?? 0,
    sessionId: info?.sessionId,
    refresh,
    setRefreshPaused,
    applySeek,
  };
};
