import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { AdminMembers, BookAccess, MemberDetail, accessSettings } from '@/components/privateBookshelf/AdminMembers';
import { ApiError, type AccessPreview, type AdminBook, type AdminUser, type BookGroup, PrivateBookshelfApi } from '@/services/privateBookshelf';
import type { AuthSettings } from '@/components/privateBookshelf/AdminAuth';
import type { AdminMutation } from '@/components/privateBookshelf/AdminUi';

const member: AdminUser = {
  id: 'child', username: '小满', display_name: '小满', role: 'member', policy: 'allowlist', access_scope: 'selected',
  age_limit: 12, include_unknown: false, allowed_book_ids: [], allowed_group_ids: ['family'], disabled: false,
};
const admin: AdminUser = { ...member, id: 'admin', username: '林秋', display_name: '林秋', role: 'admin', policy: 'all',
  access_scope: 'all', age_limit: null, allowed_group_ids: [] };
const books: AdminBook[] = [
  { id: 'older', title: '雾港来信', age_min: 16, enabled: true },
  { id: 'allowed', title: '长夜观星录', age_min: 12, enabled: true },
  { id: 'hidden', title: '候鸟地图', age_min: null, enabled: false },
].map((book) => ({ author: '', summary: '', language: 'zh', tags: [], has_cover: false, created_at: '', updated_at: '', ...book }));
const groups: BookGroup[] = [{ id: 'family', name: '家庭书单', book_ids: ['older', 'allowed'] }];
const rows: AccessPreview[] = [
  { book_id: 'older', readable: false, sources: ['group:family'], reason: 'age_limit' },
  { book_id: 'allowed', readable: true, sources: ['group:family'], reason: null },
  { book_id: 'hidden', readable: false, sources: [], reason: 'unpublished' },
];
const settings: AuthSettings = { methods: ['password'], target: null, version: 1, auto_approve: false, auto_redirect: false, passkey_ready: true, oidc_ready: true,
  members: [admin, member].map(({ id, username, role }) => ({ id, username, role, methods: ['password'], status: 'ready' })) };
const button = (name: string) => screen.getByRole('button', { name });
function fixture() {
  const adminAccessPreview = vi.fn(async () => rows);
  const adminUpdateUser = vi.fn(async () => undefined);
  const adminUsers = vi.fn(async () => [{ ...admin, active_session_count: 2 }, { ...member, active_session_count: 0 }]);
  const adminBookGroups = vi.fn(async () => groups);
  const requests = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    if (path === '/api/account/security') return Response.json({ username: admin.username, methods: ['password'], has_password: true,
      admin_verification: 'password', passkey_available: true, passkeys: [] });
    if (path === '/api/admin/auth/member') return Response.json({ passkeys: [], oidc: [], has_password: true });
    if (path === '/api/account/reauth') return Response.json({ ok: true });
    throw new Error(`unexpected request ${path}`);
  });
  const api = Object.assign(new PrivateBookshelfApi({ host: { baseUrl: 'https://test.invalid' }, session: () => ({ accessToken: 'test-access', refreshToken: 'test-refresh' }), fetchImpl: requests }),
    { adminAccessPreview, adminUpdateUser, adminUsers, adminBookGroups });
  const mutate: AdminMutation = async (work) => { await work(); return true; };
  const onCreate = vi.fn();
  return { api, requests, adminAccessPreview, adminUpdateUser, adminUsers, adminBookGroups, mutate, onCreate, settings, reload: vi.fn() };
}
const props = () => ({ ...fixture(), books, groups, busy: false });
afterEach(() => { cleanup(); window.history.replaceState(null, '', '/'); vi.restoreAllMocks(); });

test('58 shows member summary, separate permission/account links, groups and trial entry using server counts', async () => {
  const { api, adminAccessPreview } = fixture();
  render(<AdminMembers users={[admin, member]} api={api} settings={settings} />);
  expect(screen.getByRole('heading', { name: '成员与权限' })).toBeTruthy();
  const list = within(screen.getByRole('region', { name: '成员列表' }));
  expect(list.getByText('共 2 人')).toBeTruthy();
  expect(list.getAllByRole('listitem')).toHaveLength(2);
  expect(list.getByText('管理员')).toBeTruthy();
  expect(list.getByText('普通成员')).toBeTruthy();
  expect(screen.getByRole('link', { name: '添加' }).getAttribute('href')).toBe('#new-user');
  const permissions = screen.getByRole('link', { name: '小满 权限' });
  expect(permissions.getAttribute('href')).toBe('#users/child');
  expect(screen.getByRole('link', { name: '小满 账号' }).getAttribute('href')).toBe('#users/child/account');
  expect(screen.getByRole('link', { name: /权限试算/ }).getAttribute('href')).toBe('#users/child/trial');
  expect(screen.getByRole('link', { name: /书籍分组/ }).getAttribute('href')).toBe('#collections');
  expect(await screen.findByText('1 个授权分组')).toBeTruthy();
  await waitFor(() => expect(adminAccessPreview).toHaveBeenCalledWith({ ...accessSettings(member), user_id: member.id }, expect.any(AbortSignal)));
  expect(await within(permissions).findByText('启用 · 1 本可读')).toBeTruthy();
  expect(screen.queryByRole('table')).toBeNull();
});

test.each([1, 37, 100])('17 keeps site tools before the list of %i members', async count => {
  const { api } = fixture();
  const users = Array.from({ length: count }, (_, index) => ({ ...member, id: String(index) }));
  render(<AdminMembers users={users} api={api} settings={settings} />);
  const search = screen.getByRole('searchbox');
  for (const name of [/认证与安全/, /权限试算/, /书籍分组/]) {
    expect(screen.getByRole('link', { name }).compareDocumentPosition(search) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  }
  await screen.findByText('1 个授权分组');
});

test('creating a regular member from a book starts with no grants or grant controls', async () => {
  const fixture = props();
  const emptyAccess = { access_scope: 'selected', age_limit: null, include_unknown: false, allowed_book_ids: [], allowed_group_ids: [] };
  fixture.adminAccessPreview.mockResolvedValue(rows.map((row) => ({ ...row, readable: false, sources: [], reason: 'not_granted' })));
  render(<MemberDetail {...fixture} initialBookId='allowed' />);
  expect(screen.getByRole('heading', { name: '添加成员' })).toBeTruthy();
  expect(button('保存成员')).toHaveProperty('disabled', true);
  expect(screen.queryByLabelText('访问范围')).toBeNull();
  expect(screen.queryByRole('heading', { name: '书籍分组' })).toBeNull();
  expect(screen.queryByRole('button', { name: /直接授权/ })).toBeNull();
  expect(screen.queryByRole('checkbox', { name: '开启年龄限制' })).toBeNull();
  expect(await screen.findByRole('button', { name: '实际可读书目 · 0 / 3 本' })).toBeTruthy();
  expect(fixture.adminAccessPreview).toHaveBeenCalledWith(emptyAccess, expect.any(AbortSignal));

  const initialPassphrase = 'reader-fixture-01';
  fireEvent.change(screen.getByLabelText('账号名称'), { target: { value: '新成员' } });
  fireEvent.change(screen.getByLabelText(/初始口令/), { target: { value: initialPassphrase } });
  fireEvent.click(button('保存成员'));
  expect(fixture.onCreate).toHaveBeenCalledWith({ username: '新成员', display_name: '新成员', role: 'member', password: initialPassphrase, ...emptyAccess });
});

test('refuses to create a duplicate username', async () => {
  const fixture = props();
  render(<MemberDetail {...fixture} />);
  fireEvent.change(screen.getByLabelText('账号名称'), { target: { value: member.username } });
  fireEvent.change(screen.getByLabelText(/初始口令/), { target: { value: 'local-test-value' } });
  expect(await screen.findByText('账号名称已存在。')).toBeTruthy();
  expect(button('保存成员')).toHaveProperty('disabled', true);
  expect(fixture.onCreate).not.toHaveBeenCalled();
});

test('60 edits group, direct and age permissions, previews reasons and supports discarding a draft', async () => {
  const fixture = props();
  render(<MemberDetail {...fixture} user={member} />);
  expect(screen.getByRole('heading', { name: '编辑成员' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: '停用并撤销会话' })).toBeNull();
  expect(screen.getByRole('checkbox', { name: '家庭书单' }).getAttribute('aria-checked')).toBe('true');
  const preview = await screen.findByRole('button', { name: '实际可读书目 · 1 / 3 本' });
  fireEvent.click(preview);
  expect(await screen.findByText('适龄 16+，超过上限')).toBeTruthy();
  expect(screen.getByText('书籍未上架')).toBeTruthy();
  expect(screen.getByText('可读')).toBeTruthy();
  fireEvent.click(button('直接授权 · 0 本'));
  fireEvent.click(screen.getByRole('checkbox', { name: '长夜观星录' }));
  fireEvent.change(screen.getByRole('combobox', { name: '适龄上限' }), { target: { value: 'custom' } });
  fireEvent.change(screen.getByLabelText('自定义年龄上限'), { target: { value: '121' } });
  expect(button('保存成员')).toHaveProperty('disabled', true);
  expect(fixture.adminUpdateUser).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('自定义年龄上限'), { target: { value: '13' } });
  fireEvent.click(screen.getByRole('checkbox', { name: '允许未标注适龄的书' }));
  await waitFor(() => expect(fixture.adminAccessPreview).toHaveBeenLastCalledWith({ ...accessSettings(member), user_id: member.id,
    age_limit: 13, include_unknown: true, allowed_book_ids: ['allowed'] }, expect.any(AbortSignal)));
  fireEvent.click(button('保存成员'));
  await waitFor(() => expect(fixture.adminUpdateUser).toHaveBeenCalledWith(member.id, { ...accessSettings(member),
    username: member.username, display_name: member.display_name, age_limit: 13, include_unknown: true, allowed_book_ids: ['allowed'] }));
  await screen.findByText('保存成员成功。');
  expect(screen.queryByRole('button', { name: '放弃草稿' })).toBeNull();
  expect(button('保存成员').compareDocumentPosition(preview) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

test('61 separates account state and credential changes, confirms revocation and handles last-admin refusal', async () => {
  window.history.replaceState(null, '', '#users/admin/account');
  const fixture = props();
  fixture.adminUpdateUser.mockRejectedValueOnce(new ApiError(409, 'conflict', 'last_admin'));
  render(<MemberDetail {...fixture} user={admin} />);
  expect(screen.getByRole('heading', { name: '林秋 · 账号安全' })).toBeTruthy();
  expect(await screen.findByText('2 个有效会话')).toBeTruthy();
  expect(screen.queryByLabelText('访问范围')).toBeNull();
  expect(screen.queryByLabelText(/新口令/)).toBeNull();
  fireEvent.click(button('停用并撤销会话'));
  expect(screen.queryByLabelText('管理员密码')).toBeNull();
  fireEvent.click(button('确认停用并撤销会话'));
  expect(fixture.adminUpdateUser).not.toHaveBeenCalled();
  await reauthenticate();
  expect((await screen.findByRole('alert')).textContent).toContain('至少需要保留一名启用的管理员');
  expect(fixture.adminUpdateUser).toHaveBeenCalledWith(admin.id, { disabled: true });
  fireEvent.click(await screen.findByRole('button', { name: '修改密码' }));
  expect(button('确认修改密码并撤销会话')).toHaveProperty('disabled', true);
  fireEvent.change(screen.getByLabelText(/新口令/), { target: { value: 'test-reset-123' } });
  fireEvent.click(button('确认修改密码并撤销会话'));
  expect(fixture.adminUpdateUser).toHaveBeenCalledTimes(1);
  await reauthenticate();
  await waitFor(() => expect(fixture.adminUpdateUser).toHaveBeenLastCalledWith(admin.id, { password: 'test-reset-123' }));
  await waitFor(() => expect(screen.getByLabelText(/新口令/)).toHaveProperty('value', ''));
});

async function reauthenticate() {
  fireEvent.change(await screen.findByLabelText('管理员密码'), { target: { value: 'test-current' } });
  fireEvent.click(button('验证并执行'));
}

test('61 enables a disabled member independently of grants and preserves administrator access policy', async () => {
  window.history.replaceState(null, '', '#users/child/account');
  const fixture = props();
  render(<MemberDetail {...fixture} user={{ ...member, disabled: true }} />);
  fireEvent.click(button('启用账号'));
  await waitFor(() => expect(fixture.adminUpdateUser).toHaveBeenCalledWith(member.id, { disabled: false }));
  cleanup();
  window.history.replaceState(null, '', '#users/admin');
  render(<MemberDetail {...fixture} user={admin} />);
  expect(screen.queryByLabelText('访问范围')).toBeNull();
  expect(screen.queryByRole('checkbox', { name: '开启年龄限制' })).toBeNull();
  fireEvent.change(screen.getByLabelText('账号名称'), { target: { value: '新管理员名' } });
  const form = screen.getByLabelText('账号名称').closest('form')!;
  fireEvent.submit(form);
  expect(fixture.adminUpdateUser).toHaveBeenCalledTimes(1);
  expect(screen.queryByLabelText('管理员密码')).toBeNull();
  fireEvent.click(button('保存成员'));
  expect(fixture.adminUpdateUser).toHaveBeenCalledTimes(1);
  await reauthenticate();
  await waitFor(() => expect(fixture.adminUpdateUser).toHaveBeenLastCalledWith(admin.id, { username: '新管理员名', display_name: admin.display_name }));
});

test('creating an administrator requires confirmation and reauthentication and omits member grants', async () => {
  const fixture = props();
  render(<MemberDetail {...fixture} />);
  fireEvent.click(screen.getByRole('checkbox', { name: '创建管理员账号' }));
  expect(screen.queryByLabelText('访问范围')).toBeNull();
  expect(button('保存成员')).toHaveProperty('disabled', true);
  fireEvent.change(screen.getByLabelText('账号名称'), { target: { value: 'newadmin' } });
  fireEvent.change(screen.getByLabelText(/初始口令/), { target: { value: 'new-admin-test' } });
  fireEvent.submit(screen.getByLabelText('账号名称').closest('form')!);
  expect(fixture.onCreate).not.toHaveBeenCalled();
  expect(screen.queryByLabelText('管理员密码')).toBeNull();
  fireEvent.click(button('保存成员'));
  expect(fixture.onCreate).not.toHaveBeenCalled();
  await reauthenticate();
  await waitFor(() => expect(fixture.onCreate).toHaveBeenCalledWith({ username: 'newadmin', role: 'admin', display_name: 'newadmin', password: 'new-admin-test' }));
});

test.each([{ user: member, title: '设为管理员', patch: { role: 'admin', access_scope: 'all', age_limit: null } },
  { user: admin, title: '降为普通成员', patch: { role: 'member', access_scope: 'selected' } }])('confirms $title and executes after reauthentication', async ({ user, title, patch }) => {
  window.history.replaceState(null, '', `#users/${user.id}/account`);
  const fixture = props();
  render(<MemberDetail {...fixture} user={user} />);
  fireEvent.click(button(title));
  expect(screen.queryByLabelText('管理员密码')).toBeNull();
  expect(screen.getByText(/目标账号/).textContent).toContain(user.username);
  fireEvent.click(button(`确认${title}`));
  const dialog = await screen.findByRole('dialog');
  expect(dialog.textContent).toContain(`目标账号「${user.username}」`);
  expect(dialog.textContent).toContain('撤销');
  expect(fixture.adminUpdateUser).not.toHaveBeenCalled();
  await reauthenticate();
  await waitFor(() => expect(fixture.adminUpdateUser).toHaveBeenCalledWith(user.id, patch));
});

test('editing a display name omits unchanged permissions', async () => {
  const fixture = props();
  render(<MemberDetail {...fixture} user={member} />);
  fireEvent.click(button('显示名称'));
  fireEvent.change(screen.getByLabelText('显示名称'), { target: { value: '小明' } });
  fireEvent.click(button('保存成员'));
  expect(fixture.adminUpdateUser).toHaveBeenCalledWith(member.id, { username: member.username, display_name: '小明' });
});

test('62 trial switches members and uses the server response, including excluded reasons', async () => {
  window.history.replaceState(null, '', '#users/child/trial');
  const fixture = props();
  render(<MemberDetail {...fixture} user={member} />);
  expect(screen.getByRole('heading', { name: '权限试算' })).toBeTruthy();
  expect(await screen.findByRole('option', { name: '林秋' })).toBeTruthy();
  const result = await screen.findByRole('list', { name: '实际可读书目' });
  expect(within(result).getByText('长夜观星录')).toBeTruthy();
  expect(within(result).getByText('家庭书单')).toBeTruthy();
  expect(within(result).getAllByText('排除')).toHaveLength(2);
  fireEvent.change(screen.getByRole('combobox', { name: '选择成员' }), { target: { value: admin.id } });
  await waitFor(() => expect(fixture.adminAccessPreview).toHaveBeenLastCalledWith({ ...accessSettings(admin), user_id: admin.id }, expect.any(AbortSignal)));
});

test('62 keeps the server count while paging a long permission result in bounded rows', async () => {
  window.history.replaceState(null, '', '#users/child/trial');
  const fixture = props();
  const longBooks = Array.from({ length: 40 }, (_, index) => ({ ...books[1]!, id: `book-${index}`, title: `书籍 ${index}` }));
  fixture.adminAccessPreview.mockResolvedValue(longBooks.map((book) => ({ book_id: book.id, readable: true, sources: ['direct'], reason: null })));
  render(<MemberDetail {...fixture} user={member} books={longBooks} />);
  expect(await screen.findByText('40 / 40 本')).toBeTruthy();
  expect(await screen.findByText('书籍 0')).toBeTruthy();
  expect(screen.getByRole('list', { name: '实际可读书目' }).querySelectorAll('[role=listitem]').length).toBeLessThan(32);
  fireEvent.click(button('下一页'));
  expect(await screen.findByText('书籍 32')).toBeTruthy();
  expect(button('下一页')).toHaveProperty('disabled', true);
  expect(screen.queryByText('书籍 0')).toBeNull();
});

test('book detail keeps the member-specific permission check with the existing route', async () => {
  const { api } = fixture();
  render(<BookAccess api={api} books={books} book={books[1]!} users={[member, admin]} groups={groups} />);
  fireEvent.change(screen.getByRole('combobox', { name: '选择成员' }), { target: { value: member.id } });
  expect(await screen.findByText('可读')).toBeTruthy();
  expect(screen.getByRole('link', { name: '管理此成员的权限' }).getAttribute('href')).toBe('#users/child');
});
