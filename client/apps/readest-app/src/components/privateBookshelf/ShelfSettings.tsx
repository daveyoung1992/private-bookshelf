import { Button, Disclosure, DisclosureButton, DisclosurePanel, Radio, RadioGroup } from '@headlessui/react';
import { ChevronLeft, ChevronRight, Info, LayoutGrid, LogOut, Palette, Server, ShieldCheck } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { Capabilities, PrivateBookshelfApi, PublicUser } from '@/services/privateBookshelf';
import {
  clampReadingFontSize, DEFAULT_READING_FONT_SIZE, MAX_READING_FONT_SIZE, MIN_READING_FONT_SIZE,
  setShelfPreferences, useShelfPreferences,
  type ListeningHighlight, type LockScreenTitle,
} from '@/services/privateBookshelf/shelfPreferences';
import { SourceLink } from './SourceLink';
import AccountSecurity from './AccountSecurity';
import { ColorSchemeSheet, useCurrentScheme } from './ColorSchemeSheet';
import s from './ShelfSettings.module.css';

export function ShelfAccountLinks({ ready, admin, onLogout }: {
  ready: boolean;
  admin: boolean;
  onLogout: () => void;
}) {
  return <>
    {ready && admin && <a className={s['service']} aria-label='后台管理（书籍 / 用户）' href='/readest/admin.html'>
      <span className={s['rowIcon']}><LayoutGrid size={20} /></span><span>后台管理<small>书库、任务、成员与服务配置</small></span><ChevronRight size={18} />
    </a>}
    {ready && <Button className={`${s['service']} ${s['logoutRow']}`} aria-label='退出登录' onClick={onLogout}>
      <span className={s['rowIcon']}><LogOut size={20} /></span><span>退出登录<small>退出后将停止当前朗读</small></span>
    </Button>}
  </>;
}

type SettingsProps = {
  api: PrivateBookshelfApi | null;
  user: PublicUser | null;
  capabilities: Capabilities | null;
  connectionError: string;
  hostForm: ReactNode;
  hasPlayer?: boolean;
  security?: 'setup' | 'verified' | null;
  onClose: () => void;
  children: ReactNode;
};

const highlights: { value: ListeningHighlight; label: string }[] = [
  { value: 'sentence', label: '整句' }, { value: 'paragraph', label: '整段' }, { value: 'off', label: '关闭' },
];
const lockTitles: { value: LockScreenTitle; label: string }[] = [
  { value: 'chapter', label: '章节' }, { value: 'sentence', label: '逐句' },
];

function About({ sourceUrl, onBack }: { sourceUrl: string | null; onBack: () => void }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus(); }, []);
  return <article className={s['about']} aria-labelledby='shelf-about-heading'>
    <Button className={s['back']} onClick={onBack}><ChevronLeft size={20} />设置</Button>
    <header className={s['heading']}>
      <h1 id='shelf-about-heading' ref={heading} tabIndex={-1}>关于私有书架</h1>
      <p>private-bookshelf · 私有化部署的私人书架</p>
    </header>
    <h2>这是什么</h2>
    <p>私有书架将书籍、账号、阅读进度、人物分析和语音用量保存在自己的服务器上，为家人与私人账号提供在线阅读和听书。</p>
    <blockquote>书在自己的服务器上，账号由自己管理，听书用量清晰可查。</blockquote>
    <h2>定位与边界</h2>
    <ul>
      <li>只提供<strong>自有或已授权</strong>的书籍，按账号授权阅读。</li>
      <li>私有书架面向私人书库，书籍由管理员导入与发布。</li>
      <li>TTS 供应商凭据保存在服务端，由管理员统一维护。</li>
    </ul>
    <h2>能做什么</h2>
    <ul>
      <li><strong>在线阅读</strong>，支持阅读位置、书签与排版偏好同步。</li>
      <li><strong>人物分析与多角色听书</strong>，通过服务端章节分析和配音计划，让不同角色使用各自的音色。</li>
      <li><strong>管理后台</strong>，管理员可管理书籍、成员、访问权限、语音供应商、任务和用量。</li>
    </ul>
    <h2>技术构成</h2>
    <p>Web / PWA 客户端基于 Readest，使用 Next.js、React、Tailwind CSS、daisyUI、Lucide 和 Headless UI。服务端使用 Node.js 24、TypeScript 与 SQLite，按章节处理人物识别和配音计划。</p>
    <h2>开源与许可证</h2>
    <p>本项目以 <strong>AGPL-3.0-only</strong> 开源。客户端 fork 自 <strong>hehetoshang/readest-reader</strong>（AGPL-3.0-only），并包含以下组件。</p>
    <ul>
      <li>foliate-js（MIT）</li>
      <li>simplecc-wasm（MIT）</li>
      <li>js-mdict（AGPL-3.0-only）</li>
    </ul>
    <p>完整版权和许可信息见源码中的 NOTICE.md 与 client/PROVENANCE.md。</p>
    <h2>开发背景</h2>
    <p>项目源于在自己的服务器上管理私人书库的需求，希望家人能直接在浏览器里读书、听书，同时统一管理访问权限、阅读进度和语音服务用量。通过复用 Readest 的阅读能力，私有书架将书库、人物分析和多角色配音接入自有服务。</p>
    <div className={s['source']}><SourceLink url={sourceUrl} /></div>
  </article>;
}

export function ShelfSettings({ api, user, capabilities, connectionError, hostForm, security, onClose, children }: SettingsProps) {
  const [schemeOpen, setSchemeOpen] = useState(false);
  const [aboutOpen, setAboutOpen] = useState(false);
  const aboutButton = useRef<HTMLButtonElement>(null);
  const currentScheme = useCurrentScheme();
  const preferences = useShelfPreferences();
  const fontSize = clampReadingFontSize(preferences.fontSize) ?? DEFAULT_READING_FONT_SIZE;
  const displayName = user?.display_name || user?.username || '';
  const sourceUrl = capabilities?.source_url ?? null;
  useEffect(() => { if (security) setAboutOpen(false); }, [security]);

  return <section className={s['settings']} aria-label='设置'>
    <div hidden={aboutOpen}>
      <header className={s['heading']}>
        <h1 id='settings-heading'>设置</h1>
        <p>账号、外观、阅读与听书，都在这一处调</p>
      </header>
      {user && <div className={s['account']}>
        <span className={s['avatar']} aria-hidden='true'>{Array.from(displayName)[0]?.toUpperCase()}</span>
        <span className={s['accountMeta']}><strong>{displayName} <span className={s['badge']}>{user.role === 'admin' ? '管理员' : '成员'}</span></strong>
          <small>@{user.username} · 私有书架账号</small></span>
      </div>}
      <h2 className={s['groupTitle']}>外观</h2>
      <div className={s['groupCard']}>
        <Button className={s['service']} aria-haspopup='dialog' onClick={() => setSchemeOpen(true)}>
          <span className={s['rowIcon']}><Palette size={20} /></span>
          <span>配色<small>与阅读器同一套方案，改动同步整个 App</small></span>
          <span className={s['rowValue']}>
            {currentScheme.dot && <span className={s['schemeDot']} style={{ background: currentScheme.dot }} aria-hidden='true' />}
            {currentScheme.label}<ChevronRight size={18} />
          </span>
        </Button>
      </div>
      {user && <>
        <h2 className={s['groupTitle']}>阅读</h2>
        <div className={s['groupCard']}>
          <div className={s['preferenceRow']}>
            <div className={s['fontRow']}>
              <label htmlFor='shelf-font-size'>阅读字号<small>与书内「排版」同步</small></label>
              <output htmlFor='shelf-font-size'>{fontSize} px</output>
            </div>
            <input id='shelf-font-size' type='range' min={MIN_READING_FONT_SIZE} max={MAX_READING_FONT_SIZE} step={1} value={fontSize}
              onChange={event => {
                // A restored or non-finite slider reading is clamped or ignored,
                // never stored as an unreadable size.
                const next = clampReadingFontSize(Math.round(event.currentTarget.valueAsNumber));
                if (next !== undefined) setShelfPreferences({ fontSize: next });
              }}
              aria-valuetext={`${fontSize} px`} />
          </div>
          <div className={s['preferenceRow']}>
            <div>听书高亮<small>选择朗读时原文的高亮范围</small></div>
            <RadioGroup aria-label='听书高亮' value={preferences.highlight} onChange={highlight => setShelfPreferences({ highlight })} className={s['segments']}>
              {highlights.map(option => <Radio as='button' type='button' key={option.value} value={option.value}>{option.label}</Radio>)}
            </RadioGroup>
          </div>
        </div>
        <h2 className={s['groupTitle']}>听书</h2>
        <div className={s['groupCard']}>
          <div className={s['preferenceRow']}>
            <div>锁屏标题<small>逐句模式会在系统锁屏显示正在朗读的正文</small></div>
            <RadioGroup aria-label='锁屏标题' value={preferences.lockScreenTitle} onChange={lockScreenTitle => setShelfPreferences({ lockScreenTitle })} className={s['segments']}>
              {lockTitles.map(option => <Radio as='button' type='button' key={option.value} value={option.value}>{option.label}</Radio>)}
            </RadioGroup>
          </div>
        </div>
        <div className={s['lockPreview']} aria-label='锁屏标题预览'>
          <small>锁屏预览 · 示例</small>
          <strong>{preferences.lockScreenTitle === 'chapter' ? '第一章　出发' : '清晨，海面平得像一张纸。'}</strong>
          <small>示例书名 · 作者</small>
        </div>
      </>}
      {api && <>
        <h2 className={s['groupTitle']}>账号</h2>
        <div className={s['groupCard']}>
          <Disclosure key={security ?? 'settings'} defaultOpen={!!security}>
            <DisclosureButton className={s['service']}>
              <span className={s['rowIcon']}><ShieldCheck size={20} /></span>
              <span>账号与安全<small>登录方式、会话与登录记录</small></span><ChevronRight size={18} />
            </DisclosureButton>
            <DisclosurePanel className={s['panel']}>
              <AccountSecurity api={api} verified={security === 'verified'} onClose={onClose} />
            </DisclosurePanel>
          </Disclosure>
        </div>
      </>}
      <h2 className={s['groupTitle']}>书架服务</h2>
      <div className={s['groupCard']}>
        <Disclosure defaultOpen={!api || !!connectionError}>
          <DisclosureButton className={s['service']}>
            <span className={s['rowIcon']}><Server size={20} /></span>
            <span>连接与诊断<small>{connectionError ? '未连接' : capabilities ? '已连接服务器' : '查看连接状态与后台地址'}</small></span><ChevronRight size={18} />
          </DisclosureButton>
          <DisclosurePanel className={s['panel']}>
            {hostForm}
            {api && <small>保存不同的后台地址后需要重新登录。</small>}
            {connectionError && <p className={s['error']} role='status'>{connectionError}</p>}
            {capabilities && <p role='status'>已连接 {capabilities.name} · API {capabilities.api_version} · TTS {capabilities.capabilities.tts_provider}</p>}
          </DisclosurePanel>
        </Disclosure>
      </div>
      <div className={s['groupCard']}>
        <Button ref={aboutButton} className={s['service']} onClick={() => {
          setAboutOpen(true);
          window.scrollTo(0, 0);
        }}>
          <span className={s['rowIcon']}><Info size={20} /></span>
          <span>关于私有书架<small>应用信息、开源组件与开发背景</small></span><ChevronRight size={18} />
        </Button>
      </div>
      {children && <div className={s['groupCard']}>{children}</div>}
      <div className={s['source']}><SourceLink url={sourceUrl} /></div>
    </div>
    {aboutOpen && <About sourceUrl={sourceUrl} onBack={() => {
      setAboutOpen(false);
      requestAnimationFrame(() => aboutButton.current?.focus());
    }} />}
    <ColorSchemeSheet open={schemeOpen} onClose={() => setSchemeOpen(false)} />
  </section>;
}
