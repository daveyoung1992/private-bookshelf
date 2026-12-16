import { Button } from '@headlessui/react';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type { TtsBilling } from '@/services/privateBookshelf';
import { playPreview } from '@/services/privateBookshelf/previewAudio';
import { aiError } from './AdminAiState';

export const ttsBillingLabel = { auto: '自动识别', plan: '套餐', payg: '按量' } satisfies Record<TtsBilling, string>;

const tabs = [
  ['speech', '供应商'],
  ['voice-groups', '音色与分组'],
  ['tts-usage', '用量'],
] as const;

export function AdminTtsTabs({ current }: { current: typeof tabs[number][0] }) {
  return <nav className='pbs-admin-toolbar' aria-label='TTS 管理' style={{ marginBottom: 16 }}>
    {tabs.map(([route, label]) => <a key={route} href={`#${route}`} aria-current={current === route ? 'location' : undefined}
      className={`pbs-admin-button${current === route ? ' primary' : ''}`}>{label}</a>)}
  </nav>;
}

export function ttsAccountHref(id: string) {
  return `#speech/account/${encodeURIComponent(id)}`;
}

export function ttsGroupHref(id: string) {
  return `#voice-groups/edit/${encodeURIComponent(id)}`;
}

export function AdminTtsFeedback({ error, notice, loading, disabled, retry }: {
  error?: string;
  notice?: string;
  loading?: boolean;
  disabled?: boolean;
  retry?: () => void;
}) {
  return <div className='pbs-admin-feedback'>
    {error && <p role='alert' className='pbs-admin-message error'>{error}</p>}
    {notice && <p role='status' className='pbs-admin-message'>{notice}</p>}
    {loading && <p role='status'>正在读取 TTS 管理数据…</p>}
    {error && retry && <button type='button' className='pbs-admin-button' disabled={disabled || loading}
      onClick={retry}>重新读取</button>}
  </div>;
}

type PreviewRequest = (signal: AbortSignal) => Promise<Blob>;
export type PreviewPhase = 'loading' | 'playing' | 'ready';
export type PreviewStatus = { id: string; phase: PreviewPhase };
type PreviewClip = { id: string; controller: AbortController; retry?: () => void };

export function usePreviewClip() {
  const [active, setActive] = useState<PreviewStatus>();
  const [error, setError] = useState('');
  const clip = useRef<PreviewClip | null>(null);

  const release = useCallback(() => {
    const previous = clip.current;
    clip.current = null;
    previous?.controller.abort();
  }, []);
  useEffect(() => release, [release]);

  const stop = useCallback(() => {
    release();
    setActive(undefined);
    setError('');
  }, [release]);

  function toggle(id: string, request: PreviewRequest, options?: {
    requestError?: (failure: unknown) => string;
    onPlayback?: (active: boolean) => void;
  }) {
    if (clip.current?.id === id) {
      if (clip.current.retry) clip.current.retry();
      else stop();
      return;
    }
    stop();
    const controller = new AbortController();
    const { signal } = controller;
    const current: PreviewClip = { id, controller };
    clip.current = current;
    setActive({ id, phase: 'loading' });

    function finish(message = '') {
      if (signal.aborted) return;
      stop();
      setError(message);
    }

    async function load() {
      try {
        const blob = await request(signal);
        if (signal.aborted) return;
        if (!blob.size) throw new Error('empty preview');
        const player = new Audio();
        player.setAttribute('playsinline', '');
        player.setAttribute('webkit-playsinline', '');
        const url = URL.createObjectURL(blob);
        player.src = url;
        let borrowing = false;
        const releasePlayback = () => {
          if (borrowing) options?.onPlayback?.(false);
          borrowing = false;
        };
        signal.addEventListener('abort', () => {
          player.onended = player.onpause = player.onerror = null;
          player.pause();
          // A pending or rejected play may never emit pause. Release its narration lease too.
          player.dispatchEvent(new Event('abort'));
          player.removeAttribute('src');
          URL.revokeObjectURL(url);
          releasePlayback();
        }, { once: true });
        player.onended = () => finish();
        player.onerror = () => finish('浏览器无法播放此试听音频。');

        async function play() {
          current.retry = undefined;
          setError('');
          setActive({ id, phase: 'loading' });
          borrowing = true;
          options?.onPlayback?.(true);
          try {
            await playPreview(player);
            if (signal.aborted) return;
            player.onpause = () => finish();
            setActive({ id, phase: 'playing' });
          } catch (failure) {
            if (signal.aborted) return;
            releasePlayback();
            if (failure instanceof DOMException && failure.name === 'NotAllowedError') {
              // Safari can require a fresh gesture after the synthesis request.
              current.retry = () => void play();
              setActive({ id, phase: 'ready' });
              setError('请再次轻点试听按钮，播放已生成的音频。');
            } else {
              finish('试听失败，请稍后重试。');
            }
          }
        }
        await play();
      } catch (failure) {
        if (!signal.aborted) finish(options?.requestError?.(failure) ?? '试听失败，请稍后重试。');
      }
    }
    void load();
  }

  function retry() { clip.current?.retry?.(); }

  return { active, error, toggle, stop, retry,
    loadingId: active?.phase === 'loading' ? active.id : '',
    playingId: active?.phase === 'playing' ? active.id : '',
  };
}

export function AdminTtsPreviewButton({ phase, label, idle = '试听', disabled, onClick }: {
  phase?: PreviewPhase;
  label: string;
  idle?: string;
  disabled?: boolean;
  onClick: () => void;
}) {
  const stopping = phase === 'loading' || phase === 'playing';
  return <Button type='button' className='pbs-admin-button' disabled={disabled && !phase}
    aria-busy={phase === 'loading'} aria-pressed={phase === 'playing'}
    aria-label={`${stopping ? '停止试听' : phase === 'ready' ? '播放试听' : '试听'} ${label}`}
    onClick={onClick}>
    {phase === 'loading' ? '生成中 · 停止' : phase === 'playing' ? '试听中 · 停止'
      : phase === 'ready' ? '播放试听' : idle}
  </Button>;
}

export function AdminTtsPreviewPlayer({ children }: {
  children: (toggle: (id: string, label: string, request: PreviewRequest) => void, active?: PreviewStatus) => ReactNode;
}) {
  const preview = usePreviewClip();
  const [label, setLabel] = useState('');
  const { active, error } = preview;

  return <>
    {(active || error) && <div className='pbs-admin-toolbar' aria-label='固定试听'>
      {active && <>
        <span role='status'>{label} · {active.phase === 'loading' ? '正在生成试听…'
          : active.phase === 'playing' ? '正在试听' : '可播放'}</span>
        {active.phase === 'ready' && <Button type='button' className='pbs-admin-button' onClick={preview.retry}>播放试听</Button>}
        <Button type='button' className='pbs-admin-button' onClick={preview.stop}>停止试听</Button>
      </>}
      {error && <p role='alert' className='pbs-admin-message error'>{error}</p>}
    </div>}
    {children((id, name, request) => {
      setLabel(name);
      preview.toggle(id, request, {
        requestError: (failure) => aiError(failure, '试听未完成，请核对音色和供应商状态后重试。'),
      });
    }, active)}
  </>;
}
