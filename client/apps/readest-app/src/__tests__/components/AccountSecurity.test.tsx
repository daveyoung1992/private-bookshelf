import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import AccountSecurity, { AccountTransition } from '@/components/privateBookshelf/AccountSecurity';
import AccountReauth from '@/components/privateBookshelf/AccountReauth';
import { PrivateBookshelfApi, loadSession, saveHostConfig, saveSession } from '@/services/privateBookshelf';
import type { AccountInfo, Method } from '@/services/privateBookshelf/authFlows';

vi.mock('@simplewebauthn/browser', () => ({
  browserSupportsWebAuthn: () => true, WebAuthnAbortService: { cancelCeremony: vi.fn() },
  startAuthentication: async () => ({ id: 'key' }), startRegistration: async () => ({ id: 'key' }),
}));
const key = { id: 'key', name: '手机', created_at: 1000, last_used_at: null };
const button = (name: string) => screen.findByRole('button', { name });
function setup(values: Partial<AccountInfo> = {}) {
  const info: AccountInfo = {
    methods: ['password', 'passkey', 'oidc'], target: ['passkey'], username: 'reader', verified: ['password'],
    has_password: true, passkeys: [], oidc: false,
    sessions: [{ id: 'current', method: 'password', current: true, created_at: 1000 }],
    history: [{ outcome: 'success', created_at: '2025-01-01T00:00:00Z' }], ...values,
  };
  const writes: { path: string; body: object }[] = [];
  const host = saveHostConfig(location.origin);
  saveSession({ accessToken: 'one', refreshToken: 'once', loginId: 'original' });
  const api = new PrivateBookshelfApi({ host, session: loadSession, fetchImpl: async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (path === '/api/account/security' || path === '/api/auth/methods') return Response.json(info);
    const body = JSON.parse(String(init?.body));
    writes.push({ path, body });
    if (path === '/api/auth/passkeys/options') return Response.json({ transaction: 'tx', options: {} });
    if (path === '/api/auth/passkeys/verify' && body.name) info.passkeys.push(key);
    if (path === '/api/account/local-credentials') info.has_password = !!body.password;
    return Response.json({ ok: true });
  } });
  return { api, writes, onClose: vi.fn() };
}
async function verifyPassword() {
  fireEvent.change(await screen.findByLabelText('当前密码'), { target: { value: 'fixture' } });
  fireEvent.click(await button('验证密码'));
}
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
});

it('intersects enabled, enrolled and allowed methods before issuing an admin proof', async () => {
  const { api, writes } = setup({ passkeys: [key], oidc: false });
  const onSuccess = vi.fn();
  render(<AccountReauth api={api} onSuccess={onSuccess} allowed={['oidc', 'passkey']} />);
  const verify = await button('验证通行密钥');
  expect(screen.queryByLabelText('当前密码')).toBeNull();
  expect(screen.queryByText('使用统一账号重新验证')).toBeNull();
  fireEvent.click(verify);
  await waitFor(() => expect(onSuccess).toHaveBeenCalledOnce());
  expect(writes).toEqual([
    { path: '/api/auth/passkeys/options', body: { purpose: 'reauth' } },
    { path: '/api/auth/passkeys/verify', body: { transaction: 'tx', response: { id: 'key' } } },
  ]);
});

it('guides the original account from password proof through registration and verification to the shelf', async () => {
  const { api, writes, onClose } = setup();
  render(<AccountSecurity api={api} onClose={onClose} />);
  await screen.findByText(/本站将改用通行密钥，请为当前账号添加通行密钥/);
  fireEvent.click(await button('添加通行密钥'));
  expect(writes).toEqual([]);
  await verifyPassword();
  fireEvent.change(await screen.findByLabelText('密钥名称（可选）'), { target: { value: '手机' } });
  fireEvent.click(await button('确认添加通行密钥'));
  fireEvent.click(await button('验证通行密钥'));
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  expect(writes.map(write => write.body)).toEqual([
    { password: 'fixture' }, { purpose: 'register' }, { transaction: 'tx', response: { id: 'key' }, name: '手机' },
    { purpose: 'reauth' }, { transaction: 'tx', response: { id: 'key' } },
  ]);
});

it('reuses an enrolled key during transition and respects the server verified list', async () => {
  const { api, writes } = setup({ passkeys: [key] });
  const open = vi.fn();
  const { rerender } = render(<AccountTransition api={api} onOpen={open} />);
  await screen.findByText(/为当前账号验证通行密钥/);
  fireEvent.click(await button('账号与安全'));
  expect(open).toHaveBeenCalledOnce();
  expect(writes).toEqual([]);
  const ready = setup({ target: ['passkey', 'password'], verified: ['password'] });
  rerender(<AccountTransition api={ready.api} onOpen={open} />);
  await waitFor(() => expect(screen.queryByText(/本站将改用/)).toBeNull());
});

it.each(['oidc', 'passkey'] as Method[])('hides disabled methods and protects the only credential for %s', async method => {
  const { api, onClose } = setup({ methods: [method], target: null, passkeys: [key], oidc: true });
  render(<AccountSecurity api={api} onClose={onClose} />);
  await screen.findByText('登录会话');
  expect(screen.queryByText('修改密码')).toBeNull();
  expect(screen.queryByText('解除统一账号关联')).toBeNull();
  if (method === 'oidc') expect(screen.queryByText('添加通行密钥')).toBeNull();
  else expect((await button('删除')).hasAttribute('disabled')).toBe(true);
});

it('sets a local credential for the existing username and verifies it without issuing a new login', async () => {
  const { api, writes, onClose } = setup({ target: ['password'], has_password: false, verified: [], passkeys: [key] });
  render(<AccountSecurity api={api} onClose={onClose} />);
  await screen.findByText('本站用户名 · reader');
  fireEvent.click(await button('设置密码'));
  fireEvent.click(await button('验证通行密钥'));
  fireEvent.change(await screen.findByLabelText('新密码'), { target: { value: 'fixture2' } });
  fireEvent.click(await button('确认设置新密码'));
  await screen.findByText('重新验证 · reader');
  await verifyPassword();
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  expect(writes.map(write => write.path).slice(-2)).toEqual(['/api/account/local-credentials', '/api/account/reauth']);
  expect(loadSession()?.loginId).toBe('original');
});

it('renames a key and revokes the current session by public ID, clearing local state', async () => {
  const { api, writes, onClose } = setup({ passkeys: [key] });
  render(<AccountSecurity api={api} onClose={onClose} />);
  fireEvent.change(await screen.findByLabelText('密钥名称'), { target: { value: '电脑' } });
  fireEvent.click(await button('重命名'));
  await screen.findByText('已保存密钥名称。');
  fireEvent.click(await button('撤销'));
  await waitFor(() => expect(loadSession()).toBeNull());
  expect(writes).toEqual([
    { path: '/api/account/passkeys/rename', body: { id: 'key', name: '电脑' } },
    { path: '/api/account/sessions/revoke', body: { id: 'current' } },
  ]);
});
