import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import AdminPage from '@/pages/admin.moke';
import { saveHostConfig, saveSession } from '@/services/privateBookshelf';
import { authenticatePasskey } from '@/services/privateBookshelf/authFlows';
import type { AuthMember, AuthSettings, Method } from '@/components/privateBookshelf/AdminAuth';

vi.mock('@/services/privateBookshelf/authFlows', async importOriginal => ({
  ...await importOriginal<typeof import('@/services/privateBookshelf/authFlows')>(),
  passkeyAvailable: () => true,
  authenticatePasskey: vi.fn(async () => ({ ok: true })),
}));

async function confirmAction(name: string, method: 'password' | 'passkey' = 'password') {
  fireEvent.click(await screen.findByRole('button', { name }));
  if (method === 'password') {
    fireEvent.change(await screen.findByLabelText('管理员密码'), { target: { value: 'test-current' } });
    click('验证并执行');
  } else fireEvent.click(await screen.findByRole('button', { name: '验证通行密钥' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
}

const admin: AuthMember = { id: 'root', username: 'admin', role: 'admin', methods: ['password'], status: 'ready' };
const member: AuthMember = { ...admin, id: 'user/1', username: 'reader', role: 'member' };
const settings: AuthSettings = { methods: ['password'], target: null, version: 2, auto_approve: false, auto_redirect: false,
  passkey_ready: true, oidc_ready: true, members: [admin, member] };
const button = (name: string) => screen.getByRole('button', { name });
const click = (name: string) => fireEvent.click(button(name));
const check = (name: string) => fireEvent.click(screen.getByRole('checkbox', { name }));
const account = `users/${encodeURIComponent(member.id)}/account`;
const invite = { id: 'i1', purpose: 'new', user_id: null, display_name: '新读者', methods: ['password', 'passkey'],
  created_by: admin.id, expires_at: 1900000000000, status: 'active' };

const securityPath = '/api/account/security';
const security = (verification: 'password' | 'passkey' | 'none', methods: Method[] = ['oidc']) => Response.json({
  username: admin.username, methods, admin_verification: verification, passkey_available: true,
  has_password: verification !== 'none', passkeys: verification === 'passkey' ? [{ id: 'one' }] : [], oidc: methods.includes('oidc'),
});
type Handler = (body: Record<string, unknown>) => Response | Promise<Response>;
function open(route: string, overrides: Partial<AuthSettings> = {}, handlers: Record<string, Handler> = {}) {
  const config = { ...settings, ...overrides };
  const writes: { path: string; body: Record<string, unknown> }[] = [];
  const users = config.members.map((item) => ({ ...item, display_name: '小明', disabled: item.status === 'disabled',
    policy: 'allowlist', access_scope: 'selected', allowed_book_ids: [], allowed_group_ids: [], age_limit: null, include_unknown: false }));
  saveHostConfig('https://test.invalid');
  saveSession({ accessToken: 'test-access', refreshToken: 'test-refresh' });
  const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const path = url.pathname;
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (init?.body) writes.push({ path, body });
    if (handlers[path]) return handlers[path](body);
    switch (path) {
      case '/api/capabilities': return Response.json({ source_url: null });
      case '/api/admin/auth/settings': return Response.json(config);
      case '/api/admin/auth/member': return Response.json({ passkeys: [], oidc: [], has_password: true });
      case '/api/admin/auth/preview': return Response.json({ ...config, snapshot: 'snapshot', affected_sessions: 3, affected_invitations: 2 });
      case securityPath: return security('password', config.methods);
      case '/api/admin/users': return Response.json({ users });
      case '/api/admin/books': return Response.json({ books: [] });
      case '/api/admin/book-groups': return Response.json({ groups: [{ id: 'family', name: '家庭书单', book_ids: [] }] });
      case '/api/admin/invitations': return Response.json({ invitations: [invite] });
      case '/api/admin/invitations/create': return Response.json({ id: 'test-id', url: '/readest/#invite=sample', expires_at: invite.expires_at });
      default: return Response.json({ ok: true, books: [] });
    }
  });
  vi.stubGlobal('fetch', fetcher);
  window.history.replaceState(null, '', `/readest/admin.html#${route}`);
  render(<AdminPage />);
  return { fetcher, posted: (path: string) => writes.filter((call) => call.path === `/api/admin/${path}`).map(({ body }) => body) };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
});

const combinations: Method[][] = [['password'], ['passkey'], ['oidc'], ['password', 'passkey'], ['password', 'oidc'], ['passkey', 'oidc'], ['password', 'passkey', 'oidc']];
test.each(combinations.map((methods) => ({ methods })))('shows only allowed member entry points for $methods', async ({ methods }) => {
  open('users', { methods });
  await screen.findByText('小明（reader）');
  expect(!!screen.queryByRole('link', { name: '添加' })).toBe(methods.includes('password'));
  expect(!!screen.queryByRole('button', { name: '邀请成员' })).toBe(methods.some((method) => method !== 'oidc'));
  expect(!!screen.queryByRole('link', { name: '邀请管理' })).toBe(methods.some((method) => method !== 'oidc'));
  expect(!!screen.queryByText(/统一账号用户首次登录/)).toBe(methods.includes('oidc'));
  fireEvent.change(screen.getByRole('searchbox', { name: '搜索成员' }), { target: { value: 'reader' } });
  expect(screen.queryByText('小明（admin）')).toBeNull();
  expect(screen.getByRole('link', { name: '小明（reader） 账号' }).getAttribute('href')).toBe(`#${account}`);
});

test.each([
  ['权限', '顶部'], ['权限', '页内'], ['账号', '顶部'], ['账号', '页内'], ['权限试算', '顶部'], ['权限试算', '页内'],
])('16 restores pending search and trigger after %s via %s', async (entry, back) => {
  const { posted } = open('users?pending=1', { members: [admin, { ...member, status: 'pending' }] });
  const search = await screen.findByRole('searchbox', { name: '搜索成员' });
  fireEvent.change(search, { target: { value: 'reader' } });
  const name = entry === '权限试算' ? entry : `小明（reader） ${entry}`;
  fireEvent.click(screen.getByRole('link', { name }));
  const links = await screen.findAllByRole('link', { name: '返回成员' });
  await waitFor(() => expect(screen.getAllByRole('link', { name: '返回成员' })).toHaveLength(2));
  if (entry === '权限') {
    fireEvent.change(screen.getByLabelText('访问范围'), { target: { value: 'all' } });
    fireEvent.click(screen.getByRole('checkbox', { name: '开启年龄限制' }));
    history.back();
    fireEvent.click(await screen.findByRole('button', { name: '继续编辑' }));
    expect(screen.getByLabelText('访问范围')).toHaveProperty('value', 'all');
    expect(screen.getByLabelText('适龄上限')).toHaveProperty('value', '12');
  }
  fireEvent.click(back === '顶部' ? links[0]! : screen.getAllByRole('link', { name: '返回成员' })[1]!);
  if (entry === '权限') click('放弃修改');
  expect(await screen.findByRole('searchbox', { name: '搜索成员' })).toHaveProperty('value', 'reader');
  expect(location.hash).toBe('#users?pending=1');
  expect(screen.getByRole('checkbox', { name: /仅显示待审批/ }).getAttribute('aria-checked')).toBe('true');
  expect(document.activeElement).toBe(screen.getByRole('link', { name }));
  expect(posted(`users/${encodeURIComponent(member.id)}`)).toEqual([]);
});

test('guards direct creation routes and disallows empty or unconfigured methods', async () => {
  open('new-user', { methods: ['passkey'] });
  await screen.findByText('当前登录方式不支持此开户操作。');
  expect(screen.queryByLabelText(/初始口令/)).toBeNull();
  cleanup();
  open('auth', { passkey_ready: false });
  await screen.findByText('更改登录方式');
  expect(screen.getByRole('checkbox', { name: /通行密钥/ }).getAttribute('aria-disabled')).toBe('true');
  check('密码');
  expect(button('预检并直接保存')).toHaveProperty('disabled', true);
  expect(screen.getByRole('alert').textContent).toContain('至少保留');
});

test('adding Passkey keeps password login, skips transition UI and submits once after verification', async () => {
  const { posted } = open('auth', { members: [admin, { ...member, status: 'unverified' }] });
  await screen.findByText('更改登录方式');
  check('通行密钥');
  expect(screen.queryByText(/分步切换|稍后补办/)).toBeNull();
  expect(screen.queryByLabelText('管理员密码')).toBeNull();
  click('确认保存');
  await screen.findByLabelText('管理员密码');
  expect(posted('auth/transition')).toEqual([]);
  click('取消');
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(posted('auth/transition')).toEqual([]);
  await confirmAction('确认保存');
  await waitFor(() => expect(posted('auth/transition')).toEqual([expect.objectContaining({ action:'save', methods:['password','passkey'], confirmed_ids:[] })]));
});

test('keeps the reviewed snapshot and confirmed members through a single verification', async () => {
  let generation = 0;
  const users = [admin, { ...member, status: 'missing' as const }, { ...member, id: 'p', username: 'pending', status: 'pending' as const },
    { ...member, id: 'd', username: 'disabled', status: 'disabled' as const }];
  const { posted, fetcher } = open('auth', { methods: ['password', 'passkey'], target: ['password'], members: users }, {
    '/api/admin/auth/preview': () => Response.json({ ...settings, members: users, snapshot: `snapshot-${++generation}`, affected_sessions: 3, affected_invitations: 2 }),
  });
  await screen.findByText('在用成员已验证 1 / 2');
  click('完成切换');
  await screen.findByText(/撤销 3 个会话/);
  expect(button('确认完成切换')).toHaveProperty('disabled', true);
  check('确认让 reader 稍后补办');
  expect(screen.queryByLabelText('管理员密码')).toBeNull();
  expect(posted('auth/transition')).toEqual([]);
  await confirmAction('确认完成切换');
  expect(generation).toBe(1);
  await waitFor(() => expect(posted('auth/transition')).toEqual([expect.objectContaining({ action: 'finish', methods: ['password'],
    snapshot: 'snapshot-1', version: 2, confirmed_ids: [member.id] })]));
  const authWrites = fetcher.mock.calls.filter(([url]) => String(url).endsWith('/api/admin/auth/transition'));
  expect(new Headers(authWrites[0]?.[1]?.headers).get('authorization')).toBe('Bearer test-access');
});

test('starts a disjoint plan and recovers from a 403 without logging out or resending', async () => {
  const { posted } = open('auth', {}, { '/api/admin/auth/transition': () => Response.json({ error: 'recent authentication required' }, { status: 403 }) });
  await screen.findByText('更改登录方式');
  check('通行密钥'); check('密码');
  expect(button('预检并直接保存')).toHaveProperty('disabled', true);
  click('预检分步切换');
  await confirmAction('确认开始准备');
  await screen.findByText(/操作未获授权/);
  expect(screen.queryByRole('button', { name: '切换账号' })).toBeNull();
  expect(posted('auth/transition')).toEqual([expect.objectContaining({ action: 'start', methods: ['passkey'] })]);
  click('预检分步切换');
  await screen.findByText(/开始准备 · 核对影响/);
  expect(posted('auth/transition')).toHaveLength(1);
});

test.each([{ target: 'oidc' as const, role: 'member' as const }, { target: 'passkey' as const, role: 'admin' as const }])('blocks skipping $role when switching to $target', async ({ target, role }) => {
  open('auth', { methods: ['password', target], target: [target], members: [admin, { ...member, role, status: 'unverified' }] });
  fireEvent.click(await screen.findByRole('button', { name: '完成切换' }));
  expect(await screen.findByRole('button', { name: '确认完成切换' })).toHaveProperty('disabled', true);
  expect(screen.queryByRole('checkbox', { name: /稍后补办/ })).toBeNull();
  expect(screen.queryByLabelText('当前密码')).toBeNull();
});

test('finishes an OIDC-only transition with a local passkey outside both login policies', async () => {
  const { posted } = open('auth', { methods: ['password', 'oidc'], target: ['oidc'],
    members: [{ ...admin, methods: ['oidc', 'passkey'] }] }, { [securityPath]: () => security('passkey', ['password', 'oidc']) });
  fireEvent.click(await screen.findByRole('button', { name: '完成切换' }));
  await confirmAction('确认完成切换', 'passkey');
  await waitFor(() => expect(posted('auth/transition')).toEqual([expect.objectContaining({ action: 'finish', methods: ['oidc'] })]));
});

test('saves OIDC-only options using a local password and rejects a stale preview', async () => {
  const { posted } = open('auth', { methods: ['password', 'oidc'] }, {
    '/api/admin/auth/transition': () => Response.json({ error: 'policy preview changed' }, { status: 409 }),
  });
  await screen.findByText('更改登录方式');
  expect(screen.queryByRole('checkbox', { name: /自动跳转/ })).toBeNull();
  check('密码'); check('自动批准 OIDC 新成员'); check('登录页自动跳转到统一账号');
  click('预检并直接保存');
  await confirmAction('确认保存设置');
  await screen.findByText(/请刷新进度并重新预检/);
  expect(posted('auth/transition')).toEqual([{ action: 'save', methods: ['oidc'], version: 2, snapshot: 'snapshot', confirmed_ids: [],
    auto_redirect: true, auto_approve: true }]);
  expect(screen.queryByRole('button', { name: '确认保存设置' })).toBeNull();
});

test('restoring historical credentials explicitly lists and confirms affected users', async () => {
  const { posted } = open('auth', { methods: ['passkey'] }, { [securityPath]: () => security('passkey', ['passkey']) });
  await screen.findByText('更改登录方式');
  check('密码');
  click('预检并直接保存');
  await screen.findByText('admin、reader');
  expect(button('确认保存设置')).toHaveProperty('disabled', true);
  check('确认恢复上述历史凭据');
  await confirmAction('确认保存设置', 'passkey');
  await waitFor(() => expect(posted('auth/transition')).toHaveLength(1));
});

test('cancelling retains current methods and offers no historical password deletion', async () => {
  const { posted } = open('auth', { methods: ['passkey', 'oidc'], target: ['oidc'] });
  fireEvent.click(await screen.findByRole('button', { name: '取消计划' }));
  await confirmAction('确认取消计划');
  await waitFor(() => expect(posted('auth/transition')).toEqual([expect.objectContaining({ action: 'cancel', methods: ['passkey', 'oidc'] })]));
  await screen.findByRole('button', { name: '取消计划' });
  expect(screen.queryByText(/清除历史密码/)).toBeNull();
});

test.each(['password', 'passkey'] as const)('19 keeps failed %s invitation verification on the same control without fallback', async method => {
  const { posted } = open('users', {}, {
    [securityPath]: () => security(method),
    '/api/account/reauth': () => Response.json({}, { status: 403 }),
  });
  fireEvent.click(await screen.findByRole('button', { name: '邀请成员' }));
  click('生成邀请链接');
  const dialog = within(await screen.findByRole('dialog', { name: '验证管理员身份' }));
  const control = method === 'password' ? dialog.getByLabelText('管理员密码') : dialog.getByRole('button', { name: '验证通行密钥' });
  if (method === 'password') {
    fireEvent.change(control, { target: { value: 'invalid' } });
    click('验证并执行');
  } else {
    vi.mocked(authenticatePasskey).mockRejectedValueOnce(new DOMException('Cancelled', 'NotAllowedError'));
    fireEvent.click(control);
    expect(dialog.queryByLabelText('管理员密码')).toBeNull();
  }
  const alert = await dialog.findByRole('alert');
  await waitFor(() => expect(document.activeElement).toBe(control));
  expect(control.getAttribute('aria-describedby')).toBe(alert.id);
  if (method === 'password') expect(control).toHaveProperty('value', '');
  click('取消');
  expect(posted('invitations/create')).toEqual([]);
});

test('quick invitation verifies the administrator and shows the real receipt only until closed', async () => {
  const { posted } = open('users', { methods: ['password', 'passkey', 'oidc'], target: ['passkey'] });
  fireEvent.click(await screen.findByRole('button', { name: '邀请成员' }));
  const sheet = await screen.findByRole('dialog', { name: '邀请成员' });
  const invite = within(sheet);
  const durations = within(invite.getByRole('radiogroup', { name: '链接有效期（最长 7 天）' }));
  expect(durations.getAllByRole('radio').map((option) => option.textContent?.trim())).toEqual(['1 天', '3 天', '7 天']);
  expect(durations.getByRole('radio', { name: '1 天' }).getAttribute('aria-checked')).toBe('true');
  expect(invite.getByText(/普通成员.*默认无书籍权限/)).toBeTruthy();
  expect(invite.queryByLabelText('邀请链接')).toBeNull();
  fireEvent.click(durations.getByRole('radio', { name: '7 天' }));

  click('生成邀请链接');
  const verification = await screen.findByRole('dialog', { name: '验证管理员身份' });
  expect(posted('invitations/create')).toEqual([]);
  fireEvent.click(within(verification).getByRole('button', { name: '取消' }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '验证管理员身份' })).toBeNull());
  expect(posted('invitations/create')).toEqual([]);

  click('生成邀请链接');
  fireEvent.change(await screen.findByLabelText('管理员密码'), { target: { value: 'test-current' } });
  click('验证并执行');
  const receipt = within(await screen.findByRole('region', { name: '单次邀请链接' }));
  expect(receipt.getByLabelText('邀请链接')).toHaveProperty('value', `${location.origin}/readest/#invite=sample`);
  expect(receipt.getByRole('img', { name: '邀请二维码' }).tagName).toBe('svg');
  expect(posted('invitations/create')).toEqual([{ purpose: 'new', methods: ['passkey'], ttl_minutes: 10080 }]);
  click('关闭链接和二维码');
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  click('邀请成员');
  expect(screen.queryByLabelText('邀请链接')).toBeNull();
  expect(screen.queryByRole('img', { name: '邀请二维码' })).toBeNull();
  expect(posted('invitations/create')).toHaveLength(1);
});

test('full invitation omits grants and defaults to the transition target', async () => {
  const { posted, fetcher } = open('invite', { methods: ['password', 'passkey', 'oidc'], target: ['passkey'] });
  fireEvent.change(await screen.findByLabelText('显示名称（可选）'), { target: { value: '新读者' } });
  expect(screen.getByText(/普通成员.*默认无书籍权限/)).toBeTruthy();
  expect(screen.queryByLabelText('账号名称')).toBeNull();
  expect(screen.queryByLabelText(/初始口令/)).toBeNull();
  expect(screen.queryByLabelText('访问范围')).toBeNull();
  expect(screen.queryByRole('checkbox', { name: '家庭书单' })).toBeNull();
  expect(screen.queryByRole('button', { name: /直接授权/ })).toBeNull();
  expect(screen.queryByRole('checkbox', { name: '开启年龄限制' })).toBeNull();
  const lifetime = screen.getByLabelText('有效期（分钟）');
  fireEvent.change(lifetime, { target: { value: '10081' } });
  expect(button('生成邀请链接')).toHaveProperty('disabled', true);
  fireEvent.change(lifetime, { target: { value: '1440' } });
  await confirmAction('生成邀请链接');
  const link = await screen.findByLabelText('邀请链接');
  expect(link).toHaveProperty('value', `${location.origin}/readest/#invite=sample`);
  expect(screen.getByRole('img').tagName).toBe('svg');
  expect(posted('invitations/create')).toEqual([{ purpose: 'new', methods: ['passkey'], ttl_minutes: 1440, display_name: '新读者' }]);
  expect(fetcher.mock.calls.every(([url]) => new URL(String(url)).origin === 'https://test.invalid')).toBe(true);
  click('关闭链接和二维码');
  await waitFor(() => expect(screen.queryByLabelText('邀请链接')).toBeNull());
});

test('reissues by invitation ID and revokes after explicit confirmation', async () => {
  const { posted } = open('invitations');
  fireEvent.click(await screen.findByRole('button', { name: '重新签发' }));
  await confirmAction('确认重新签发');
  await screen.findByLabelText('邀请链接');
  expect(posted('invitations/create')).toEqual([{ purpose: 'new', replace_id: invite.id, methods: ['password'], ttl_minutes: 1440 }]);
  click('关闭链接和二维码');
  fireEvent.click(await screen.findByRole('button', { name: '撤销邀请' }));
  expect(posted('invitations/revoke')).toEqual([]);
  await confirmAction('确认撤销邀请');
  await waitFor(() => expect(posted('invitations/revoke')).toEqual([{ id: invite.id }]));
});

test.each([{ method: 'passkey', action: '添加登录方式 · 通行密钥', purpose: 'activate' },
  { method: 'password', action: '恢复账号 · 密码', purpose: 'recover' }])('binds $purpose to the original member without grants', async ({ method, action, purpose }) => {
  const { posted, fetcher } = open(account, { methods: ['passkey', 'password'] });
  fireEvent.click(await screen.findByRole('button', { name: action }));
  expect(fetcher.mock.calls.some(([url]) => new URL(String(url)).searchParams.get('id') === member.id)).toBe(true);
  expect(button('生成邀请链接')).toHaveProperty('disabled', true);
  check('已核实成员本人身份，确认向原账号签发链接');
  const lifetime = screen.getByLabelText('有效期（分钟）');
  expect(lifetime).toHaveProperty('value', '15');
  fireEvent.change(lifetime, { target: { value: '61' } });
  expect(button('生成邀请链接')).toHaveProperty('disabled', true);
  fireEvent.change(lifetime, { target: { value: '60' } });
  await confirmAction('生成邀请链接');
  await waitFor(() => expect(posted('invitations/create')).toEqual([{ purpose, methods: [method], user_id: member.id, ttl_minutes: 60 }]));
});

test('approves pending OIDC members without granting access or offering local registration', async () => {
  const { posted } = open(account, { methods: ['oidc'], members: [admin, { ...member, status: 'pending', methods: ['oidc'] }] });
  fireEvent.click(await screen.findByRole('button', { name: '批准加入' }));
  expect(screen.queryByText('设为管理员')).toBeNull();
  expect(screen.queryByText('修改密码')).toBeNull();
  await confirmAction('确认批准加入');
  await waitFor(() => expect(posted('auth/approve')).toEqual([{ id: member.id }]));
});

test('an OIDC-only site uses the local passkey and cannot fall back after a failed challenge', async () => {
  const { posted, fetcher } = open('auth', { methods: ['oidc'] }, { [securityPath]: () => security('passkey') });
  vi.mocked(authenticatePasskey).mockRejectedValueOnce(new Error('failed challenge'));
  fireEvent.click(await screen.findByRole('button', { name: '确认保存' }));
  fireEvent.click(await screen.findByRole('button', { name: '验证通行密钥' }));
  await screen.findByText(/验证失败/);
  expect(screen.queryByLabelText('管理员密码')).toBeNull();
  expect(screen.queryByRole('button', { name: /统一账号重新验证/ })).toBeNull();
  expect(posted('auth/transition')).toEqual([]);
  click('验证通行密钥');
  await waitFor(() => expect(posted('auth/transition')).toHaveLength(1));
  expect(authenticatePasskey).toHaveBeenCalledTimes(2);
  expect(fetcher.mock.calls.some(([url]) => /\/api\/(auth\/oidc|account\/reauth)/.test(String(url)))).toBe(false);
});

test('an unavailable passkey never enables password or OIDC fallback', async () => {
  const { posted } = open('auth', { methods: ['password', 'oidc'] }, {
    [securityPath]: () => Response.json({ username: admin.username, methods: ['password', 'oidc'], admin_verification: 'passkey',
      passkey_available: false, has_password: true, passkeys: [{ id: 'one' }], oidc: true }),
  });
  fireEvent.click(await screen.findByRole('button', { name: '确认保存' }));
  await screen.findByRole('dialog');
  expect(screen.queryByLabelText('管理员密码')).toBeNull();
  expect(screen.queryByRole('button', { name: /统一账号重新验证/ })).toBeNull();
  click('取消');
  expect(posted('auth/transition')).toEqual([]);
});

test('none keeps one shared reminder and executes only after the business confirmation', async () => {
  let configured = false;
  const { posted, fetcher } = open(account, { methods: ['oidc'] }, {
    [securityPath]: () => security(configured ? 'password' : 'none'),
  });
  const reminder = await screen.findByRole('link', { name: /立即设置通行密钥/ });
  expect(reminder.getAttribute('href')).toBe('/readest/#security');
  fireEvent.click(await screen.findByRole('button', { name: '撤销全部会话' }));
  expect(posted('auth/revoke')).toEqual([]);
  click('确认撤销全部会话');
  await waitFor(() => expect(posted('auth/revoke')).toEqual([{ user_id: member.id }]));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith(securityPath))).toHaveLength(2);
  expect(fetcher.mock.calls.some(([url]) => String(url).endsWith('/api/account/reauth'))).toBe(false);
  window.history.replaceState(null, '', '#service');
  fireEvent(window, new Event('hashchange'));
  await screen.findByRole('heading', { name: '服务' });
  expect(screen.getByRole('link', { name: /立即设置通行密钥/ })).toBe(reminder);
  configured = true;
  fireEvent(window, new Event('focus'));
  await waitFor(() => expect(screen.queryByRole('link', { name: /立即设置通行密钥/ })).toBeNull());
});

test.each(['failed', 'missing', null, 'oidc'])('blocks confirmation on %s verification even after seeing none', async (invalid) => {
  let initial = true;
  const { posted } = open('auth', { methods: ['oidc'] }, {
    [securityPath]: () => initial ? security('none') : invalid === 'failed' ? Response.json({}, { status: 400 })
      : Response.json({ admin_verification: invalid === 'missing' ? undefined : invalid }),
  });
  await screen.findByRole('link', { name: /立即设置通行密钥/ });
  initial = false;
  fireEvent.click(await screen.findByRole('button', { name: '确认保存' }));
  await screen.findByText(/无法确认管理员验证方式/);
  expect(posted('auth/preview')).toEqual([]);
  expect(posted('auth/transition')).toEqual([]);
  expect(screen.queryByRole('dialog')).toBeNull();
});

test('a late none response cannot run a cancelled operation or start a duplicate check', async () => {
  let resolve!: (response: Response) => void;
  const pending = new Promise<Response>(done => { resolve = done; });
  let reads = 0;
  const { posted } = open(account, { methods: ['oidc'] }, { [securityPath]: () => ++reads === 1 ? security('password') : pending });
  fireEvent.click(await screen.findByRole('button', { name: '撤销全部会话' }));
  click('确认撤销全部会话');
  expect(button('确认撤销全部会话')).toHaveProperty('disabled', true);
  click('确认撤销全部会话');
  click('取消操作');
  await act(async () => { resolve(security('none')); });
  await screen.findByRole('link', { name: /立即设置通行密钥/ });
  expect(reads).toBe(2);
  expect(posted('auth/revoke')).toEqual([]);
});

test('distinguishes revoking one credential from signing out all devices', async () => {
  const { posted } = open(account, { methods: ['password', 'passkey'] }, {
    '/api/admin/auth/member': () => Response.json({ has_password: true, passkeys: [{ id: 'key-1', name: '手机' }], oidc: [] }),
  });
  fireEvent.click(await screen.findByRole('button', { name: '撤销通行密钥 · 手机' }));
  await confirmAction('确认撤销通行密钥 · 手机');
  fireEvent.click(await screen.findByRole('button', { name: '撤销全部会话' }));
  await confirmAction('确认撤销全部会话');
  await waitFor(() => expect(posted('auth/revoke')).toEqual([{ user_id: member.id, method: 'passkey', credential_id: 'key-1' }, { user_id: member.id }]));
});
