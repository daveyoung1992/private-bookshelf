import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronLeft, Users } from 'lucide-react';
import TTSPlayPauseButton from '@/app/reader/components/tts/TTSPlayPauseButton';
import { VoiceCatalog } from '@/components/privateBookshelf/VoiceCatalog';
import { useTranslation } from '@/hooks/useTranslation';
import { PrivateBookshelfApi } from '@/services/privateBookshelf/api';
import { loadHostConfig } from '@/services/privateBookshelf/config';
import { cancelPreview, playPreview } from '@/services/privateBookshelf/previewAudio';
import { BOOK_CAST_VOICE } from '@/services/privateBookshelf/PrivateBookshelfTTSClient';
import { loadSession, saveSession } from '@/services/privateBookshelf/session';
import type { TTSVoicesGroup } from '@/services/tts';

// Keep the preview bound to the login that opened this catalog, including across token rotation.
function previewApi() {
  const host = loadHostConfig();
  let login = loadSession();
  if (!host || !login) return null;
  const session = () => {
    if (!login || loadHostConfig()?.baseUrl !== host.baseUrl) return null;
    const current = loadSession();
    if (!current) return null;
    return login.loginId ? (current.loginId === login.loginId ? current : null)
      : (current.refreshToken === login.refreshToken ? current : null);
  };
  return new PrivateBookshelfApi({
    host, session,
    onSessionRefreshed(next) {
      if (!session()) throw new Error('Session changed');
      saveSession(next);
      login = next;
    },
  });
}

type ReaderVoicePickerProps = {
  groups: TTSVoicesGroup[] | null;
  current: string;
  recent: string[];
  autoFocus: boolean;
  isPlaying: boolean;
  isWaiting?: boolean;
  onTogglePlay: () => void;
  onBack: () => void;
  onConfirm: (id: string, language: string, resume: boolean) => Promise<void>;
};

export function ReaderVoicePicker({
  groups, current, recent, autoFocus, isPlaying, isWaiting, onTogglePlay, onBack, onConfirm,
}: ReaderVoicePickerProps) {
  const _ = useTranslation();
  const title = useRef<HTMLHeadingElement>(null);
  const [api] = useState(previewApi);
  const [error, setError] = useState('');
  const [choice, setChoice] = useState(current);
  const [applying, setApplying] = useState(false);
  const [borrowedPlayback, setBorrowedPlayback] = useState(false);
  const narrationActive = useRef(false);
  narrationActive.current = isPlaying || !!isWaiting;
  const [loadingId, setLoadingId] = useState('');
  const [playingId, setPlayingId] = useState('');
  const preview = useRef<AbortController | null>(null);
  const catalog = useMemo(() => (groups ?? []).flatMap((group) => {
    const [provider] = group.id.split(':');
    return group.voices.map((voice) => ({
      id: voice.id, label: voice.name, language: voice.lang, provider, gender: voice.gender,
      kind: provider === 'group' ? 'group' : 'voice', disabled: group.disabled || voice.disabled,
    }));
  }), [groups]);
  const chosen = catalog.find((voice) => voice.id === choice);
  const cast = catalog.find((voice) => voice.id === BOOK_CAST_VOICE);
  const voices = useMemo(() => catalog.filter((voice) => voice.id !== BOOK_CAST_VOICE), [catalog]);

  useEffect(() => {
    if (!autoFocus) title.current?.focus({ preventScroll: true });
    // On mobile the keyboard can shrink and pan only the visual viewport.
    const dialog = title.current?.closest('dialog');
    const viewport = window.visualViewport;
    if (!dialog || !viewport) return;
    const resize = () => {
      dialog.style.height = `${viewport.height}px`;
      dialog.style.top = `${viewport.offsetTop}px`;
    };
    resize();
    viewport.addEventListener('resize', resize);
    viewport.addEventListener('scroll', resize);
    return () => {
      viewport.removeEventListener('resize', resize);
      viewport.removeEventListener('scroll', resize);
      dialog.style.removeProperty('height');
      dialog.style.removeProperty('top');
    };
  }, [autoFocus]);

  useEffect(() => () => preview.current?.abort(), []);
  const stopPreview = () => {
    preview.current?.abort();
    preview.current = null;
    setLoadingId('');
    setPlayingId('');
    setBorrowedPlayback(false);
  };
  const audition = async (id: string) => {
    if (applying || !voices.some((voice) => voice.id === id && !voice.disabled)) return;
    stopPreview();
    setError('');
    if (id === playingId || id === loadingId) return;
    const controller = new AbortController();
    preview.current = controller;
    const { signal } = controller;
    const finish = (failed: boolean) => {
      if (signal.aborted) return;
      stopPreview();
      if (failed) setError('试听失败，请稍后重试。');
    };
    setLoadingId(id);
    try {
      if (!api) throw new Error('No session');
      const { audio, contentType } = await api.speak({
        text: '这是私有书架的语音试听。', voiceId: id, signal,
      });
      if (signal.aborted) return;
      const player = new Audio();
      const url = URL.createObjectURL(new Blob([audio], { type: contentType }));
      signal.addEventListener('abort', () => {
        player.onended = player.onpause = player.onerror = null;
        player.pause();
        player.removeAttribute('src');
        URL.revokeObjectURL(url);
      }, { once: true });
      player.onended = () => finish(false);
      player.onerror = () => finish(true);
      player.src = url;
      // Synthesis may take seconds. Capture the intent just as the preview
      // borrows the output, not when the request was issued.
      setBorrowedPlayback(narrationActive.current);
      await playPreview(player);
      if (signal.aborted) return;
      // playPreview may dispatch pause when play() rejects. Let the catch
      // report that failure before treating pauses as normal completion.
      player.onpause = () => finish(false);
      setLoadingId('');
      setPlayingId(id);
    } catch {
      finish(true);
    }
  };

  const toggleNarration = () => {
    cancelPreview();
    stopPreview();
    // A manual pause while previewing only needs to revoke the automatic resume.
    if (!borrowedPlayback || narrationActive.current) onTogglePlay();
  };

  const choose = (id: string) => {
    if (applying) return;
    setError('');
    setChoice(id);
  };

  const confirm = async () => {
    if (!chosen || chosen.disabled || applying) return;
    // Revoke the preview's resume before pause can start the previous voice.
    cancelPreview();
    stopPreview();
    setApplying(true);
    setError('');
    try {
      await onConfirm(chosen.id, chosen.language, borrowedPlayback);
    } catch {
      setApplying(false);
      setChoice(current);
      setError('音色切换失败，已保留原音色。');
    }
  };

  return (
    <div className='flex h-full min-h-0 w-full flex-col gap-2 text-[color:var(--player-ink)] [&_.pbs-voice-catalog]:!max-h-none'
      onKeyDownCapture={(event) => {
        if (event.key !== 'Escape') return;
        event.stopPropagation();
        if (!event.nativeEvent.isComposing && !applying) onBack();
      }}>
      <div className='flex shrink-0 items-center gap-2'>
        <button type='button' className='btn btn-circle btn-ghost -ms-2 size-11' aria-label={_('Go Back')}
          disabled={applying} onClick={onBack}>
          <ChevronLeft size={23} className='rtl:rotate-180' />
        </button>
        <h2 ref={title} tabIndex={-1} className='min-w-0 flex-1 truncate text-base font-bold outline-none'>
          切换朗读音色
        </h2>
        <TTSPlayPauseButton bookshelf className='btn btn-circle size-11 border-0 bg-[#106552] text-white shadow-none'
          isPlaying={isPlaying || borrowedPlayback} isWaiting={isWaiting} iconSize={24}
          onTogglePlay={toggleNarration} />
      </div>
      {error && <p role='alert' className='text-sm text-red-800'>{error}</p>}
      {groups === null ? <p role='status'>{_('Loading…')}</p> : !catalog.length ? (
        <p role='status'>暂无可用音色。</p>
      ) : (
        <VoiceCatalog voices={voices} current={current} value={choice} recent={recent}
          onSelect={choose} onPreview={audition} autoFocus={autoFocus}
          playingId={playingId} loadingId={loadingId} searchLabel='搜索音色、语言或供应商'>
          {cast && (
            <button type='button' data-voice-id={cast.id} aria-label={cast.label}
              aria-pressed={choice === cast.id} disabled={cast.disabled || applying}
              className='btn btn-ghost h-auto w-full justify-start gap-3 rounded-xl bg-[var(--player-wash)] px-3 py-3 text-[color:var(--player-accent)]'
              onClick={() => choose(cast.id)}>
              <Users size={22} />{cast.label}
              {current === cast.id && <span className='text-xs'>当前</span>}
              {choice === cast.id && <Check className='ms-auto' size={20} />}
            </button>
          )}
        </VoiceCatalog>
      )}
      {catalog.length > 0 && (
        <div className='flex shrink-0 items-center gap-3 border-t border-[var(--player-line)] py-2'>
          <span role='status' className='min-w-0 flex-1 truncate text-sm'>
            {applying ? '正在切换音色…' : chosen ? `${choice === current ? '当前' : '待选'} · ${chosen.label}` : '请选择音色'}
          </span>
          <button type='button' className='btn min-h-11 rounded-xl border-0 bg-[#106552] px-5 text-white shadow-none'
            disabled={!chosen || chosen.disabled || applying} onClick={confirm}>应用音色</button>
        </div>
      )}
    </div>
  );
}
