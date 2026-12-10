import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { AdminAiProviders, AdminAiSettings } from '@/components/privateBookshelf/AdminAiProviders';
import type {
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
  selection?: AiSelection | null;
};

function setupApi(options: SetupOptions = {}) {
  const accountList = options.accounts ?? [account, secondAccount];
  const directory = options.catalogs ?? catalogs;
  let selection: AiSelection | null = Object.hasOwn(options, 'selection')
    ? (options.selection ?? null)
    : savedSelection;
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
    adminAiSettings: vi.fn(async () => selection),
    adminSaveAiSettings: vi.fn(async (value: AiSelection | null) => {
      selection = value;
      return selection;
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
    selection: { account_id: account.id, model_id: 'removed-model' },
  });
  render(<AdminAiSettings api={api} />);

  const picker = (await screen.findByRole('combobox', { name: '具体模型' })) as HTMLInputElement;
  expect(picker.value).toBe('本地供应商 / removed-model');
  expect(screen.getByRole('status').textContent).toContain('其他可用目录仍可选择');
  expect((screen.getByRole('button', { name: '保存默认模型' }) as HTMLButtonElement).disabled).toBe(
    true,
  );

  fireEvent.change(picker, { target: { value: 'remote-live' } });
  await screen.findByRole('option', { name: /remote-live/ });
  fireEvent.keyDown(picker, { key: 'ArrowDown' });
  fireEvent.keyDown(picker, { key: 'Enter' });
  expect(picker.value).toBe('云端供应商 / 远程可用模型');
  fireEvent.click(screen.getByRole('button', { name: '保存默认模型' }));

  await waitFor(() =>
    expect(methods.adminSaveAiSettings).toHaveBeenCalledWith({
      account_id: secondAccount.id,
      model_id: 'remote-live',
    }),
  );
  expect(await screen.findByText('默认分析模型已保存。')).toBeTruthy();
});

test('keeps a failed aggregate retryable without replacing the saved selection', async () => {
  const { methods, api } = setupApi();
  methods.adminAiCatalog.mockRejectedValueOnce(new Error('temporary failure'));
  render(<AdminAiSettings api={api} />);

  expect(await screen.findByRole('alert')).toBeTruthy();
  const picker = (await screen.findByRole('combobox', { name: '具体模型' })) as HTMLInputElement;
  expect(picker.value).toBe('provider / live-model');
  expect((screen.getByRole('button', { name: '保存默认模型' }) as HTMLButtonElement).disabled).toBe(
    true,
  );

  fireEvent.click(screen.getByTestId('admin-ai-catalog-refresh'));
  await waitFor(() => expect(methods.adminAiCatalog).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  expect(picker.value).toBe('本地供应商 / 实时模型');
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
    selection: { account_id: account.id, model_id: 'selected-live-model' },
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
  const { methods, api } = setupApi({ catalogs: longCatalog, selection: null });
  render(<AdminAiSettings api={api} />);

  const picker = (await screen.findByRole('combobox', { name: '具体模型' })) as HTMLInputElement;
  fireEvent.change(picker, { target: { value: 'provider-model-499' } });
  const lastOption = await screen.findByRole('option', { name: /provider-model-499/ });
  fireEvent.keyDown(picker, { key: 'ArrowDown' });
  expect(picker.getAttribute('aria-activedescendant')).toBe(lastOption.id);
  fireEvent.keyDown(picker, { key: 'Enter' });
  expect(picker.value).toBe('大型供应商 / 最后一个独有模型');
  fireEvent.click(screen.getByRole('button', { name: '保存默认模型' }));

  await waitFor(() =>
    expect(methods.adminSaveAiSettings).toHaveBeenCalledWith({
      account_id: 'large-provider',
      model_id: 'provider-model-499',
    }),
  );
  expect(await screen.findByText('默认分析模型已保存。')).toBeTruthy();
});
