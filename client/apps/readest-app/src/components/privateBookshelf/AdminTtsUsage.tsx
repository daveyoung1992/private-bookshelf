import { useCallback, useState } from 'react';
import type { PrivateBookshelfApi, TtsAccount, TtsAccountQuota, TtsUsageAttempt, TtsVoiceGroup } from '@/services/privateBookshelf';
import { AiTime, aiReason, useAiRead } from './AdminAiState';
import { AdminEmpty, AdminStatus, AdminTable, AdminTitle } from './AdminUi';
import { AdminProviderUsage, providerUsagePeriods } from './AdminProviderUsage';
import { ttsProviderLabel } from './AdminTts';
import { AdminTtsFeedback, AdminTtsTabs, ttsAccountHref, ttsBillingLabel, ttsGroupHref } from './AdminTtsUi';

const attemptStatus = { pending: '处理中', succeeded: '成功', rejected: '供应商拒绝', uncertain: '结果未知' };
const providers = ['azure', 'fish', 'speechify', 'qwen', 'mock'];
const count = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 12 });

const sources = { immediate: '即时朗读', background: '后台生产', preview: '试听' };
const budgets = { personal: '个人', public: '书库', admin: '管理' };
type Filters = Partial<Record<'source' | 'account_id' | 'provider' | 'book_id' | 'month' | 'from' | 'to' | 'group_id' | 'status', string>>;

function QuotaCard({ api, id, account, quota, disabled }: {
  api: PrivateBookshelfApi;
  id: string;
  account?: TtsAccount;
  quota?: TtsAccountQuota;
  disabled: boolean;
}) {
  const billing = quota?.billing ?? account?.billing;
  const provider = account?.provider;
  return <section className='pbs-admin-inset pbs-admin-stack'>
    <h3>{account ? <a href={ttsAccountHref(id)}>{account.label}</a> : id}</h3>
    <p>{provider && <>{ttsProviderLabel(provider)} · </>}本站计费设置 {billing ? ttsBillingLabel[billing] : '未知'}</p>
    <AdminProviderUsage api={api} kind='tts' id={id} label={account?.label ?? id} snapshot={quota?.official}
      refreshable={provider === 'azure' || provider === 'fish' || provider === 'speechify'} disabled={disabled} />
  </section>;
}

function RoutingRecords({ quotas, accounts }: { quotas: TtsAccountQuota[]; accounts: Map<string, TtsAccount> }) {
  if (!quotas.length) return null;

  return <section className='pbs-admin-panel pbs-admin-stack'>
    <h2>本站路由状态</h2>
    <div className='pbs-admin-grid'>
      {quotas.map((quota) => <div key={quota.account_id} className='pbs-admin-inset pbs-admin-stack'>
        <h3>{accounts.get(quota.account_id)?.label ?? quota.account_id}</h3>
        {quota.windows.map((window, index) => <p key={`${window.period}:${window.reset_at}:${index}`}>
          {providerUsagePeriods[window.period]}路由窗口{window.reset_at && <> · 重置 <AiTime value={window.reset_at} /></>}
          {window.local_chars != null && <> · 本站计入 {count.format(window.local_chars)} 字符</>}
          {window.reserved_chars != null && <> · 在途预留 {count.format(window.reserved_chars)} 字符</>}
        </p>)}
        {quota.holds.map((hold) => <p key={hold.code}>
          {aiReason(hold.code, '账号暂不可用。')} {hold.retry_at ? <>预计可重试 <AiTime value={hold.retry_at} /></> : '恢复时间未知'}
        </p>)}
      </div>)}
    </div>
  </section>;
}

function AttemptsTable({ attempts, accounts, groups, books }: {
  attempts: TtsUsageAttempt[];
  accounts: Map<string, TtsAccount>;
  groups: Map<string, TtsVoiceGroup>;
  books: Map<string, string>;
}) {
  if (!attempts.length) return <AdminEmpty>没有符合条件的合成请求。</AdminEmpty>;

  return <AdminTable headings={['请求时间', '书籍', '来源 / 预算', '实际供应商账号', '实际音色', '音色组', '请求字符', '请求状态']}>
    {attempts.map((attempt) => {
      const account = accounts.get(attempt.account_id);
      const group = attempt.group_id ? groups.get(attempt.group_id) : undefined;
      const voice = account?.voices.find((item) => item.id === attempt.voice_id);
      return <tr key={attempt.id}>
        <td><AiTime value={attempt.started_at} /></td>
        <td>{attempt.book_id ? books.get(attempt.book_id) ?? attempt.book_id : '未归属'}</td>
        <td>{attempt.source ? sources[attempt.source] : '历史记录'}
          {attempt.budget && <><br /><small>{budgets[attempt.budget]}预算</small></>}</td>
        <td>{account ? <a href={ttsAccountHref(account.id)}>{account.label}</a>
          : attempt.account_id.startsWith('legacy:') ? '默认账号' : attempt.account_id}
          <br /><small>{attempt.provider ? ttsProviderLabel(attempt.provider) : '供应商未知'}</small></td>
        <td>{voice?.label ?? attempt.voice_id}</td>
        <td>{group ? <a href={ttsGroupHref(group.id)}>{group.label}</a> : attempt.group_id ?? '无音色组'}</td>
        <td>{count.format(attempt.requested_chars)}</td>
        <td><AdminStatus active={attempt.status === 'succeeded'}>{attemptStatus[attempt.status]}</AdminStatus>
          {attempt.error && <><br /><small>{attempt.error === 'canceled'
            ? '播放已取消。' : aiReason(attempt.error, '供应商请求失败。')}</small></>}</td>
      </tr>;
    })}
  </AdminTable>;
}

function UsageSelect({ label, all, value, onChange, options }: {
  label: string;
  all: string;
  value?: string;
  onChange: (value?: string) => void;
  options: Map<string, string>;
}) {
  return <label className='pbs-admin-field'>{label}
    <select value={value === undefined ? '' : `value:${value}`}
      onChange={(event) => onChange(event.target.value ? event.target.value.slice(6) : undefined)}>
      <option value=''>{all}</option>
      {value !== undefined && !options.has(value) && <option value={`value:${value}`}>{value}</option>}
      {[...options].map(([id, title]) => <option key={id} value={`value:${id}`}>{title}</option>)}
    </select>
  </label>;
}

function usageRouteFilters(): Filters {
  if (typeof window === 'undefined') return {};
  const [section, book] = window.location.hash.split('/');
  if (section !== '#tts-usage' || !book) return {};
  try {
    return { book_id: decodeURIComponent(book) };
  } catch { return {}; }
}

export function AdminTtsUsage({ api }: { api: PrivateBookshelfApi }) {
  const [filters, setFilters] = useState<Filters>(usageRouteFilters);
  const [cursors, setCursors] = useState<string[]>([]);
  const query = new URLSearchParams({ limit: '25' });
  for (const [field, value] of Object.entries(filters)) {
    if (value === '') query.set(`${field}_missing`, '1');
    else if (value !== undefined) query.set(field, value);
  }
  const cursor = cursors.at(-1);
  if (cursor) query.set('cursor', cursor);
  const queryKey = query.toString();

  const loadCatalog = useCallback(async () => {
    const [catalog, groups, books] = await Promise.all([api.adminTtsAccounts(), api.adminVoiceGroups(), api.adminBooks()]);
    return { catalog, groups, books };
  }, [api]);
  const loadPage = useCallback(async () => ({ key: queryKey, usage: await api.adminTtsUsage(new URLSearchParams(queryKey)) }),
    [api, queryKey]);
  const catalog = useAiRead(loadCatalog, '暂时无法读取书籍或 TTS 账号。');
  const page = useAiRead(loadPage, '暂时无法读取 TTS 用量。');
  const usage = page.data?.key === queryKey ? page.data.usage : undefined;
  const loading = catalog.loading || page.loading;
  const error = catalog.error || page.error;
  const attempts = usage?.attempts ?? [];
  const accounts = new Map(catalog.data?.catalog.accounts.map((account) => [account.id, account]));
  const groups = new Map(catalog.data?.groups.map((group) => [group.id, group]));
  const books = new Map(catalog.data?.books.map((book) => [book.id, book.title]));
  const snapshots = new Map(page.data?.usage.accounts.map((quota) => [quota.account_id, quota]));
  const accountOptions = new Map([...accounts].map(([id, account]) => [id, account.label]));
  const groupOptions = new Map([['', '无音色组'], ...[...groups].map(([id, group]): [string, string] => [id, group.label])]);
  const bookOptions = new Map([['', '未归属'], ...books]);
  const providerOptions = new Map([['', '供应商未知'], ...providers.map((id): [string, string] => [id, ttsProviderLabel(id)])]);
  for (const attempt of attempts) {
    if (!accountOptions.has(attempt.account_id)) accountOptions.set(attempt.account_id, attempt.account_id);
    if (attempt.group_id && !groupOptions.has(attempt.group_id)) groupOptions.set(attempt.group_id, attempt.group_id);
    if (attempt.book_id && !bookOptions.has(attempt.book_id)) bookOptions.set(attempt.book_id, attempt.book_id);
    if (attempt.provider && !providerOptions.has(attempt.provider)) providerOptions.set(attempt.provider, ttsProviderLabel(attempt.provider));
  }
  const quotaAccounts = [...new Set([...accounts.keys(), ...snapshots.keys()])].filter((id) =>
    (!filters.account_id || id === filters.account_id) &&
    (filters.provider === undefined || accounts.get(id)?.provider === filters.provider));
  const visibleRouting = [...snapshots.values()].filter((quota) => quotaAccounts.includes(quota.account_id) &&
    (quota.windows.length || quota.holds.length));

  function setFilter(field: keyof Filters, value?: string) {
    setFilters((current) => {
      const next = { ...current, [field]: value };
      if (value && field === 'month') { delete next.from; delete next.to; }
      if (value && (field === 'from' || field === 'to')) delete next.month;
      return next;
    });
    setCursors([]);
  }

  const disabled = loading || !!error;
  const next = usage?.next_cursor;
  return <>
    <AdminTitle title='TTS 用量与账期' description='按书和供应商查询实际发起的合成与请求结果。'
      actions={<button type='button' className='pbs-admin-button' disabled={loading}
        onClick={() => void Promise.all([catalog.refresh(), page.refresh()])}>重新读取页面数据</button>} />
    <AdminTtsTabs current='tts-usage' />
    <AdminTtsFeedback error={error} loading={loading} />
    {quotaAccounts.length > 0 && <section className='pbs-admin-panel pbs-admin-stack'>
      <h2>供应商用量与账期</h2>
      <div className='pbs-admin-grid'>
        {quotaAccounts.map((id) => <QuotaCard key={id} api={api} id={id} account={accounts.get(id)}
          quota={snapshots.get(id)} disabled={disabled} />)}
      </div>
    </section>}
    <RoutingRecords quotas={visibleRouting} accounts={accounts} />
    <section className='pbs-admin-panel pbs-admin-stack'>
      <h2>本站合成记录</h2>
      <fieldset className='pbs-admin-toolbar border-0 p-0' disabled={disabled}>
        <UsageSelect label='供应商' all='全部供应商' options={providerOptions} value={filters.provider}
          onChange={(value) => setFilter('provider', value)} />
        <UsageSelect label='供应商账号' all='全部账号' options={accountOptions} value={filters.account_id}
          onChange={(value) => setFilter('account_id', value)} />
        <UsageSelect label='书籍' all='全部书籍' options={bookOptions} value={filters.book_id}
          onChange={(value) => setFilter('book_id', value)} />
        <label className='pbs-admin-field'>账期（UTC 月）
          <input type='month' value={filters.month ?? ''} onChange={(event) => setFilter('month', event.target.value || undefined)} />
        </label>
        <details><summary>自选 UTC 账期</summary>
          <label className='pbs-admin-field'>起始日
            <input type='date' value={filters.from ?? ''} onChange={(event) => setFilter('from', event.target.value || undefined)} />
          </label>
          <label className='pbs-admin-field'>截止日（不含）
            <input type='date' value={filters.to ?? ''} onChange={(event) => setFilter('to', event.target.value || undefined)} />
          </label>
        </details>
        <UsageSelect label='音色组' all='全部音色组' options={groupOptions} value={filters.group_id}
          onChange={(value) => setFilter('group_id', value)} />
        <UsageSelect label='请求来源' all='全部来源' options={new Map(Object.entries(sources))} value={filters.source}
          onChange={(value) => setFilter('source', value)} />
        <UsageSelect label='请求状态' all='全部状态' options={new Map(Object.entries(attemptStatus))} value={filters.status}
          onChange={(value) => setFilter('status', value)} />
      </fieldset>
      {usage && <>
        {usage.summary && <div className='pbs-admin-stack'>
          <strong>筛选合计 · {count.format(usage.summary.requests)} 次 · {count.format(usage.summary.chars)} 字符</strong>
          <div className='pbs-admin-toolbar'>{Object.entries(usage.summary.by_status).map(([status, totals]) =>
            <span key={status}>{attemptStatus[status as keyof typeof attemptStatus]} {count.format(totals.requests)} 次 / {count.format(totals.chars)} 字符</span>)}</div>
        </div>}
        <p className='pbs-admin-caption'>本站统计发送给合成器的请求和文本字符，包含实际发起的重选请求。复用缓存音频时计数为零。</p>
        <details><summary>供应商读数说明</summary>
          <p>Azure Monitor 提供资源级字符汇总，Fish 提供钱包余额和套餐额度，Speechify 提供工作区余额和按模型汇总用量。
            供应商汇总读数独立于本站请求记录，不对应单笔请求的扣费结果。</p>
        </details>
        <AttemptsTable attempts={attempts} accounts={accounts} groups={groups} books={books} />
        {(cursors.length > 0 || next) && <div className='pbs-admin-actions'>
          <button type='button' className='pbs-admin-button' disabled={disabled || !cursors.length}
            onClick={() => setCursors(cursors.slice(0, -1))}>上一页</button>
          <span>第 {cursors.length + 1} 页</span>
          <button type='button' className='pbs-admin-button' disabled={disabled || !next}
            onClick={() => { if (next) setCursors([...cursors, next]); }}>下一页</button>
        </div>}
      </>}
    </section>
  </>;
}
