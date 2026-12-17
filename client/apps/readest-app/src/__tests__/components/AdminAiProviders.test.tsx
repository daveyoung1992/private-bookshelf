import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { AdminAiProviders, AdminAiSettings } from '@/components/privateBookshelf/AdminAiProviders';
import { AdminAiBook, AdminAiJobs } from '@/components/privateBookshelf/AdminAiJobs';
import type {
  AdminBook,
  AiJob,
  AiModelInput,
  AiModelState,
  AiSettings,
  AiAccount,
  AiCatalogAccount,
  AiProbe,
  AiSelection,
  PrivateBookshelfApi,
} from '@/services/privateBookshelf';

const account: AiAccount = {
  id: 'provider',
  label: '本地供应商',
  enabled: true,
  local: true,
  models: [],
  last_test: null,
  usage: { quota: 'unknown', balance: 'unknown' },
};
const secondAccount: AiAccount = {
  id: 'remote',
  label: '云端供应商',
  enabled: true,
  local: false,
  models: [],
  last_test: null,
  usage: { quota: 'unknown', balance: 'unknown' },
};
const catalogs: AiCatalogAccount[] = [
  {
    account_id: account.id,
    label: account.label,
    enabled: true,
    models: [
      { id: 'live-model', label: '实时模型', enabled: true },
      { id: 'disabled-model', label: '已停用模型', enabled: false },
    ],
    error: null,
  },
  {
    account_id: secondAccount.id,
    label: secondAccount.label,
    enabled: true,
    models: [{ id: 'remote-live', label: '远程模型', enabled: true }],
    error: null,
  },
];
const savedSelection: AiSelection = { account_id: account.id, model_id: 'live-model' };
const probeResult: AiProbe = {
  status: 'ok',
  checked_at: '2026-01-02T03:04:05.000Z',
  latency_ms: 12,
};

type SetupOptions = {
  accounts?: AiAccount[];
  catalogs?: AiCatalogAccount[];
  models?: AiModelState[];
};

function state(selection: AiSelection, changes: Partial<AiModelState> = {}): AiModelState {
  return { ...selection, enabled: true, active: true, cooldown_until: null, reason: null, ...changes };
}

function settings(models: AiModelState[]): AiSettings {
  const first = models.find((entry) => entry.enabled);
  return { models, selection: first ? { account_id: first.account_id, model_id: first.model_id } : null };
}

function setupApi(options: SetupOptions = {}) {
  const accountList = options.accounts ?? [account, secondAccount];
  const directory = options.catalogs ?? catalogs;
  let current = settings(options.models ?? [state(savedSelection)]);
  const methods = {
    adminAiAccounts: vi.fn(async () => accountList),
    adminCreateAiAccount: vi.fn(async (input: { id: string }) => ({ ...account, id: input.id })),
    adminAiAccountConfig: vi.fn(async () => ({
      id: account.id,
      label: account.label,
      base_url: 'https://provider.test/v1',
      local: true,
      credential_configured: false,
    })),
    adminSaveAiAccountConfig: vi.fn(async () => null),
    adminUpdateAiAccount: vi.fn(async () => account),
    adminTestAiAccount: vi.fn(async () => probeResult),
    adminAiCatalog: vi.fn(async (_signal?: AbortSignal) => directory),
    adminAiSettings: vi.fn(async () => current),
    adminAiJobs: vi.fn(async (): Promise<AiJob[]> => []),
    adminBookAiPolicy: vi.fn(async (book_id: string) => ({ book_id, allowed_account_ids: [] as string[] })),
    adminSaveBookAiPolicy: vi.fn(async (book_id: string, input: { allowed_account_ids: string[] }) =>
      ({ book_id, allowed_account_ids: input.allowed_account_ids })),
    adminSaveAiSettings: vi.fn(async ({ models }: { models: AiModelInput[] }) => {
      const first = models.find((model) => model.enabled);
      current = settings(models.map((model) => state(model, { enabled: model.enabled, active: model === first })));
      return current;
    }),
  };
  return { methods, api: methods as unknown as PrivateBookshelfApi };
}

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test('shows live provider catalog availability and removes model maintenance actions', async () => {
  const { api } = setupApi();
  render(<AdminAiProviders api={api} accountId='' />);

  const providerList = await screen.findByTestId('admin-ai-provider-list');
  expect(providerList.textContent).toContain('1 / 2 个模型可选');
  expect(providerList.textContent).toContain('2 个模型');
  expect(screen.getByRole('button', { name: '新增 AI 供应商' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: '新增模型' })).toBeNull();
  expect(screen.queryByRole('button', { name: /编辑模型/ })).toBeNull();
  expect(screen.queryByRole('button', { name: /停用模型/ })).toBeNull();
  expect(screen.getByTestId('admin-ai-catalog-refresh')).toBeTruthy();
});

test('keeps other suppliers selectable when one catalog fails and protects a missing saved model', async () => {
  const { methods, api } = setupApi({
    catalogs: [
      { account_id: account.id, label: account.label, enabled: true, models: [], error: 'auth' },
      {
        account_id: secondAccount.id,
        label: secondAccount.label,
        enabled: true,
        models: [{ id: 'remote-live', label: '远程可用模型', enabled: true }],
        error: null,
      },
    ],
    models: [state({ account_id: account.id, model_id: 'removed-model' })],
  });
  render(<AdminAiSettings api={api} />);

  const picker = (await screen.findByRole('combobox', { name: '具体模型' })) as HTMLInputElement;
  expect(screen.getByText('provider / removed-model')).toBeTruthy();
  expect(screen.getByRole('status').textContent).toContain('其他可用目录仍可选择');
  expect((screen.getByRole('button', { name: '保存分析模型' }) as HTMLButtonElement).disabled).toBe(true);

  fireEvent.change(picker, { target: { value: 'remote-live' } });
  await screen.findByRole('option', { name: /remote-live/ });
  fireEvent.keyDown(picker, { key: 'ArrowDown' });
  fireEvent.keyDown(picker, { key: 'Enter' });
  expect(picker.value).toBe('云端供应商 / 远程可用模型');
  fireEvent.click(screen.getByRole('button', { name: '添加模型' }));
  fireEvent.click(screen.getByRole('button', { name: '保存分析模型' }));
  expect(await screen.findByText('分析模型已保存。')).toBeTruthy();
  expect(methods.adminSaveAiSettings).toHaveBeenCalledWith({ models: [
    { account_id: account.id, model_id: 'removed-model', enabled: true },
    { account_id: secondAccount.id, model_id: 'remote-live', enabled: true },
  ] });
});

test('keeps a failed aggregate retryable without replacing the saved selection', async () => {
  const { methods, api } = setupApi();
  methods.adminAiCatalog.mockRejectedValueOnce(new Error('temporary failure'));
  render(<AdminAiSettings api={api} />);

  expect(await screen.findByRole('alert')).toBeTruthy();
  const picker = (await screen.findByRole('combobox', { name: '具体模型' })) as HTMLInputElement;
  expect(screen.getByText('provider / live-model')).toBeTruthy();
  expect(picker.disabled).toBe(true);
  expect((screen.getByRole('button', { name: '保存分析模型' }) as HTMLButtonElement).disabled).toBe(true);

  fireEvent.click(screen.getByTestId('admin-ai-catalog-refresh'));
  await waitFor(() => expect(methods.adminAiCatalog).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  expect(picker.disabled).toBe(false);
  expect(screen.getByRole('link', { name: '本地供应商' })).toBeTruthy();
  expect(methods.adminSaveAiSettings).not.toHaveBeenCalled();
});

test('probes an enabled provider even without a configured model or readable directory', async () => {
  const { methods, api } = setupApi({
    catalogs: [
      {
        account_id: account.id,
        label: account.label,
        enabled: true,
        models: [],
        error: 'unavailable',
      },
    ],
    models: [state({ account_id: secondAccount.id, model_id: 'remote-live' }),
      state({ account_id: account.id, model_id: 'selected-live-model' }, { active: false })],
  });
  render(<AdminAiProviders api={api} accountId={account.id} />);

  const button = (await screen.findByTestId('admin-ai-test-connection')) as HTMLButtonElement;
  expect(button.disabled).toBe(false);
  expect(await screen.findByText(/selected-live-model.*结构化响应/)).toBeTruthy();
  fireEvent.click(button);

  await waitFor(() => expect(methods.adminTestAiAccount).toHaveBeenCalledWith(account.id));
  expect(await screen.findByText('连接测试已完成。')).toBeTruthy();
});

test('searches and keyboard-selects a late item in a long live catalog', async () => {
  const longCatalog: AiCatalogAccount[] = [
    {
      account_id: 'large-provider',
      label: '大型供应商',
      enabled: true,
      models: Array.from({ length: 500 }, (_, index) => ({
        id: `provider-model-${index}`,
        label: index === 499 ? '最后一个独有模型' : `普通模型 ${index}`,
        enabled: true,
      })),
      error: null,
    },
  ];
  const { methods, api } = setupApi({ catalogs: longCatalog, models: [] });
  render(<AdminAiSettings api={api} />);

  const picker = (await screen.findByRole('combobox', { name: '具体模型' })) as HTMLInputElement;
  fireEvent.change(picker, { target: { value: 'provider-model-499' } });
  const lastOption = await screen.findByRole('option', { name: /provider-model-499/ });
  fireEvent.keyDown(picker, { key: 'ArrowDown' });
  expect(picker.getAttribute('aria-activedescendant')).toBe(lastOption.id);
  fireEvent.keyDown(picker, { key: 'Enter' });
  expect(picker.value).toBe('大型供应商 / 最后一个独有模型');
  fireEvent.click(screen.getByRole('button', { name: '添加模型' }));
  fireEvent.click(screen.getByRole('button', { name: '保存分析模型' }));
  expect(await screen.findByText('分析模型已保存。')).toBeTruthy();
  expect(methods.adminSaveAiSettings).toHaveBeenCalledWith({ models: [
    { account_id: 'large-provider', model_id: 'provider-model-499', enabled: true },
  ] });
});

const backup = { account_id: secondAccount.id, model_id: 'live-model' };
const cooling = state(savedSelection, { active: false, reason: 'rate_limit', cooldown_until: '2030-01-01T12:30:00Z' });
const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;

test('keeps same IDs on different accounts distinct, refreshes runtime without overwriting edits and retries a failed save', async () => {
  const { api, methods } = setupApi({
    models: [cooling, state(backup)],
    accounts: [account, { ...secondAccount, usage: { ...secondAccount.usage, recorded: [
      { ...backup, calls: 3, month: '2026-01', total_tokens: 42, input_tokens: 40, output_tokens: 2 },
    ] } }],
  });
  render(<AdminAiSettings api={api} />);
  const row = (id: string) => within(screen.getByText(`${id} / live-model`).closest('tr')!);
  await screen.findByText('冷却中');
  expect(row('provider').getByText('供应商限制了请求频率。')).toBeTruthy();
  expect(row('provider').getByText(/冷却至/).querySelector('time')?.dateTime).toBe(cooling.cooldown_until);
  expect(row('remote').getByText('当前生效')).toBeTruthy();
  expect(row('remote').getByText('42 Token · 3 次')).toBeTruthy();
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'live-model' } });
  expect((await screen.findByRole('option', { name: /实时模型.*已添加/ })).getAttribute('aria-disabled')).toBe('true');
  fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Escape' });
  fireEvent.click(button('下移 provider / live-model'));
  expect(button('上移 remote / live-model').disabled).toBe(true);
  fireEvent.click(button('停用 provider / live-model'));
  methods.adminAiSettings.mockResolvedValueOnce(settings([state(savedSelection), state(backup, { active: false })]));
  fireEvent.click(button('刷新状态与用量'));
  await waitFor(() => expect(screen.queryByText('冷却中')).toBeNull());
  expect(button('启用 provider / live-model')).toBeTruthy();
  expect(button('上移 remote / live-model').disabled).toBe(true);
  methods.adminSaveAiSettings.mockRejectedValueOnce(new Error('failed write'));
  fireEvent.click(button('保存分析模型'));
  await screen.findByRole('alert');
  fireEvent.click(button('保存分析模型'));
  await screen.findByText('分析模型已保存。');
  expect(methods.adminSaveAiSettings).toHaveBeenLastCalledWith({ models: [
    { ...backup, enabled: true }, { ...savedSelection, enabled: false },
  ] });
  expect(button('保存分析模型').disabled).toBe(true);
  fireEvent.click(button('启用 provider / live-model'));
  fireEvent.click(button('上移 provider / live-model'));
  fireEvent.click(button('撤销更改'));
  expect(button('启用 provider / live-model')).toBeTruthy();
  fireEvent.click(button('移除 provider / live-model'));
  fireEvent.click(button('移除 remote / live-model'));
  fireEvent.click(button('保存分析模型'));
  await screen.findByText('分析模型已保存。');
  expect(methods.adminSaveAiSettings).toHaveBeenLastCalledWith({ models: [] });
});

test('allows queueing during cooldown and blocks a list with every model disabled', async () => {
  const book = { id: 'book' } as AdminBook;
  const { api } = setupApi({ models: [cooling] });
  const view = render(<AdminAiBook api={api} book={book} jobId='' />);
  await screen.findByText(/可提交任务排队/);
  expect(button('新建分析任务').disabled).toBe(false);
  view.unmount();
  const disabled = setupApi({ models: [state(savedSelection, { enabled: false, active: false })] });
  render(<AdminAiBook api={disabled.api} book={book} jobId='' />);
  await screen.findByText('请先添加并启用分析模型。');
  expect(button('新建分析任务').disabled).toBe(true);
});

test('starts with a backup when the first enabled model is cooling and reports the actual job account', async () => {
  const { api, methods } = setupApi({ models: [cooling, state(backup)] });
  const book = { id: 'book', title: '示例' } as AdminBook;
  const view = render(<AdminAiBook api={api} book={book} jobId='' />);
  await screen.findByText(/当前生效 remote \/ live-model/);
  expect(button('新建分析任务').disabled).toBe(false);
  view.unmount();
  methods.adminAiJobs.mockResolvedValueOnce([{ id: 'job', bookId: 'book', accountId: 'remote', modelId: 'live-model', status: 'ready' } as AiJob]);
  render(<AdminAiJobs api={api} books={[book]} jobId='' />);
  expect((await screen.findByRole('link', { name: '最近使用 remote / live-model' })).getAttribute('href')).toBe('#ai-providers/remote');
});

test('book AI policy editor grants only the checked external accounts', async () => {
  const { api, methods } = setupApi();
  const book = { id: 'book', title: '示例' } as AdminBook;
  render(<AdminAiBook api={api} book={book} jobId='' />);
  const grant = await screen.findByRole('checkbox', { name: /云端供应商/ });
  expect((grant as HTMLInputElement).checked).toBe(false);
  expect(screen.queryByRole('checkbox', { name: /本地供应商/ })).toBeNull();
  fireEvent.click(grant);
  fireEvent.click(button('保存外送授权'));
  await screen.findByText('外送授权已保存。');
  expect(methods.adminSaveBookAiPolicy).toHaveBeenCalledWith('book', { allowed_account_ids: ['remote'] });
});
