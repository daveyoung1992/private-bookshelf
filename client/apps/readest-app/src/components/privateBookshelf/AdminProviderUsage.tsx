import { useCallback, useId, useState } from 'react';
import type {
  PrivateBookshelfApi, ProviderUsageConfig, ProviderUsageSnapshot, ProviderUsageWindow,
} from '@/services/privateBookshelf';
import { AiFeedback, AiTime, aiReason, useAiMutation, useAiRead } from './AdminAiState';
import { AdminConfigDisclosure, AdminConfigField, AdminConfigForm, configText } from './AdminProviderConfig';
import { AdminStatus } from './AdminUi';

const statusLabels = {
  known: '最新', partial: '部分', stale: '已过期', unavailable: '读取失败',
  not_configured: '未接入', unsupported: '未接入',
} satisfies Record<ProviderUsageSnapshot['status'], string>;
const sourceLabels = {
  fish: 'Fish Audio 官方读数', speechify: 'Speechify 官方读数', azure_monitor: 'Azure Monitor 官方读数',
  balance_url: '自定义 JSON 额度接口', gateway: '网关用量接口', none: '无读数来源',
} satisfies Record<ProviderUsageSnapshot['source'], string>;
const units: Readonly<Record<string, string>> = {
  characters: '字符', seconds: '秒', credits: '积分', requests: '次', tokens: 'Token', percent: '%',
};
export const providerUsagePeriods = {
  '1h': '1 小时', '5h': '5 小时', day: '每日', week: '每周', month: '每月', other: '其他窗口',
} satisfies Record<ProviderUsageWindow['period'], string>;
const numberFormat = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 20 });

function quantity(value: string | number | null | undefined, unit?: string | null) {
  if (value == null) return '未知';
  const amount = typeof value === 'number' ? numberFormat.format(value) : value;
  if (!unit) return amount;
  return (unit === 'percent' || unit === '%') ? `${amount}%` : `${amount} ${Object.hasOwn(units, unit) ? units[unit] : unit}`;
}

export function ProviderUsageStatus({ snapshot }: { snapshot?: ProviderUsageSnapshot }) {
  const status = snapshot?.status ?? 'not_configured';
  const awaitingFirstRead = status === 'unavailable' && !snapshot?.checked_at && !snapshot?.error;
  return <AdminStatus active={status === 'known'}>{awaitingFirstRead ? '待读取' : statusLabels[status]}</AdminStatus>;
}

function QuotaWindow({ window, configuredLimit }: { window: ProviderUsageWindow; configuredLimit: boolean }) {
  const period = providerUsagePeriods[window.period];
  return <div className='pbs-admin-inset pbs-admin-stack'>
    <div className='pbs-admin-actions'>
      <strong>{window.label && `${window.label} · `}{period} · {units[window.unit]}</strong>
      {window.exhausted && <AdminStatus active={false}>额度已用完</AdminStatus>}
    </div>
    {(window.used != null || window.limit != null || window.used_percent == null) && <p>
      {(window.used != null || window.used_percent == null) && <>已用 {quantity(window.used, window.unit)} · </>}
      {configuredLimit ? '本站配置上限' : '上限'} {quantity(window.limit, window.unit)}
    </p>}
    {window.used_percent != null && <div>
      <progress max={100} value={window.used_percent} aria-label={`${window.label ?? ''}${period}${units[window.unit]}额度使用比例`} />{' '}
      <span>{quantity(window.used_percent, 'percent')} 已用</span>
    </div>}
    <small>窗口开始 <AiTime value={window.starts_at} /> · 重置 <AiTime value={window.reset_at} /></small>
  </div>;
}

export function AdminProviderUsage({ api, kind, id, label, snapshot, refreshable = true, disabled }: {
  api: PrivateBookshelfApi;
  kind: 'ai' | 'tts';
  id: string;
  label: string;
  snapshot?: ProviderUsageSnapshot;
  refreshable?: boolean;
  disabled?: boolean;
}) {
  const mutation = useAiMutation();
  const [refreshed, setRefreshed] = useState<{ previous?: ProviderUsageSnapshot; value: ProviderUsageSnapshot }>();
  const reading = refreshed && refreshed.previous === snapshot ? refreshed.value : snapshot;
  const balance = reading?.balance;
  const windows = reading?.windows ?? [];
  const metrics = reading?.metrics ?? [];

  return <div className='pbs-admin-stack'>
    <div className='pbs-admin-actions'>
      <span role='status'><ProviderUsageStatus snapshot={reading} /></span>
      <small>{sourceLabels[reading?.source ?? 'none']}</small>
      {refreshable && reading?.status !== 'unsupported' && <button type='button' className='pbs-admin-button'
        aria-label={`立即刷新 ${label} 的供应商读数`} disabled={disabled || mutation.busy}
        onClick={() => void mutation.run(async () => {
          const value = await api.adminRefreshProviderUsage(kind, id);
          setRefreshed({ previous: snapshot, value });
        }, '')}>{mutation.busy ? '正在刷新…' : '立即刷新'}</button>}
    </div>
    {mutation.error && <p role='alert' className='pbs-admin-message error'>{mutation.error}</p>}
    {reading?.source === 'gateway' && <p className='pbs-admin-caption'>读数覆盖 用量网关用量，可能包含其他客户端的调用。</p>}
    {reading?.error && <p className='pbs-admin-caption'>{aiReason(reading.error, '未能获取新的用量读数。')}</p>}
    {reading && (reading.as_of || reading.checked_at || reading.next_check_at) && <small>
      {reading.as_of && <>读数时间 <AiTime value={reading.as_of} /></>}
      {reading.checked_at && <>{reading.as_of && ' · '}最近检查 <AiTime value={reading.checked_at} /></>}
      {reading.next_check_at && <>{(reading.as_of || reading.checked_at) && ' · '}下次检查 <AiTime value={reading.next_check_at} /></>}
    </small>}
    <p>余额 {quantity(balance?.remaining, balance?.currency ?? balance?.unit)}{balance?.insufficient && ' · 余额不足'}</p>
    {windows.length ? windows.map((window, index) => <QuotaWindow key={`${window.period}:${window.unit}:${window.reset_at}:${index}`}
      window={window} configuredLimit={reading?.source === 'azure_monitor' && window.limit != null} />)
      : <p className='pbs-admin-caption'>额度窗口未知。</p>}
    {metrics.length > 0 && <ul>{metrics.map((metric, index) => <li key={`${metric.id}:${metric.period}:${index}`}>
      {metric.label}{metric.period && `（${providerUsagePeriods[metric.period]}）`} {quantity(metric.value, metric.currency ?? metric.unit)}
    </li>)}</ul>}
  </div>;
}

type ConfigSource = ProviderUsageConfig['source'];

function UsageCredential({ source, configured }: { source: Exclude<ConfigSource, 'none'>; configured: boolean }) {
  const [remove, setRemove] = useState(false);
  const hintId = useId();
  const label = {
    azure_monitor: '客户端密钥', balance_url: 'Bearer 令牌（可选）', gateway: 'Gateway 只读密钥（可选）',
  }[source];
  const hint = {
    azure_monitor: '服务器使用此凭据读取 Azure Monitor。',
    balance_url: '留空时，服务器以无认证方式读取接口。',
    gateway: '建议使用单独的只读密钥。留空且没有专用密钥时，服务器沿用 AI 账号的现有密钥。',
  }[source];
  return <>
    <AdminConfigField label={label} name='credential' type='password' autoComplete='new-password'
      required={source === 'azure_monitor' && !configured} disabled={remove} aria-describedby={hintId} />
    <p id={hintId} className='pbs-admin-caption'>{configured
      ? '服务地址和资源配置不变时，留空保留现有凭据。更换连接目标时，请重新填写凭据。' : hint}</p>
    {source !== 'azure_monitor' && configured && <label className='pbs-admin-check'>
      <input name='remove_credential' type='checkbox' checked={remove} onChange={(event) => setRemove(event.target.checked)} />
      {source === 'gateway' ? '移除专用密钥并沿用 AI 账号密钥' : '移除 Bearer 令牌并使用无认证方式'}
    </label>}
  </>;
}

function UsageConfigForm({ config, kind, title, disabled, close, save }: {
  config: ProviderUsageConfig;
  kind: 'ai' | 'tts';
  title: string;
  disabled: boolean;
  close: () => void;
  save: (fields: FormData) => Promise<boolean>;
}) {
  const [source, setSource] = useState(config.source);
  const custom = config.source === 'balance_url' ? config : undefined;
  const azure = config.source === 'azure_monitor' ? config : undefined;
  return <AdminConfigForm title={title} submitLabel='保存用量配置' disabled={disabled} save={save} close={close}>
    <label className='pbs-admin-field'>用量来源
      <select name='source' value={source} onChange={(event) => setSource(event.target.value as ConfigSource)}>
        <option value='none'>未接入</option>
        {kind === 'ai' ? <>
          <option value='gateway'>用量网关</option>
          <option value='balance_url'>自定义 JSON 额度接口</option>
        </> : <option value='azure_monitor'>Azure Monitor</option>}
      </select>
    </label>
    {source === 'balance_url' && <>
      <AdminConfigField label='JSON 额度接口地址' name='url' type='url' defaultValue={custom?.url} required />
      <p className='pbs-admin-caption'>支持 HTTPS 地址，或使用 HTTP 的环回和私有 IP 地址。地址须省略查询参数和内嵌凭据。</p>
    </>}
    {source === 'gateway' && <p className='pbs-admin-caption'>服务器使用 AI 账号的服务地址读取 用量网关用量。</p>}
    {source === 'azure_monitor' && <>
      <div className='pbs-admin-form-grid'>
        <AdminConfigField label='租户 ID' name='tenant_id' defaultValue={azure?.tenant_id} required />
        <AdminConfigField label='客户端 ID' name='client_id' defaultValue={azure?.client_id} required />
      </div>
      <AdminConfigField label='Azure Speech 资源 ID' name='resource_id' defaultValue={azure?.resource_id} required />
      <AdminConfigField label='本站每月字符上限（可选）' name='monthly_limit' type='number' min={1} step={1}
        defaultValue={azure?.monthly_limit} />
    </>}
    {source !== 'none' && <UsageCredential key={source} source={source}
      configured={config.source !== 'none' && config.source === source && config.credential_configured} />}
  </AdminConfigForm>;
}

type UsageConfigInput = Parameters<PrivateBookshelfApi['adminSaveProviderUsageConfig']>[2];

function usageConfigInput(fields: FormData, config: ProviderUsageConfig): UsageConfigInput {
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

function UsageConfigEditor({ api, kind, id, title, disabled, close, save }: {
  api: PrivateBookshelfApi;
  kind: 'ai' | 'tts';
  id: string;
  title: string;
  disabled: boolean;
  close: () => void;
  save: (input: UsageConfigInput) => Promise<boolean>;
}) {
  const load = useCallback(() => api.adminProviderUsageConfig(kind, id), [api, kind, id]);
  const { data, loading, error, refresh } = useAiRead(load, '暂时无法读取供应商用量配置。');

  return <div className='pbs-admin-stack'>
    {loading && <p role='status'>正在读取用量配置…</p>}
    <AiFeedback error={error} busy={disabled} retry={error ? () => void refresh() : undefined} />
    {data && <UsageConfigForm config={data} kind={kind} title={title} disabled={disabled || loading || !!error}
      close={close} save={(fields) => save(usageConfigInput(fields, data))} />}
  </div>;
}

export function AdminProviderUsageConfig({ api, kind, id, disabled, onSaved }: {
  api: PrivateBookshelfApi;
  kind: 'ai' | 'tts';
  id: string;
  disabled: boolean;
  onSaved?: () => Promise<void>;
}) {
  const title = kind === 'ai' ? '配置用量来源' : '配置 Azure Monitor';
  const mutation = useAiMutation();
  const busy = disabled || mutation.busy;
  return <>
    <AdminConfigDisclosure title={title} disabled={busy}>{(close) =>
      <UsageConfigEditor api={api} kind={kind} id={id} title={title} disabled={busy} close={close}
        save={(input) => mutation.run(async () => {
          await api.adminSaveProviderUsageConfig(kind, id, input);
          await onSaved?.();
        }, '用量配置已保存。')} />}</AdminConfigDisclosure>
    <AiFeedback error={mutation.error} notice={mutation.notice} />
  </>;
}
