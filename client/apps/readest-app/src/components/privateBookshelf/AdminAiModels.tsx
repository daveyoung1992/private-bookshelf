import { Button, Input } from '@headlessui/react';
import { ArrowDown, ArrowUp, ChevronRight, Trash2 } from 'lucide-react';
import { useCallback, useState } from 'react';
import type { AiModelInput, AiSettings, PrivateBookshelfApi } from '@/services/privateBookshelf';
import { AiFeedback, AiTime, aiReason, useAiMutation, useAiRead } from './AdminAiState';
import { ProviderFlag, ProviderPage, ProviderPanel, ProviderRefresh, ProviderRow } from './AdminProviderUi';
import { AdminEmpty, matchesSearch, useAdminPage } from './AdminUi';

export function aiAccountHref(id: string, action?: string) {
  const suffix = action ?? (id === 'add' ? 'detail' : '');
  return `#ai-providers/${encodeURIComponent(id)}${suffix ? `/${suffix}` : ''}`;
}

const poll = (data: AiSettings) => data.models.some((entry) => entry.enabled);

function useModels(api: PrivateBookshelfApi, watch = false) {
  const settings = useAiRead(useCallback(() => api.adminAiSettings(), [api]), '暂时无法读取分析模型。', watch ? poll : undefined);
  const mutation = useAiMutation();
  const models = settings.data?.models ?? [];
  const disabled = !settings.data || settings.loading || !!settings.error || mutation.busy;
  function save(next: AiModelInput[]) {
    if (disabled) return;
    const input = next.map(({ account_id, model_id, enabled }) => ({ account_id, model_id, enabled }));
    void mutation.run(async () => settings.replace(await api.adminSaveAiSettings({ models: input })), '');
  }
  const feedback = <AiFeedback loading={settings.loading} error={settings.error || mutation.error}
    retry={() => void settings.refresh()} busy={mutation.busy} />;
  return { models, disabled, save, feedback };
}

export function AdminAiCatalog({ api, id }: { api: PrivateBookshelfApi; id: string }) {
  const { models, disabled, save, feedback } = useModels(api);
  const [query, setQuery] = useState('');
  const catalog = useAiRead(useCallback(async (signal: AbortSignal) => {
    const entry = (await api.adminAiCatalog(signal)).find((item) => item.account_id === id);
    if (!entry) throw new Error('Missing catalog');
    return { entry, at: new Date().toISOString() };
  }, [api, id]), '暂时无法读取模型列表。');
  const entry = catalog.data?.entry;
  const filtered = (entry?.models ?? []).filter((model) => matchesSearch(query, model.id, model.label));
  const { pageRows, pagination, renderRows } = useAdminPage(filtered, query);
  const added = new Set(models.filter((model) => model.account_id === id).map((model) => model.model_id));
  return <ProviderPage title='模型列表' back={aiAccountHref(id)}>
    <ProviderPanel>
      <ProviderRefresh loading={catalog.loading} testId='admin-ai-catalog-refresh'
        failed={!!catalog.error || !!entry?.error} run={catalog.refresh}>
        <strong>最近读取</strong><small><AiTime value={catalog.data?.at} /></small>
      </ProviderRefresh>
      {feedback}
      <AiFeedback error={catalog.error || (entry?.error && aiReason(entry.error, '实时目录读取失败。')) || ''} />
      <Input type='search' aria-label='搜索模型' placeholder='搜索模型 ID' value={query}
        onChange={(event) => setQuery(event.target.value)} />
      <small>{entry && !entry.enabled ? '账号已停用' : '支持结构化输出'}</small>
      {renderRows(model => model.id, (model) => {
        const exists = added.has(model.id);
        const reason = !model.enabled ? '模型已停用' : model.structured === false ? '不支持结构化输出' : '';
        return <div className='pv-item' key={model.id}>
          <span>{model.id}{model.label !== model.id && <small>{model.label}</small>}
            {reason && <small>{reason}</small>}</span>
          <Button className='pbs-admin-button' aria-label={`${exists ? '已添加' : '添加'} ${model.id}`}
            disabled={disabled || catalog.loading || !!catalog.error || !entry?.enabled || !!reason || exists}
            onClick={() => save([...models, { account_id: id, model_id: model.id, enabled: true }])}>
            {exists ? '已添加' : '添加'}
          </Button>
        </div>;
      })}
      {!pageRows.length && entry && !entry.error && <AdminEmpty>{query ? '没有匹配的模型。' : '暂无模型。'}</AdminEmpty>}
      {pagination}
      <a className='pbs-admin-button' style={{ justifySelf: 'center', border: 0 }} href='#analysis-settings'>
        查看分析模型顺序<ChevronRight size={16} aria-hidden />
      </a>
    </ProviderPanel>
  </ProviderPage>;
}

export function AdminAiSettings({ api }: { api: PrivateBookshelfApi }) {
  const { models, disabled, save, feedback } = useModels(api, true);
  const accounts = useAiRead(useCallback(() => api.adminAiAccounts(), [api]), '暂时无法读取分析账号。');
  function move(index: number, offset: number) {
    const next = [...models];
    const [entry] = next.splice(index, 1);
    if (entry) next.splice(index + offset, 0, entry);
    save(next);
  }
  return <ProviderPage title='分析模型顺序' back='#ai-providers'>
    <ProviderPanel>
      <p>按顺序选择可用模型，调整即时保存，下次分析生效。</p>
      {feedback}
      {!disabled && !models.some((model) => model.active) && <small>无可用模型</small>}
      {models.map((entry, index) => {
        const account = accounts.data?.find((item) => item.id === entry.account_id);
        const usage = account?.usage.recorded?.find((row) => row.model_id === entry.model_id);
        const name = `${entry.account_id} / ${entry.model_id}`;
        const status = !entry.enabled ? '已停用' : entry.cooldown_until ? '冷却中' : entry.active ? '当前生效'
          : entry.reason || account?.enabled === false ? '暂不可用' : '待命';
        return <div className='pv-model' key={name} role='group' aria-label={name}>
          <div>
            <strong>{index + 1}. {entry.model_id}</strong>
            <small>{account?.label ?? entry.account_id} · <span>{status}</span></small>
            {entry.cooldown_until && <small>冷却至 <AiTime value={entry.cooldown_until} /></small>}
            {entry.reason && <small>{aiReason(entry.reason, '模型暂不可用，请检查供应商状态。')}</small>}
            {usage && <small>{usage.total_tokens.toLocaleString('zh-CN')} Token · {usage.calls.toLocaleString('zh-CN')} 次</small>}
          </div>
          <div className='pv-actions'>
            <ProviderFlag label='启用' name={`启用 ${name}`} checked={entry.enabled} disabled={disabled}
              onChange={(enabled) => save(models.map((item) => item === entry ? { ...item, enabled } : item))} />
            <Button className='pbs-admin-button' aria-label={`上移 ${name}`} disabled={disabled || !index}
              onClick={() => move(index, -1)}><ArrowUp size={16} /></Button>
            <Button className='pbs-admin-button' aria-label={`下移 ${name}`} disabled={disabled || index === models.length - 1}
              onClick={() => move(index, 1)}><ArrowDown size={16} /></Button>
            <Button className='pbs-admin-button' aria-label={`移除 ${name}`} disabled={disabled}
              onClick={() => save(models.filter((item) => item !== entry))}><Trash2 size={16} /></Button>
          </div>
        </div>;
      })}
    </ProviderPanel>
    <ProviderPanel>
      <h2>添加模型</h2>
      <AiFeedback error={accounts.error} loading={accounts.loading} retry={() => void accounts.refresh()} />
      {accounts.data?.map((account) => <ProviderRow key={account.id} title={account.label}
        sub='打开模型列表' href={aiAccountHref(account.id, 'catalog')} />)}
      {accounts.data?.length === 0 && <AdminEmpty>请先在分析服务中新增账号。</AdminEmpty>}
    </ProviderPanel>
  </ProviderPage>;
}
