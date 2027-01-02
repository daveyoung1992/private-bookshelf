import { Button, Radio, RadioGroup } from '@headlessui/react';
import { BookOpen, ChevronLeft, ChevronRight, Headphones, History, Info, KeyRound, LayoutGrid, LogOut, MonitorSmartphone, Palette, Server, type LucideIcon } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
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
    {ready && admin && <div className={s['groupCard']}><a className={s['service']} aria-label='后台管理（书籍 / 用户）' href='/readest/admin.html'>
      <span className={s['rowIcon']}><LayoutGrid size={20} /></span><span>后台管理<small>书库、任务、成员与服务配置</small></span><ChevronRight size={18} />
    </a></div>}
    {ready && <div className={s['groupCard']}><Button className={`${s['service']} ${s['logoutRow']}`} aria-label='退出登录' onClick={onLogout}>
      <span className={s['rowIcon']}><LogOut size={20} /></span><span>退出登录<small>退出后将停止当前朗读</small></span>
    </Button></div>}
  </>;
}

type SettingsProps = {
  api: PrivateBookshelfApi | null;
  user: PublicUser | null;
  capabilities: Capabilities | null;
  connectionError: string;
  hostForm: ReactNode;
  page: SettingsPage;
  navigate: (page: SettingsPage) => void;
  back: () => void;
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
  return <article className={s['about']} aria-labelledby='shelf-about-heading'>
    <Button className={s['back']} onClick={onBack}><ChevronLeft size={20} />设置</Button>
    <header className={s['heading']}>
      <h1 id='shelf-about-heading' tabIndex={-1}>关于私有书架</h1>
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

const titles = {
  root: '设置', security: '账号与安全', methods: '登录方式', devices: '登录设备', history: '登录记录',
  reading: '阅读与外观', colors: '配色', listening: '听书', connection: '连接与诊断', about: '关于私有书架',
};
export type SettingsPage = keyof typeof titles;
export function settingsParent(page: SettingsPage): SettingsPage {
  if (page === 'colors') return 'reading';
  if (page === 'methods' || page === 'devices' || page === 'history') return 'security';
  return 'root';
}

// Keep only navigation in session history. Forms, security proofs and account data stay in React.
export function useSettingsNavigation(onExit: () => void) {
  const [page, setPage] = useState<SettingsPage | null>(null);
  const visit = useRef(0);
  const exit = useRef(onExit);
  exit.current = onExit;
  useEffect(() => {
    const pop = (event: PopStateEvent) => {
      const state = event.state?.pbsSettings;
      if (visit.current && state?.visit === visit.current && Object.hasOwn(titles, state.page)) {
        setPage(state.page);
      } else if (page) {
        setPage(null);
        exit.current();
      }
    };
    window.addEventListener('popstate', pop);
    return () => window.removeEventListener('popstate', pop);
  }, [page]);
  function push(next: SettingsPage) {
    // Next replaces entries marked __N on popstate, discarding the nested page.
    history.pushState({ pbsSettings: { visit: visit.current, page: next } }, '');
    setPage(next);
  }
  function open(next: SettingsPage = 'root') {
    if (!page) {
      visit.current = Date.now();
      push('root');
    }
    if (next !== 'root') {
      if (settingsParent(next) !== 'root') push(settingsParent(next));
      push(next);
    } else if (page && page !== 'root') {
      history.go(settingsParent(page) === 'root' ? -1 : -2);
    }
  }
  function close() {
    if (page && history.state?.pbsSettings?.visit === visit.current) {
      history.go(page === 'root' ? -1 : settingsParent(page) === 'root' ? -2 : -3);
    }
    reset();
    onExit();
  }
  function reset() {
    visit.current = 0;
    setPage(null);
  }
  return { page, open, navigate: push, back: () => history.back(), close, reset };
}

export function ShelfSettings({ api, user, capabilities, connectionError, hostForm, security, onClose, children, page, navigate, back }: SettingsProps) {
  const currentScheme = useCurrentScheme();
  const preferences = useShelfPreferences();
  const fontSize = clampReadingFontSize(preferences.fontSize) ?? DEFAULT_READING_FONT_SIZE;
  const highlight = preferences.highlight === 'off' ? '高亮已关' : preferences.highlight === 'sentence' ? '整句高亮' : '整段高亮';
  const displayName = user?.display_name || user?.username || '';
  const sourceUrl = capabilities?.source_url ?? null;
  const section = useRef<HTMLElement>(null);
  const positions = useRef(new Map<SettingsPage, number>());
  const previous = useRef<SettingsPage | undefined>(undefined);
  const active = page === 'colors' ? 'reading' : page;
  const parent = settingsParent(active);
  useLayoutEffect(() => {
    const from = previous.current;
    previous.current = active;
    const returning = from && settingsParent(from) === active;
    const focus = returning && section.current?.querySelector<HTMLElement>(`[data-settings-page="${from}"]`);
    window.scrollTo({ top: returning ? positions.current.get(active) ?? 0 : 0, behavior: 'instant' });
    (focus || section.current?.querySelector('h1'))?.focus({ preventScroll: true });
    const remember = () => positions.current.set(active, window.scrollY);
    window.addEventListener('scroll', remember);
    return () => window.removeEventListener('scroll', remember);
  }, [active]);
  const row = (next: SettingsPage, Icon: LucideIcon, detail?: string) => (
    <Button className={s['service']} data-settings-page={next} onClick={() => navigate(next)}>
      <span className={s['rowIcon']}><Icon size={20} /></span>
      <span>{titles[next]}{detail && <small>{detail}</small>}</span><ChevronRight size={18} />
    </Button>
  );
  return <section ref={section} className={s['settings']} aria-label='设置'>
    {active === 'about' ? <About sourceUrl={sourceUrl} onBack={back} /> : <>
      {active !== 'root' && <Button className={s['back']} onClick={back} aria-label={`返回${titles[parent]}`}>
        <ChevronLeft size={20} />{titles[parent]}</Button>}
      <header className={s['heading']}><h1 tabIndex={-1}>{titles[active]}</h1></header>
      {active === 'root' && <>
        {user && api && <Button className={s['account']} data-settings-page='security' aria-label={`账号与安全 · ${displayName}`} onClick={() => navigate('security')}>
          <span className={s['avatar']} aria-hidden='true'>{Array.from(displayName)[0]?.toUpperCase()}</span>
          <span className={s['accountMeta']}><strong>{displayName} <span className={s['badge']}>{user.role === 'admin' ? '管理员' : '成员'}</span></strong>
            <small>账号与安全</small></span><ChevronRight size={18} />
        </Button>}
        <h2 className={s['groupTitle']}>偏好设置</h2>
          <div className={s['groupCard']}>
            {row('reading', BookOpen, user ? `${currentScheme.label} · ${fontSize} px` : currentScheme.label)}
            {user && row('listening', Headphones, `${highlight} · 锁屏显示${preferences.lockScreenTitle === 'chapter' ? '章节' : '逐句正文'}`)}
          </div>
        <h2 className={s['groupTitle']}>书架服务</h2>
        <div className={s['groupCard']}>
          {row('connection', Server, connectionError ? '未连接' : capabilities ? '已连接服务器' : '查看连接状态与后台地址')}
          {row('about', Info)}
        </div>
        {children}
        <div className={s['source']}><SourceLink url={sourceUrl} /></div>
      </>}
      {active === 'security' && api && <>
        <h2 className={s['groupTitle']}>身份验证</h2>
        <div className={s['groupCard']}>{row('methods', KeyRound, '查看和管理登录凭据')}</div>
        <h2 className={s['groupTitle']}>访问管理</h2>
        <div className={s['groupCard']}>
          {row('devices', MonitorSmartphone, '查看与管理登录会话')}
          {row('history', History, '查看最近的登录时间与结果')}
        </div>
      </>}
      {api && (active === 'methods' || active === 'devices' || active === 'history') &&
        <div className={s['panel']}><AccountSecurity key={active} page={active} api={api}
          verified={active === 'methods' && security === 'verified'} onClose={onClose} /></div>}
      {active === 'connection' && <div className={s['groupCard']}><div className={s['panel']}>
        {connectionError ? <p className={s['error']} role='status'>{connectionError}</p>
          : capabilities && <p role='status'>已连接 {capabilities.name} · API {capabilities.api_version}</p>}
        {hostForm}
        {api && <small>保存不同的后台地址后需要重新登录。</small>}
      </div></div>}
      {active === 'reading' && <>
      <div className={s['groupCard']}>
        <Button className={s['service']} aria-haspopup='dialog' onClick={() => navigate('colors')}>
          <span className={s['rowIcon']}><Palette size={20} /></span>
          <span>配色<small>书架与阅读器同步</small></span>
          <span className={s['rowValue']}>
            {currentScheme.dot && <span className={s['schemeDot']} style={{ background: currentScheme.dot }} aria-hidden='true' />}
            {currentScheme.label}<ChevronRight size={18} />
          </span>
        </Button>
      </div>
        {user && <div className={s['groupCard']}>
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
        </div>}
      </>}
      {active === 'listening' && <>
        <div className={s['groupCard']}>
          <div className={s['preferenceRow']}>
            <div>听书高亮<small>选择朗读时原文的高亮范围</small></div>
            <RadioGroup aria-label='听书高亮' value={preferences.highlight} onChange={highlight => setShelfPreferences({ highlight })} className={s['segments']}>
              {highlights.map(option => <Radio as='button' type='button' key={option.value} value={option.value}>{option.label}</Radio>)}
            </RadioGroup>
          </div>
          <div className={s['preferenceRow']}>
            <div>锁屏标题<small>选择逐句后，锁屏会显示朗读正文</small></div>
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
    </>}
    <ColorSchemeSheet open={page === 'colors'} onClose={back} />
  </section>;
}
