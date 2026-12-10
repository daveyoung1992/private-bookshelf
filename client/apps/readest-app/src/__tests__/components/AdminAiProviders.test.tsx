import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { AdminAiProviders, AdminAiSettings } from '@/components/privateBookshelf/AdminAiProviders';
import type { AiAccount, AiModel, PrivateBookshelfApi } from '@/services/privateBookshelf';

const legacy: AiModel = { id: 'legacy', label: '旧模型', enabled: true, structured: true };
const other: AiModel = { id: 'other', label: '另一模型', enabled: false, structured: true };
const account: AiAccount = {
  id: 'provider', label: '本地供应商', enabled: true, local: true, models: [legacy, other],
  last_test: null, usage: { quota: 'unknown', balance: 'unknown' },
};
const catalog = [{ id: 'other', label: '另一模型' }, { id: 'new-model', label: '供应商新模型' }];

function setupApi() {
  const methods = {
    adminAiAccounts: vi.fn(async () => [account]),
    adminAiAvailableModels: vi.fn(async () => catalog),
    adminCreateAiModel: vi.fn(async () => legacy),
    adminSaveAiModelConfig: vi.fn(async () => legacy),
    adminAiSettings: vi.fn(async () => ({ account_id: account.id, model_id: legacy.id })),
    adminSaveAiSettings: vi.fn(async () => null),
  };
  return { methods, api: methods as unknown as PrivateBookshelfApi };
}

async function openLegacyEditor(api: PrivateBookshelfApi) {
  render(<AdminAiProviders api={api} accountId={account.id} />);
  fireEvent.click(await screen.findByRole('button', { name: '编辑模型 legacy' }));
  return screen.getByRole('form', { name: '编辑模型 legacy' });
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test('creates only a chosen supplier model and saves its catalog name', async () => {
  const { methods, api } = setupApi();
  render(<AdminAiProviders api={api} accountId={account.id} />);
  fireEvent.click(await screen.findByRole('button', { name: '新增模型' }));
  const form = screen.getByRole('form', { name: '新增模型' });
  const picker = within(form).getByRole('combobox', { name: '模型 ID' }) as HTMLInputElement;
  expect(within(form).queryByRole('textbox', { name: '模型名称' })).toBeNull();
  fireEvent.change(picker, { target: { value: 'arbitrary' } });
  expect(await screen.findByText('没有匹配的模型。')).toBeTruthy();
  fireEvent.keyDown(picker, { key: 'Enter' });
  fireEvent.submit(form);
  expect(within(form).getByRole('alert').textContent).toContain('请从下拉列表中选择');
  expect(methods.adminCreateAiModel).not.toHaveBeenCalled();

  fireEvent.change(picker, { target: { value: '供应商新' } });
  await screen.findByRole('option', { name: /new-model/ });
  fireEvent.change(picker, { target: { value: 'other' } });
  expect(screen.getByText('没有匹配的模型。')).toBeTruthy();
  fireEvent.change(picker, { target: { value: '供应商新' } });
  fireEvent.keyDown(picker, { key: 'ArrowDown' });
  expect(picker.getAttribute('aria-activedescendant')).toBe(screen.getByRole('option', { name: /new-model/ }).id);
  fireEvent.keyDown(picker, { key: 'Enter' });
  expect(picker.value).toBe('new-model');
  fireEvent.submit(form);
  await waitFor(() => expect(methods.adminCreateAiModel).toHaveBeenCalledWith(account.id, {
    id: 'new-model', label: '供应商新模型', structured: true,
  }));
  await waitFor(() => expect(screen.queryByRole('form', { name: '新增模型' })).toBeNull());
});

test('retains a model absent from the catalog and preserves edits when retrying catalog errors', async () => {
  const { methods, api } = setupApi();
  methods.adminAiAvailableModels.mockRejectedValueOnce(new Error('unavailable'));
  const form = await openLegacyEditor(api);
  expect(await within(form).findByRole('alert')).toBeTruthy();
  const picker = within(form).getByRole('combobox', { name: '模型 ID' }) as HTMLInputElement;
  const structured = within(form).getByRole('checkbox', { name: '支持结构化输出' }) as HTMLInputElement;
  fireEvent.click(structured);
  fireEvent.click(within(form).getByRole('button', { name: '重新读取' }));
  await waitFor(() => expect(within(form).queryByRole('alert')).toBeNull());
  fireEvent.click(within(form).getByRole('button', { name: /展开模型 ID选项/ }));
  const original = await screen.findByRole('option', { name: /legacy.*供应商目录未列出/ });
  expect(original.getAttribute('aria-selected')).toBe('true');
  expect(picker.value).toBe('legacy');
  expect(within(form).getByText('模型名称 · 旧模型')).toBeTruthy();
  expect(structured.checked).toBe(false);
  fireEvent.submit(form);
  await waitFor(() => expect(methods.adminSaveAiModelConfig).toHaveBeenCalledWith(account.id, legacy.id, {
    label: '旧模型', structured: false,
  }));
  await waitFor(() => expect(screen.queryByRole('form', { name: '编辑模型 legacy' })).toBeNull());
});

test('keeps the edit form while filtering configured models and saves a replacement ID', async () => {
  const { methods, api } = setupApi();
  const form = await openLegacyEditor(api);
  const structured = within(form).getByRole('checkbox', { name: '支持结构化输出' });
  const filter = screen.getByRole('searchbox', { name: '筛选已配置模型' });
  fireEvent.change(filter, { target: { value: 'no rows' } });
  expect(screen.queryByRole('button', { name: '编辑模型 other' })).toBeNull();
  expect(within(form).getByRole('checkbox', { name: '支持结构化输出' })).toBe(structured);

  fireEvent.click(within(form).getByRole('button', { name: /展开模型 ID选项/ }));
  const replacement = await screen.findByRole('option', { name: /new-model/ });
  expect(screen.queryByRole('option', { name: /other/ })).toBeNull();
  fireEvent.mouseDown(replacement, { button: 0 });
  expect(within(form).getByText(/已有分析任务继续沿用原模型/)).toBeTruthy();
  fireEvent.submit(form);
  await waitFor(() => expect(methods.adminSaveAiModelConfig).toHaveBeenCalledWith(account.id, legacy.id, {
    id: 'new-model', label: '供应商新模型', structured: true,
  }));
  expect(await screen.findByText('没有符合筛选条件的模型。')).toBeTruthy();
});

test('searches for a default by model ID, skips disabled options and cancels uncommitted search with Escape', async () => {
  const { methods, api } = setupApi();
  const next = { ...legacy, id: 'new-model', label: '新模型' };
  methods.adminAiAccounts.mockResolvedValue([{ ...account, models: [legacy, other, next] }]);
  render(<AdminAiSettings api={api} />);
  const picker = await screen.findByRole('combobox', { name: '具体模型' }) as HTMLInputElement;
  fireEvent.change(picker, { target: { value: 'oth' } });
  const unavailable = screen.getByRole('option', { name: /other/ });
  expect(unavailable.getAttribute('aria-disabled')).toBe('true');
  fireEvent.click(unavailable);
  fireEvent.keyDown(picker, { key: 'ArrowDown' });
  fireEvent.keyDown(picker, { key: 'Enter' });
  expect(picker.getAttribute('aria-activedescendant')).toBeNull();
  expect(methods.adminSaveAiSettings).not.toHaveBeenCalled();
  fireEvent.keyDown(picker, { key: 'Escape' });
  expect(picker.value).toBe('本地供应商 / 旧模型');
  expect(screen.queryByRole('listbox')).toBeNull();

  fireEvent.change(picker, { target: { value: 'NEW-MODEL' } });
  fireEvent.keyDown(picker, { key: 'ArrowDown' });
  fireEvent.keyDown(picker, { key: 'Enter' });
  expect(picker.value).toBe('本地供应商 / 新模型');
  fireEvent.click(screen.getByRole('button', { name: '保存默认模型' }));
  await waitFor(() => expect(methods.adminSaveAiSettings).toHaveBeenCalledWith({ account_id: account.id, model_id: next.id }));
  expect(await screen.findByText('默认分析模型已保存。')).toBeTruthy();
});
