import { Button } from '@headlessui/react';
import {
  Activity, ArrowLeft, ArrowUpRight, AudioLines, BookOpen, Boxes, ChartColumn, CircuitBoard,
  Files, FolderTree, HardDrive, Headphones, History, LayoutDashboard, LibraryBig, ListChecks,
  Menu, ScanText, Users, Upload,
} from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { AdminStyles } from './AdminUi';
import { SourceLink } from './SourceLink';

const groups = [
  { title: '日常管理', items: [
    { route: 'home', label: '概览', icon: LayoutDashboard },
    { route: 'books', label: '书库', icon: LibraryBig },
    { route: 'collections', label: '分类与分组', icon: FolderTree },
    { route: 'users', label: '成员与权限', icon: Users },
  ] },
  { title: '内容制作', items: [
    { route: 'upload', label: '导入', icon: Upload },
    { route: 'cleanup-profiles', label: '清理规则组', icon: Files },
    { route: 'tasks', label: '任务中心', icon: ListChecks },
    { route: 'jobs', label: '人物分析任务', icon: ScanText },
  ] },
  { title: '听书与配音', items: [
    { route: 'speech', label: 'TTS 供应商', icon: Headphones },
    { route: 'voice-groups', label: '音色与分组', icon: AudioLines },
    { route: 'audio-jobs', label: '音频库存', icon: Boxes },
    { route: 'tts-usage', label: 'TTS 用量', icon: ChartColumn },
  ] },
  { title: '服务与监测', items: [
    { route: 'ai-providers', label: 'AI 供应商', icon: CircuitBoard },
    { route: 'playback-quality', label: '播放体验', icon: Activity },
    { route: 'storage', label: '音频存储与回收', icon: HardDrive },
    { route: 'audit', label: '操作记录', icon: History },
  ] },
];
const navigation = groups.flatMap(({ items }) => items);
const shortcuts = ['home', 'books', 'tasks', 'voice-groups'].map((route) =>
  navigation.find((item) => item.route === route)!);
const shelf = '/readest/index.html';

export function AdminLayout({ route, current, ready, sourceUrl, children }: {
  route: string; current?: string; ready: boolean; sourceUrl?: string | null; children: ReactNode;
}) {
  const [more, setMore] = useState(false);
  const main = useRef<HTMLElement>(null);
  const moreTitle = useRef<HTMLHeadingElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const bookPosition = useRef(0);
  const crumb = navigation.find((item) => item.route === current)?.label;
  const source = sourceUrl !== undefined && <SourceLink url={sourceUrl} />;
  const active = (target: string) => target === current ? route === target ? 'page' : 'location' : undefined;

  useEffect(() => {
    setMore(false);
    const container = main.current;
    if (!container) return;
    container.querySelector<HTMLElement>('h1')?.focus({ preventScroll: true });
    container.scrollTop = route === 'books' ? bookPosition.current : 0;
  }, [route, ready]);

  useEffect(() => {
    if (!more) return;
    moreTitle.current?.focus();
    const desktop = window.matchMedia('(max-width: 800px)');
    const close = () => setMore(false);
    desktop.addEventListener('change', close);
    return () => desktop.removeEventListener('change', close);
  }, [more]);

  const menu = groups.map(({ title, items }) => <div className='pbs-admin-nav-group' key={title}>
    <h2>{title}</h2>
    {items.map(({ route: target, label, icon: Icon }) => <a key={target} href={`#${target}`}
      aria-current={active(target)} onClick={() => setMore(false)}>
      <Icon size={18} aria-hidden />{label}
    </a>)}
  </div>);

  return <div className='pbs-admin pbs-admin-shell' lang='zh-CN' data-ready={ready}>
    <aside className='pbs-admin-sidebar'>
      <div className='pbs-admin-brand'><BookOpen aria-hidden size={28} />
        <div><strong>私有书架</strong><small>管理后台</small></div>
      </div>
      {ready && <nav className='pbs-admin-nav' aria-label='后台导航'>{menu}</nav>}
      <a className='pbs-admin-back' href={shelf}><ArrowLeft size={18} aria-hidden />返回书架</a>
    </aside>
    <main className='pbs-admin-main' ref={main} inert={more} aria-hidden={more || undefined} tabIndex={-1}
      onScroll={(event) => { if (route === 'books') bookPosition.current = event.currentTarget.scrollTop; }}>
      <div className='pbs-admin-top'>
        <span>{ready && crumb ? crumb : '管理后台'}</span>
        <div className='pbs-admin-actions'>{source}
          {ready ? <span className='pbs-admin-status active'>管理员</span> : <a href={shelf}>返回书架</a>}
        </div>
      </div>
      <div className='pbs-admin-content'>{children}</div>
      {ready && <nav className='pbs-admin-mobile-links' aria-label='后台导航 · 快捷链接'>
        <a href={shelf}>返回书架</a>
        {route !== 'upload' && <a href='#upload'>导入</a>}
        {source}
      </nav>}
    </main>
    {ready && <div className='pbs-admin-mobile' onKeyDown={(event) => {
      if (more && event.key === 'Escape') { setMore(false); toggle.current?.focus(); }
    }}>
      {more && <div className='pbs-admin-more' id='pbs-admin-more'>
        <header><h1 ref={moreTitle} tabIndex={-1}>全部功能</h1>
          <a href={shelf}>返回书架 <ArrowUpRight aria-hidden size={18} /></a>
        </header>
        <nav aria-label='后台导航'>{menu}</nav>
        {source}
      </div>}
      <nav className='pbs-admin-bottom' aria-label={more ? '常用功能' : '后台导航'}>
        {shortcuts.map(({ label, route: target, icon: Icon }) => <a href={`#${target}`} key={target}
          aria-label={label} aria-current={more ? undefined : active(target)} onClick={() => setMore(false)}>
          <Icon size={21} aria-hidden />{target === 'tasks' ? '任务' : target === 'voice-groups' ? '音色' : label}
        </a>)}
        <Button ref={toggle} type='button' aria-expanded={more} aria-controls={more ? 'pbs-admin-more' : undefined}
          data-active={more || !shortcuts.some((item) => item.route === current)} onClick={() => setMore(!more)}>
          <Menu size={21} aria-hidden />更多
        </Button>
      </nav>
    </div>}
    <AdminStyles />
  </div>;
}
