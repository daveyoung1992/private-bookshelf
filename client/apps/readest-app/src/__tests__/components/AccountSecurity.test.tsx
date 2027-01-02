import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { browserSupportsWebAuthn, startAuthentication } from '@simplewebauthn/browser';
import AccountSecurity, { AccountTransition } from '@/components/privateBookshelf/AccountSecurity';
import AccountReauth from '@/components/privateBookshelf/AccountReauth';
import { PrivateBookshelfApi, loadSession, saveHostConfig, saveSession } from '@/services/privateBookshelf';
import type { AccountInfo, Method } from '@/services/privateBookshelf/authFlows';

vi.mock('@simplewebauthn/browser', () => ({
  browserSupportsWebAuthn: vi.fn(() => true), WebAuthnAbortService: { cancelCeremony: vi.fn() },
  startAuthentication: vi.fn(async () => ({ id: 'key' })), startRegistration: async () => ({ id: 'key' }),
}));
const key = { id: 'key', name: '手机', created_at: 1000, last_used_at: null };
const button = (name: string) => screen.findByRole('button', { name });
function setup(values: Partial<AccountInfo> = {}) {
  const info: AccountInfo = {
    methods: ['password', 'passkey', 'oidc'], target: ['passkey'], username: 'reader', verified: ['password'],
    has_password: true, passkeys: [], oidc: false, admin_verification: null, passkey_available: true,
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
    if (path === '/api/auth/oidc/start') return Response.json({ url: 'https://identity.example.org/start' });
    if (path === '/api/auth/passkeys/options') return Response.json({ transaction: 'tx', options: {} });
    if (path === '/api/auth/passkeys/verify' && body.name) info.passkeys.push(key);
    if (path === '/api/account/local-credentials') info.has_password = !!body.password;
    if (info.admin_verification !== null) {
      info.admin_verification = info.passkeys.length ? 'passkey' : info.has_password ? 'password' : 'none';
    }
    return Response.json({ ok: true });
  } });
  return { api, info, writes, onClose: vi.fn() };
}
async function verifyPassword() {
  fireEvent.change(await screen.findByLabelText('当前密码'), { target: { value: 'fixture' } });
  fireEvent.click(await button('验证密码'));
}
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
});

it('intersects enabled, enrolled and allowed methods for a member', async () => {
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

const oidcAdmin: Partial<AccountInfo> = {
  methods: ['oidc'], target: null, oidc: true, has_password: false, verified: ['oidc'], admin_verification: 'none',
};

it('uses only the preferred admin passkey and never falls back on cancellation or unsupported browsers', async () => {
  const { api, info, writes } = setup({ ...oidcAdmin, passkeys: [key], has_password: true, admin_verification: 'passkey' });
  const onSuccess = vi.fn();
  vi.mocked(startAuthentication).mockRejectedValueOnce(new DOMException('cancel', 'NotAllowedError'));
  const view = <AccountReauth api={api} account={info} adminConfirm onSuccess={onSuccess} />;
  const { rerender } = render(view);
  fireEvent.click(await button('验证通行密钥'));
  await screen.findByText(/通行密钥操作已取消/);
  expect(screen.queryByLabelText('管理员密码')).toBeNull();
  expect(screen.queryByText('使用统一账号重新验证')).toBeNull();
  vi.mocked(browserSupportsWebAuthn).mockReturnValue(false);
  rerender(<AccountReauth api={api} account={info} adminConfirm onSuccess={onSuccess} />);
  await screen.findByText(/此浏览器无法使用通行密钥/);
  expect(screen.queryByRole('button')).toBeNull();
  expect(onSuccess).not.toHaveBeenCalled();
  expect(writes).toEqual([{ path: '/api/auth/passkeys/options', body: { purpose: 'reauth' } }]);
});

it('uses the existing local password for admin confirmation on an OIDC-only site', async () => {
  const { api, info, writes } = setup({ ...oidcAdmin, has_password: true, admin_verification: 'password' });
  const onSuccess = vi.fn();
  render(<AccountReauth api={api} account={info} adminConfirm onSuccess={onSuccess} />);
  expect(screen.queryByText('使用统一账号重新验证')).toBeNull();
  fireEvent.change(await screen.findByLabelText('管理员密码'), { target: { value: 'fixture' } });
  fireEvent.click(await button('验证并执行'));
  await waitFor(() => expect(onSuccess).toHaveBeenCalledOnce());
  expect(writes).toEqual([{ path: '/api/account/reauth', body: { password: 'fixture' } }]);
});

it.each(['设置密码', '添加通行密钥'])('keeps explicit confirmation for the first admin credential (%s)', async name => {
  const { api, writes, onClose } = setup(oidcAdmin);
  render(<AccountSecurity page='methods' api={api} onClose={onClose} />);
  fireEvent.click(await button(name));
  const password = name === '设置密码';
  if (password) fireEvent.change(await screen.findByLabelText('新密码'), { target: { value: 'fixture2' } });
  expect(screen.queryByText('使用统一账号重新验证')).toBeNull();
  expect(writes).toEqual([]);
  fireEvent.click(await button(password ? '确认设置新密码' : '确认添加通行密钥'));
  await screen.findByText('重新验证 · reader');
  if (password) await verifyPassword();
  else fireEvent.click(await button('验证通行密钥'));
  await screen.findByText('验证成功。');
  expect(writes[0]?.body).toEqual(password ? { password: 'fixture2' } : { purpose: 'register' });
  expect(screen.queryByText('解除统一账号关联')).toBeNull();
  expect((await button(password ? '移除密码' : '删除')).hasAttribute('disabled')).toBe(false);
});

it('requires the preferred key after OIDC binding but verifies a new password separately', async () => {
  const { api, writes, onClose } = setup({ ...oidcAdmin, passkeys: [key], admin_verification: 'passkey' });
  render(<AccountSecurity page='methods' api={api} verified onClose={onClose} />);
  fireEvent.click(await button('设置密码'));
  expect(screen.queryByLabelText('新密码')).toBeNull();
  fireEvent.click(await button('验证通行密钥'));
  fireEvent.change(await screen.findByLabelText('新密码'), { target: { value: 'fixture2' } });
  fireEvent.click(await button('确认设置新密码'));
  await screen.findByText('重新验证 · reader');
  expect(screen.queryByText('验证通行密钥')).toBeNull();
  await verifyPassword();
  await screen.findByText('验证成功。');
  expect(writes.map(w => w.path)).toEqual(['/api/auth/passkeys/options', '/api/auth/passkeys/verify',
    '/api/account/local-credentials', '/api/account/reauth']);
  fireEvent.click(await button('移除密码'));
  await button('验证通行密钥');
  expect(screen.queryByText('验证密码')).toBeNull();
  expect(screen.queryByText('使用统一账号重新验证')).toBeNull();
});

it('hides passkey registration without an RP and does not accept an OIDC return as admin proof', async () => {
  const { api, onClose } = setup({ ...oidcAdmin, passkey_available: false, has_password: true, admin_verification: 'password' });
  render(<AccountSecurity page='methods' api={api} verified onClose={onClose} />);
  await button('修改密码');
  expect(screen.queryByText('添加通行密钥')).toBeNull();
  fireEvent.click(await button('修改密码'));
  await screen.findByLabelText('当前密码');
  expect(screen.queryByLabelText('新密码')).toBeNull();
  expect(screen.queryByText('使用统一账号重新验证')).toBeNull();
});

it('keeps the original verification step when the server rejects a local proof', async () => {
  const { api, onClose } = setup({ ...oidcAdmin, has_password: true, admin_verification: 'password' });
  render(<AccountSecurity page='methods' api={api} onClose={onClose} />);
  fireEvent.click(await button('修改密码'));
  vi.spyOn(api, 'authRequest').mockResolvedValueOnce({ ok: false });
  await verifyPassword();
  await screen.findByText(/验证失败/);
  expect(screen.queryByLabelText('新密码')).toBeNull();
  expect(screen.queryByText('使用统一账号重新验证')).toBeNull();
  await verifyPassword();
  await screen.findByLabelText('新密码');
});

it('keeps OIDC reauthentication for an ordinary member', async () => {
  const { api, writes, onClose } = setup({ methods: ['oidc', 'password'], oidc: true, target: null, has_password: false });
  render(<AccountSecurity page='methods' api={api} onClose={onClose} />);
  fireEvent.click(await button('设置密码'));
  const assign = vi.fn();
  vi.stubGlobal('location', { origin: location.origin, assign });
  fireEvent.click(await button('使用统一账号重新验证'));
  await waitFor(() => expect(assign).toHaveBeenCalledWith('https://identity.example.org/start'));
  expect(writes).toEqual([{ path: '/api/auth/oidc/start', body: { purpose: 'reauth', return_to: 'shelf' } }]);
  expect(screen.queryByLabelText('新密码')).toBeNull();
});

it('guides the original account from password proof through registration and verification to the shelf', async () => {
  const { api, writes, onClose } = setup();
  render(<AccountSecurity page='methods' api={api} onClose={onClose} />);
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
  render(<AccountSecurity page='methods' api={api} onClose={onClose} />);
  await screen.findByText(method === 'oidc' ? '统一账号' : '通行密钥');
  expect(screen.queryByText('登录会话')).toBeNull();
  expect(screen.queryByText('修改密码')).toBeNull();
  expect(screen.queryByText('解除统一账号关联')).toBeNull();
  if (method === 'oidc') expect(screen.queryByText('添加通行密钥')).toBeNull();
  else expect((await button('删除')).hasAttribute('disabled')).toBe(true);
});

it('sets a local credential for the existing username and verifies it without issuing a new login', async () => {
  const { api, writes, onClose } = setup({ target: ['password'], has_password: false, verified: [], passkeys: [key] });
  render(<AccountSecurity page='methods' api={api} onClose={onClose} />);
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
  const { rerender } = render(<AccountSecurity page='methods' api={api} onClose={onClose} />);
  fireEvent.change(await screen.findByLabelText('密钥名称'), { target: { value: '电脑' } });
  fireEvent.click(await button('重命名'));
  await screen.findByText('已保存密钥名称。');
  expect(screen.queryByText('撤销')).toBeNull();
  rerender(<AccountSecurity key='devices' page='devices' api={api} onClose={onClose} />);
  expect(screen.queryByText('最近登录记录')).toBeNull();
  fireEvent.click(await button('撤销'));
  await waitFor(() => expect(loadSession()).toBeNull());
  expect(writes).toEqual([
    { path: '/api/account/passkeys/rename', body: { id: 'key', name: '电脑' } },
    { path: '/api/account/sessions/revoke', body: { id: 'current' } },
  ]);
});
