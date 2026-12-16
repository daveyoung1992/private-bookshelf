import { Button } from '@headlessui/react';
import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AiAccount,
  AiAccountConfig,
  AiAccountConfigInput,
  AiCatalogAccount,
  AiModelInput,
  AiProbe,
  AiSelection,
  AiSettings,
  PrivateBookshelfApi,
} from '@/services/privateBookshelf';
import { AdminEmpty, AdminStatus, AdminTable, AdminTitle } from './AdminUi';
import {
  AdminConfigDisclosure,
  AdminConfigField,
  AdminConfigForm,
  AdminCredentialField,
  configText,
  hasChangedServiceUrl,
} from './AdminProviderConfig';
import { AiFeedback, AiTime, aiReason, useAiMutation, useAiRead } from './AdminAiState';
import { AdminAiModelPicker, type AiModelOption } from './AdminAiModelPicker';
import {
  AdminProviderUsage,
  AdminProviderUsageConfig,
  ProviderUsageStatus,
} from './AdminProviderUsage';

const missingModels = '尚未配置 AI 供应商。新增供应商后，可从供应商模型目录中选择人物分析模型。';
const catalogUnavailable = '暂时无法读取 AI 模型目录。';

function aiAccountHref(id: string) {
  return `#ai-providers/${encodeURIComponent(id)}`;
}

function useAiCatalog(api: PrivateBookshelfApi) {
  const [data, setData] = useState<AiCatalogAccount[]>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const request = useRef(0);
  const controller = useRef<AbortController | null>(null);

  const refresh = useCallback(async () => {
    controller.current?.abort();
    const activeController = new AbortController();
    controller.current = activeController;
    const activeRequest = ++request.current;
    setLoading(true);
    setError('');
    try {
      const result = await api.adminAiCatalog(activeController.signal);
      if (request.current === activeRequest && !activeController.signal.aborted) setData(result);
    } catch {
      if (request.current === activeRequest && !activeController.signal.aborted)
        setError(catalogUnavailable);
    } finally {
      if (request.current === activeRequest) setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    void refresh();
    return () => {
      request.current++;
      controller.current?.abort();
    };
  }, [refresh]);

  return { data, loading, error, refresh };
}

function CatalogFeedback({ loading, error }: { loading: boolean; error: string }) {
  return (
    <>
      {loading && (
        <p role='status' className='pbs-admin-caption'>
          正在读取供应商实时模型目录…
        </p>
      )}
      {error && (
        <p role='alert' className='pbs-admin-message error'>
          {error}
        </p>
      )}
    </>
  );
}

function CatalogRefreshButton({
  loading,
  disabled,
  refresh,
}: {
  loading: boolean;
  disabled?: boolean;
  refresh: () => Promise<void>;
}) {
  return (
    <button
      type='button'
      className='pbs-admin-button'
      data-testid='admin-ai-catalog-refresh'
      disabled={disabled || loading}
      onClick={() => void refresh()}
    >
      {loading ? '正在读取模型目录…' : '刷新模型目录'}
    </button>
  );
}

function CatalogSummary({
  catalog,
  accountEnabled,
  loading,
  error,
}: {
  catalog?: AiCatalogAccount;
  accountEnabled?: boolean;
  loading: boolean;
  error: string;
}) {
  const models = catalog?.models ?? [];
  const available = models.filter((model) => model.enabled && model.structured !== false).length;
  let label = '目录未返回';
  let active = false;
  if (error) label = '目录读取失败';
  else if (loading && !catalog) label = '正在读取目录';
  else if (catalog?.error) label = '目录读取失败';
  else if (catalog && (accountEnabled === false || !catalog.enabled)) label = '供应商已停用';
  else if (catalog && available > 0) {
    label =
      available === models.length
        ? `${available} 个可选模型`
        : `${available} / ${models.length} 个模型可选`;
    active = true;
  } else if (catalog && models.length > 0) label = '目录模型均已停用';
  else if (catalog) label = '目录为空';

  return (
    <div>
      <AdminStatus active={active}>{label}</AdminStatus>
      {catalog && (
        <>
          <br />
          <small>
            {error ? '上次目录：' : catalog.error ? '保留条目：' : '目录：'}
            {models.length} 个模型
          </small>
        </>
      )}
      {catalog?.error && (
        <>
          <br />
          <small>{aiReason(catalog.error, '该供应商模型目录读取失败，可重试。')}</small>
        </>
      )}
    </div>
  );
}

function AiAccountForm({
  config,
  disabled,
  save,
  close,
}: {
  config?: AiAccountConfig;
  disabled: boolean;
  save: (id: string, input: AiAccountConfigInput) => Promise<boolean>;
  close: () => void;
}) {
  const [baseUrl, setBaseUrl] = useState(config?.base_url ?? '');
  const [local, setLocal] = useState(config?.local ?? false);
  const moved =
    config && (hasChangedServiceUrl(baseUrl, config.base_url) || local !== config.local);

  return (
    <AdminConfigForm
      title={config ? '编辑 AI 供应商' : '新增 AI 供应商'}
      submitLabel='保存 AI 供应商'
      disabled={disabled}
      close={close}
      save={(fields) => {
        const apiKey = configText(fields, 'api_key');
        return save(config?.id ?? configText(fields, 'id'), {
          label: configText(fields, 'label'),
          base_url: configText(fields, 'base_url'),
          local: fields.has('local'),
          ...(apiKey && { api_key: apiKey }),
        });
      }}
    >
      <div className='pbs-admin-form-grid'>
        <AdminConfigField
          label='账号 ID'
          name='id'
          defaultValue={config?.id}
          readOnly={!!config}
          required
        />
        <AdminConfigField label='账号名称' name='label' defaultValue={config?.label} required />
      </div>
      <AdminConfigField
        label='服务地址'
        name='base_url'
        type='url'
        value={baseUrl}
        onChange={(event) => setBaseUrl(event.target.value)}
        required
      />
      <label className='pbs-admin-check'>
        <input
          name='local'
          type='checkbox'
          checked={local}
          onChange={(event) => setLocal(event.target.checked)}
        />
        本地推理
      </label>
      <AdminCredentialField
        configured={config?.credential_configured}
        required={moved && config.credential_configured}
      />
    </AdminConfigForm>
  );
}

function AiAccountConfigEditor({
  api,
  id,
  disabled,
  save,
  close,
}: {
  api: PrivateBookshelfApi;
  id: string;
  disabled: boolean;
  save: (id: string, input: AiAccountConfigInput) => Promise<boolean>;
  close: () => void;
}) {
  const load = useCallback(() => api.adminAiAccountConfig(id), [api, id]);
  const { data, loading, error, refresh } = useAiRead(load, '暂时无法读取 AI 供应商配置。');
  return (
    <>
      <AiFeedback
        loading={loading}
        error={error}
        retry={error ? () => void refresh() : undefined}
      />
      {data && (
        <AiAccountForm
          config={data}
          disabled={disabled || loading || !!error}
          save={save}
          close={close}
        />
      )}
    </>
  );
}

function ProbeResult({ result }: { result: AiProbe | AiAccount['last_test'] }) {
  if (!result) return <>尚未探测</>;
  return (
    <>
      <AdminStatus active={result.status === 'ok'}>
        {result.status === 'ok' ? '连通' : '探测失败'}
      </AdminStatus>
      {typeof result.latency_ms === 'number' && <> · {result.latency_ms} ms</>}
      <br />
      <small>
        <AiTime value={result.checked_at} />
      </small>
      {result.reason && (
        <>
          <br />
          <small>{aiReason(result.reason, '探测未通过，请检查部署端配置。')}</small>
        </>
      )}
    </>
  );
}

const countFormat = new Intl.NumberFormat('zh-CN');

function AccountUsage({ account }: { account: AiAccount }) {
  const rows = account.usage.recorded;
  if (!rows?.length) return <>暂无用量记录</>;
  const calls = rows.reduce((sum, row) => sum + row.calls, 0);
  const tokens = rows.reduce((sum, row) => sum + row.total_tokens, 0);
  return (
    <>
      {countFormat.format(tokens)} Token · {countFormat.format(calls)} 次<br />
      <small>{rows[0]?.month} UTC</small>
    </>
  );
}

function AccountUsageDetails({ account }: { account: AiAccount }) {
  const rows = account.usage.recorded;
  return (
    <section className='pbs-admin-panel pbs-admin-stack'>
      <h2>本站调用记录</h2>
      {rows?.length ? (
        <AdminTable
          headings={['月份（UTC）', '模型', '调用次数', '输入 Token', '输出 Token', '总 Token']}
        >
          {rows.map((row) => (
            <tr key={JSON.stringify([row.month, row.model_id])}>
              <td>{row.month}</td>
              <td>{row.model_id}</td>
              <td>{countFormat.format(row.calls)}</td>
              <td>{countFormat.format(row.input_tokens)}</td>
              <td>{countFormat.format(row.output_tokens)}</td>
              <td>{countFormat.format(row.total_tokens)}</td>
            </tr>
          ))}
        </AdminTable>
      ) : (
        <AdminEmpty>本月暂无用量记录。</AdminEmpty>
      )}
      <p className='pbs-admin-caption'>包含本站发起的连接探测和人物分析。</p>
    </section>
  );
}

function ProbeSelectionHint({
  api,
  account,
  catalog,
  catalogLoading,
  catalogError,
}: {
  api: PrivateBookshelfApi;
  account: AiAccount;
  catalog?: AiCatalogAccount;
  catalogLoading: boolean;
  catalogError: string;
}) {
  const load = useCallback(() => api.adminAiSettings(), [api]);
  const { data, loading, error } = useAiRead(load, '暂时无法读取人物分析设置。');
  const selection = data?.models.find((entry) => entry.account_id === account.id && entry.enabled);
  if (loading)
    return (
      <p role='status' className='pbs-admin-caption'>
        正在读取当前人物分析模型…
      </p>
    );
  if (error)
    return (
      <p className='pbs-admin-caption'>
        连接测试会检查供应商目录；选定此供应商的模型后，再测试可验证其结构化响应。
      </p>
    );
  if (!selection) {
    return (
      <p className='pbs-admin-caption'>
        连接测试会检查供应商实时模型目录。可在人物分析设置中添加并启用此账号的模型。
      </p>
    );
  }

  const model = catalog?.models.find(({ id }) => id === selection.model_id);
  const unavailable =
    catalogError || catalog?.error
      ? '目录读取失败'
      : catalogLoading
        ? '目录正在读取'
        : !model
          ? '当前目录未列出该模型'
          : model.enabled === false
            ? '当前目录标记该模型为停用'
            : '';
  return (
    <p className='pbs-admin-caption'>
      此账号首个启用的分析模型为 {model?.label ?? selection.model_id}（{selection.model_id}）。
      连接测试可检查模型的结构化响应。
      {unavailable && <> {unavailable}，仍可发起连接探测。</>}
    </p>
  );
}

export function AdminAiProviders({
  api,
  accountId,
}: {
  api: PrivateBookshelfApi;
  accountId: string;
}) {
  const load = useCallback(() => api.adminAiAccounts(), [api]);
  const { data: accounts, loading, error, refresh } = useAiRead(load, '暂时无法读取 AI 供应商。');
  const catalog = useAiCatalog(api);
  const mutation = useAiMutation();
  const [probe, setProbe] = useState<AiProbe>();
  const account = accounts?.find(({ id }) => id === accountId);
  const catalogById = new Map((catalog.data ?? []).map((entry) => [entry.account_id, entry]));
  const accountCatalog = catalogById.get(accountId);
  const disabled = mutation.busy || loading || !!error;
  const apply = (work: () => Promise<unknown>, success: string, refreshDirectory = true) =>
    mutation.run(async () => {
      await work();
      await refresh();
      if (refreshDirectory) await catalog.refresh();
    }, success);

  return (
    <>
      <AdminTitle
        title={accountId ? (account?.label ?? 'AI 供应商') : 'AI 供应商'}
        description={
          accountId
            ? '编辑供应商账号、连接探测和用量；模型从实时目录读取。'
            : '添加或编辑 AI 供应商；人物分析模型从各供应商实时目录中选择。'
        }
        actions={
          accountId ? (
            <>
              <a className='pbs-admin-button' href='#ai-providers'>
                返回 AI 供应商
              </a>
              <a
                className='pbs-admin-button'
                data-testid='admin-ai-settings-link'
                href='#analysis-settings'
              >
                人物分析设置
              </a>
            </>
          ) : (
            <a
              className='pbs-admin-button'
              data-testid='admin-ai-settings-link'
              href='#analysis-settings'
            >
              人物分析设置
            </a>
          )
        }
      />
      <AiFeedback
        error={mutation.error || error}
        notice={mutation.notice}
        loading={loading}
        busy={mutation.busy}
        retry={error ? () => void refresh() : undefined}
      />
      {accounts &&
        (!accountId ? (
          <section className='pbs-admin-panel pbs-admin-stack' data-testid='admin-ai-provider-list'>
            <div className='pbs-admin-actions'>
              <h2>AI 供应商</h2>
              <CatalogRefreshButton loading={catalog.loading} refresh={catalog.refresh} />
            </div>
            <CatalogFeedback loading={catalog.loading} error={catalog.error} />
            <AdminConfigDisclosure title='新增 AI 供应商' disabled={disabled}>
              {(close) => (
                <AiAccountForm
                  disabled={disabled}
                  close={close}
                  save={(id, input) =>
                    mutation.run(async () => {
                      const created = await api.adminCreateAiAccount({ ...input, id });
                      window.location.hash = aiAccountHref(created.id);
                    }, 'AI 供应商已创建。')
                  }
                />
              )}
            </AdminConfigDisclosure>
            {accounts.length ? (
              <AdminTable
                headings={[
                  '供应商',
                  '账号状态',
                  '最近连接测试',
                  '模型目录',
                  '供应商快照',
                  '本站本月用量',
                  '操作',
                ]}
              >
                {accounts.map((entry) => (
                  <tr key={entry.id}>
                    <td>
                      <strong>{entry.label}</strong>
                      <br />
                      <small>{entry.local ? '本地推理' : '外部账号'}</small>
                    </td>
                    <td>
                      <AdminStatus active={entry.enabled}>
                        {entry.enabled ? '已启用' : '已停用'}
                      </AdminStatus>
                    </td>
                    <td>
                      <ProbeResult result={entry.last_test} />
                    </td>
                    <td>
                      <CatalogSummary
                        catalog={catalogById.get(entry.id)}
                        accountEnabled={entry.enabled}
                        loading={catalog.loading}
                        error={catalog.error}
                      />
                    </td>
                    <td>
                      <ProviderUsageStatus snapshot={entry.usage.official} />
                      {entry.usage.official?.as_of && (
                        <>
                          <br />
                          <small>
                            <AiTime value={entry.usage.official.as_of} />
                          </small>
                        </>
                      )}
                    </td>
                    <td>
                      <AccountUsage account={entry} />
                    </td>
                    <td>
                      <a
                        className='pbs-admin-button'
                        href={aiAccountHref(entry.id)}
                        aria-label={`管理供应商 ${entry.label}`}
                      >
                        管理供应商
                      </a>
                    </td>
                  </tr>
                ))}
              </AdminTable>
            ) : (
              <AdminEmpty>{missingModels}</AdminEmpty>
            )}
          </section>
        ) : account ? (
          <>
            <div className='pbs-admin-grid'>
              <section className='pbs-admin-panel pbs-admin-stack'>
                <h2>供应商设置</h2>
                <div>
                  <AdminStatus active={account.enabled}>
                    {account.enabled ? '已启用' : '已停用'}
                  </AdminStatus>
                </div>
                <div className='pbs-admin-actions'>
                  <button
                    type='button'
                    className='pbs-admin-button'
                    disabled={disabled}
                    onClick={() =>
                      void apply(
                        () => api.adminUpdateAiAccount(account.id, { enabled: !account.enabled }),
                        account.enabled ? '供应商已停用。' : '供应商已启用。',
                      )
                    }
                  >
                    {account.enabled ? '停用供应商' : '启用供应商'}
                  </button>
                  <button
                    type='button'
                    className='pbs-admin-button'
                    data-testid='admin-ai-test-connection'
                    disabled={disabled || !account.enabled}
                    onClick={() => {
                      setProbe(undefined);
                      void apply(
                        async () => setProbe(await api.adminTestAiAccount(account.id)),
                        '连接测试已完成。',
                        false,
                      );
                    }}
                  >
                    测试连接
                  </button>
                </div>
                <ProbeSelectionHint
                  api={api}
                  account={account}
                  catalog={accountCatalog}
                  catalogLoading={catalog.loading}
                  catalogError={catalog.error}
                />
              </section>
              <section className='pbs-admin-panel pbs-admin-stack'>
                <h2>最近连接测试</h2>
                <div>
                  <ProbeResult result={probe ?? account.last_test} />
                </div>
              </section>
            </div>
            <section
              className='pbs-admin-panel pbs-admin-stack'
              style={{ marginTop: 16 }}
              data-testid='admin-ai-provider-catalog'
            >
              <div className='pbs-admin-actions'>
                <h2>供应商模型目录</h2>
                <CatalogRefreshButton loading={catalog.loading} refresh={catalog.refresh} />
              </div>
              <CatalogFeedback loading={catalog.loading} error={catalog.error} />
              <CatalogSummary
                catalog={accountCatalog}
                accountEnabled={account.enabled}
                loading={catalog.loading}
                error={catalog.error}
              />
              {accountCatalog?.error && (
                <p className='pbs-admin-caption'>
                  {aiReason(accountCatalog.error, '该供应商目录暂不可用；刷新后可重试。')}
                </p>
              )}
            </section>
            <section className='pbs-admin-panel' style={{ marginTop: 16 }}>
              <AdminConfigDisclosure title='编辑 AI 供应商' disabled={disabled}>
                {(close) => (
                  <AiAccountConfigEditor
                    api={api}
                    id={account.id}
                    disabled={disabled}
                    close={close}
                    save={(id, input) =>
                      apply(async () => {
                        await api.adminSaveAiAccountConfig(id, input);
                        setProbe(undefined);
                      }, 'AI 供应商配置已保存。')
                    }
                  />
                )}
              </AdminConfigDisclosure>
            </section>
            <section className='pbs-admin-panel pbs-admin-stack'>
              <h2>供应商用量与账期</h2>
              <AdminProviderUsage
                api={api}
                kind='ai'
                id={account.id}
                label={account.label}
                snapshot={account.usage.official}
                disabled={disabled}
              />
              <AdminProviderUsageConfig
                api={api}
                kind='ai'
                id={account.id}
                disabled={disabled}
                onSaved={refresh}
              />
            </section>
            <AccountUsageDetails account={account} />
          </>
        ) : (
          <section className='pbs-admin-panel'>
            <AdminEmpty>该 AI 供应商已不可用。</AdminEmpty>
          </section>
        ))}
    </>
  );
}

function selectionKey({ account_id, model_id }: AiSelection) {
  return JSON.stringify([account_id, model_id]);
}

const pollSettings = (settings: AiSettings) => settings.models.some((entry) => entry.enabled);

type CatalogChoice = {
  key: string;
  selection: AiSelection;
  account: AiCatalogAccount;
  model: AiCatalogAccount['models'][number];
  status: string;
  selectable: boolean;
};

function modelSourceLabel(source?: string) {
  if (source === 'saved') return '已保存模型';
  if (source === 'deployment') return '部署配置模型';
  return '实时目录';
}

function catalogChoiceStatus(
  account: AiCatalogAccount,
  model: AiCatalogAccount['models'][number],
  loading: boolean,
  error: string,
) {
  if (error) return '目录读取失败';
  if (loading) return '目录正在刷新';
  if (!account.enabled) return '供应商已停用';
  if (!model.enabled) return '模型已停用';
  if (model.structured === false) return '不支持结构化输出';
  return modelSourceLabel(model.source);
}

function AnalysisModels({
  catalogs, current, accounts, disabled, catalogLoading, catalogError, draft, edit, save,
}: {
  catalogs?: AiCatalogAccount[];
  current: AiSettings;
  accounts?: AiAccount[];
  disabled: boolean;
  catalogLoading: boolean;
  catalogError: string;
  draft?: AiModelInput[];
  edit: (models?: AiModelInput[]) => void;
  save: (models: AiModelInput[]) => void;
}) {
  const [selected, setSelected] = useState('');
  const models = draft ?? current.models.map(({ account_id, model_id, enabled }) => ({ account_id, model_id, enabled }));
  const keys = new Set(models.map(selectionKey));
  const statusByKey = new Map(current.models.map((entry) => [selectionKey(entry), entry]));
  const changed = models.length !== current.models.length || models.some((entry, index) => {
    const saved = current.models[index];
    return !saved || selectionKey(saved) !== selectionKey(entry) || saved.enabled !== entry.enabled;
  });
  function move(index: number, offset: number) {
    const next = [...models];
    const [item] = next.splice(index, 1);
    if (item) next.splice(index + offset, 0, item);
    edit(next);
  }
  const choices: CatalogChoice[] = (catalogs ?? []).flatMap((account) =>
    (account.models ?? []).map((model) => {
      const selection = { account_id: account.account_id, model_id: model.id };
      return {
        key: selectionKey(selection),
        selection,
        account,
        model,
        status: catalogChoiceStatus(account, model, catalogLoading, catalogError),
        selectable:
          !catalogLoading &&
          !catalogError &&
          account.enabled &&
          model.enabled &&
          model.structured !== false,
      };
    }),
  );
  const options: AiModelOption[] = choices.map(
    ({ key, selection, account, model, status, selectable }) => ({
      id: key,
      label: `${account.label} / ${model.label}`,
      detail: [
        selection.account_id,
        selection.model_id,
        modelSourceLabel(model.source),
        keys.has(key) ? '已添加' : '',
        account.error ? '实时目录读取失败' : '',
        selectable ? '' : status,
      ]
        .filter(Boolean)
        .join(' · '),
      disabled: !selectable || keys.has(key),
    }),
  );
  const selectedChoice = choices.find(({ key, selectable }) => key === selected && selectable && !keys.has(key));
  const failedAccounts = (catalogs ?? []).filter(({ error }) => !!error).map(({ label }) => label);

  return (
    <div className='pbs-admin-stack'>
      {failedAccounts.length > 0 && (
        <p role='status' className='pbs-admin-caption'>
          供应商目录暂不可用：{failedAccounts.join('、')}
          。其他可用目录仍可选择，已保存的模型会保留在列表中。
        </p>
      )}
      <form
        className='pbs-admin-panel pbs-admin-stack'
        onSubmit={(event) => {
          event.preventDefault();
          if (disabled || !selectedChoice) return;
          edit([...models, { ...selectedChoice.selection, enabled: true }]);
          setSelected('');
        }}
      >
        <div className='pbs-admin-stack'>
          <AdminAiModelPicker
            label='具体模型'
            placeholder='搜索供应商、模型名称或 ID'
            options={options}
            selected={selected}
            disabled={disabled || catalogLoading || !!catalogError}
            onSelect={({ id }) => setSelected(id)}
          />
          <Button type='submit' className='pbs-admin-button' disabled={disabled || !selectedChoice}>
            添加模型
          </Button>
        </div>
        {!catalogLoading && !catalogError && !choices.some(({ selectable }) => selectable) && (
          <AdminEmpty>
            {choices.length ? '供应商目录当前没有可选择模型。' : missingModels}
          </AdminEmpty>
        )}
      </form>
      <h2>分析模型顺序</h2>
      <p className='pbs-admin-caption'>
        运行状态来自已保存的设置。保存后从下一次请求起生效，已发出的请求可继续完成，已分析的章节和分段会保留。
      </p>
      {models.length > 0 && (
        <AdminTable headings={['顺序', '账号 / 模型', '启用设置', '运行状态', '本站本月用量', '操作']}>
          {models.map((entry, index) => {
            const key = selectionKey(entry);
            const saved = statusByKey.get(key);
            const account = accounts?.find(({ id }) => id === entry.account_id);
            const catalog = catalogs?.find(({ account_id }) => account_id === entry.account_id);
            const choice = choices.find((item) => item.key === key);
            const usage = account?.usage.recorded?.find((row) => row.model_id === entry.model_id);
            const name = `${entry.account_id} / ${entry.model_id}`;
            return (
              <tr key={key}>
                <td>{index + 1}</td>
                <td>
                  <a href={aiAccountHref(entry.account_id)}>{catalog?.label ?? account?.label ?? entry.account_id}</a>
                  {' / '}{choice?.model.label ?? entry.model_id}
                  <br /><small>{name}</small>
                  {!catalogLoading && !catalogError && !choice?.selectable && (
                    <><br /><small>{choice?.status ?? '目录未列出该模型'}</small></>
                  )}
                </td>
                <td>
                  <Button type='button' className='pbs-admin-button' disabled={disabled}
                    aria-label={`${entry.enabled ? '停用' : '启用'} ${name}`}
                    onClick={() => edit(models.map((item, i) => i === index ? { ...item, enabled: !item.enabled } : item))}>
                    {entry.enabled ? '停用' : '启用'}
                  </Button>
                </td>
                <td>
                  <AdminStatus active={!!saved?.active} warning={!!saved?.cooldown_until}>
                    {!saved ? '待保存' : !saved.enabled ? '已停用' : saved.cooldown_until ? '冷却中'
                      : saved.active ? '当前生效' : saved.reason ? '暂不可用' : '待命'}
                  </AdminStatus>
                  {saved?.cooldown_until && <><br /><small>冷却至 <AiTime value={saved.cooldown_until} /></small></>}
                  {saved?.reason && <><br /><small>{aiReason(saved.reason, '模型暂不可用，请检查供应商状态。')}</small></>}
                </td>
                <td>{usage ? `${countFormat.format(usage.total_tokens)} Token · ${countFormat.format(usage.calls)} 次`
                  : account ? '暂无用量记录' : '—'}</td>
                <td><div className='pbs-admin-actions'>
                  <Button type='button' className='pbs-admin-button' aria-label={`上移 ${name}`}
                    disabled={disabled || index === 0} onClick={() => move(index, -1)}>上移</Button>
                  <Button type='button' className='pbs-admin-button' aria-label={`下移 ${name}`}
                    disabled={disabled || index === models.length - 1} onClick={() => move(index, 1)}>下移</Button>
                  <Button type='button' className='pbs-admin-button' aria-label={`移除 ${name}`}
                    disabled={disabled} onClick={() => edit(models.filter((_, i) => i !== index))}>移除</Button>
                </div></td>
              </tr>
            );
          })}
        </AdminTable>
      )}
      {!models.some((entry) => entry.enabled) && (
        <p className='pbs-admin-caption'>没有启用的模型，分析任务将等待配置。</p>
      )}
      <div className='pbs-admin-actions'>
        <Button type='button' className='pbs-admin-button primary' disabled={disabled || !changed}
          onClick={() => save(models)}>保存分析模型</Button>
        <Button type='button' className='pbs-admin-button' disabled={disabled || !changed}
          onClick={() => edit(undefined)}>撤销更改</Button>
        {changed && <span className='pbs-admin-caption'>有未保存的更改</span>}
      </div>
    </div>
  );
}

export function AdminAiSettings({ api }: { api: PrivateBookshelfApi }) {
  const load = useCallback(() => api.adminAiSettings(), [api]);
  const { data: settings, loading, error, refresh, replace } = useAiRead(load, '暂时无法读取人物分析设置。', pollSettings);
  const loadAccounts = useCallback(() => api.adminAiAccounts(), [api]);
  const usage = useAiRead(loadAccounts, '暂时无法读取本站用量。');
  const [draft, setDraft] = useState<AiModelInput[]>();
  const catalog = useAiCatalog(api);
  const mutation = useAiMutation();
  return (
    <>
      <AdminTitle
        title='人物分析设置'
        description='跨账号添加模型并调整顺序。服务端按顺序选择可用的已启用模型，跳过冷却中的模型。'
        actions={
          <>
            <a className='pbs-admin-button' href='#ai-providers'>
              AI 供应商
            </a>
            <a className='pbs-admin-button' href='#jobs'>
              人物分析任务
            </a>
          </>
        }
      />
      <AiFeedback
        error={mutation.error || error}
        notice={draft ? '' : mutation.notice}
        loading={loading}
        busy={mutation.busy}
        retry={error ? () => void refresh() : undefined}
      />
      <section className='pbs-admin-panel pbs-admin-stack'>
        <div className='pbs-admin-actions'>
          <h2>实时模型目录</h2>
          <CatalogRefreshButton loading={catalog.loading} refresh={catalog.refresh} />
          <Button type='button' className='pbs-admin-button' disabled={loading || usage.loading || mutation.busy}
            onClick={() => void Promise.all([refresh(), usage.refresh()])}>刷新状态与用量</Button>
        </div>
        <CatalogFeedback loading={catalog.loading} error={catalog.error} />
        <AiFeedback error={usage.error} />
        {settings && (
          <AnalysisModels
            draft={draft}
            edit={setDraft}
            accounts={usage.data}
            catalogs={catalog.data}
            current={settings}
            disabled={mutation.busy || loading || !!error}
            catalogLoading={catalog.loading}
            catalogError={catalog.error}
            save={(models) =>
              void mutation.run(async () => {
                replace(await api.adminSaveAiSettings({ models }));
                setDraft(undefined);
              }, '分析模型已保存。')
            }
          />
        )}
      </section>
    </>
  );
}
