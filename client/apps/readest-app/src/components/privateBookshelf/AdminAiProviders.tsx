import { Button } from '@headlessui/react';
import { Plus } from 'lucide-react';
import { useCallback, useState } from 'react';
import type { AiAccount, AiAccountConfig, AiProbe, PrivateBookshelfApi } from '@/services/privateBookshelf';
import { AiFeedback, AiTime, aiReason, useAiMutation, useAiRead } from './AdminAiState';
import { AdminAiCatalog, aiAccountHref } from './AdminAiModels';
import { AdminConfigField, configText, hasChangedServiceUrl } from './AdminProviderConfig';
import { providerSource } from './AdminProviderUsage';
import {
  ProviderFlag, ProviderPage, ProviderPanel, ProviderRefresh, ProviderRow,
  decodeProviderId, usageHref, useProviderHash,
} from './AdminProviderUi';
import { AdminEmpty } from './AdminUi';

export { AdminAiSettings } from './AdminAiModels';

type Props = { api: PrivateBookshelfApi };
const root = '#ai-providers';

function probeLabel(result: AiProbe | null) {
  return !result ? '尚未测试' : result.status === 'ok' ? '连通' : '连接失败';
}

function Accounts({ api }: Props) {
  const accounts = useAiRead(useCallback(() => api.adminAiAccounts(), [api]), '暂时无法读取分析账号。');
  const settings = useAiRead(useCallback(() => api.adminAiSettings(), [api]), '暂时无法读取分析模型。');
  const active = settings.data?.models.find((model) => model.active);
  return <ProviderPage title='分析服务' actions={<a className='pbs-admin-button primary' href={`${root}/add`}>
    <Plus size={16} aria-hidden />新增
  </a>}>
    <ProviderPanel>
      <ProviderRow title='分析模型顺序' href='#analysis-settings' sub={active ? `当前 ${active.model_id}`
        : settings.loading ? '正在读取…' : settings.error ? '状态未知' : '暂无可用模型'} />
      <AiFeedback error={settings.error} retry={() => void settings.refresh()} />
    </ProviderPanel>
    <ProviderPanel>
      <h2>供应商账号</h2>
      <AiFeedback error={accounts.error} loading={accounts.loading} retry={() => void accounts.refresh()} />
      {accounts.data?.map((entry) => <ProviderRow key={entry.id} title={entry.label} href={aiAccountHref(entry.id)}
        sub={`OpenAI 兼容 · ${entry.enabled ? '启用' : '停用'} · ${probeLabel(entry.last_test)}`} />)}
      {accounts.data?.length === 0 && <AdminEmpty>暂无分析账号。</AdminEmpty>}
    </ProviderPanel>
  </ProviderPage>;
}

function AccountForm({ api, config, auth }: Props & { config?: AiAccountConfig; auth?: boolean }) {
  const [baseUrl, setBaseUrl] = useState(config?.base_url ?? '');
  const [local, setLocal] = useState(config?.local ?? false);
  const [remove, setRemove] = useState(false);
  const moved = config && (hasChangedServiceUrl(baseUrl, config.base_url) || local !== config.local);
  const mutation = useAiMutation();
  const title = auth ? '账号授权' : config ? '编辑账号' : '新增分析账号';
  return <ProviderPage title={title} back={config ? aiAccountHref(config.id) : root}>
    <form aria-label={title} className='pbs-admin-panel' onSubmit={(event) => {
      event.preventDefault();
      const fields = new FormData(event.currentTarget);
      const route = window.location.hash;
      void mutation.run(async () => {
        const values = { label: configText(fields, 'label'), base_url: baseUrl.trim(), local };
        if (!config) {
          const created = await api.adminCreateAiAccount({ ...values, id: configText(fields, 'id') });
          if (route === window.location.hash) window.location.hash = aiAccountHref(created.id, 'auth');
          return;
        }
        const apiKey = configText(fields, 'api_key');
        await api.adminSaveAiAccountConfig(config.id, auth ? {
          label: config.label, base_url: config.base_url, local: config.local,
          ...(remove ? { api_key: null } : apiKey ? { api_key: apiKey } : {}),
        } : { ...values, ...(moved && { api_key: null }) });
        if (route === window.location.hash) window.location.hash = aiAccountHref(config.id);
      }, '');
    }}>
      <fieldset className='pbs-admin-stack' disabled={mutation.busy}>
        {auth && config ? <>
          <h2>{config.label}</h2>
          <p>当前凭据 {config.credential_configured ? '已配置' : '未配置'}</p>
          <AdminConfigField label='API 密钥' name='api_key' type='password' autoComplete='new-password'
            maxLength={4096} disabled={remove} required={!config.credential_configured && !config.local} />
          {config.credential_configured && <>
            <small>留空保留现有密钥。</small>
            <ProviderFlag label='撤除授权' checked={remove} onChange={setRemove} />
          </>}
        </> : <>
          {config ? <small>账号 ID　{config.id}</small> : <AdminConfigField label='账号 ID' name='id' required />}
          <AdminConfigField label='账号名称' name='label' defaultValue={config?.label} required />
          <AdminConfigField label='服务地址' name='base_url' type='url' value={baseUrl}
            onChange={(event) => setBaseUrl(event.target.value)} required />
          <ProviderFlag label='本地服务' checked={local} onChange={setLocal} />
          {moved && <p className='pbs-admin-caption'>更改连接目标将清除原授权。保存后请在账号授权中重新配置密钥。</p>}
        </>}
        <AiFeedback error={mutation.error} />
        <Button type='submit' className='pbs-admin-button primary'>
          {mutation.busy ? '保存中…' : auth ? '保存授权' : '保存账号配置'}
        </Button>
      </fieldset>
    </form>
  </ProviderPage>;
}

function AccountDetails({ api, account, config, refresh }: Props & {
  account: AiAccount; config?: AiAccountConfig; refresh: () => Promise<void>;
}) {
  const mutation = useAiMutation();
  const [probe, setProbe] = useState<AiProbe>();
  const result = probe ?? account.last_test;
  const id = account.id;
  const settings = useAiRead(useCallback(() => api.adminAiSettings(), [api]), '暂时无法读取分析模型。');
  const model = settings.data?.models.find((entry) => entry.account_id === id && entry.enabled);
  return <>
    <ProviderPanel>
      <div className='pv-spread'><strong>OpenAI 兼容</strong>
        <ProviderFlag label='启用' checked={account.enabled} disabled={mutation.busy} onChange={(enabled) => {
          void mutation.run(async () => { await api.adminUpdateAiAccount(id, { enabled }); await refresh(); }, '');
        }} />
      </div>
      <small>{id} · {account.local ? '本地' : '外部服务'}</small>
      <ProviderRefresh probe testId='admin-ai-test-connection' disabled={!account.enabled || mutation.busy}
        run={async () => {
          let connected = false;
          await mutation.run(async () => {
            const response = await api.adminTestAiAccount(id);
            setProbe(response);
            connected = response.status === 'ok';
          }, '');
          return connected;
        }}>
        <strong>{probeLabel(result)}{result?.latency_ms != null && ` · ${result.latency_ms} ms`}</strong>
        {result && <small><AiTime value={result.checked_at} /></small>}
      </ProviderRefresh>
      {result?.reason && <small>{aiReason(result.reason, '请检查连接和账号授权。')}</small>}
      {model && <small>测试将检查 {model.model_id} 的结构化响应，可能产生用量。</small>}
      <AiFeedback error={mutation.error} />
    </ProviderPanel>
    <ProviderPanel>
      <ProviderRow title='账号配置' sub={config?.base_url} href={aiAccountHref(id, 'edit')} />
      <ProviderRow title='账号授权' sub={config && (config.credential_configured ? '凭据已配置' : '未配置')}
        href={aiAccountHref(id, 'auth')} />
      <ProviderRow title='模型列表' sub='从供应商列表添加分析模型' href={aiAccountHref(id, 'catalog')} />
      <ProviderRow title='用量与额度' sub={providerSource(account.usage.official)} href={usageHref('ai', id)} />
    </ProviderPanel>
  </>;
}

function Account({ api, id, action }: Props & { id: string; action?: string }) {
  const config = useAiRead(useCallback(() => api.adminAiAccountConfig(id), [api, id]), '暂时无法读取账号配置。');
  const editing = action === 'edit' || action === 'auth';
  const accounts = useAiRead(useCallback(async () => editing ? [] : api.adminAiAccounts(), [api, editing]), '暂时无法读取分析账号。');
  const account = accounts.data?.find((entry) => entry.id === id);
  if (editing && config.data) return <AccountForm api={api} config={config.data} auth={action === 'auth'} />;
  return <ProviderPage title={account?.label ?? '分析账号'} back={root}>
    <AiFeedback error={config.error || accounts.error} loading={config.loading || accounts.loading}
      retry={() => void Promise.all([config.refresh(), accounts.refresh()])} />
    {account && <AccountDetails api={api} account={account} config={config.data} refresh={accounts.refresh} />}
    {!editing && accounts.data && !account && <AdminEmpty>该分析账号已不可用。</AdminEmpty>}
  </ProviderPage>;
}

export function AdminAiProviders({ api, accountId }: Props & { accountId: string }) {
  const [section, path, action] = useProviderHash().split('/');
  const id = section === root ? decodeProviderId(path) : accountId;
  if (!id) return <Accounts api={api} />;
  if (id === 'add' && !action) return <AccountForm api={api} />;
  if (action === 'catalog') return <AdminAiCatalog key={id} api={api} id={id} />;
  return <Account key={`${id}/${action}`} api={api} id={id} action={action} />;
}
