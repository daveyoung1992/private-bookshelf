import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { TtsBilling } from '@/services/privateBookshelf';
import { playPreview, trackPreview } from '@/services/privateBookshelf/previewAudio';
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

export function AdminTtsPreviewPlayer({ children }: {
  children: (preview: (label: string, request: (signal: AbortSignal) => Promise<Blob>) => void, busy: boolean) => ReactNode;
}) {
  const pending = useRef<AbortController | null>(null);
  const objectUrl = useRef('');
  const audio = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState<{ label: string; url: string }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => () => {
    pending.current?.abort();
    if (objectUrl.current) URL.revokeObjectURL(objectUrl.current);
  }, []);

  useEffect(() => {
    if (playing && audio.current) void playPreview(audio.current).catch(() => undefined);
  }, [playing]);

  async function preview(label: string, request: (signal: AbortSignal) => Promise<Blob>) {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    audio.current?.pause();
    if (objectUrl.current) URL.revokeObjectURL(objectUrl.current);
    objectUrl.current = '';
    setPlaying(undefined);
    setError('');
    setBusy(true);
    try {
      const clip = await request(controller.signal);
      if (controller.signal.aborted) return;
      if (!clip.size) throw new Error('empty preview');
      const url = URL.createObjectURL(clip);
      objectUrl.current = url;
      setPlaying({ label, url });
    } catch (failure) {
      if (!controller.signal.aborted) setError(aiError(failure, '试听未完成，请核对音色和供应商状态后重试。'));
    } finally {
      pending.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  return <>
    {(busy || playing || error) && <section className='pbs-admin-panel pbs-admin-stack' aria-label='固定试听'
      style={{ position: 'sticky', top: 8, zIndex: 1, marginBottom: 16 }}>
      {busy && <p role='status'>正在生成固定试听片段…</p>}
      {error && <p role='alert' className='pbs-admin-message error'>{error}</p>}
      {playing && <>
        <p role='status'>{playing.label}的固定试听片段已就绪。</p>
        <audio ref={audio} onPlay={event => trackPreview(event.currentTarget)} src={playing.url} controls aria-label={`${playing.label}的试听音频`}
          style={{ maxWidth: '100%' }} onError={() => setError('浏览器无法播放此试听音频。')} />
      </>}
    </section>}
    {children((label, request) => void preview(label, request), busy)}
  </>;
}
