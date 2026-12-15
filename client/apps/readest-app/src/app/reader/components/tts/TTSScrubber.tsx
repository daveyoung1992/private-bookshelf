import clsx from 'clsx';
import { ChangeEvent, useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from '@/hooks/useTranslation';
import { formatPlaybackTime } from '@/utils/time';
import { eventDispatcher } from '@/utils/event';
import { TTSPlaybackInfo, usePlaybackInfo } from './usePlaybackInfo';

type TTSScrubberProps = {
  bookKey: string;
  isEink: boolean;
  onSeek: (seconds: number) => Promise<void>;
  onSeekPreview?: (seconds: number) => void;
  onGetPlaybackInfo: () => TTSPlaybackInfo | null;
};

// Interactive chapter scrubber: elapsed / track / -remaining. The track is an
// inline three-stop gradient — played (solid), buffered/prefetched (mid), rest
// (faint) — YouTube-style; `.tts-scrubber` in globals.css blanks the native
// track so the gradient IS the track.
const TTSScrubber = ({
  bookKey,
  isEink,
  onSeek,
  onSeekPreview,
  onGetPlaybackInfo,
}: TTSScrubberProps) => {
  const _ = useTranslation();
  const playback = usePlaybackInfo({ bookKey, isEink, onGetPlaybackInfo });
  const [dragValue, setDragValue] = useState<number | null>(null);
  const gesture = useRef<{ value: number; sessionId?: string } | null>(null);
  const cancelled = useRef(false);
  const keyboardCommit = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const previewTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const lastPreview = useRef(-Infinity);
  const { refresh, setRefreshPaused, sessionId } = playback;

  const clearGesture = useCallback(() => {
    clearTimeout(keyboardCommit.current);
    clearTimeout(previewTimer.current);
    keyboardCommit.current = undefined;
    previewTimer.current = undefined;
    lastPreview.current = -Infinity;
    gesture.current = null;
    setRefreshPaused(false);
  }, [setRefreshPaused]);

  const cancelGesture = useCallback(() => {
    if (gesture.current) cancelled.current = true;
    clearGesture();
    setDragValue(null);
    refresh();
  }, [clearGesture, refresh]);

  useEffect(() => {
    cancelGesture();
    window.addEventListener('blur', cancelGesture);
    return () => {
      window.removeEventListener('blur', cancelGesture);
      if (gesture.current) cancelled.current = true;
      clearGesture();
    };
  }, [bookKey, sessionId, cancelGesture, clearGesture, onSeekPreview]);

  const commitSeek = () => {
    const target = gesture.current;
    if (!target) return;
    const current = onGetPlaybackInfo();
    if (!current || current.sessionId !== target.sessionId) {
      cancelGesture();
      return;
    }
    clearGesture();
    setDragValue(null);
    const rollback = playback.applySeek(target.value);
    void onSeek(target.value).then(() => {
      if (target.sessionId !== undefined) refresh();
    }).catch(() => {
      rollback();
      refresh();
      void eventDispatcher.dispatch('toast', { message: _('Failed to seek'), type: 'error' });
    });
  };

  const handleChange = (e: ChangeEvent<HTMLInputElement>) => {
    if (cancelled.current) return;
    const value = parseFloat(e.target.value);
    if (gesture.current && gesture.current.sessionId !== sessionId) {
      cancelGesture();
      return;
    }
    gesture.current = { value, sessionId };
    setDragValue(value);
    setRefreshPaused(true);
    if (sessionId !== undefined || !onSeekPreview || previewTimer.current !== undefined) return;
    const preview = () => {
      previewTimer.current = undefined;
      if (!gesture.current) return;
      lastPreview.current = Date.now();
      onSeekPreview(gesture.current.value);
    };
    const remaining = 100 - (Date.now() - lastPreview.current);
    if (remaining <= 0) preview();
    else previewTimer.current = setTimeout(preview, remaining);
  };

  const handleKeyUp = () => {
    if (!gesture.current) return;
    clearTimeout(keyboardCommit.current);
    keyboardCommit.current = setTimeout(commitSeek, 500);
  };

  const { ready, stale, total, measuredFraction } = playback;
  const position = Math.min(dragValue ?? playback.position, total);
  const forceHours = total >= 3600;
  const elapsedLabel = ready ? formatPlaybackTime(position, forceHours) : '--:--';
  const remainingLabel = ready
    ? `-${formatPlaybackTime(Math.max(total - position, 0), forceHours)}`
    : '--:--';
  const playedPct = ready && total > 0 ? Math.min((position / total) * 100, 100) : 0;
  const bufferedPct = ready ? Math.max(playedPct, Math.min(measuredFraction, 1) * 100) : 0;

  return (
    <div dir='ltr' className={clsx('flex w-full items-center gap-2 py-1', stale && 'opacity-60')}>
      <span className='min-w-9 text-center text-xs tabular-nums'>{elapsedLabel}</span>
      <input
        className='tts-scrubber text-base-content min-w-0 grow'
        type='range'
        min={0}
        max={total || 1}
        step={sessionId === undefined ? 1 : 0.1}
        value={position}
        disabled={!ready || stale}
        onChange={handleChange}
        onPointerDown={(event) => {
          if (keyboardCommit.current !== undefined) cancelGesture();
          cancelled.current = false;
          event.currentTarget.setPointerCapture?.(event.pointerId);
        }}
        onPointerUp={commitSeek}
        onTouchStart={() => { cancelled.current = false; }}
        onTouchEnd={commitSeek}
        onPointerCancel={cancelGesture}
        onTouchCancel={cancelGesture}
        onLostPointerCapture={cancelGesture}
        onBlur={cancelGesture}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            cancelGesture();
            return;
          }
          cancelled.current = false;
          clearTimeout(keyboardCommit.current);
          keyboardCommit.current = undefined;
        }}
        onKeyUp={handleKeyUp}
        style={{
          background: `linear-gradient(to right, currentColor 0% ${playedPct}%, color-mix(in srgb, currentColor 40%, transparent) ${playedPct}% ${bufferedPct}%, color-mix(in srgb, currentColor 15%, transparent) ${bufferedPct}% 100%)`,
        }}
        aria-label={_('Chapter progress')}
        aria-valuetext={_('{{elapsed}} of {{total}}', {
          elapsed: elapsedLabel,
          total: ready ? formatPlaybackTime(total, forceHours) : '--:--',
        })}
      />
      <span className='min-w-10 text-center text-xs tabular-nums'>{remainingLabel}</span>
    </div>
  );
};

export default TTSScrubber;
