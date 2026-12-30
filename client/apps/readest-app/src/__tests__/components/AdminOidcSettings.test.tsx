import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useSyncExternalStore } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { AdminAuthSettings } from '@/components/privateBookshelf/AdminAuthSettings';
import type { AuthSettings } from '@/components/privateBookshelf/AdminAuth';
import { PrivateBookshelfApi } from '@/services/privateBookshelf';

const path = '/api/admin/auth/oidc';
const stored = {
  version: 7, issuer: 'https://identity.example', client_id: 'bookshelf', has_secret: true,
  label: '统一账号', max_hours: 24, redirect_uri: 'https://books.example/api/auth/oidc/callback', locked: false,
};
const policy: AuthSettings = {
  version: 2, methods: ['password'], target: null, auto_approve: false, auto_redirect: false,
  passkey_ready: true, oidc_ready: false, members: [],
};
const button = (name: string) => screen.getByRole('button', { name });
const click = (name: string) => fireEvent.click(button(name));
const change = (name: string, value: string) => fireEvent.change(screen.getByLabelText(name), { target: { value } });
const secretLabel = 'Client Secret（客户端密钥）';
const noSecret = () => screen.getByRole('checkbox', { name: '无客户端密钥' });
const saveButton = '确认保存 OIDC';
const testButton = '测试连接';

function setup(config: Partial<typeof stored> = {}, overrides: Partial<AuthSettings> = {}, handlers: Record<string, (init?: RequestInit) => Response> = {}) {
  const settings = { ...policy, ...overrides };
  const writes: { path: string; body: object }[] = [];
  const fetcher = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    const requested = new URL(String(url)).pathname;
    if (init?.body) writes.push({ path: requested, body: JSON.parse(String(init.body)) });
    if (handlers[requested]) return handlers[requested](init);
    if (requested === path && !init?.body) return Response.json({ ...stored, ...config });
    if (requested === '/api/account/security') return Response.json({ username: 'admin', methods: settings.methods,
      admin_verification: 'password', passkey_available: true, has_password: true, passkeys: [], oidc: settings.methods.includes('oidc') });
    return Response.json({ ok: true });
  });
  const api = new PrivateBookshelfApi({ host: { baseUrl: 'https://books.example' }, session: () => ({ accessToken: 'fixture-access', refreshToken: 'fixture-refresh' }), fetchImpl: fetcher });
  const reload = vi.fn();
  history.replaceState(null, '', '#auth');
  function Route() {
    const hash = useSyncExternalStore((sync) => {
      window.addEventListener('hashchange', sync);
      return () => window.removeEventListener('hashchange', sync);
    }, () => location.hash);
    return <AdminAuthSettings key={hash} api={api} settings={settings} reload={reload} />;
  }
  render(<Route />);
  return { reload, writes, fetcher };
}

async function openConfig() {
  click('配置 OIDC');
  await screen.findByLabelText('Issuer（发行方）');
}

async function verifyAdmin() {
  await screen.findByRole('dialog', { name: '验证管理员身份' });
  fireEvent.change(await screen.findByLabelText('管理员密码'), { target: { value: 'fixture-current' } });
  click('验证并执行');
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

test('opens OIDC configuration before it is ready, copies the callback and tests without reauthentication', async () => {
  const { writes, fetcher, reload } = setup({ issuer: '', client_id: '', has_secret: false });
  expect(screen.getByRole('checkbox', { name: /统一账号（OIDC）/ }).getAttribute('aria-disabled')).toBe('true');
  expect(fetcher).not.toHaveBeenCalled();
  await openConfig();
  expect(new URL(String(fetcher.mock.calls[0]?.[0])).pathname).toBe(path);
  expect(fetcher.mock.calls[0]?.[1]?.method).toBe('GET');
  expect(screen.getByLabelText('回调地址（Redirect URI）')).toHaveProperty('value', stored.redirect_uri);
  expect(screen.getByLabelText('回调地址（Redirect URI）')).toHaveProperty('readOnly', true);
  const writeText = vi.fn(async () => {});
  const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  try {
    click('复制回调地址');
    await screen.findByText('回调地址已复制。');
    expect(writeText).toHaveBeenCalledWith(stored.redirect_uri);
  } finally {
    if (original) Object.defineProperty(navigator, 'clipboard', original);
    else Reflect.deleteProperty(navigator, 'clipboard');
  }
  expect(button(testButton)).toHaveProperty('disabled', true);
  change('Issuer（发行方）', stored.issuer);
  change('Client ID', stored.client_id);
  expect(button(testButton)).toHaveProperty('disabled', true);
  fireEvent.click(noSecret());
  click(testButton);
  await screen.findByText('OIDC Discovery 测试成功。');
  expect(writes).toEqual([{ path: `${path}/test`, body: { version: 7, issuer: stored.issuer, client_id: stored.client_id,
    client_secret: null, label: stored.label, max_hours: 24 } }]);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(reload).not.toHaveBeenCalled();
  click('返回认证与安全');
  click('继续编辑');
  expect(screen.getByLabelText('Client ID')).toHaveProperty('value', stored.client_id);
  click('返回认证与安全');
  click('放弃修改');
  expect(await screen.findByRole('button', { name: '配置 OIDC' })).toBe(document.activeElement);
  expect(location.hash).toBe('#auth');
});

test('retains the stored secret by omission, invalidates the test on edit and saves only after confirmation and verification', async () => {
  const { writes, reload } = setup();
  await openConfig();
  expect(screen.getByLabelText(secretLabel)).toHaveProperty('value', '');
  expect(screen.getByLabelText(secretLabel).getAttribute('type')).toBe('password');
  click(testButton);
  await screen.findByText('OIDC Discovery 测试成功。');
  const body = { version: 7, issuer: stored.issuer, client_id: stored.client_id, label: stored.label, max_hours: 24 };
  expect(writes).toEqual([{ path: `${path}/test`, body }]);
  change('登录按钮名称', '机构账号');
  change('OIDC 会话有效期（小时）', '12');
  expect(screen.queryByText('OIDC Discovery 测试成功。')).toBeNull();
  click(saveButton);
  await screen.findByLabelText('管理员密码');
  expect(writes).toHaveLength(1);
  click('取消');
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(writes).toHaveLength(1);
  click(saveButton);
  await verifyAdmin();
  await screen.findByRole('button', { name: '配置 OIDC' });
  expect(reload).not.toHaveBeenCalled();
  expect(writes).toEqual([{ path: `${path}/test`, body }, { path: '/api/account/reauth', body: { password: 'fixture-current' } },
    { path, body: { ...body, label: '机构账号', max_hours: 12 } }]);
  expect(screen.getByRole('checkbox', { name: /统一账号（OIDC）/ }).getAttribute('aria-checked')).toBe('false');
});

test.each(['Issuer（发行方）', 'Client ID'])('requires a new secret choice when changing %s and uses the same body for test and save', async (field) => {
  const { writes, reload } = setup();
  await openConfig();
  const value = field === 'Client ID' ? 'new-client' : 'https://new-identity.example';
  change(field, value);
  expect(button(testButton)).toHaveProperty('disabled', true);
  expect(button(saveButton)).toHaveProperty('disabled', true);
  change(secretLabel, 'fixture-new-secret');
  click(testButton);
  await screen.findByText('OIDC Discovery 测试成功。');
  click(saveButton);
  await verifyAdmin();
  await screen.findByRole('button', { name: '配置 OIDC' });
  expect(reload).not.toHaveBeenCalled();
  const body = { version: 7, issuer: field === 'Client ID' ? stored.issuer : value,
    client_id: field === 'Client ID' ? value : stored.client_id, client_secret: 'fixture-new-secret', label: stored.label, max_hours: 24 };
  expect(writes.filter(write => write.path.startsWith(path))).toEqual([{ path: `${path}/test`, body }, { path, body }]);
});

test.each([{ target: null }, { target: ['oidc'] as AuthSettings['target'] }])('locks identity and secret fields while allowing label and duration changes ($target)', async ({ target }) => {
  const { writes, reload } = setup({ locked: true }, { methods: ['password', 'oidc'], target, oidc_ready: true });
  await openConfig();
  expect(screen.getByLabelText('Issuer（发行方）')).toHaveProperty('disabled', true);
  expect(screen.getByLabelText('Client ID')).toHaveProperty('disabled', true);
  expect(screen.getByLabelText(secretLabel)).toHaveProperty('disabled', true);
  expect(noSecret().getAttribute('aria-disabled')).toBe('true');
  change('登录按钮名称', '机构账号');
  change('OIDC 会话有效期（小时）', '48');
  click(saveButton);
  await verifyAdmin();
  await screen.findByRole('button', { name: '配置 OIDC' });
  expect(reload).not.toHaveBeenCalled();
  expect(writes.filter(write => write.path === path)).toEqual([{ path, body: { version: 7, issuer: stored.issuer,
    client_id: stored.client_id, label: '机构账号', max_hours: 48 } }]);
});

test('sends explicit null to remove the stored secret and retains the form after a rejected save', async () => {
  const { writes, reload } = setup({}, {}, { [path]: (init) => init?.method === 'POST'
    ? Response.json({ error: 'changed' }, { status: 409 }) : Response.json(stored) });
  await openConfig();
  fireEvent.click(noSecret());
  expect(screen.getByLabelText(secretLabel)).toHaveProperty('disabled', true);
  click(saveButton);
  await verifyAdmin();
  await screen.findByText(/OIDC 配置已变化/);
  expect(writes.filter(write => write.path === path)).toEqual([{ path, body: { version: 7,
    issuer: stored.issuer, client_id: stored.client_id, client_secret: null, label: stored.label, max_hours: 24 } }]);
  expect(reload).not.toHaveBeenCalled();
  expect(noSecret().getAttribute('aria-checked')).toBe('true');
});

test('enforces the server field limits before testing or saving', async () => {
  const { writes } = setup();
  await openConfig();
  const cases = [
    ['Issuer（发行方）', stored.issuer, ['http://identity.example', 'https://user@identity.example',
      'https://identity.example?key=value', 'https://identity.example#fragment', `https://identity.example/${'a'.repeat(2048)}`]],
    ['Client ID', stored.client_id, ['', 'x'.repeat(513)]],
    ['登录按钮名称', stored.label, ['', '字'.repeat(61)]],
    ['OIDC 会话有效期（小时）', '24', ['', '0', '0.01', '8761']],
    [secretLabel, '', ['x'.repeat(4097), '密钥', 'secret with space']],
  ] as const;
  for (const [field, original, invalid] of cases) {
    for (const value of invalid) {
      change(field, value);
      if (field === 'Issuer（发行方）' || field === 'Client ID') fireEvent.click(noSecret());
      expect(screen.getByLabelText(field).getAttribute('aria-invalid')).toBe('true');
      expect(button(testButton)).toHaveProperty('disabled', true);
      expect(button(saveButton)).toHaveProperty('disabled', true);
      change(field, original);
      expect(button(testButton)).toHaveProperty('disabled', false);
    }
  }
  change('Issuer（发行方）', `https://identity.example/${'a'.repeat(2023)}`);
  change('Client ID', 'x'.repeat(512));
  change('登录按钮名称', '字'.repeat(60));
  change(secretLabel, 'x'.repeat(4096));
  change('OIDC 会话有效期（小时）', '0.5');
  expect(button(testButton)).toHaveProperty('disabled', false);
  change('OIDC 会话有效期（小时）', '8760');
  expect(button(saveButton)).toHaveProperty('disabled', false);
  expect(writes).toEqual([]);
});

test.each(['test', 'save'])('reports a friendly 503 Discovery failure on %s without reloading', async (action) => {
  const { writes, reload } = setup({}, {}, {
    [action === 'test' ? `${path}/test` : path]: (init) => init?.method === 'POST'
      ? Response.json({ error: 'OIDC provider unavailable' }, { status: 503 }) : Response.json(stored),
  });
  await openConfig();
  click(action === 'test' ? testButton : saveButton);
  if (action === 'save') await verifyAdmin();
  await screen.findByText(/OIDC Discovery 暂时无法完成/);
  expect(writes.filter(write => write.path.startsWith(path))).toHaveLength(1);
  expect(reload).not.toHaveBeenCalled();
  expect(button(saveButton)).toHaveProperty('disabled', false);
});

test('reports Discovery failure without saving and never saves on failed admin verification', async () => {
  const { writes, reload } = setup({}, {}, {
    [`${path}/test`]: () => Response.json({ error: 'discovery failed' }, { status: 400 }),
    '/api/account/reauth': () => Response.json({ error: 'verification failed' }, { status: 403 }),
  });
  await openConfig();
  click(testButton);
  await screen.findByText(/请检查登录方式、配置和表单内容/);
  expect(screen.queryByText('OIDC Discovery 测试成功。')).toBeNull();
  click(saveButton);
  await verifyAdmin();
  await screen.findByText(/验证失败，请使用当前账号已登记的方式重试/);
  expect(writes.map(write => write.path)).toEqual([`${path}/test`, '/api/account/reauth']);
  expect(reload).not.toHaveBeenCalled();
});
