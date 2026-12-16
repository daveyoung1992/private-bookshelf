import { Button, Disclosure, DisclosureButton, DisclosurePanel } from '@headlessui/react';
import { AudioLines, ChevronRight, CircleUserRound, CodeXml, Headphones, LayoutGrid, LogOut, Server } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { Capabilities, PrivateBookshelfApi, PublicUser, Voice } from '@/services/privateBookshelf';
import { expandNowPlaying } from '@/services/privateBookshelf/playbackNavigation';
import { playPreview } from '@/services/privateBookshelf/previewAudio';
import { VoiceCatalog } from './VoiceCatalog';
import { SourceLink } from './SourceLink';
import s from './Shelf.module.css';

export function ShelfAccountLinks({ ready, admin, sourceUrl, onLogout }: {
  ready: boolean;
  admin: boolean;
  sourceUrl: string | null;
  onLogout: () => void;
}) {
  return <>
    {ready && admin && <a className={s['service']} aria-label='后台管理（书籍 / 用户）' href='/readest/admin.html'>
      <LayoutGrid /><span>后台管理<small>书库、任务、成员与服务配置</small></span><ChevronRight size={18} />
    </a>}
    <div className={s['service']}><CodeXml /><SourceLink url={sourceUrl} /></div>
    {ready && <Button className={`${s['service']} ${s['error']}`} aria-label='退出登录' onClick={onLogout}>
      <LogOut /><span>退出登录<small>退出后会停止当前朗读。</small></span>
    </Button>}
  </>;
}

type SettingsProps = {
  api: PrivateBookshelfApi | null;
  user: PublicUser | null;
  capabilities: Capabilities | null;
  connectionError: string;
  hostForm: ReactNode;
  hasPlayer: boolean;
  onClose: () => void;
  children: ReactNode;
};

export function ShelfSettings({ api, user, capabilities, connectionError, hostForm, hasPlayer, onClose, children }: SettingsProps) {
  return <>
    {user && <div className={s['account']}>
      <CircleUserRound size={34} />
      <span>{user.display_name || user.username}<small>当前登录账号 · {user.username}</small></span>
      {hasPlayer && <Button className={s['secondary']} onClick={() => {
        onClose();
        expandNowPlaying();
      }}><Headphones size={18} />打开播放器</Button>}
    </div>}
    <h3>书架服务</h3>
    <Disclosure defaultOpen={!api || !!connectionError}>
      <DisclosureButton className={s['service']}>
        <Server /><span>连接与诊断<small>查看连接状态与后台地址</small></span><ChevronRight size={18} />
      </DisclosureButton>
      <DisclosurePanel className={s['panel']}>
        {hostForm}
        {api && <small>保存不同的后台地址后需要重新登录。</small>}
        {connectionError && <p className={s['error']} role='status'>{connectionError}</p>}
        {capabilities && <p role='status'>已连接 {capabilities.name} · API {capabilities.api_version} · TTS {capabilities.capabilities.tts_provider}</p>}
      </DisclosurePanel>
    </Disclosure>
    {api && <Disclosure defaultOpen>
      <DisclosureButton className={s['service']}>
        <AudioLines /><span>音色试听<small>按语言、性别浏览可用音色</small></span><ChevronRight size={18} />
      </DisclosureButton>
      <DisclosurePanel className={s['panel']}><ShelfVoices api={api} /></DisclosurePanel>
    </Disclosure>}
    {children}
  </>;
}



function ShelfVoices({ api }: { api: PrivateBookshelfApi }) {
  const [voices, setVoices] = useState<Voice[]>([]);
  const [status, setStatus] = useState('');
  const [previewError, setPreviewError] = useState('');

  const [activeId, setActiveId] = useState('');
  const preview = useRef<AbortController | null>(null);

  useEffect(() => {
    let active = true;
    setVoices([]);
    setStatus('正在读取音色…');
    setActiveId('');
    setPreviewError('');
    api.voices().then((result) => {
      if (!active) return;
      setVoices(result);
      setStatus('');
    }).catch(() => {
      if (active) setStatus('无法读取音色目录，请重新打开设置重试。');
    });
    return () => {
      active = false;
      preview.current?.abort();
    };
  }, [api]);

  const onPreview = async (voice: Voice) => {
    preview.current?.abort();
    if (activeId === voice.id) {
      setActiveId('');
      return;
    }
    const controller = new AbortController();
    preview.current = controller;
    const { signal } = controller;
    setPreviewError('');
    setActiveId(voice.id);
    const failed = () => {
      if (signal.aborted) return;
      setActiveId('');
      setPreviewError('试听失败，请稍后重试。');
    };
    try {
      const { audio, contentType } = await api.speak({
        text: '这是私有书架的语音试听。', voiceId: voice.id, signal,
      });
      if (signal.aborted) return;
      const url = URL.createObjectURL(new Blob([audio], { type: contentType }));
      const player = new Audio(url);
      const cleanup = () => {
        signal.removeEventListener('abort', stop);
        player.onpause = player.onended = player.onerror = null;
        URL.revokeObjectURL(url);
        if (!signal.aborted) setActiveId('');
      };
      const stop = () => { player.pause(); cleanup(); };
      signal.addEventListener('abort', stop, { once: true });
      player.onpause = player.onended = cleanup;
      player.onerror = () => { cleanup(); failed(); };
      try {
        await playPreview(player);
      } catch (error) {
        cleanup();
        throw error;
      }
    } catch {
      failed();
    }
  };

  const audition = (id: string) => {
    const voice = voices.find(item => item.id === id);
    if (voice?.enabled) void onPreview(voice);
  };
  return <>
    <small>仅试听，不更改正在朗读的音色。试听会消耗用量。</small>
    {status && <p role='status'>{status}</p>}
    {previewError && <p className={s['error']} role='alert'>{previewError}</p>}
    {!status && <div className={s['voices']}>
      <VoiceCatalog mode='audition' voices={voices.filter(v => v.enabled)} autoFocus={false}
        current='' value='' playingId={activeId} onSelect={audition} onPreview={audition} />
    </div>}
  </>;
}
