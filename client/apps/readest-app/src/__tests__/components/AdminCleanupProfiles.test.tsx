import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { AdminCleanupProfiles } from '@/components/privateBookshelf/AdminCleanupProfiles';
import { cleanupSample } from '@/components/privateBookshelf/AdminCleanupSample';
import { ApiError, type CleanupProfile, type CleanupProfileInput, type PrivateBookshelfApi, type TxtCleanupRule } from '@/services/privateBookshelf';

const watermark: TxtCleanupRule = { name: '移除站点水印', find: '本书由示例站整理', replacement: '', target: 'text',
  chapter_ordinal: null, enabled: true, regex: false, multiline: false, crossline: false };
const titleRule: TxtCleanupRule = { ...watermark, name: '统一章节标题', find: '【正文】', target: 'title' };
const profile: CleanupProfile = { id: 'profile-1', revision: 3, name: '常用规则', description: '规则说明', enabled: true,
  rules: [watermark, titleRule], created_at: '', updated_at: '' };
const button = (name: string) => screen.getByRole('button', { name });

function fixture(initial: CleanupProfile[] = [profile]) {
  let profiles = [...initial];
  const adminCleanupProfiles = vi.fn(async () => profiles);
  const adminUpdateCleanupProfile = vi.fn(async (id: string, input: CleanupProfileInput & { revision: number }) => {
    const saved = { ...profiles.find((item) => item.id === id)!, ...input, revision: input.revision + 1 };
    profiles = profiles.map((item) => item.id === id ? saved : item);
    return saved;
  });
  const adminCreateCleanupProfile = vi.fn(async (input: CleanupProfileInput) => {
    const saved = { ...input, id: `added-${profiles.length}`, revision: 1, created_at: '', updated_at: '' };
    profiles = [...profiles, saved];
    return saved;
  });
  const adminRemoveCleanupProfile = vi.fn(async (id: string, _revision: number) => { profiles = profiles.filter((item) => item.id !== id); });
  const api = { adminCleanupProfiles, adminUpdateCleanupProfile, adminCreateCleanupProfile, adminRemoveCleanupProfile } as unknown as PrivateBookshelfApi;
  return { api, adminCleanupProfiles, adminCreateCleanupProfile, adminUpdateCleanupProfile, adminRemoveCleanupProfile };
}
async function openList(initial?: CleanupProfile[]) {
  const mocked = fixture(initial);
  render(<AdminCleanupProfiles api={mocked.api} />);
  await waitFor(() => expect(button('添加')).toHaveProperty('disabled', false));
  return mocked;
}
function openRule(rule: TxtCleanupRule) { fireEvent.click(screen.getByRole('button', { name: new RegExp(rule.name) })); }
function fillRule(name: string, find: string, replacement = '') {
  fireEvent.change(screen.getByLabelText('名称'), { target: { value: name } });
  fireEvent.change(screen.getByLabelText('查找文字'), { target: { value: find } });
  fireEvent.change(screen.getByLabelText('替换为'), { target: { value: replacement } });
}
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

test('63 ordered rule list uses independent edit and enable actions and discloses secondary operations', async () => {
  const { adminUpdateCleanupProfile } = await openList();
  expect(screen.getByRole('heading', { name: '清理规则' })).toBeTruthy();
  expect(screen.getByRole('heading', { name: '按顺序执行' })).toBeTruthy();
  expect(screen.getByText('正文 · 本书由示例站整理 → 删除')).toBeTruthy();
  expect(screen.getByText('章标题 · 【正文】 → 删除')).toBeTruthy();
  expect(screen.queryByRole('table')).toBeNull();
  expect(screen.queryByRole('button', { name: '导出全部规则' })).toBeNull();
  fireEvent.click(screen.getByRole('checkbox', { name: '移除站点水印 启用' }));
  await waitFor(() => expect(adminUpdateCleanupProfile).toHaveBeenCalledWith(profile.id, {
    name: profile.name, description: profile.description, revision: 3, enabled: true, rules: [{ ...watermark, enabled: false }, titleRule],
  }));
  expect(await screen.findByRole('checkbox', { name: '移除站点水印 停用' })).toHaveProperty('ariaChecked', 'false');
  fireEvent.click(button('更多规则操作'));
  expect(button('导出全部规则')).toBeTruthy();
});

test('64 edits a single rule, retains the group revision, prevents destructive operations on a draft and reorders', async () => {
  const { adminUpdateCleanupProfile } = await openList();
  openRule(titleRule);
  expect(screen.getByRole('heading', { name: '编辑清理规则' })).toBeTruthy();
  expect(screen.getByLabelText('作用位置')).toHaveProperty('value', 'title');
  expect(screen.queryByText('按顺序执行')).toBeNull();
  fireEvent.click(button('规则管理'));
  fireEvent.change(screen.getByLabelText('替换为'), { target: { value: '正文' } });
  expect(button('上移一位')).toHaveProperty('disabled', true);
  expect(button('删除规则')).toHaveProperty('disabled', true);
  fireEvent.click(button('保存'));
  await waitFor(() => expect(adminUpdateCleanupProfile).toHaveBeenCalledWith(profile.id, expect.objectContaining({ revision: 3,
    rules: [watermark, { ...titleRule, replacement: '正文' }] })));
  await screen.findByText('保存规则成功。');
  fireEvent.click(button('规则管理'));
  fireEvent.click(button('上移一位'));
  await waitFor(() => expect(adminUpdateCleanupProfile).toHaveBeenLastCalledWith(profile.id, expect.objectContaining({ revision: 4,
    rules: [{ ...titleRule, replacement: '正文' }, watermark] })));
  expect(await screen.findByRole('heading', { name: '清理规则' })).toBeTruthy();
});

test('65 creates a single rule and supports advanced options and adding to an existing group', async () => {
  const { adminCreateCleanupProfile, adminUpdateCleanupProfile } = await openList();
  fireEvent.click(button('更多规则操作'));
  fireEvent.click(button('新建规则组'));
  expect(screen.getByRole('heading', { name: '添加清理规则' })).toBeTruthy();
  expect(button('保存')).toHaveProperty('disabled', true);
  fillRule('移除冗余文字', '冗余');
  fireEvent.click(button('保存'));
  await waitFor(() => expect(adminCreateCleanupProfile).toHaveBeenCalledWith({ name: '移除冗余文字', description: '', enabled: true,
    rules: [{ ...watermark, name: '移除冗余文字', find: '冗余' }] }));
  await screen.findByText('保存规则成功。');
  fireEvent.click(button('返回清理规则'));
  fireEvent.change(screen.getByLabelText('规则组'), { target: { value: profile.id } });
  fireEvent.click(button('添加'));
  fireEvent.click(button('更多规则设置'));
  expect(screen.getByLabelText('规则组')).toHaveProperty('value', profile.id);
  fireEvent.click(button('追加空行清理示例'));
  fireEvent.click(button('保存'));
  await waitFor(() => expect(adminUpdateCleanupProfile).toHaveBeenCalledWith(profile.id, expect.objectContaining({ revision: 3,
    rules: [watermark, titleRule, expect.objectContaining({ name: '合并多余空行', find: '\\n{3,}', replacement: '\n\n', regex: true, crossline: true })] })));
});

test('66 trials ordered enabled rules by target and clears the output on edits', async () => {
  await openList();
  fireEvent.click(screen.getByRole('button', { name: /规则试算/ }));
  expect(screen.getByRole('heading', { name: '规则试算' })).toBeTruthy();
  expect(await screen.findByText('清理后')).toBeTruthy();
  fireEvent.change(screen.getByLabelText('样例文字'), { target: { value: '本书由示例站整理\n正文' } });
  expect(screen.queryByText('清理后')).toBeNull();
  fireEvent.click(button('预览清理结果'));
  expect(screen.getByText('正文', { selector: 'pre' })).toBeTruthy();
  fireEvent.change(screen.getByLabelText('作用位置'), { target: { value: 'title' } });
  fireEvent.click(button('预览清理结果'));
  expect(screen.getByText('第 1 章 晚班船', { selector: 'pre' })).toBeTruthy();
});

test('66 runs regex samples in a worker and ignores a late result after editing the sample', async () => {
  const worker = { onmessage: null as ((event: MessageEvent<{ output: string }>) => void) | null,
    onerror: null, postMessage: vi.fn(), terminate: vi.fn() };
  vi.stubGlobal('Worker', vi.fn(function () { return worker; }));
  const regex = { ...watermark, regex: true, find: '(本书)' };
  await openList([{ ...profile, rules: [regex] }]);
  fireEvent.click(screen.getByRole('button', { name: /规则试算/ }));
  await waitFor(() => expect(worker.postMessage).toHaveBeenCalledWith(expect.objectContaining({ target: 'text', rules: [regex] })));
  const stale = worker.onmessage!;
  fireEvent.change(screen.getByLabelText('样例文字'), { target: { value: '另一段文字' } });
  expect(worker.terminate).toHaveBeenCalled();
  stale(new MessageEvent('message', { data: { output: '过期结果' } }));
  expect(screen.queryByText('过期结果')).toBeNull();
  expect(button('预览清理结果')).toHaveProperty('disabled', false);
});

test('67 validates pasted literal JSON and appends rules to the selected group in order', async () => {
  const { adminUpdateCleanupProfile } = await openList();
  fireEvent.click(screen.getByRole('button', { name: /导入规则/ }));
  expect(screen.getByRole('heading', { name: '导入规则' })).toBeTruthy();
  const text = screen.getByLabelText('或粘贴规则 JSON');
  fireEvent.change(text, { target: { value: '{broken' } });
  expect(button('确认导入')).toHaveProperty('disabled', true);
  fireEvent.change(text, { target: { value: JSON.stringify([{ ...watermark, regex: true }]) } });
  expect(button('确认导入')).toHaveProperty('disabled', true);
  expect(screen.getByText(/高级匹配请使用版本化规则组 JSON/)).toBeTruthy();
  const { name, find, replacement, target, enabled } = watermark;
  fireEvent.change(text, { target: { value: JSON.stringify([{ name, find, replacement, target, enabled }]) } });
  expect(screen.getByText('校验通过 · 将追加 1 条')).toBeTruthy();
  expect(screen.getByLabelText('导入预览').textContent).toContain(watermark.name);
  fireEvent.click(button('确认导入'));
  await waitFor(() => expect(adminUpdateCleanupProfile).toHaveBeenCalledWith(profile.id, { name: profile.name, description: profile.description,
    revision: profile.revision, rules: [watermark, titleRule, watermark], enabled: true }));
  expect(await screen.findByText('导入规则成功。')).toBeTruthy();
});

test('67 rejects an over-capacity append and allows creating a disabled group from the same draft', async () => {
  const full = { ...profile, rules: Array.from({ length: 20 }, (_, index) => ({ ...watermark, name: `规则 ${index}` })) };
  const { adminCreateCleanupProfile, adminUpdateCleanupProfile } = await openList([full]);
  fireEvent.click(screen.getByRole('button', { name: /导入规则/ }));
  const { name, find, replacement, target, enabled } = watermark;
  fireEvent.change(screen.getByLabelText('或粘贴规则 JSON'), { target: { value: JSON.stringify([{ name, find, replacement, target, enabled }]) } });
  expect(screen.getByText('追加后规则组超过 20 条。')).toBeTruthy();
  expect(button('确认导入')).toHaveProperty('disabled', true);
  fireEvent.click(screen.getByRole('button', { name: /导入到规则组/ }));
  fireEvent.change(screen.getByLabelText('规则组'), { target: { value: '' } });
  expect(button('确认导入')).toHaveProperty('disabled', false);
  fireEvent.click(button('确认导入'));
  await waitFor(() => expect(adminCreateCleanupProfile).toHaveBeenCalledWith({ name, description: '', rules: [watermark], enabled: false }));
  expect(adminUpdateCleanupProfile).not.toHaveBeenCalled();
});

test('versioned import preserves advanced rules and a stale rule write keeps the draft', async () => {
  const { adminCreateCleanupProfile, adminUpdateCleanupProfile } = await openList();
  openRule(watermark);
  adminUpdateCleanupProfile.mockRejectedValueOnce(new ApiError(409, 'revision conflict'));
  fillRule('修改后', '文字');
  fireEvent.click(button('保存'));
  expect((await screen.findByRole('alert')).textContent).toContain('规则组已被更新');
  expect(screen.getByLabelText('名称')).toHaveProperty('value', '修改后');
  fireEvent.click(button('返回清理规则'));
  fireEvent.click(screen.getByRole('button', { name: /导入规则/ }));
  const rule = { ...watermark, regex: true, crossline: true, find: '\\n{3,}', replacement: '\n\n' };
  const fileText = JSON.stringify({ format: 'private-bookshelf.cleanup-profile', version: 1, name: '备份规则组', description: '备份', rules: [rule] });
  const file = new File([fileText], 'rules.json', { type: 'application/json' });
  Object.defineProperty(file, 'arrayBuffer', { value: async () => new TextEncoder().encode(fileText).buffer });
  fireEvent.change(screen.getByLabelText('选择 JSON 文件'), { target: { files: [file] } });
  await screen.findByText('校验通过 · 将追加 1 条');
  fireEvent.click(button('确认导入'));
  await waitFor(() => expect(adminCreateCleanupProfile).toHaveBeenCalledWith({ name: '备份规则组', description: '备份', rules: [rule], enabled: false }));
});

test('delete requires confirmation and deleting the final rule removes its persisted profile with revision', async () => {
  const single = { ...profile, rules: [watermark] };
  const { adminRemoveCleanupProfile } = await openList([single]);
  openRule(watermark);
  fireEvent.click(button('规则管理'));
  fireEvent.click(button('删除规则'));
  expect(adminRemoveCleanupProfile).not.toHaveBeenCalled();
  fireEvent.click(button('确认删除规则'));
  await waitFor(() => expect(adminRemoveCleanupProfile).toHaveBeenCalledWith(single.id, single.revision));
  expect(await screen.findByText('暂无清理规则。')).toBeTruthy();
});

test('group management preserves the portable JSON format, independent profile activation and selected order', async () => {
  const other = { ...profile, id: 'profile-2', name: '备份', enabled: false, rules: [titleRule] };
  const { adminUpdateCleanupProfile } = await openList([profile, other]);
  fireEvent.change(screen.getByLabelText('规则组'), { target: { value: other.id } });
  expect(screen.queryByText(watermark.name)).toBeNull();
  expect(screen.getByText('规则组「备份」已停用')).toBeTruthy();
  fireEvent.click(button('启用规则组'));
  await waitFor(() => expect(adminUpdateCleanupProfile).toHaveBeenCalledWith(other.id, expect.objectContaining({ enabled: true, revision: 3, rules: [titleRule] })));
  await screen.findByText('规则组已启用。');
  const createUrl = vi.fn((_blob: Blob) => 'blob:test');
  const revokeUrl = vi.fn();
  vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL: createUrl, revokeObjectURL: revokeUrl }));
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  fireEvent.click(button('更多规则操作'));
  fireEvent.click(button('导出全部规则'));
  expect(click).toHaveBeenCalledOnce();
  const blob = createUrl.mock.calls[0]![0];
  expect(blob.type).toBe('application/json');
  const exported = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = reject;
    reader.readAsText(blob);
  });
  expect(JSON.parse(exported)).toEqual({ format: 'private-bookshelf.cleanup-profile', version: 1,
    name: other.name, description: other.description, rules: [titleRule] });
  fireEvent.click(button('管理规则组'));
  fireEvent.change(screen.getByLabelText('规则组说明'), { target: { value: '更新说明' } });
  fireEvent.click(button('保存规则组'));
  await waitFor(() => expect(adminUpdateCleanupProfile).toHaveBeenLastCalledWith(other.id, expect.objectContaining({ description: '更新说明', revision: 4 })));
});

test('sample engine preserves literal dollar replacement, order, per-line match, regex captures and skipped rules', () => {
  const rules = [
    { ...watermark, find: '甲', replacement: '$&' },
    { ...watermark, find: '\\$&', replacement: '乙', regex: true },
    { ...watermark, find: '(乙)', replacement: '[$1]', regex: true },
    { ...watermark, find: '\n', replacement: ' ', crossline: false },
    { ...watermark, find: '丙', replacement: '忽略', enabled: false },
  ];
  expect(cleanupSample('甲\n丙', 'text', rules)).toBe('[乙]\n丙');
});
