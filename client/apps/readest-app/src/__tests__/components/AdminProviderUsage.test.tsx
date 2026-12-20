import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import type { PrivateBookshelfApi, ProviderUsageConfig, ProviderUsageSnapshot } from '@/services/privateBookshelf';
import { AdminTtsUsage } from '@/components/privateBookshelf/AdminTtsUsage';

const snapshot: ProviderUsageSnapshot = {
  source: 'gateway', status: 'known', as_of: '2026-06-18T09:20:00Z', checked_at: null, next_check_at: null,
  error: null, windows: [{ period: '5h', unit: 'percent', used_percent: 32, reset_at: '2026-06-18T14:00:00Z' },
    { period: 'week', unit: 'tokens', used: 58, limit: 100 }],
  balance: { currency: 'USD', remaining: 42 }, metrics: [{ id: 'spend', label: '用量费用', value: 2.3, currency: 'USD' }],
};
function open(path: string, config: ProviderUsageConfig = { source: 'none' }) {
  const methods = {
    adminAiAccounts: vi.fn(async () => [{ id: 'a', label: '分析账号', usage: { official: snapshot, recorded: [] } }]),
    adminTtsAccounts: vi.fn(async () => ({ accounts: [{ id: 't', label: '语音账号', provider: 'azure' }] })),
    adminTtsAccountConfig: vi.fn(async () => ({})),
    adminTtsUsage: vi.fn(async () => ({ accounts: [], attempts: [] })),
    adminProviderUsageConfig: vi.fn(async () => config),
    adminSaveProviderUsageConfig: vi.fn(async () => config),
    adminRefreshProviderUsage: vi.fn(async () => snapshot),
  };
  window.history.replaceState(null, '', `#tts-usage/account/${path}`);
  render(<AdminTtsUsage api={methods as unknown as PrivateBookshelfApi} />);
  return methods;
}
const fill = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const save = () => fireEvent.click(screen.getByRole('button', { name: '保存用量配置' }));
afterEach(() => { cleanup(); window.history.replaceState(null, '', '/'); });

test('renders actual windows, resets in UTC, metrics and an explicit refresh with stale or unknown readings', async () => {
  const methods = open('ai/a');
  expect((await screen.findByRole('progressbar', { name: '5 小时已用额度' })).getAttribute('value')).toBe('32');
  expect(screen.getByText('58% 已用')).toBeTruthy();
  expect(screen.getByText('重置 2026-06-18 14:00 UTC')).toBeTruthy();
  expect(screen.getByText(/可用余额.*42 USD/)).toBeTruthy();
  expect(screen.getByText(/用量费用.*2.3 USD/)).toBeTruthy();
  expect(methods.adminRefreshProviderUsage).not.toHaveBeenCalled();
  methods.adminRefreshProviderUsage.mockResolvedValueOnce({ ...snapshot, status: 'stale', error: 'timeout' });
  const refresh = screen.getByRole('button', { name: '刷新' });
  fireEvent.click(refresh);
  await screen.findByText('供应商响应超时。');
  expect(methods.adminRefreshProviderUsage).toHaveBeenCalledWith('ai', 'a');
  expect(screen.getByText(/读数已过期/)).toBeTruthy();
  methods.adminRefreshProviderUsage.mockResolvedValueOnce({ ...snapshot, status: 'unavailable', windows: [], metrics: [], balance: null });
  fireEvent.click(refresh);
  await screen.findByText('供应商额度未知');
  expect(screen.queryByRole('progressbar')).toBeNull();
});

test('retains a gateway key on blank input and retries failed saves without disclosing secrets', async () => {
  const methods = open('ai/a/config', { source: 'gateway', credential_configured: true });
  const key = await screen.findByLabelText('Gateway 只读密钥（可选）') as HTMLInputElement;
  expect(key.type).toBe('password');
  expect(key.value).toBe('');
  methods.adminSaveProviderUsageConfig.mockRejectedValueOnce(new Error('sensitive message'));
  save();
  expect((await screen.findByRole('alert')).textContent).not.toContain('sensitive');
  expect(methods.adminSaveProviderUsageConfig).toHaveBeenCalledWith('ai', 'a', { source: 'gateway' });
  fireEvent.click(screen.getByRole('checkbox', { name: /移除专用密钥/ }));
  expect(key.disabled).toBe(true);
  save();
  await screen.findByText('本站账期');
  expect(methods.adminSaveProviderUsageConfig).toHaveBeenLastCalledWith('ai', 'a', { source: 'gateway', credential: null });
});

test('switching to a JSON endpoint does not reuse another source’s dedicated key', async () => {
  const methods = open('ai/a/config', { source: 'gateway', credential_configured: true });
  await screen.findByRole('combobox', { name: '用量来源' });
  fill('用量来源', 'balance_url');
  fill('JSON 额度接口地址', 'https://quota.example.test/usage');
  save();
  await screen.findByText('本站账期');
  expect(methods.adminSaveProviderUsageConfig).toHaveBeenCalledWith('ai', 'a', {
    source: 'balance_url', url: 'https://quota.example.test/usage', credential: null,
  });
});

test('uses Azure Monitor account fields and sends only explicit read authorization and numeric limits', async () => {
  const methods = open('tts/t/config');
  await screen.findByRole('combobox', { name: '用量来源' });
  expect(screen.queryByRole('option', { name: '用量网关' })).toBeNull();
  fill('用量来源', 'azure_monitor');
  fill('租户 ID', 'tenant');
  fill('客户端 ID', 'client');
  fill('Azure Speech 资源 ID', '/resource');
  fill('客户端密钥', 'dedicated');
  fill('本站每月字符上限（可选）', '500000');
  save();
  await waitFor(() => expect(methods.adminSaveProviderUsageConfig).toHaveBeenCalledWith('tts', 't', {
    source: 'azure_monitor', tenant_id: 'tenant', client_id: 'client', resource_id: '/resource',
    credential: 'dedicated', monthly_limit: 500000,
  }));
  await screen.findByText('本站账期');
  expect(window.location.hash).toBe('#tts-usage/account/tts/t');
});
