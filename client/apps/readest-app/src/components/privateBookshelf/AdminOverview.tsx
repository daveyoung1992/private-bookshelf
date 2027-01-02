import { adminMobileQuery } from './AdminMobile';
import { Button } from '@headlessui/react';
import {
  AlertCircle, AudioLines, CheckCircle2, ChevronRight, Cloud, LibraryBig,
  ListChecks, MicVocal, RefreshCw, ScrollText, UserCheck, Users,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import type {
  AdminBook, AdminUser, AiAccount, AuditEntry, PrivateBookshelfApi, TtsAccount, TtsManagedUsage,
} from '@/services/privateBookshelf';
import type { ActiveTaskPage, AdminTaskPage } from '@/services/privateBookshelf/adminTasks';
import { authRequest } from '@/services/privateBookshelf/authFlows';
import { usageDateRange } from './AdminUsagePeriod';
import { AiTime } from './AdminAiState';
import { auditActionLabel } from './AdminAudit';
import type { AuthSettings } from './AdminAuth';
import { AdminStatus, AdminTitle } from './AdminUi';

type Props = {
  api: PrivateBookshelfApi;
  books: AdminBook[];
  users: AdminUser[];
  onFailures: (count?: string) => void;
};

type OverviewState = {
  activeTasks?: ActiveTaskPage;
  failedTasks?: AdminTaskPage;
  auth?: AuthSettings;
  tts?: { managed: boolean; accounts: TtsAccount[] };
  ai?: AiAccount[];
  usage?: TtsManagedUsage;
  audit?: AuditEntry[];
  partialError: boolean;
};

type TodoItem = {
  id: string;
  href: string;
  title: string;
  description: string;
  severity: 'danger' | 'warn';
  icon: typeof AlertCircle;
};

const quantities = new Intl.NumberFormat('zh-CN');

function utcToday() {
  return new Date().toISOString().slice(0, 10);
}

export function AdminOverview({ api, books, users, onFailures }: Props) {
  const [state, setState] = useState<OverviewState>({ partialError: false });
  const [loading, setLoading] = useState(true);
  const [version, setVersion] = useState(0);

  const load = useCallback(async (signal: AbortSignal) => {
    setLoading(true);
    const today = utcToday();
    const results = await Promise.allSettled([
      api.adminTasks({ view: 'active' }),
      api.adminTasks({ view: 'history', status: 'failed', limit: 10, offset: 0 }),
      authRequest<AuthSettings>(api, '/api/admin/auth/settings'),
      api.adminTtsAccounts(),
      api.adminAiAccounts(),
      api.adminTtsUsage(new URLSearchParams({ ...usageDateRange(today, today), limit: '1' })),
      api.adminAudit({ limit: 5 }, signal),
    ]);
    if (signal.aborted) return;
    const [activeTasks, failedTasks, auth, tts, ai, usage, audit] = results;
    const failed = failedTasks.status === 'fulfilled' ? failedTasks.value : undefined;
    onFailures(failed?.tasks.length ? String(failed.tasks.length) + (failed.next_offset ? '+' : '') : undefined);
    setState({
      activeTasks: activeTasks.status === 'fulfilled' ? activeTasks.value : undefined,
      failedTasks: failed,
      auth: auth.status === 'fulfilled' ? auth.value : undefined,
      tts: tts.status === 'fulfilled' ? tts.value : undefined,
      ai: ai.status === 'fulfilled' ? ai.value : undefined,
      usage: usage.status === 'fulfilled' ? usage.value : undefined,
      audit: audit.status === 'fulfilled' ? audit.value.entries : undefined,
      partialError: results.some((item) => item.status === 'rejected'),
    });
    setLoading(false);
  }, [api, onFailures]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load, version]);

  const activeCount = state.activeTasks
    ? state.activeTasks.tasks.length
    : undefined;
  const awaitingCount = state.activeTasks
    ? state.activeTasks.tasks.filter((task) => task.status === 'awaiting_confirmation').length
    : 0;
  const failedList = state.failedTasks?.tasks ?? [];
  const pendingMembers = state.auth
    ? state.auth.members.filter((member) => member.status === 'pending').length
    : 0;
  const ttsAccounts = state.tts?.accounts;
  const ttsEnabledCount = ttsAccounts ? ttsAccounts.filter((account) => account.enabled).length : undefined;
  const aiAccounts = state.ai;
  const aiEnabledCount = aiAccounts ? aiAccounts.filter((account) => account.enabled).length : undefined;
  const aiFailedAccounts = aiAccounts
    ? aiAccounts.filter((account) => account.enabled && account.last_test?.status === 'failed')
    : [];

  const todos: TodoItem[] = [];
  if (failedList.length > 0) {
    const first = failedList[0];
    const hasMore = Boolean(state.failedTasks?.next_offset);
    todos.push({
      id: 'failed-tasks',
      href: '#tasks?view=history&status=failed',
      title: `${failedList.length}${hasMore ? '+' : ''} 个任务失败`,
      description: first?.book_title ? `最近失败：《${first.book_title}》，前往任务中心查看原因` : '前往任务中心查看失败详情',
      severity: 'danger',
      icon: AlertCircle,
    });
  }
  if (awaitingCount > 0) {
    todos.push({
      id: 'awaiting-tasks',
      href: '#tasks?view=active',
      title: `${awaitingCount} 个任务待确认`,
      description: '前往任务中心核对处理范围并继续',
      severity: 'warn',
      icon: ListChecks,
    });
  }
  if (pendingMembers > 0) {
    todos.push({
      id: 'pending-members',
      href: '#users?pending=1',
      title: `${pendingMembers} 位成员等待审批`,
      description: '审批通过后还需为成员单独授予书籍或分组权限',
      severity: 'warn',
      icon: UserCheck,
    });
  }
  if (ttsAccounts && (ttsAccounts.length === 0 || ttsEnabledCount === 0)) {
    todos.push({
      id: 'tts-provider',
      href: '#speech',
      title: ttsAccounts.length === 0 ? '尚未配置语音合成供应商' : '没有已启用的语音合成账号',
      description: '配置并启用至少一个合成账号后，听书与备货任务才能正常合成',
      severity: 'warn',
      icon: MicVocal,
    });
  }
  if (aiAccounts && (aiAccounts.length === 0 || aiEnabledCount === 0)) {
    todos.push({
      id: 'ai-provider',
      href: '#ai-providers',
      title: aiAccounts.length === 0 ? '尚未配置 AI 分析服务' : '没有已启用的 AI 分析账号',
      description: '配置并启用模型账号后，才能执行章节人物分析与对白归属',
      severity: 'warn',
      icon: Cloud,
    });
  } else if (aiFailedAccounts.length > 0) {
    todos.push({
      id: 'ai-failed',
      href: '#ai-providers',
      title: `${aiFailedAccounts.length} 个 AI 账号最近连接测试失败`,
      description: aiFailedAccounts.map((account) => account.label).join('、'),
      severity: 'warn',
      icon: Cloud,
    });
  }

  const incomplete = !state.activeTasks || !state.failedTasks || !state.auth || !state.tts || !state.ai;
  const todayRequests = state.usage?.summary?.requests;
  const todayChars = state.usage?.summary?.chars;
  const enabledBooks = books.filter((book) => book.enabled).length;

  return <div className='pbs-overview'>
    <AdminTitle
      title='概览'
      description={loading && !state.activeTasks
        ? '正在同步后台状态…'
        : state.partialError ? '部分数据不可用'
        : todos.length > 0 ? `服务运行中 · ${todos.length} 项待处理` : '服务运行中 · 全部正常'}
      actions={<Button className='pbs-admin-button' type='button' disabled={loading} onClick={() => setVersion((v) => v + 1)}>
        <RefreshCw size={15} aria-hidden />{loading ? '刷新中…' : '刷新'}
      </Button>}
    />

    {state.partialError && <p role='status' className='pbs-admin-message'>部分统计数据暂时无法读取，已展示可用项。</p>}

    <section className='pbs-overview-stats' aria-label='核心指标'>
      <a className='pbs-overview-tile' href='#books'>
        <strong>{quantities.format(books.length)}<small>本</small></strong>
        <span><LibraryBig size={16} aria-hidden />书库 · 已上架 {quantities.format(enabledBooks)}</span>
      </a>
      <a className='pbs-overview-tile' href='#users'>
        <strong>{quantities.format(users.length)}<small>人</small></strong>
        <span><Users size={16} aria-hidden />成员{pendingMembers > 0 ? ` · 待审批 ${pendingMembers}` : ''}</span>
      </a>
      <a className='pbs-overview-tile' href='#tasks?view=active'>
        <strong>{activeCount === undefined ? '—' : quantities.format(activeCount)}<small>个</small></strong>
        <span><ListChecks size={16} aria-hidden />活动任务</span>
      </a>
      <a className='pbs-overview-tile' href='#tts-usage'>
        <strong>{todayRequests === undefined ? '—' : quantities.format(todayRequests)}<small>次</small></strong>
        <span><AudioLines size={16} aria-hidden />今日合成{todayChars ? ` · ${quantities.format(todayChars)} 字` : ''}</span>
      </a>
    </section>

    <section className='pbs-admin-panel pbs-overview-section' aria-label='待处理'>
      <h2>待处理</h2>
      {todos.length > 0 ? <div className='pbs-overview-list'>
        {todos.map(({ id, href, title, description, severity, icon: Icon }) => <a key={id} className='pbs-overview-row' href={href}>
          <span className={`pbs-overview-ic ${severity}`} aria-hidden><Icon size={18} /></span>
          <span className='pbs-overview-meta'>
            <strong>{title}</strong>
            <small>{description}</small>
          </span>
          <ChevronRight size={17} aria-hidden />
        </a>)}
      </div> : !loading && incomplete ? <p className='pbs-admin-caption'>待处理事项未能全部核实。</p> : <p className='pbs-overview-ok'>
        <CheckCircle2 size={18} aria-hidden />
        <span>{loading ? '正在检查待处理事项…' : '当前没有待处理事项。'}</span>
      </p>}
    </section>

    <section className='pbs-admin-panel pbs-overview-section' aria-label='最近活动'>
      <div className='pbs-overview-head'>
        <h2>最近活动</h2>
        <a href='#audit'>全部审计记录<ChevronRight size={16} aria-hidden /></a>
      </div>
      {state.audit?.length ? <ul className='pbs-overview-audit'>
        {state.audit.map((entry) => <li key={entry.id}>
          <div className='pbs-overview-audit-main'>
            <strong>{entry.actor_username || '系统'}</strong>
            <span>{auditActionLabel(entry.action)}{entry.target ? ` · ${entry.target}` : ''}</span>
            {entry.outcome !== 'success' && <AdminStatus active={false} warning>{entry.outcome === 'denied' ? '拒绝' : '失败'}</AdminStatus>}
          </div>
          <small><AiTime value={entry.at} /></small>
        </li>)}
      </ul> : <p className='pbs-admin-caption'>
        <ScrollText size={16} aria-hidden style={{ verticalAlign: 'text-bottom', marginRight: 6 }} />
        {loading ? '正在读取最近活动…' : state.audit ? '暂无最近审计记录。' : '暂时无法读取最近活动。'}
      </p>}
    </section>

    <style>{styles}</style>
  </div>;
}

const styles = `
  .pbs-overview { max-width: 960px; margin: 0 auto; display: grid; gap: 18px; }
  .pbs-overview > .pbs-admin-title {margin:0}
  .pbs-overview > .pbs-admin-panel.pbs-overview-section {margin:0;padding:16px;border-radius:18px}
  .pbs-overview-stats { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; }
  .pbs-admin .pbs-overview-tile {
    display: grid; gap: 5px; padding: 14px 16px; border-radius: 18px;min-height:82px;align-content:start; text-decoration: none;
    background: var(--admin-paper); border: 1px solid var(--admin-line); color: var(--admin-ink);
  }
  .pbs-overview-tile:hover { border-color: var(--admin-green); }
  .pbs-overview-tile strong { font-size: 28px; line-height: 1.1; font-variant-numeric: tabular-nums; }
  .pbs-overview-tile strong small { font-size: 13px; font-weight: 500; color: var(--admin-muted); margin-left: 4px; }
  .pbs-overview-tile span { display: flex; align-items: center; gap: 6px; font-size: 13px; color: var(--admin-muted); }
  .pbs-overview-tile svg { color: var(--admin-green); flex: none; }
  .pbs-overview-section { padding: 16px 18px; border-radius: 16px; display: grid; gap: 10px; }
  .pbs-overview-section h2 { margin: 0; font-size: 17px; }
  .pbs-overview-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
  .pbs-overview-head a {
    display: inline-flex; align-items: center; gap: 2px; font-size: 14px; font-weight: 600;
    color: var(--admin-green); text-decoration: none; min-height: 36px;
  }
  .pbs-overview-list { display: grid; }
  .pbs-admin .pbs-overview-row {
    display: grid; grid-template-columns: auto minmax(0, 1fr) auto; align-items: center; gap: 12px;
    padding: 12px 2px; text-decoration: none; color: var(--admin-ink); min-height: 60px;
  }
  .pbs-overview-row + .pbs-overview-row { border-top: 1px solid var(--admin-line); }
  .pbs-overview-row > svg:last-child { color: var(--admin-muted); }
  .pbs-overview-ic {
    width: 38px; height: 38px; border-radius: 12px; display: grid; place-items: center;
    background: var(--admin-soft); color: var(--admin-green);
  }
  .pbs-overview-ic.danger { background: var(--admin-error-bg, #fff0ec); color: var(--admin-danger, #af3025); }
  .pbs-overview-ic.warn { background: var(--admin-warn-bg, #fbf3df); color: var(--admin-warn, #8f5c14); }
  .pbs-overview-meta { display: grid; gap: 2px; min-width: 0; }
  .pbs-overview-meta strong { font-size: 15px; }
  .pbs-overview-meta small { font-size: 13px; color: var(--admin-muted); }
  .pbs-overview-ok {
    display: flex; align-items: center; gap: 8px; margin: 4px 0; color: var(--admin-green); font-size: 14px;
  }
  .pbs-overview-audit { list-style: none; margin: 0; padding: 0; display: grid; }
  .pbs-overview-audit li {
    display: flex; align-items: baseline; justify-content: space-between; gap: 12px;
    padding: 10px 0; font-size: 14px;
  }
  .pbs-overview-audit li + li { border-top: 1px solid var(--admin-line); }
  .pbs-overview-audit-main { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; min-width: 0; }
  .pbs-overview-audit small { color: var(--admin-muted); font-size: 12px; white-space: nowrap; }
  @media ${adminMobileQuery} {
    .pbs-admin .pbs-overview-tile {padding-inline:clamp(10px, 3.8vw, 16px)}
    .pbs-overview-tile strong {font-size:25px;font-weight:800}
    .pbs-overview-tile span {align-items:baseline;line-height:1.4;text-wrap:balance}
    .pbs-overview-tile svg {align-self:flex-start;margin-top:1px}
    .pbs-overview-stats { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .pbs-overview-audit li { flex-direction: column; gap: 4px; }
  }
`;
