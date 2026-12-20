import { Button, Select } from '@headlessui/react';
import { useCallback, useId, useState } from 'react';
import type {
  PrivateBookshelfApi, ProviderUsageConfig, ProviderUsageConfigInput, ProviderUsageSnapshot, ProviderUsageWindow,
} from '@/services/privateBookshelf';
import { AiFeedback, aiReason, useAiMutation, useAiRead } from './AdminAiState';
import { AdminConfigField, configText } from './AdminProviderConfig';
import { ProviderFlag, ProviderPage, ProviderPanel, ProviderRefresh, ProviderRow, usageHref } from './AdminProviderUi';

const sources = {
  fish: 'Fish Audio 官方', speechify: 'Speechify 官方', azure_monitor: 'Azure Monitor',
  balance_url: '自定义 JSON', gateway: '用量网关', none: '未接入',
};
const statuses = {
  known: '已读取', partial: '部分读数', stale: '读数已过期', unavailable: '读取失败',
  not_configured: '尚未读取', unsupported: '暂不支持',
};
const units: Readonly<Record<string, string>> = {
  characters: '字符', seconds: '秒', credits: '积分', requests: '次', tokens: 'Token', percent: '%',
};
export const providerUsagePeriods = {
  '1h': '1 小时', '5h': '5 小时', day: '每日', week: '每周', month: '每月', other: '其他窗口',
} satisfies Record<ProviderUsageWindow['period'], string>;
const numberFormat = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 20 });

export function providerSource(snapshot?: ProviderUsageSnapshot) {
  return sources[snapshot?.source ?? 'none'];
}

export function usageStatus(snapshot?: ProviderUsageSnapshot) {
  if (!snapshot || (snapshot.status === 'unavailable' && !snapshot.checked_at && !snapshot.error)) return '尚未读取';
  return statuses[snapshot.status];
}

export function utcTime(value?: string | null) {
  if (!value || !Number.isFinite(Date.parse(value))) return '—';
  return new Date(value).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
}

export function quantity(value?: string | number | null, unit?: string | null) {
  if (value == null) return '—';
  const amount = typeof value === 'number' ? numberFormat.format(value) : value;
  if (!unit) return amount;
  return unit === 'percent' || unit === '%' ? `${amount}%` : `${amount} ${Object.hasOwn(units, unit) ? units[unit] : unit}`;
}

function QuotaWindow({ window, azure }: { window: ProviderUsageWindow; azure: boolean }) {
  const period = providerUsagePeriods[window.period];
  const title = window.label ? `${window.label} · ${period}` : period;
  const percent = window.used_percent ?? (window.limit && window.used != null
    ? Math.round(window.used / window.limit * 1000) / 10 : undefined);
  return <div className='pv-window'>
    <div className='pv-spread'><strong>{title}</strong><span>{percent != null ? `${quantity(percent, 'percent')} 已用` : '—'}</span></div>
    {percent != null && <progress aria-label={`${title}已用额度`} max={100} value={percent} />}
    {(window.used != null || window.limit != null) && <small>
      已用 {quantity(window.used, window.unit)} · {azure ? '本站配置上限' : '上限'} {quantity(window.limit, window.unit)}
    </small>}
    <small>{window.starts_at && `开始 ${utcTime(window.starts_at)} · `}重置 {utcTime(window.reset_at)}</small>
    {window.exhausted && <strong>额度已用完</strong>}
  </div>;
}

type AccountProps = { api: PrivateBookshelfApi; kind: 'ai' | 'tts'; id: string; label: string };

export function AdminProviderUsage({ api, kind, id, label, snapshot, configurable, refreshable }: AccountProps & {
  snapshot?: ProviderUsageSnapshot; configurable: boolean; refreshable: boolean;
}) {
  const mutation = useAiMutation();
  const [refreshed, setRefreshed] = useState<ProviderUsageSnapshot>();
  const reading = refreshed ?? snapshot;
  const balance = reading?.balance;
  const info = <>
    <strong>{providerSource(reading)}</strong>
    <small>{usageStatus(reading)}{reading?.as_of && ` · ${utcTime(reading.as_of)}`}</small>
  </>;
  return <ProviderPanel>
    <h2>{label}</h2>
    {refreshable && reading?.status !== 'unsupported' ? <ProviderRefresh run={async () => {
      let success = false;
      await mutation.run(async () => {
        const next = await api.adminRefreshProviderUsage(kind, id);
        setRefreshed(next);
        success = next.status === 'known' || next.status === 'partial';
      }, '');
      return success;
    }}>{info}</ProviderRefresh> : <div>{info}</div>}
    <AiFeedback error={mutation.error} />
    {reading?.error && <small>{aiReason(reading.error, '未能获取新的用量读数。')}</small>}
    <p>{reading?.windows.length || balance || reading?.metrics.length ? '供应商当前窗口' : '供应商额度未知'}</p>
    {reading?.windows.map((window, index) => <QuotaWindow key={index} window={window} azure={reading.source === 'azure_monitor'} />)}
    <small>可用余额　{quantity(balance?.remaining, balance?.currency ?? balance?.unit)}{balance?.insufficient && ' · 余额不足'}</small>
    {reading?.metrics.map((metric, index) => <small key={`${metric.id}:${index}`}>
      {metric.label}{metric.period && `（${providerUsagePeriods[metric.period]}）`} {quantity(metric.value, metric.currency ?? metric.unit)}
    </small>)}
    {reading?.source === 'gateway' && <small>网关读数可能包含其他客户端的调用。</small>}
    {(reading?.checked_at || reading?.next_check_at) && <details><summary>检查时间</summary>
      <small>最近检查 {utcTime(reading.checked_at)} · 下次检查 {utcTime(reading.next_check_at)}</small>
    </details>}
    {configurable && <ProviderRow title='额度接口配置' sub='来源、只读授权' href={`${usageHref(kind, id)}/config`} />}
  </ProviderPanel>;
}

// The synthesis account editor links to the same configuration page as the usage overview.
export function AdminProviderUsageConfig({ kind, id, disabled }: Omit<AccountProps, 'label'> & { disabled: boolean }) {
  return disabled ? null : <a href={`${usageHref(kind, id)}/config`}>额度接口配置</a>;
}

type Source = ProviderUsageConfig['source'];
function UsageCredential({ source, configured }: { source: Exclude<Source, 'none'>; configured: boolean }) {
  const [remove, setRemove] = useState(false);
  const hintId = useId();
  const label = {
    azure_monitor: '客户端密钥', balance_url: 'Bearer 令牌（可选）', gateway: 'Gateway 只读密钥（可选）',
  }[source];
  const hint = {
    azure_monitor: '服务器使用此凭据读取 Azure Monitor。',
    balance_url: '留空时，服务器以无认证方式读取接口。',
    gateway: '建议使用单独的只读密钥。未设置专用密钥时，服务器沿用 AI 账号密钥。',
  }[source];
  return <>
    <AdminConfigField label={label} name='credential' type='password' autoComplete='new-password'
      required={source === 'azure_monitor' && !configured} disabled={remove} aria-describedby={hintId} />
    <small id={hintId}>{configured
      ? '服务地址和资源配置不变时，留空保留现有凭据。更换连接目标时，请重新填写凭据。' : hint}</small>
    {source !== 'azure_monitor' && configured && <>
      <ProviderFlag checked={remove} onChange={setRemove}
        label={source === 'gateway' ? '移除专用密钥并沿用 AI 账号密钥' : '移除 Bearer 令牌并使用无认证方式'} />
      {remove && <input type='hidden' name='remove_credential' value='1' />}
    </>}
  </>;
}

function usageConfigInput(fields: FormData, config: ProviderUsageConfig): ProviderUsageConfigInput {
  const source = configText(fields, 'source');
  const secret = configText(fields, 'credential');
  const hadOtherCredential = config.source !== source && config.source !== 'none' && config.credential_configured;
  const credential = secret ? { credential: secret }
    : fields.has('remove_credential') || hadOtherCredential ? { credential: null } : {};
  switch (source) {
    case 'balance_url': return { source, url: configText(fields, 'url'), ...credential };
    case 'gateway': return { source, ...credential };
    case 'azure_monitor': {
      const monthlyLimit = configText(fields, 'monthly_limit');
      return { source, tenant_id: configText(fields, 'tenant_id'), client_id: configText(fields, 'client_id'),
        resource_id: configText(fields, 'resource_id'), ...credential,
        ...(monthlyLimit && { monthly_limit: Number(monthlyLimit) }) };
    }
    default: return { source: 'none' };
  }
}

function ConfigForm({ api, kind, id, label, config }: AccountProps & { config: ProviderUsageConfig }) {
  const [source, setSource] = useState(config.source);
  const azure = config.source === 'azure_monitor' ? config : undefined;
  const mutation = useAiMutation();
  return <form className='pbs-admin-panel' aria-label='额度接口配置' onSubmit={(event) => {
    event.preventDefault();
    const input = usageConfigInput(new FormData(event.currentTarget), config);
    const route = window.location.hash;
    void mutation.run(async () => {
      await api.adminSaveProviderUsageConfig(kind, id, input);
      if (route === window.location.hash) window.location.hash = usageHref(kind, id);
    }, '');
  }}>
    <fieldset className='pbs-admin-stack' disabled={mutation.busy}>
      <p>{label}</p>
      <label className='pbs-admin-field'>用量来源
        <Select name='source' value={source} onChange={(event) => setSource(event.target.value as Source)}>
          <option value='none'>未接入</option>
          {kind === 'ai' ? <>
            <option value='gateway'>用量网关</option>
            <option value='balance_url'>自定义 JSON</option>
          </> : <option value='azure_monitor'>Azure Monitor</option>}
        </Select>
      </label>
      {source === 'balance_url' && <>
        <AdminConfigField label='JSON 额度接口地址' name='url' type='url'
          defaultValue={config.source === source ? config.url : undefined} required />
        <small>支持 HTTPS 地址，或使用 HTTP 的环回和私有 IP 地址。地址须省略查询参数和内嵌凭据。</small>
      </>}
      {source === 'gateway' && <small>服务器使用 AI 账号的服务地址读取用量。</small>}
      {source !== 'none' && <UsageCredential key={source} source={source}
        configured={config.source === source && config.credential_configured} />}
      {source === 'azure_monitor' && <>
        <AdminConfigField label='租户 ID' name='tenant_id' defaultValue={azure?.tenant_id} required />
        <AdminConfigField label='客户端 ID' name='client_id' defaultValue={azure?.client_id} required />
        <AdminConfigField label='Azure Speech 资源 ID' name='resource_id' defaultValue={azure?.resource_id} required />
        <AdminConfigField label='本站每月字符上限（可选）' name='monthly_limit' type='number' min={1} step={1}
          defaultValue={azure?.monthly_limit} />
      </>}
      <AiFeedback error={mutation.error} />
      <Button type='submit' className='pbs-admin-button primary'>{mutation.busy ? '保存中…' : '保存用量配置'}</Button>
    </fieldset>
  </form>;
}

export function ProviderConfigPage(props: AccountProps) {
  const { api, kind, id } = props;
  const load = useCallback(() => api.adminProviderUsageConfig(kind, id), [api, kind, id]);
  const { data, loading, error, refresh } = useAiRead(load, '暂时无法读取用量配置。');
  return <ProviderPage title='额度接口配置' back={usageHref(kind, id)}>
    <AiFeedback loading={loading} error={error} retry={() => void refresh()} />
    {data && <ConfigForm {...props} config={data} />}
  </ProviderPage>;
}
