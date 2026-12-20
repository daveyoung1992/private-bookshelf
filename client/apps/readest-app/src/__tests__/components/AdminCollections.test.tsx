import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { AdminCollections, GroupDetail } from '@/components/privateBookshelf/AdminCollections';
import type { AdminBook, AdminUser } from '@/services/privateBookshelf';

const books: AdminBook[] = Array.from({ length: 65 }, (_, i) => ({
  id: String(i), title: `书目${i}`, category_id: i === 1 ? 'cat' : null, author: '', enabled: i !== 1,
  age_min: null, tags: [], summary: '', has_cover: false, language: '', created_at: '', updated_at: '',
}));
const group = { id: 'g/1', name: '家庭共读', book_ids: ['0'] };
const member: AdminUser = {
  id: 'a', username: '小满', display_name: '', access_scope: 'selected', policy: 'allowlist', disabled: false,
  role: 'member', age_limit: 12, include_unknown: false, allowed_group_ids: [group.id], allowed_book_ids: ['3'],
};
const users: AdminUser[] = [member, { ...member, id: 'b', username: '小雨', allowed_group_ids: [] },
  { ...member, id: 'c', username: '全部权限', access_scope: 'all' }, { ...member, id: 'd', username: '管理员', role: 'admin' }];
const mutate = async (work: () => Promise<unknown>) => { try { await work(); return true; } catch { return false; } };
const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name });
const check = (name: string) => screen.getByRole<HTMLInputElement>('checkbox', { name });
const fill = (name: string, value: string) => fireEvent.change(screen.getByLabelText(name), { target: { value } });
function access() {
  const api = {
    adminUsers: vi.fn(async () => users.map((user) => ({ ...user, allowed_group_ids: [...user.allowed_group_ids, 'other'] }))),
    adminUpdateUser: vi.fn(async (_id: string, _data: Record<string, unknown>) => {}),
    adminUpdateBookGroup: vi.fn(async () => {}),
    adminCreateBookGroup: vi.fn(async () => ({ ...group, id: 'created' })),
  };
  return { users, groups: [group], api, mutate };
}

afterEach(() => { cleanup(); window.history.replaceState(null, '', '#books'); });

test('categories and groups show separate counts, reject duplicate names and gate removal inside management', async () => {
  const categoryActions = { create: vi.fn(), update: vi.fn(), remove: vi.fn() };
  render(<AdminCollections books={books} groups={[group]} categories={[{ id: 'cat', name: '悬疑' }]} users={users}
    categoryActions={categoryActions} busy={false} mutate={mutate} />);
  expect(button('悬疑').textContent).toContain('1 本');
  const link = screen.getByRole('link', { name: group.name });
  expect(link.getAttribute('href')).toBe('#collections/groups/g%2F1');
  expect(link.textContent).toContain('1 本 · 1 位成员');
  fireEvent.click(button('新增分类'));
  for (const name of [' 悬疑 ', '未分类', ' ']) {
    fill('分类名称', name);
    expect(button('保存分类').disabled).toBe(true);
  }
  fill('分类名称', ' 游记 ');
  fireEvent.click(button('保存分类'));
  fireEvent.click(await screen.findByRole('button', { name: '悬疑' }));
  expect(categoryActions.create).toHaveBeenCalledWith({ name: '游记' });
  expect(screen.queryByRole('button', { name: '删除分类' })).toBeNull();
  fireEvent.click(button('管理分类'));
  fireEvent.click(button('删除分类'));
  expect(categoryActions.remove).not.toHaveBeenCalled();
  fireEvent.click(button('确认删除分类'));
  await screen.findByRole('heading', { name: '分类与分组' });
  expect(categoryActions.remove).toHaveBeenCalledWith('cat');
});

test('group editor preserves checks across pages and writes only this group to selected-scope members', async () => {
  const data = access();
  const remove = vi.fn(async () => true);
  render(<GroupDetail books={books} access={data} group={group} busy={false} remove={remove} />);
  expect(screen.queryByText('管理员')).toBeNull();
  expect(screen.queryByText('全部权限')).toBeNull();
  expect(check('小满').checked).toBe(true);
  expect(screen.queryByRole('checkbox', { name: '书目64' })).toBeNull();
  fireEvent.click(check('书目1（已下架）'));
  fireEvent.click(button('下一页'));
  fireEvent.click(check('书目31'));
  fill('查找可选书籍', '书目64');
  fireEvent.click(check('书目64'));
  fill('查找可选书籍', '');
  expect(check('书目1（已下架）').checked).toBe(true);
  fireEvent.click(check('小满'));
  fireEvent.click(check('小雨'));
  expect(data.api.adminUpdateUser).not.toHaveBeenCalled();
  fireEvent.click(button('保存分组'));
  await waitFor(() => expect(data.api.adminUpdateUser).toHaveBeenCalledTimes(2));
  expect(data.api.adminUpdateBookGroup).toHaveBeenCalledWith(group.id, { name: group.name, book_ids: ['0', '1', '31', '64'] });
  expect(data.api.adminUpdateUser.mock.calls).toEqual([
    ['a', { allowed_group_ids: ['other'] }], ['b', { allowed_group_ids: ['other', group.id] }],
  ]);
  fireEvent.click(button('管理分组'));
  fireEvent.click(button('删除分组'));
  fireEvent.click(button('取消'));
  expect(remove).not.toHaveBeenCalled();
});

test('a partial grant retry reuses the created group and checks current permissions again', async () => {
  window.history.replaceState(null, '', '#new-group');
  const data = access();
  data.api.adminUpdateUser.mockRejectedValueOnce(new Error('private diagnostics'));
  render(<GroupDetail books={books} access={data} busy={false} />);
  fill('分组名称', group.name);
  expect(button('保存分组').disabled).toBe(true);
  fill('分组名称', '夜读');
  fireEvent.click(check('小雨'));
  fireEvent.click(button('保存分组'));
  expect((await screen.findByRole('alert')).textContent).toContain('分组已保存');
  expect(window.location.hash).toBe('#new-group');
  fireEvent.click(button('保存分组'));
  await waitFor(() => expect(window.location.hash).toBe('#collections/groups/created'));
  expect(data.api.adminCreateBookGroup).toHaveBeenCalledTimes(1);
  expect(data.api.adminUsers).toHaveBeenCalledTimes(2);
  expect(data.api.adminUpdateUser).toHaveBeenLastCalledWith('b', { allowed_group_ids: ['other', 'created'] });
});

test('refuses a changed access scope before writing a group or overwriting permissions', async () => {
  const data = access();
  data.api.adminUsers.mockResolvedValueOnce([{ ...member, access_scope: 'all' }]);
  render(<GroupDetail books={books} access={data} group={group} busy={false} />);
  const grants = within(screen.getByRole('region', { name: '授权成员' }));
  fireEvent.click(grants.getByRole('checkbox', { name: '小满' }));
  fireEvent.click(button('保存分组'));
  expect((await screen.findByRole('alert')).textContent).toContain('成员范围已变化');
  expect(data.api.adminUpdateBookGroup).not.toHaveBeenCalled();
  expect(data.api.adminUpdateUser).not.toHaveBeenCalled();
});
