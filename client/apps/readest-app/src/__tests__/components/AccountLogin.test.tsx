import { StrictMode } from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { startAuthentication, startRegistration } from '@simplewebauthn/browser';
import Home from '@/pages/index.moke';
import { loadSession, saveSession, saveHostConfig, saveCurrentUser, loadCurrentUser } from '@/services/privateBookshelf';
import type { Method } from '@/services/privateBookshelf/authFlows';

vi.mock('next/router', () => ({ useRouter: () => ({}) }));
vi.mock('@simplewebauthn/browser', () => ({
  startAuthentication: vi.fn(), startRegistration: vi.fn(), browserSupportsWebAuthn: () => true,
  browserSupportsWebAuthnAutofill: async () => true, WebAuthnAbortService: { cancelCeremony: vi.fn() },
}));
const member = { id: 'reader', username: 'reader', role: 'member', display_name: '读者' };
const login = { user: member, access_token: 'new', refresh_token: 'fresh' };
const options = { transaction: 'challenge', options: { challenge: 'random' } };
const button = (name: string) => screen.findByRole('button', { name });
const fill = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label, { exact: true }), { target: { value } });
const mock = (methods: Method[], responses: Record<string, unknown> = {}, hash = '', host = location.origin) => {
  saveHostConfig(host);
  history.replaceState(null, '', '/readest/' + hash);
  const calls: { path: string; body: Record<string, unknown>; hash: string }[] = [];
  const data: Record<string, unknown> = {
    '/auth/methods': { methods, auto_redirect: false, oidc_label: '学校账号' },
    '/capabilities': { name: 'test', capabilities: {} }, '/auth/login': login, '/books': { books: [] },
    '/voices': { voices: [] },
    '/auth/passkeys/options': options, '/auth/passkeys/verify': login,
    '/auth/invitations/options': options, '/auth/invitations/complete': login, ...responses,
  };
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname.slice('/api'.length);
    calls.push({ path, body: JSON.parse(String(init.body ?? '{}')), hash: location.hash });
    const value = data[path];
    return value instanceof Response ? value : Response.json(value ?? { ok: true });
  }));
  render(<StrictMode><Home /></StrictMode>);
  return (path: string) => calls.filter(c => c.path === path);
};
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  history.replaceState(null, '', '/');
});

function mockDialog() {
  // jsdom has the dialog element but no modal methods.
  const prototype = HTMLDialogElement.prototype;
  if (typeof prototype.showModal === 'function') return;
  onTestFinished(() => {
    Reflect.deleteProperty(prototype, 'showModal');
    Reflect.deleteProperty(prototype, 'close');
  });
  Object.assign(prototype, {
    showModal(this: HTMLDialogElement) { this.open = true; },
    close(this: HTMLDialogElement) { this.open = false; this.dispatchEvent(new Event('close')); },
  });
}
// Verify the settings entry after each supported login flow.
async function expectLoggedIn() {
  mockDialog();
  const dock = await screen.findByTestId('pbs-dockbar');
  fireEvent.click(within(dock).getByRole('button', { name: '设置' }));
  await button('退出登录');
}
const security = {
  username: 'reader', methods: ['oidc', 'password'], target: null, oidc: true, admin_verification: null,
  has_password: false, passkey_available: true, verified: ['oidc'], passkeys: [], sessions: [], history: [],
};

it.each([true, false])('opens #security once when the shelf is ready (existing session %s)', async existing => {
  mockDialog();
  saveHostConfig(location.origin);
  if (existing) saveSession({ accessToken: 'old', refreshToken: 'previous' });
  const calls = mock(['password'], { '/account/security': security }, '#security');
  if (!existing) {
    const submit = await button('登录');
    expect(calls('/account/security')).toHaveLength(0);
    fill('用户名', 'reader'); fill('密码', 'fixture');
    fireEvent.click(submit);
  }
  await button('设置密码');
  expect(location.hash).toBe('');
  expect(calls('/voices')).toHaveLength(0);
  fireEvent.click(within(screen.getByTestId('pbs-dockbar')).getByRole('button', { name: '书架' }));
  expect(screen.queryByRole('region', { name: '设置' })).toBeNull();
  history.replaceState(null, '', '/readest/#security');
  fireEvent(window, new HashChangeEvent('hashchange'));
  await button('设置密码');
});

it('returns a member OIDC proof to account settings for explicit action confirmation', async () => {
  mockDialog();
  saveHostConfig(location.origin);
  saveSession({ accessToken: 'old', refreshToken: 'previous' });
  const calls = mock(['oidc', 'password'], {
    '/auth/oidc/exchange': { ok: true, return_to: 'shelf' }, '/account/security': security,
  }, '#oidc=single-use');
  fireEvent.click(await button('设置密码'));
  await screen.findByLabelText('新密码');
  expect(calls('/auth/oidc/exchange')).toHaveLength(1);
  expect(calls('/auth/oidc/start')).toHaveLength(0);
  expect(calls('/account/local-credentials')).toHaveLength(0);
});

const combinations: Method[][] = [ ['password'], ['passkey'], ['oidc'], ['password', 'passkey'], ['password', 'oidc'],
  ['passkey', 'oidc'], ['password', 'passkey', 'oidc'] ];
it.each(combinations.map(methods => ({ methods })))('renders only the enabled login methods $methods', async ({ methods }) => {
  mock(methods);
  await screen.findByRole('heading', { name: '登录' });
  expect(!!screen.queryByLabelText('用户名', { exact: true })).toBe(methods.includes('password'));
  expect(!!screen.queryByLabelText('密码', { exact: true })).toBe(methods.includes('password'));
  expect(!!screen.queryByRole('button', { name: '使用通行密钥登录' })).toBe(methods.includes('passkey'));
  expect(!!screen.queryByRole('button', { name: '使用学校账号登录' })).toBe(methods.includes('oidc'));
});

it('preserves exact admin-crud labels and password login to a custom API', async () => {
  const calls = mock(['password'], {}, '', 'https://books.example.org');
  const submit = await button('登录');
  fill('用户名', 'reader'); fill('密码', 'fixture');
  fireEvent.click(submit);
  await expectLoggedIn();
  expect(calls('/auth/login')[0]?.body).toEqual({ username: 'reader', password: 'fixture' });
  expect(loadCurrentUser()).toMatchObject(member);
  expect(loadSession()?.loginId).toBeTruthy();
});

it.each([true, false])('supports conditional and explicit passkey login without first entering a username (%s)', async autofill => {
  vi.mocked(startAuthentication).mockResolvedValueOnce({ id: 'key' } as Awaited<ReturnType<typeof startAuthentication>>);
  const calls = mock(['passkey']);
  const submit = await button('使用通行密钥登录');
  expect(calls('/auth/passkeys/options')).toHaveLength(0);
  if (autofill) fireEvent.focus(screen.getByLabelText('自动填充通行密钥'));
  else fireEvent.click(submit);
  await expectLoggedIn();
  expect(startAuthentication).toHaveBeenCalledWith({ optionsJSON: options.options, useBrowserAutofill: autofill });
  expect(calls('/auth/passkeys/verify')[0]?.body).toEqual({ transaction: 'challenge', response: { id: 'key' } });
  expect(loadSession()?.accessToken).toBe('new');
});

it.each(['invite', 'oidc'])('never forwards #%s to a different backend', async kind => {
  const calls = mock(['password'], {}, `#${kind}=single-use`, 'https://other.example.org');
  await screen.findByText(/请将后台地址设为本站地址/);
  expect(location.hash).toBe('');
  expect(calls('/auth/invitations/resolve')).toHaveLength(0);
  expect(calls('/auth/oidc/exchange')).toHaveLength(0);
});

it('consumes an invitation before any redirect, reacquires options on user retry and sends no password', async () => {
  vi.mocked(startRegistration).mockRejectedValueOnce(new DOMException('cancel', 'NotAllowedError'))
    .mockResolvedValueOnce({ id: 'key' } as Awaited<ReturnType<typeof startRegistration>>);
  const calls = mock(['oidc'], {
    '/auth/methods': { methods: ['oidc'], auto_redirect: true },
    '/auth/invitations/resolve': { transaction: 'inv', purpose: 'new', methods: ['passkey'], display_name: '小明' },
  }, '#invite=single-use');
  const submit = await button('创建通行密钥并加入书架');
  expect(calls('/auth/invitations/resolve')).toEqual([{ path: '/auth/invitations/resolve', body: { token: 'single-use' }, hash: '' }]);
  expect(calls('/auth/oidc/start')).toHaveLength(0);
  expect(document.querySelector('input[type="password"]')).toBeNull();
  fill('用户名', 'reader');
  fireEvent.click(submit);
  await screen.findByText(/通行密钥操作已取消/);
  expect(calls('/auth/invitations/complete')).toHaveLength(0);
  fireEvent.click(submit);
  await expectLoggedIn();
  expect(calls('/auth/invitations/options')).toHaveLength(2);
  expect(calls('/auth/invitations/options')[0]?.body).toEqual({ transaction: 'inv', username: 'reader', display_name: '小明' });
  expect(calls('/auth/invitations/complete')[0]?.body).toEqual({ method: 'passkey', name: '通行密钥', transaction: 'challenge', response: { id: 'key' } });
});

it.each(['activate', 'recover'])('keeps the original username fixed on %s and confirms switching the existing login', async purpose => {
  saveHostConfig(location.origin);
  saveSession({ accessToken: 'old', refreshToken: 'previous' });
  saveCurrentUser({ ...member, username: 'previous' } as Parameters<typeof saveCurrentUser>[0]);
  const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
  const calls = mock(['password'], { '/auth/invitations/resolve': { transaction: 'inv', purpose, username: 'reader', methods: ['password'] } }, '#invite=link');
  const submit = await screen.findByRole('button', { name: /^设置密码并/ });
  expect(screen.queryByLabelText('用户名')).toBeNull();
  fill('设置密码', 'new value');
  fireEvent.click(submit);
  await waitFor(() => expect(confirm).toHaveBeenCalledOnce());
  expect(loadSession()?.accessToken).toBe('old');
  expect(calls('/auth/invitations/complete')).toHaveLength(0);
  await waitFor(() => expect(submit.hasAttribute('disabled')).toBe(false));
  fireEvent.click(submit);
  await expectLoggedIn();
  expect(calls('/auth/invitations/complete')[0]?.body).toEqual({ transaction: 'inv', method: 'password', password: 'new value' });
});

it.each(['pending', 'disabled', 'error'])('stops OIDC redirect loops for %s and never creates a session', async status => {
  const calls = mock(['oidc'], { '/auth/oidc/exchange': { status }, '/auth/methods': { methods: ['oidc'], auto_redirect: true } },
    status === 'error' ? '#oidc_error=failed' : '#oidc=single-use');
  if (status !== 'error') {
    await screen.findByRole('heading', { name: status === 'pending' ? '等待审批' : '账号已停用' });
    fireEvent.click(await button('返回登录'));
  }
  await button('使用统一账号登录');
  expect(calls('/auth/oidc/exchange')).toHaveLength(status === 'error' ? 0 : 1);
  expect(calls('/auth/oidc/start')).toHaveLength(0);
  expect(loadSession()).toBeNull();
});

it('requires explicit OIDC signup, handles conflicts and keeps the original login path available', async () => {
  const calls = mock(['password', 'oidc'], {
    '/auth/oidc/exchange': { status: 'profile', transaction: 'profile' },
    '/auth/oidc/complete-profile': new Response(null, { status: 409 }),
  }, '#oidc=single-use');
  const join = await button('首次加入书架');
  expect(screen.queryByLabelText('用户名')).toBeNull();
  expect(calls('/auth/oidc/complete-profile')).toHaveLength(0);
  fireEvent.click(join);
  fill('用户名', 'reader');
  fireEvent.click(await button('加入书架'));
  await screen.findByText(/用户名已被使用/);
  fireEvent.click(await button('返回原账号登录'));
  await button('登录');
  expect(screen.queryByRole('button', { name: '使用学校账号登录' })).toBeNull();
  expect(loadSession()).toBeNull();
});

it('does not offer binding in OIDC-only first login and waits for approval', async () => {
  const calls = mock(['oidc'], { '/auth/oidc/exchange': { status: 'profile', transaction: 'profile' },
    '/auth/oidc/complete-profile': { status: 'pending' } }, '#oidc=single-use');
  fireEvent.click(await button('首次加入书架'));
  expect(screen.queryByText('关联已有书架账号')).toBeNull();
  fill('用户名', ' reader ');
  fireEvent.click(await button('加入书架'));
  await screen.findByText('等待审批');
  expect(calls('/auth/oidc/complete-profile')[0]?.body).toEqual({ transaction: 'profile', username: 'reader', display_name: '' });
  expect(loadSession()).toBeNull();
});
