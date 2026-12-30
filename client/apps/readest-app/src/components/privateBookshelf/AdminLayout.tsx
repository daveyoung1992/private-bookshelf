import {
  Activity, ChevronLeft, AudioLines, BookOpen, ChevronRight, Cloud,
  Files, HardDrive, LayoutDashboard, MicVocal, LibraryBig, ListChecks, Server, SlidersHorizontal, Users,
} from 'lucide-react';
import { useLayoutEffect, useRef, useEffect, useState, type ReactNode } from 'react';
import { AdminStyles, AdminTitle } from './AdminUi';
import type { PrivateBookshelfApi } from '@/services/privateBookshelf';
import type { QualityReport } from '@/services/privateBookshelf/qualityTypes';
import { SourceLink } from './SourceLink';

const sections = [
  { id: 'overview', label: '概览', icon: LayoutDashboard, routes: ['overview'] },
  { id: 'books', label: '书库', icon: LibraryBig, routes: ['books', 'upload', 'collections', 'new-group', 'manual'] },
  { id: 'tasks', label: '任务', icon: ListChecks, routes: ['tasks', 'jobs', 'audio-jobs'] },
  { id: 'users', label: '成员', icon: Users, routes: ['users', 'new-user', 'invite', 'invitations', 'auth'] },
  { id: 'service', label: '服务', icon: Server, routes: ['service', 'voice-groups', 'ai-providers', 'analysis-settings', 'speech', 'tts-usage', 'cleanup-profiles', 'storage', 'logs', 'playback-quality', 'audit'] },
];
const shelf = '/readest/index.html';
const services = [
  ['音色与标签', [
    ['voice-groups', '音色库', AudioLines, '统一音色列表、音色组与标签体系'],
  ]],
  ['模型与用量', [
    ['ai-providers', '分析服务', Cloud, '模型顺序、连接和额度'],
    ['speech', '合成供应商', MicVocal, '供应商账号、音色列表和并发设置'],
    ['tts-usage', '用量与额度', SlidersHorizontal, '分析和语音的调用明细与账期'],
  ]],
  ['系统维护', [
    ['cleanup-profiles', '清理规则', Files, '导入与正文清理规则'],
    ['storage', '存储空间', HardDrive, '回收与保护'],
    ['logs', '运行记录', Activity, '播放体验、卡顿诊断、操作审计'],
  ]],
] as const;

export function AdminService() {
  return <div className='pbs-settings'>
    <AdminTitle title='服务' />
    {services.map(([title, links]) => <section className='pbs-service-group' key={title}>
      <h2>{title}</h2>
      <div className='pbs-admin-panel'>
        {links.map(([id, label, Icon, note]) => <a key={id} aria-label={label} href={`#${id}`}>
          <span className='pbs-service-icon'><Icon size={20} aria-hidden /></span>
          <span>{label}<small>{note}</small></span><ChevronRight size={17} aria-hidden />
        </a>)}
      </div>
    </section>)}
  </div>;
}

export function AdminLogs({api}: {api: PrivateBookshelfApi}) {
  const [report, setReport] = useState<QualityReport | null>();
  useEffect(() => {
    const day = new Date().toISOString().slice(0,10);
    let active = true;
    void api.adminPlaybackQuality('overview', { from: day, to: day }).then(value => {
      if (active) setReport(value);
    }, () => { if (active) setReport(null); });
    return () => { active = false; };
  }, [api]);
  const s = report?.totals;
  const hours = (s?.observed_ms ?? 0) / 3600000;
  const values = [s?.played_ms ? Math.round(s.played_ms/600)/100 + ' 分钟' : '—',
    s?.first_audio_p95_ms != null ? s.first_audio_p95_ms / 1000 + ' 秒' : '—',
    hours && s ? +(s.stalls/hours).toFixed(2) + ' 次/小时' : '—',
    hours && s ? +(s.waiting_ms/1000/hours).toFixed(2) + ' 秒/小时' : '—'];
  return <div className='pbs-settings'>
    <AdminTitle title='运行记录' />
    <section className='pbs-admin-panel'>
      <h2><a className='pbs-today' href='#playback-quality'>今日播放体验<ChevronRight size={17} /></a></h2>
      <small>UTC · {report === null ? '暂时无法读取统计' : !report ? '读取中…' : !s?.played_ms ? '暂无播放数据' : '覆盖率 ' + Math.round(s.observed_ms/s.played_ms*100) + '%'}</small>
      <div className='pbs-today-stats'>{['实播','首声 P95','卡顿','等待'].map((label,i)=><div key={label}><strong>{values[i]}</strong><small>{label}</small></div>)}</div>
      {([['live','实时播放','最近会话快照 · 缓冲与库存'],['sessions','收听记录','起播与会话时间线'],['incidents','卡顿诊断','卡顿与异常中断']] as const).map(([id,label,note]) =>
        <a key={id} aria-label={label} className='pbs-log-link' href={`#playback-quality/${id}`}><span>{label}<small>{note}</small></span><ChevronRight size={17} /></a>)}
    </section>
    <section className='pbs-admin-panel'><a className='pbs-log-link' aria-label='操作审计' href='#audit'><span>操作审计<small>账号、规则与回收</small></span><ChevronRight size={17} /></a></section>
  </div>;
}

export function AdminLayout({ route, scrollKey = route, current, ready, sourceUrl, failureCount, children }: {
  route: string; scrollKey?: string; current?: string; failureCount?: string; ready: boolean; sourceUrl?: string | null; children: ReactNode;
}) {
  const main = useRef<HTMLElement>(null);
  const positions = useRef(new Map<string, number>());
  const section = sections.find((item) => item.routes.includes(current ?? '')) ?? sections[4]!;
  const nestedService = section.id === 'service' && route !== 'service';
  const nestedUsers = section.id === 'users' && route !== 'users';
  const fromLogs = current === 'audit' || current === 'playback-quality';
  const lastRoute = useRef(route);
  const origins = useRef(new Map<string, string>());
  const selected = sections.indexOf(section);
  const links = sections.map(({ id, label, icon: Icon }) => <a href={`#${id}`} key={id}
    aria-description={id === 'tasks' && failureCount ? failureCount + ' 个失败任务' : undefined}
    aria-current={id === section.id ? route === id ? 'page' : 'location' : undefined}>
    <span className='pbs-nav-icon'><Icon size={23} aria-hidden />
      {id === 'tasks' && failureCount && <span aria-hidden className='badge badge-error badge-sm' data-count={failureCount} />}
    </span>{label}
  </a>);
  useLayoutEffect(() => {
    const element = main.current;
    if (!element) return;
    const prev = lastRoute.current;
    lastRoute.current = route;
    const body = element.querySelector<HTMLElement>('.pbs-admin-content');
    const motion = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
    if (body?.animate && prev !== route && !motion && !(prev.includes('/chapters/') && route.includes('/chapters/'))) {
      const x = route.includes('/') || prev.includes('/') || nestedService || nestedUsers || prev === 'logs' ?
        (prev.startsWith(route + '/') || route === 'service' || route === 'users' || fromLogs && prev.includes('/') ? -16 : 16) : 0;
      body.animate([{opacity:0.52,transform:'translateX('+x+'px)'},{opacity:1,transform:'none'}],
        {duration:x ? 230 : 165, easing:'cubic-bezier(.22,.75,.28,1)'});
    }
    const managed = () => body?.querySelector('[data-managed-scroll="true"]');
    // A child may already have restored the triggering control in its layout effect.
    if (!origins.current.has(scrollKey) && !(managed() && body?.contains(document.activeElement))) {
      element.querySelector<HTMLElement>('h1')?.focus({ preventScroll: true });
    }
    if (managed()) return;
    // An async page may mount at a fraction of its previous height. Preserve the
    // requested position until the content fits or the visitor takes control.
    const saved = positions.current.get(scrollKey) ?? 0;
    const events = new AbortController();
    let pending = saved > 0;
    const finish = () => {
      pending = false;
      observer?.disconnect();
    };
    const restore = () => {
      if (managed()) return finish();
      element.scrollTop = saved;
      if (Math.abs(element.scrollTop - saved) < 1 || !observer) finish();
    };
    const observer = pending && body && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(restore) : null;
    if (observer && body) observer.observe(body);
    restore();
    if (pending) for (const event of ['wheel', 'touchstart', 'pointerdown', 'keydown']) {
      element.addEventListener(event, finish, { passive: true, signal: events.signal });
    }
    element.addEventListener('scroll', () => {
      if (!pending && !managed()) positions.current.set(scrollKey, element.scrollTop);
    }, { signal: events.signal });
    return () => { finish(); events.abort(); };
  }, [route, scrollKey, ready, nestedService, nestedUsers, fromLogs]);
  // List owners restore scroll first. Resolve by destination, since virtual rows
  // and asynchronous reports may remount after the layout has committed.
  useLayoutEffect(() => {
    const element = main.current;
    const href = origins.current.get(scrollKey);
    if (!ready || !element || !href) return;
    const controller = new AbortController();
    const stop = () => {
      origins.current.delete(scrollKey);
      controller.abort();
    };
    const deadline = performance.now() + 1500;
    let frame: number;
    const restoreFocus = () => {
      if (controller.signal.aborted) return;
      const links = Array.from(element.querySelectorAll<HTMLAnchorElement>('.pbs-admin-content a[href]'));
      const match = links.find(link => link.getAttribute('href') === href);
      const bounds = element.getBoundingClientRect();
      const bottom = element.parentElement?.querySelector('.pbs-admin-bottom')?.getBoundingClientRect().top || bounds.bottom;
      const visible = (link: HTMLElement) => {
        const rect = link.getBoundingClientRect();
        return rect.height > 0 && rect.bottom > bounds.top && rect.top < bottom;
      };
      if ((!match || !visible(match)) && performance.now() < deadline) {
        frame = requestAnimationFrame(restoreFocus);
        return;
      }
      const target = match ?? links.find(visible) ?? element;
      target.focus({ preventScroll: true });
      if (match && !visible(match)) match.scrollIntoView({ block: 'center' });
      stop();
    };
    for (const event of ['pointerdown', 'wheel', 'touchstart', 'keydown']) {
      window.addEventListener(event, stop, { signal: controller.signal, passive: true, capture: true });
    }
    frame = requestAnimationFrame(restoreFocus);
    return () => { controller.abort(); cancelAnimationFrame(frame); };
  }, [scrollKey, ready]);
  return <div className='pbs-admin pbs-admin-shell' lang='zh-CN' data-ready={ready}>
    <aside className='pbs-admin-sidebar'>
      <div className='pbs-admin-brand'><BookOpen aria-hidden size={28} />
        <div><strong>私有书架</strong><small>管理后台</small></div>
      </div>
      {ready && <nav className='pbs-admin-nav' aria-label='后台导航'>{links}</nav>}
      <a className='pbs-admin-back' href={shelf}><ChevronLeft size={18} aria-hidden />返回书架</a>
    </aside>
    <main className='pbs-admin-main' ref={main} tabIndex={-1} onClickCapture={event => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
      const href = (event.target as Element).closest('a')?.getAttribute('href');
      if (href && ((route === 'logs' && /^#(audit|playback-quality)/.test(href)) ||
        (route.startsWith('tts-usage/') && href.includes('/detail/')) ||
        (/^playback-quality\/(sessions|incidents|live)$/.test(route) && /^#playback-quality\/(sessions|incidents)\//.test(href)))) {
        origins.current.set(scrollKey, href);
      }
    }}>
      <div className='pbs-admin-top'>
        {ready && route === 'upload' ? <a href='#books'><ChevronLeft size={16} aria-hidden />返回</a>
          : ready && nestedService ? <a aria-label={fromLogs ? '返回运行记录' : '返回服务'} href={fromLogs ? '#logs' : '#service'}><ChevronLeft size={16} aria-hidden />{fromLogs ? '运行记录' : '服务'}</a>
          : ready && route === 'auth/oidc' ? <a aria-label='返回认证与安全' href='#auth'><ChevronLeft size={16} aria-hidden />认证与安全</a>
          : ready && nestedUsers ? <a aria-label='返回成员' href='#users'><ChevronLeft size={16} aria-hidden />成员</a>
          : <a href={shelf}><BookOpen size={18} aria-hidden />返回书架</a>}
        <div className='pbs-admin-actions'>
          {sourceUrl !== undefined && <SourceLink url={sourceUrl} compact />}
        </div>
      </div>
      <div className='pbs-admin-content'>{children}</div>
    </main>
    {ready && <nav className='pbs-admin-bottom' data-index={selected} aria-label='后台导航'>{links}</nav>}
    <AdminStyles />
  </div>;
}
