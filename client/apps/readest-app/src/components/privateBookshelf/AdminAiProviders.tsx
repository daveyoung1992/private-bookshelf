import { Fragment, useCallback, useId, useRef, useState } from 'react';
import type { AiAccount, AiAccountConfig, AiAccountConfigInput, AiModel, AiProbe, AiSelection, PrivateBookshelfApi } from '@/services/privateBookshelf';
import { AdminEmpty, AdminStatus, AdminTable, AdminTitle } from './AdminUi';
import { AdminConfigDisclosure, AdminConfigField, AdminConfigForm, AdminCredentialField, configText, hasChangedServiceUrl } from './AdminProviderConfig';
import { AiFeedback, AiTime, aiReason, useAiMutation, useAiRead } from './AdminAiState';
import { AdminAiModelPicker, type AiModelOption } from './AdminAiModelPicker';
import { AdminProviderUsage, AdminProviderUsageConfig, ProviderUsageStatus } from './AdminProviderUsage';

const missingModels = '暂无 AI 模型，请在 AI 供应商中新增账号和模型。';

function aiAccountHref(id: string) {
  return `#ai-providers/${encodeURIComponent(id)}`;
}

function AiAccountForm({ config, disabled, save, close }: {
  config?: AiAccountConfig;
  disabled: boolean;
  save: (id: string, input: AiAccountConfigInput) => Promise<boolean>;
  close: () => void;
}) {
  const [baseUrl, setBaseUrl] = useState(config?.base_url ?? '');
  const [local, setLocal] = useState(config?.local ?? false);
  const moved = config && (hasChangedServiceUrl(baseUrl, config.base_url) || local !== config.local);

  return <AdminConfigForm title={config ? '编辑 AI 账号' : '新增 AI 账号'} submitLabel='保存 AI 账号'
    disabled={disabled} close={close} save={(fields) => {
      const apiKey = configText(fields, 'api_key');
      return save(config?.id ?? configText(fields, 'id'), {
        label: configText(fields, 'label'), base_url: configText(fields, 'base_url'), local: fields.has('local'),
        ...(apiKey && { api_key: apiKey }),
      });
    }}>
    <div className='pbs-admin-form-grid'>
      <AdminConfigField label='账号 ID' name='id' defaultValue={config?.id} readOnly={!!config} required />
      <AdminConfigField label='账号名称' name='label' defaultValue={config?.label} required />
    </div>
    <AdminConfigField label='服务地址' name='base_url' type='url' value={baseUrl}
      onChange={(event) => setBaseUrl(event.target.value)} required />
    <label className='pbs-admin-check'><input name='local' type='checkbox' checked={local}
      onChange={(event) => setLocal(event.target.checked)} />本地推理</label>
    <AdminCredentialField configured={config?.credential_configured} required={moved && config.credential_configured} />
  </AdminConfigForm>;
}

function AiAccountConfigEditor({ api, id, disabled, save, close }: {
  api: PrivateBookshelfApi;
  id: string;
  disabled: boolean;
  save: (id: string, input: AiAccountConfigInput) => Promise<boolean>;
  close: () => void;
}) {
  const load = useCallback(() => api.adminAiAccountConfig(id), [api, id]);
  const { data, loading, error, refresh } = useAiRead(load, '暂时无法读取 AI 账号配置。');
  return <>
    <AiFeedback loading={loading} error={error} retry={error ? () => void refresh() : undefined} />
    {data && <AiAccountForm config={data} disabled={disabled || loading || !!error} save={save} close={close} />}
  </>;
}

type AiModelInput = Pick<AiModel, 'id' | 'label' | 'structured'>;

function AiModelForm({ api, account, model, disabled, save, close }: {
  api: PrivateBookshelfApi;
  account: AiAccount;
  model?: AiModel;
  disabled: boolean;
  save: (input: AiModelInput) => Promise<boolean>;
  close: () => void;
}) {
  const load = useCallback(() => api.adminAiAvailableModels(account.id), [api, account.id]);
  const { data: catalog, loading, error, refresh } = useAiRead(load, '暂时无法读取供应商模型目录。');
  const [selected, setSelected] = useState(model?.id ?? '');
  const [selectionError, setSelectionError] = useState(false);
  const selectionErrorId = useId();
  const configured = new Set(account.models.map(({ id }) => id));
  const options: AiModelOption[] = (catalog ?? [])
    .filter(({ id }) => id === model?.id || !configured.has(id))
    .map(({ id, label }) => ({
      id, label: id, detail: label !== id ? label : undefined,
      disabled: id !== model?.id && (!!error || loading),
    }));
  if (model && !options.some(({ id }) => id === model.id)) {
    const status = catalog && !error && !loading ? '当前配置 · 供应商目录未列出' : '当前配置';
    options.unshift({ id: model.id, label: model.id, detail: model.label === model.id ? status : `${model.label} · ${status}` });
  }
  const selectedName = catalog?.find(({ id }) => id === selected)?.label ?? (model?.id === selected ? model.label : selected);
  const changingId = !!model && selected !== model.id;

  return <AdminConfigForm title={model ? `编辑模型 ${model.id}` : '新增模型'} submitLabel='保存模型'
    disabled={disabled} focusOnMount={!!model} close={close} save={async (fields) => {
      if (!options.some((option) => option.id === selected && !option.disabled)) {
        setSelectionError(true);
        return false;
      }
      return save({ id: selected, label: selectedName, structured: fields.has('structured') });
    }}>
    {loading && <p role='status' className='pbs-admin-caption'>正在读取供应商模型目录…</p>}
    <AiFeedback error={error} busy={disabled || loading} retry={error ? () => void refresh() : undefined} />
    {!loading && !error && catalog?.length === 0 && <AdminEmpty>供应商模型目录为空。</AdminEmpty>}
    {!model && !loading && !error && !!catalog?.length && !options.length && <AdminEmpty>供应商目录中的模型均已配置。</AdminEmpty>}
    <AdminAiModelPicker label='模型 ID' placeholder='按名称或 ID 搜索供应商模型' options={options} selected={selected}
      disabled={disabled} invalid={selectionError} describedBy={selectionError ? selectionErrorId : undefined}
      onSelect={({ id }) => {
        setSelected(id);
        setSelectionError(false);
      }} />
    {selectedName && selectedName !== selected && <p className='pbs-admin-caption'>模型名称 · {selectedName}</p>}
    {selectionError && <p id={selectionErrorId} role='alert' className='pbs-admin-message error'>请从下拉列表中选择可用模型。</p>}
    <label className='pbs-admin-check'><input name='structured' type='checkbox'
      defaultChecked={model?.structured ?? true} />支持结构化输出</label>
    {changingId && <p className='pbs-admin-message' role='status'>原模型配置会保留，已有分析任务继续沿用原模型。若原模型是默认分析模型，新模型须支持结构化输出，保存后将成为默认分析模型。</p>}
  </AdminConfigForm>;
}

function modelStatus(account: AiAccount, model: AiModel) {
  if (!account.enabled) return '账号已停用';
  if (!model.enabled) return '模型已停用';
  if (!model.structured) return '缺少结构化输出';
  return '可选';
}

function ProbeResult({ result }: { result: AiProbe | AiAccount['last_test'] }) {
  if (!result) return <>尚未探测</>;
  return <>
    <AdminStatus active={result.status === 'ok'}>{result.status === 'ok' ? '连通' : '探测失败'}</AdminStatus>
    {typeof result.latency_ms === 'number' && <> · {result.latency_ms} ms</>}
    <br /><small><AiTime value={result.checked_at} /></small>
    {result.reason && <><br /><small>{aiReason(result.reason, '探测未通过，请检查部署端配置。')}</small></>}
  </>;
}

const countFormat = new Intl.NumberFormat('zh-CN');

function AccountUsage({ account }: { account: AiAccount }) {
  const rows = account.usage.recorded;
  if (!rows?.length) return <>暂无用量记录</>;
  const calls = rows.reduce((sum, row) => sum + row.calls, 0);
  const tokens = rows.reduce((sum, row) => sum + row.total_tokens, 0);
  return <>{countFormat.format(tokens)} Token · {countFormat.format(calls)} 次<br />
    <small>{rows[0]?.month} UTC</small></>;
}

function AccountUsageDetails({ account }: { account: AiAccount }) {
  const rows = account.usage.recorded;
  return <section className='pbs-admin-panel pbs-admin-stack'>
    <h2>本站调用记录</h2>
    {rows?.length ? <AdminTable headings={['月份（UTC）', '模型', '调用次数', '输入 Token', '输出 Token', '总 Token']}>
      {rows.map((row) => <tr key={JSON.stringify([row.month, row.model_id])}>
        <td>{row.month}</td><td>{row.model_id}</td><td>{countFormat.format(row.calls)}</td>
        <td>{countFormat.format(row.input_tokens)}</td><td>{countFormat.format(row.output_tokens)}</td>
        <td>{countFormat.format(row.total_tokens)}</td>
      </tr>)}
    </AdminTable> : <AdminEmpty>本月暂无用量记录。</AdminEmpty>}
    <p className='pbs-admin-caption'>包含本站发起的连接探测和人物分析。</p>
  </section>;
}

export function AdminAiProviders({ api, accountId }: { api: PrivateBookshelfApi; accountId: string }) {
  const load = useCallback(() => api.adminAiAccounts(), [api]);
  const { data: accounts, loading, error, refresh } = useAiRead(load, '暂时无法读取 AI 供应商。');
  const mutation = useAiMutation();
  const [probe, setProbe] = useState<AiProbe>();
  const [editingModel, setEditingModel] = useState<string>();
  const [modelFilter, setModelFilter] = useState('');
  const modelEditButton = useRef<HTMLButtonElement>(null);
  const modelFilterInput = useRef<HTMLInputElement>(null);
  const account = accounts?.find(({ id }) => id === accountId);
  const term = modelFilter.trim().toLowerCase();
  const visibleModels = account?.models.filter((model) => model.id === editingModel
    || `${model.id} ${model.label}`.toLowerCase().includes(term)) ?? [];
  const disabled = mutation.busy || loading || !!error;
  const apply = (work: () => Promise<unknown>, success: string) => mutation.run(async () => {
    await work();
    await refresh();
  }, success);

  return <>
    <AdminTitle title={accountId ? account?.label ?? 'AI 账号' : 'AI 供应商'}
      description={accountId ? '管理账号、连接探测和具体模型。' : '管理人物分析使用的 AI 账号和模型。'}
      actions={accountId ? <a className='pbs-admin-button' href='#ai-providers'>返回 AI 供应商</a>
        : <a className='pbs-admin-button' href='#analysis-settings'>人物分析设置</a>} />
    <AiFeedback error={mutation.error || error} notice={mutation.notice} loading={loading} busy={mutation.busy}
      retry={error ? () => void refresh() : undefined} />
    {accounts && (!accountId ? <section className='pbs-admin-panel pbs-admin-stack'>
      <h2>供应商账号</h2>
      <AdminConfigDisclosure title='新增 AI 账号' disabled={disabled}>{(close) => <AiAccountForm disabled={disabled} close={close}
        save={(id, input) => mutation.run(async () => {
          const created = await api.adminCreateAiAccount({ ...input, id });
          window.location.hash = aiAccountHref(created.id);
        }, 'AI 账号已创建。')} />}</AdminConfigDisclosure>
      {accounts.length ? <AdminTable headings={['账号', '账号状态', '最近连接测试', '模型', '供应商快照', '本站本月用量', '操作']}>
        {accounts.map((entry) => <tr key={entry.id}>
          <td><strong>{entry.label}</strong><br /><small>{entry.local ? '本地推理' : '外部账号'}</small></td>
          <td><AdminStatus active={entry.enabled}>{entry.enabled ? '已启用' : '已停用'}</AdminStatus></td>
          <td><ProbeResult result={entry.last_test} /></td>
          <td>{entry.models.length}</td>
          <td><ProviderUsageStatus snapshot={entry.usage.official} />
            {entry.usage.official?.as_of && <><br /><small><AiTime value={entry.usage.official.as_of} /></small></>}
          </td>
          <td><AccountUsage account={entry} /></td>
          <td><a className='pbs-admin-button' href={aiAccountHref(entry.id)}
            aria-label={`管理账号 ${entry.label}`}>管理账号</a></td>
        </tr>)}
      </AdminTable> : null}
      {!accounts.some((entry) => entry.models.length) && <AdminEmpty>{missingModels}</AdminEmpty>}

    </section> : account ? <>
      <div className='pbs-admin-grid'>
        <section className='pbs-admin-panel pbs-admin-stack'>
          <h2>账号设置</h2>
          <div><AdminStatus active={account.enabled}>{account.enabled ? '已启用' : '已停用'}</AdminStatus></div>
          <div className='pbs-admin-actions'>
            <button type='button' className='pbs-admin-button' disabled={disabled}
              onClick={() => void apply(() => api.adminUpdateAiAccount(account.id, { enabled: !account.enabled }),
                account.enabled ? '账号已停用。' : '账号已启用。')}>{account.enabled ? '停用账号' : '启用账号'}</button>
            <button type='button' className='pbs-admin-button' disabled={disabled || !account.enabled || !account.models.some((model) => model.enabled && model.structured)}
              onClick={() => {
                setProbe(undefined);
                void apply(async () => setProbe(await api.adminTestAiAccount(account.id)), '固定探测已完成。');
              }}>测试连接</button>
          </div>
          <p className='pbs-admin-caption'>探测请求不含书籍正文。</p>
        </section>
        <section className='pbs-admin-panel pbs-admin-stack'>
          <h2>最近连接测试</h2>
          <div><ProbeResult result={probe ?? account.last_test} /></div>
        </section>
      </div>
      <section className='pbs-admin-panel' style={{ marginTop: 16 }}>
        <AdminConfigDisclosure title='编辑 AI 账号' disabled={disabled}>{(close) => <AiAccountConfigEditor api={api}
          id={account.id} disabled={disabled} close={close} save={(id, input) => apply(async () => {
            await api.adminSaveAiAccountConfig(id, input);
            setProbe(undefined);
          }, 'AI 账号配置已保存。')} />}</AdminConfigDisclosure>
      </section>
      <section className='pbs-admin-panel pbs-admin-stack'>
        <h2>模型</h2>
        <AdminConfigDisclosure title='新增模型' disabled={disabled}>{(close) => <AiModelForm api={api} account={account}
          disabled={disabled} close={close}
          save={(input) => apply(() => api.adminCreateAiModel(account.id, input), '模型已创建。')} />}</AdminConfigDisclosure>
        {account.models.length > 0 && <label className='pbs-admin-field'>筛选已配置模型
          <input ref={modelFilterInput} type='search' placeholder='输入模型名称或 ID' value={modelFilter}
            onChange={(event) => setModelFilter(event.target.value)} />
        </label>}
        {visibleModels.length ? <AdminTable headings={['具体模型', '结构化输出', '状态', '操作']}>
          {visibleModels.map((model) => <Fragment key={model.id}>
            <tr>
              <td>{model.label}{model.label !== model.id && <><br /><small>{model.id}</small></>}</td>
              <td>{model.structured ? '支持' : '不支持'}</td>
              <td><AdminStatus active={modelStatus(account, model) === '可选'}>{modelStatus(account, model)}</AdminStatus></td>
              <td><div className='pbs-admin-actions'>
                <button type='button' className='pbs-admin-button' disabled={disabled}
                  aria-label={`编辑模型 ${model.id}`} aria-expanded={editingModel === model.id}
                  onClick={(event) => {
                    modelEditButton.current = event.currentTarget;
                    setEditingModel(editingModel === model.id ? undefined : model.id);
                  }}>编辑模型</button>
                <button type='button' className='pbs-admin-button' disabled={disabled}
                  aria-label={`${model.enabled ? '停用' : '启用'}模型 ${model.id}`}
                  onClick={() => void apply(() => api.adminUpdateAiModel(account.id, model.id, { enabled: !model.enabled }),
                    model.enabled ? '模型已停用。' : '模型已启用。')}>{model.enabled ? '停用模型' : '启用模型'}</button>
              </div></td>
            </tr>
            {editingModel === model.id && <tr><td colSpan={4}>
              <AiModelForm api={api} account={account} model={model} disabled={disabled} close={() => {
                setEditingModel(undefined);
                requestAnimationFrame(() => {
                  const trigger = modelEditButton.current;
                  (trigger?.isConnected ? trigger : modelFilterInput.current)?.focus();
                });
              }} save={({ id, label, structured }) => apply(() => api.adminSaveAiModelConfig(account.id, model.id, {
                ...(id !== model.id && { id }), label, structured,
              }), '模型已保存。')} />
            </td></tr>}
          </Fragment>)}
        </AdminTable> : <AdminEmpty>{account.models.length ? '没有符合筛选条件的模型。' : '此账号暂无模型。'}</AdminEmpty>}
      </section>
      <section className='pbs-admin-panel pbs-admin-stack'>
        <h2>供应商用量与账期</h2>
        <AdminProviderUsage api={api} kind='ai' id={account.id} label={account.label}
          snapshot={account.usage.official} disabled={disabled} />
        <AdminProviderUsageConfig api={api} kind='ai' id={account.id} disabled={disabled} onSaved={refresh} />
      </section>
      <AccountUsageDetails account={account} />
    </> : <section className='pbs-admin-panel'><AdminEmpty>该 AI 账号已不可用。</AdminEmpty></section>)}
  </>;
}

function selectionKey(selection: AiSelection | null) {
  return selection ? JSON.stringify([selection.account_id, selection.model_id]) : '';
}

function DefaultModel({ accounts, current, disabled, save }: {
  accounts: AiAccount[];
  current: AiSelection | null;
  disabled: boolean;
  save: (selection: AiSelection) => void;
}) {
  const [selected, setSelected] = useState(selectionKey(current));
  const choices = accounts.flatMap((account) => account.models.map((model) => ({
    account, model, status: modelStatus(account, model), selection: { account_id: account.id, model_id: model.id },
  })));
  const choice = choices.find(({ selection }) => selectionKey(selection) === selected);
  const options: AiModelOption[] = choices.map(({ account, model, status, selection }) => ({
    id: selectionKey(selection), label: `${account.label} / ${model.label}`,
    detail: [account.id, model.id, status === '可选' ? '' : status].filter(Boolean).join(' · '), disabled: status !== '可选',
  }));
  if (current && selected === selectionKey(current) && !choice) {
    options.unshift({ id: selected, label: `当前模型已不可用（${current.model_id}）`, disabled: true });
  }

  return <div className='pbs-admin-grid'>
    <form className='pbs-admin-panel pbs-admin-stack' onSubmit={(event) => {
      event.preventDefault();
      if (!disabled && choice?.status === '可选' && selected !== selectionKey(current)) save(choice.selection);
    }}>
      <h2>默认分析模型</h2>
      {options.length > 0 && <AdminAiModelPicker label='具体模型' placeholder='搜索账号或模型' options={options}
        selected={selected} disabled={disabled} onSelect={({ id }) => setSelected(id)} />}
      {choices.length === 0 && <AdminEmpty>{missingModels}</AdminEmpty>}
      <p className='pbs-admin-caption'>保存可用模型后，导入书籍时会自动发起人物分析。已有任务沿用创建时绑定的账号与模型。</p>
      {choices.length > 0 && <button type='submit' className='pbs-admin-button primary'
        disabled={disabled || choice?.status !== '可选' || selected === selectionKey(current)}>保存默认模型</button>}
    </form>
    {choices.length > 0 && <section className='pbs-admin-panel pbs-admin-stack'>
      <h2>模型可用性</h2>
      <AdminTable headings={['账号 / 模型', '结构化输出', '状态']}>
        {choices.map(({ account, model, status, selection }) => <tr key={selectionKey(selection)}>
          <td>{account.label} / {model.label}<br /><small>{model.id}</small></td><td>{model.structured ? '支持' : '不支持'}</td>
          <td><AdminStatus active={status === '可选'}>{status}</AdminStatus></td>
        </tr>)}
      </AdminTable>
    </section>}
  </div>;
}

export function AdminAiSettings({ api }: { api: PrivateBookshelfApi }) {
  const load = useCallback(async () => {
    const [accounts, settings] = await Promise.all([api.adminAiAccounts(), api.adminAiSettings()]);
    return { accounts, settings };
  }, [api]);
  const { data, loading, error, refresh } = useAiRead(load, '暂时无法读取人物分析设置。');
  const mutation = useAiMutation();
  return <>
    <AdminTitle title='人物分析设置' description='配置默认模型，启用导入后的自动人物分析。'
      actions={<><a className='pbs-admin-button' href='#ai-providers'>AI 供应商</a>
        <a className='pbs-admin-button' href='#jobs'>人物分析任务</a></>} />
    <AiFeedback error={mutation.error || error} notice={mutation.notice} loading={loading} busy={mutation.busy}
      retry={error ? () => void refresh() : undefined} />
    {data && <DefaultModel key={selectionKey(data.settings)} accounts={data.accounts} current={data.settings}
      disabled={mutation.busy || loading || !!error} save={(selection) => void mutation.run(async () => {
        await api.adminSaveAiSettings(selection);
        await refresh();
      }, '默认分析模型已保存。')} />}
  </>;
}
