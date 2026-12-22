import { Button, Disclosure, DisclosureButton, DisclosurePanel } from '@headlessui/react';
import { AudioLines, ChevronRight, CircleUserRound, Headphones, Info, LayoutGrid, LogOut, Server, ShieldCheck } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import type { Capabilities, PrivateBookshelfApi, PublicUser, Voice } from '@/services/privateBookshelf';
import { expandNowPlaying } from '@/services/privateBookshelf/playbackNavigation';
import { usePreviewClip } from './AdminTtsUi';
import { VoiceCatalog } from './VoiceCatalog';
import { SourceLink } from './SourceLink';
import AccountSecurity from './AccountSecurity';
import s from './Shelf.module.css';

export function ShelfAccountLinks({ ready, admin, onLogout }: {
  ready: boolean;
  admin: boolean;
  onLogout: () => void;
}) {
  return <>
    {/* Admin entry exists only for admins — absent, not disabled, for members. */}
    {ready && admin && <a className={s['service']} aria-label='管理后台（书籍 / 用户）' href='/readest/admin.html'>
      <LayoutGrid /><span>管理后台<small>书库、任务、成员与服务配置</small></span><ChevronRight size={18} />
    </a>}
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
  security?: 'setup' | 'verified' | null;
  onClose: () => void;
  children: ReactNode;
};

export function ShelfSettings({ api, user, capabilities, connectionError, hostForm, hasPlayer, security, onClose, children }: SettingsProps) {
  return <>
    {user && <div className={s['account']}>
      <CircleUserRound size={34} />
      <span>{user.display_name || user.username}<small>当前登录账号 · {user.username}</small></span>
      <span className={s['badge']}>{user.role === 'admin' ? '管理员' : '成员'}</span>
      {hasPlayer && <Button className={s['secondary']} onClick={() => {
        onClose();
        expandNowPlaying();
      }}><Headphones size={18} />打开播放器</Button>}
    </div>}
    {api && <Disclosure key={security ?? 'settings'} defaultOpen={!!security}>
      <DisclosureButton className={s['service']}>
        <ShieldCheck /><span>账号与安全<small>登录方式、会话与登录记录</small></span><ChevronRight size={18} />
      </DisclosureButton>
      <DisclosurePanel className={s['panel']}>
        <AccountSecurity api={api} verified={security === 'verified'} onClose={onClose} />
      </DisclosurePanel>
    </Disclosure>}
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
    {api && <Disclosure key={security ? 'closed' : 'voices'} defaultOpen={!security}>
      <DisclosureButton className={s['service']}>
        <AudioLines /><span>音色试听<small>按语言、性别浏览可用音色</small></span><ChevronRight size={18} />
      </DisclosureButton>
      <DisclosurePanel className={s['panel']}><ShelfVoices api={api} /></DisclosurePanel>
    </Disclosure>}
    <Disclosure>
      <DisclosureButton className={s['service']}>
        <Info /><span>关于私有书架<small>应用信息、开源组件与开发背景</small></span><ChevronRight size={18} />
      </DisclosureButton>
      <DisclosurePanel className={s['panel']}>
        <div className={s['about']}>
          <p>私有书架是自托管的私人书库：把自己拥有或已获授权的书放在自己的服务器上，在线阅读，并可按角色多音色听书。它面向家庭与私人账号，不提供公共书店、书源订阅或第三方阅读器配置；听书的供应商凭据只保存在服务端，客户端不做配置。</p>
          <p>服务端为 Node.js + SQLite，持有书库、权限、阅读进度、章节人物分析与共享配音；人物识别与对白归属在服务端按章处理。客户端是固定版本的 Reader-only fork（源自 Readest 阅读器），以 Web / PWA 为第一平台，移动端交互按原生应用的习惯设计：播放器归根视图、与底部栏融合，底栏内容随所在作用域切换。</p>
          <p>主要开源组件：Next.js / React、Tailwind CSS / daisyUI、Lucide 图标、Headless UI；foliate-js（MIT）负责电子书渲染，simplecc-wasm（MIT）负责简繁转换，js-mdict（AGPL-3.0-only）负责词典。完整来源与许可见仓库 NOTICE.md 与 client/PROVENANCE.md。</p>
          <p>本项目整体以 AGPL-3.0-only 发布。向远程用户提供网络交互的实例必须展示对应源码入口：</p>
          <SourceLink url={capabilities?.source_url ?? null} />
        </div>
      </DisclosurePanel>
    </Disclosure>
    {children}
  </>;
}



function ShelfVoices({ api }: { api: PrivateBookshelfApi }) {
  const [voices, setVoices] = useState<Voice[]>([]);
  const [status, setStatus] = useState('');
  const { error, loadingId, playingId, toggle, stop } = usePreviewClip();

  useEffect(() => {
    let active = true;
    setVoices([]);
    setStatus('正在读取音色…');
    stop();
    api.voices().then((result) => {
      if (!active) return;
      setVoices(Array.isArray(result) ? result : []);
      setStatus('');
    }).catch(() => {
      if (active) setStatus('无法读取音色目录，请重新打开设置重试。');
    });
    return () => { active = false; };
  }, [api, stop]);

  const audition = (id: string) => {
    if (!voices.some((voice) => voice.id === id && voice.enabled)) return;
    toggle(id, async (signal) => {
      const { audio, contentType } = await api.speak({
        text: '这是私有书架的语音试听。', voiceId: id, signal,
      });
      return new Blob([audio], { type: contentType });
    });
  };
  return <>
    <small>仅试听，不更改正在朗读的音色。试听会消耗用量。</small>
    {status && <p role='status'>{status}</p>}
    {error && <p className={s['error']} role='alert'>{error}</p>}
    {!status && <div className={s['voices']}>
      <VoiceCatalog mode='audition' voices={voices.filter(v => v.enabled)} autoFocus={false}
        current='' value='' loadingId={loadingId} playingId={playingId} onSelect={audition} onPreview={audition} />
    </div>}
  </>;
}
