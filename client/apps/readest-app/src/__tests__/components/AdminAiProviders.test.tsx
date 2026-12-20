import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { AdminAiProviders, AdminAiSettings } from '@/components/privateBookshelf/AdminAiProviders';
import { AdminAiBook, AdminAiJobs } from '@/components/privateBookshelf/AdminAiJobs';
import type {
  AdminBook, AiAccount, AiAccountConfig, AiCatalogAccount, AiJob, AiModelInput, AiModelState,
  AiProbe, AiSelection, AiSettings, PrivateBookshelfApi,
} from '@/services/privateBookshelf';

const account: AiAccount = {
  id: 'provider', label: '本地供应商', enabled: true, local: true, models: [], last_test: null,
  usage: { quota: 'unknown', balance: 'unknown' },
};
const secondAccount = { ...account, id: 'remote', label: '云端供应商', local: false };
const savedSelection = { account_id: account.id, model_id: 'live-model' };
const backup = { account_id: secondAccount.id, model_id: 'live-model' };
const config: AiAccountConfig = { id: account.id, label: account.label, base_url: 'http://localhost/v1', local: true, credential_configured: true };
const catalog: AiCatalogAccount = {
  account_id: account.id, label: account.label, enabled: true, error: null,
  models: [
    { id: 'live-model', label: '实时模型', enabled: true },
    { id: 'disabled-model', label: '已停用模型', enabled: false },
    { id: 'plain', label: '普通模型', enabled: true, structured: false },
  ],
};
function state(selection: AiSelection, changes: Partial<AiModelState> = {}): AiModelState {
  return { ...selection, enabled: true, active: true, cooldown_until: null, reason: null, ...changes };
}
const cooling = state(savedSelection, { active: false, reason: 'rate_limit', cooldown_until: '2030-01-01T12:30:00Z' });

function settings(models: AiModelState[]): AiSettings {
  const first = models.find((entry) => entry.enabled);
  return { models, selection: first ? { account_id: first.account_id, model_id: first.model_id } : null };
}

function setupApi({ models = [state(savedSelection)] }: { models?: AiModelState[] } = {}) {
  let current = settings(models);
  let saved = config;
  const methods = {
    adminAiAccounts: vi.fn(async () => [account, secondAccount]),
    adminCreateAiAccount: vi.fn(async () => ({ ...config, credential_configured: false })),
    adminAiAccountConfig: vi.fn(async () => saved),
    adminSaveAiAccountConfig: vi.fn(async (_id: string, input: AiAccountConfig) => {
      saved = { ...config, label: input.label, base_url: input.base_url, local: input.local };
      return saved;
    }),
    adminUpdateAiAccount: vi.fn(async () => account),
    adminTestAiAccount: vi.fn(async (): Promise<AiProbe> => ({ status: 'ok', checked_at: '2026-01-02T03:04:05.000Z', latency_ms: 12 })),
    adminAiCatalog: vi.fn(async (_signal?: AbortSignal) => [catalog]),
    adminAiSettings: vi.fn(async () => current),
    adminAiJobs: vi.fn(async (): Promise<AiJob[]> => []),
    adminSaveAiSettings: vi.fn(async ({ models }: { models: AiModelInput[] }) => {
      const first = models.find((model) => model.enabled);
      current = settings(models.map((model) => state(model, { enabled: model.enabled, active: model === first })));
      return current;
    }),
  };
  return { methods, api: methods as unknown as PrivateBookshelfApi };
}

const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;
const link = (name: string) => screen.getByRole('link', { name });
const fill = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
function open(hash: string, options?: Parameters<typeof setupApi>[0]) {
  window.history.replaceState(null, '', hash);
  const result = setupApi(options);
  render(<AdminAiProviders api={result.api} accountId='' />);
  return result.methods;
}

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
});

test('separates active model order and accounts without opening every catalog or credential', async () => {
  const methods = open('#ai-providers', { models: [cooling, state({ ...backup, model_id: 'backup' })] });
  await screen.findByText('当前 backup');
  expect(link('分析模型顺序').getAttribute('href')).toBe('#analysis-settings');
  expect(link('本地供应商').getAttribute('href')).toBe('#ai-providers/provider');
  expect(link('新增').getAttribute('href')).toBe('#ai-providers/add');
  expect(methods.adminAiCatalog).not.toHaveBeenCalled();
  expect(methods.adminAiAccountConfig).not.toHaveBeenCalled();
});

test('creates the real connection first, then authorizes with a blank masked field', async () => {
  const methods = open('#ai-providers/add');
  methods.adminAiAccountConfig.mockResolvedValueOnce({ ...config, credential_configured: false });
  fill('账号 ID', 'provider');
  fill('账号名称', account.label);
  fill('服务地址', config.base_url);
  fireEvent.click(screen.getByRole('checkbox', { name: '本地服务' }));
  fireEvent.click(button('保存账号配置'));
  const secret = await screen.findByLabelText('API 密钥') as HTMLInputElement;
  expect(secret.type).toBe('password');
  expect(secret.value).toBe('');
  expect(methods.adminCreateAiAccount).toHaveBeenCalledWith({ id: 'provider', label: account.label, base_url: config.base_url, local: true });
  fill('API 密钥', 'replacement');
  fireEvent.click(button('保存授权'));
  await screen.findByRole('link', { name: '账号授权' });
  expect(methods.adminSaveAiAccountConfig).toHaveBeenCalledWith(account.id, {
    label: account.label, base_url: config.base_url, local: true, api_key: 'replacement',
  });
  expect(document.body.textContent).not.toContain('replacement');
});

test('keeps credentials on blank authorization and clears only on explicit removal or target change', async () => {
  const methods = open('#ai-providers/provider/auth');
  const values = { label: account.label, base_url: config.base_url, local: true };
  fireEvent.click(await screen.findByText('保存授权'));
  await screen.findByRole('link', { name: '账号授权' });
  expect(methods.adminSaveAiAccountConfig).toHaveBeenLastCalledWith(account.id, values);
  fireEvent.click(link('账号授权'));
  fireEvent.click(await screen.findByRole('checkbox', { name: '撤除授权' }));
  expect((screen.getByLabelText('API 密钥') as HTMLInputElement).disabled).toBe(true);
  fireEvent.click(button('保存授权'));
  fireEvent.click(await screen.findByRole('link', { name: '账号配置' }));
  expect(methods.adminSaveAiAccountConfig).toHaveBeenLastCalledWith(account.id, { ...values, api_key: null });
  await screen.findByLabelText('服务地址');
  fill('服务地址', 'http://localhost/other');
  expect(screen.getByText(/清除原授权/)).toBeTruthy();
  fireEvent.click(button('保存账号配置'));
  await screen.findByText('http://localhost/other');
  expect(methods.adminSaveAiAccountConfig).toHaveBeenLastCalledWith(account.id, { ...values, api_key: null, base_url: 'http://localhost/other' });
});

test('probes independently of the catalog, displays provider failure and disables testing after deactivation', async () => {
  const methods = open('#ai-providers/provider');
  const probe = await screen.findByTestId('admin-ai-test-connection') as HTMLButtonElement;
  expect(link('用量与额度').getAttribute('href')).toBe('#tts-usage/account/ai/provider');
  expect(await screen.findByText(/live-model.*结构化响应/)).toBeTruthy();
  methods.adminTestAiAccount.mockResolvedValueOnce({ status: 'failed', checked_at: '2026-01-01', reason: 'auth' });
  fireEvent.click(probe);
  await screen.findByText('供应商凭据校验失败。');
  expect(methods.adminTestAiAccount).toHaveBeenCalledWith(account.id);
  fireEvent.click(probe);
  await screen.findByText('连通 · 12 ms');
  expect(methods.adminAiCatalog).not.toHaveBeenCalled();
  methods.adminAiAccounts.mockResolvedValueOnce([{ ...account, enabled: false }]);
  fireEvent.click(screen.getByRole('checkbox', { name: '启用' }));
  await waitFor(() => expect(probe.disabled).toBe(true));
  expect(methods.adminUpdateAiAccount).toHaveBeenCalledWith(account.id, { enabled: false });
});

test('retries catalog failures and immediately appends a searchable model without replacing a missing saved one', async () => {
  const missing = { ...backup, model_id: 'missing' };
  const { methods, api } = setupApi({ models: [state(missing), state(backup)] });
  methods.adminAiCatalog.mockRejectedValueOnce(new Error('failed')).mockResolvedValueOnce([
    { ...catalog, account_id: 'remote', models: [], error: 'auth' },
    { ...catalog, models: [...catalog.models, ...Array.from({ length: 500 }, (_, i) => ({ id: `id-${i}`, label: `名称${i}`, enabled: true }))] },
  ]);
  window.history.replaceState(null, '', '#ai-providers/provider/catalog');
  render(<AdminAiProviders api={api} accountId='provider' />);
  await screen.findByRole('alert');
  fireEvent.click(button('刷新'));
  await screen.findByText('实时模型');
  expect(button('添加 disabled-model').disabled).toBe(true);
  expect(button('添加 plain').disabled).toBe(true);
  expect(button('添加 live-model').disabled).toBe(false);
  fill('搜索模型', '名称499');
  fireEvent.click(button('添加 id-499'));
  await screen.findByRole('button', { name: '已添加 id-499' });
  expect(button('已添加 id-499').disabled).toBe(true);
  expect(methods.adminSaveAiSettings).toHaveBeenCalledWith({ models: [
    { ...missing, enabled: true }, { ...backup, enabled: true }, { account_id: account.id, model_id: 'id-499', enabled: true },
  ] });
  expect(link('查看分析模型顺序').getAttribute('href')).toBe('#analysis-settings');
});

test('preserves server order on failed saves, then moves, disables and removes identical model IDs across accounts', async () => {
  const { api, methods } = setupApi({ models: [cooling, state(backup)] });
  render(<AdminAiSettings api={api} />);
  const row = (id: string) => within(screen.getByRole('group', { name: `${id} / live-model` }));
  await screen.findByText('冷却中');
  expect(row('provider').getByText('供应商限制了请求频率。')).toBeTruthy();
  expect(row('remote').getByText('当前生效')).toBeTruthy();
  expect(link('云端供应商').getAttribute('href')).toBe('#ai-providers/remote/catalog');
  methods.adminSaveAiSettings.mockRejectedValueOnce(new Error('failed write'));
  fireEvent.click(button('下移 provider / live-model'));
  await screen.findByRole('alert');
  expect(button('上移 provider / live-model').disabled).toBe(true);
  fireEvent.click(button('下移 provider / live-model'));
  await waitFor(() => expect(row('remote').getByText('1. live-model')).toBeTruthy());
  fireEvent.click(row('provider').getByRole('checkbox'));
  await screen.findByText('已停用');
  expect(methods.adminSaveAiSettings).toHaveBeenLastCalledWith({ models: [
    { ...backup, enabled: true }, { ...savedSelection, enabled: false },
  ] });
  fireEvent.click(button('移除 provider / live-model'));
  await waitFor(() => expect(screen.queryByText('已停用')).toBeNull());
  fireEvent.click(button('移除 remote / live-model'));
  await screen.findByText('无可用模型');
  expect(methods.adminSaveAiSettings).toHaveBeenLastCalledWith({ models: [] });
  expect(methods.adminAiCatalog).not.toHaveBeenCalled();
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
  expect(methods.adminAiAccounts).not.toHaveBeenCalled();
  view.unmount();
  methods.adminAiJobs.mockResolvedValueOnce([{ id: 'job', bookId: 'book', accountId: 'remote', modelId: 'live-model', status: 'ready' } as AiJob]);
  render(<AdminAiJobs api={api} books={[book]} jobId='' />);
  expect((await screen.findByRole('link', { name: '最近使用 remote / live-model' })).getAttribute('href')).toBe('#ai-providers/remote');
});
