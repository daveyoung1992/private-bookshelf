import { useCallback, useState } from 'react';
import type { AiAccount, PrivateBookshelfApi, TtsAccount, TtsAccountQuota } from '@/services/privateBookshelf';
import { AiFeedback, aiReason, useAiRead } from './AdminAiState';
import {
  AdminProviderUsage, ProviderConfigPage, providerSource, providerUsagePeriods, quantity, usageStatus, utcTime,
} from './AdminProviderUsage';
import { ProviderPage, ProviderPanel, ProviderRow, decodeProviderId, usageHref, useProviderHash } from './AdminProviderUi';
import { ttsBillingLabel } from './AdminTtsUi';
import { AdminEmpty } from './AdminUi';
import { AdminUsageCalls } from './AdminUsageCalls';
import { currentPeriod, UsagePeriodFields, useTtsPage, type PeriodProps } from './AdminUsagePeriod';

type Props = { api: PrivateBookshelfApi };
const root = '#tts-usage';

function Overview({ api }: Props) {
  const ai = useAiRead(useCallback(() => api.adminAiAccounts(), [api]), '暂时无法读取分析账号。');
  const tts = useAiRead(useCallback(() => api.adminTtsAccounts(), [api]), '暂时无法读取合成账号。');
  const quotas = useAiRead(useCallback(async () => (await api.adminTtsUsage(new URLSearchParams({ limit: '1' }))).accounts, [api]),
    '暂时无法读取合成额度。');
  const snapshots = new Map(quotas.data?.map((quota) => [quota.account_id, quota.official]));
  return <ProviderPage title='用量与额度'>
    <ProviderPanel>
      <ProviderRow title='调用明细' sub='按 UTC 账期、账号、书籍及来源查询' href={`${root}/calls`} />
    </ProviderPanel>
    <ProviderPanel>
      <h2>分析服务</h2>
      <AiFeedback error={ai.error} loading={ai.loading} retry={() => void ai.refresh()} />
      {ai.data?.map(({ id, label, usage }) => <ProviderRow key={id} title={label} href={usageHref('ai', id)}
        sub={`${providerSource(usage.official)} · ${usageStatus(usage.official)}`} />)}
      {ai.data?.length === 0 && <AdminEmpty>暂无分析账号。</AdminEmpty>}
    </ProviderPanel>
    <ProviderPanel>
      <h2>语音合成</h2>
      <AiFeedback error={tts.error || quotas.error} retry={() => void Promise.all([tts.refresh(), quotas.refresh()])} />
      {(tts.loading || quotas.loading) && <p role='status'>正在读取合成账号…</p>}
      {tts.data?.accounts.map(({ id, label }) => {
        const snapshot = snapshots.get(id);
        return <ProviderRow key={id} title={label} href={usageHref('tts', id)}
          sub={snapshot ? `${providerSource(snapshot)} · ${usageStatus(snapshot)}` : '尚未读取'} />;
      })}
      {tts.data?.accounts.length === 0 && <AdminEmpty>暂无合成账号。</AdminEmpty>}
    </ProviderPanel>
  </ProviderPage>;
}

function AiUsage({ api, account }: Props & { account: AiAccount }) {
  const rows = account.usage.recorded ?? [];
  const month = rows[0]?.month ?? currentPeriod().month;
  const tokens = rows.filter((row) => row.month === month).reduce((sum, row) => sum + row.total_tokens, 0);
  return <>
    <AdminProviderUsage api={api} kind='ai' id={account.id} label={account.label} snapshot={account.usage.official}
      configurable refreshable />
    <ProviderPanel>
      <h2>本站账期</h2>
      <label className='pbs-admin-field'>账期（UTC）<select disabled><option>{month}</option></select></label>
      <strong className='pv-total'>{quantity(tokens)} <span>Token</span></strong>
      <small>仅提供本月按模型汇总的分析与连接测试用量。</small>
      <ProviderRow title='调用明细' href={`${root}/calls/ai/${encodeURIComponent(account.id)}`} />
    </ProviderPanel>
  </>;
}

function Routing({ quota, reserve }: { quota?: TtsAccountQuota; reserve?: number }) {
  return <>
    {quota?.windows.map((window, index) => <small key={index}>
      {providerUsagePeriods[window.period]}路由窗口{window.reset_at && ` · 重置 ${utcTime(window.reset_at)}`}
      {window.local_chars != null && ` · 本站计入 ${quantity(window.local_chars, 'characters')}`}
      {window.reserved_chars != null && ` · 在途预留 ${quantity(window.reserved_chars, 'characters')}`}
    </small>)}
    {reserve != null && <small>后台预留 {quantity(reserve, 'characters')}</small>}
    {quota?.holds.map((hold) => <small key={hold.code}>
      {aiReason(hold.code, '账号暂不可用。')} {hold.retry_at ? `预计可重试 ${utcTime(hold.retry_at)}` : '恢复时间未知'}
    </small>)}
  </>;
}

function TtsUsage({ api, account, period, change }: Props & PeriodProps & { account: TtsAccount }) {
  const { id, label, provider } = account;
  const config = useAiRead(useCallback(() => api.adminTtsAccountConfig(id), [api, id]), '暂时无法读取后台预留。');
  const page = useTtsPage(api, period, { account_id: id });
  const quota = page.data?.usage.accounts.find((entry) => entry.account_id === id);
  const billing = quota?.billing ?? account.billing;
  return <>
    <AdminProviderUsage api={api} kind='tts' id={id} label={label} snapshot={quota?.official}
      configurable={provider === 'azure'} refreshable={['azure', 'fish', 'speechify'].includes(provider)} />
    <ProviderPanel>
      <h2>本站账期</h2>
      <UsagePeriodFields period={period} change={change} />
      <AiFeedback error={page.error || config.error} retry={() => void Promise.all([page.refresh(), config.refresh()])} />
      {page.loading ? <p role='status'>正在读取账期…</p> : <strong className='pv-total'>
        {quantity(page.usage?.summary?.chars)} <span>字符</span>
      </strong>}
      {billing && <small>计费方式 {ttsBillingLabel[billing]}</small>}
      <Routing quota={quota} reserve={config.data?.background_reserve_chars} />
      <ProviderRow title='调用明细' href={`${root}/calls/tts/${encodeURIComponent(id)}`} />
    </ProviderPanel>
  </>;
}

function AccountUsage({ api, id, kind, config, ...period }: Props & PeriodProps & {
  id: string; kind: 'ai' | 'tts'; config: boolean;
}) {
  const load = useCallback(async () => {
    if (kind === 'ai') return (await api.adminAiAccounts()).find((account) => account.id === id);
    return (await api.adminTtsAccounts()).accounts.find((account) => account.id === id);
  }, [api, kind, id]);
  const { data, error, loading, refresh } = useAiRead(load, '暂时无法读取账号。');
  if (config && data && (!('provider' in data) || data.provider === 'azure')) {
    return <ProviderConfigPage api={api} kind={kind} id={id} label={data.label} />;
  }
  return <ProviderPage title='用量与额度' back={root}>
    <AiFeedback error={error} retry={() => void refresh()} />
    {loading ? <p role='status'>正在读取账号…</p> : data ? 'provider' in data
      ? <TtsUsage api={api} account={data} {...period} /> : <AiUsage api={api} account={data} />
      : !error && <AdminEmpty>该账号已不可用。</AdminEmpty>}
  </ProviderPage>;
}

export function AdminTtsUsage({ api }: Props) {
  const hash = useProviderHash();
  const [period, change] = useState(currentPeriod);
  const [base = root, detail] = hash.split('/detail/');
  const [section, view, kind, encoded, action] = base.split('/');
  const id = decodeProviderId(encoded);
  if (section !== root || !view) return <Overview api={api} />;
  if (view === 'account' && id && (kind === 'ai' || kind === 'tts')) {
    return <AccountUsage key={base} api={api} id={id} kind={kind} config={action === 'config'} period={period} change={change} />;
  }
  // Playback diagnostics deep-link to #tts-usage/<encoded book id>.
  const book = view === 'calls' ? undefined : decodeProviderId(view);
  const scope = id && (kind === 'ai' || kind === 'tts') ? { kind, id } as const : undefined;
  return <AdminUsageCalls key={base} api={api} base={base} scope={scope} book={book} detail={detail}
    period={period} change={change} />;
}
