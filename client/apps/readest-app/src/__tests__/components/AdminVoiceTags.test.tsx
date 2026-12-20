import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { AdminVoiceTags } from '@/components/privateBookshelf/AdminVoiceTags';
import { ApiError, type PrivateBookshelfApi, type TtsTag, type TtsTagBindings, type TtsTagTarget } from '@/services/privateBookshelf';

const tags: TtsTag[] = [
  { id: 'male', name: '男性', category: '性别', aliases: ['男声'], required: true, builtin: true },
  { id: 'female', name: '女性', category: '性别', aliases: ['女声'], required: true, builtin: true },
  { id: 'child', name: '儿童', category: '年龄', aliases: ['童声'], required: false, builtin: true },
  { id: 'young', name: '青年', category: '年龄', aliases: ['年轻'], required: false, builtin: true },
  { id: 'warm', name: '温暖', category: '音质', aliases: ['暖声'], required: false, builtin: true },
  { id: 'calm', name: '平和', category: '表达', aliases: ['平静'], required: false, builtin: true },
];
const voice: TtsTagTarget = { kind: 'voice', id: 'voice-1' };

function fixture(inherited: string[] = [], initialAdded: string[] = []) {
  let revision = 1;
  let data: TtsTagBindings = {
    tags: structuredClone(tags), inherited, effective: [...inherited, ...initialAdded], added: initialAdded, removed: [], revision: String(revision),
  };
  const adminVoiceTags = vi.fn<PrivateBookshelfApi['adminVoiceTags']>(async () => data);
  const adminSaveVoiceTagBindings = vi.fn<PrivateBookshelfApi['adminSaveVoiceTagBindings']>(async (input) => {
    data = { ...data, added: input.added, removed: input.removed, revision: String(++revision),
      effective: [...new Set([...inherited.filter((id) => !input.removed.includes(id)), ...input.added])] };
    return data;
  });
  const adminCreateVoiceTag = vi.fn<PrivateBookshelfApi['adminCreateVoiceTag']>(async (name) => {
    const tag = { ...data.tags.find((entry) => entry.id === 'warm')!, aliases: ['暖声', name] };
    data = { ...data, tags: data.tags.map((entry) => entry.id === tag.id ? tag : entry), revision: String(++revision) };
    return tag;
  });
  const adminUpdateVoiceTag = vi.fn<PrivateBookshelfApi['adminUpdateVoiceTag']>(async (id, required) => {
    const tag = { ...data.tags.find((entry) => entry.id === id)!, required };
    data = { ...data, tags: data.tags.map((entry) => entry.id === id ? tag : entry), revision: String(++revision) };
    return tag;
  });
  const api = { adminVoiceTags, adminSaveVoiceTagBindings, adminCreateVoiceTag, adminUpdateVoiceTag } as unknown as PrivateBookshelfApi;
  return { api, adminVoiceTags, adminSaveVoiceTagBindings, adminCreateVoiceTag, adminUpdateVoiceTag };
}

function button(name: string) { return screen.getByRole('button', { name }); }
async function open() {
  fireEvent.click(button('标签'));
  await screen.findByRole('searchbox', { name: '搜索标签' });
}
function search(name: string) {
  fireEvent.change(screen.getByRole('searchbox', { name: '搜索标签' }), { target: { value: name } });
}

afterEach(cleanup);

test('loads only when opened, searches existing names and aliases by category, and blocks age and gender for accounts', async () => {
  const { api, adminVoiceTags, adminSaveVoiceTagBindings, adminCreateVoiceTag } = fixture();
  const onSaved = vi.fn();
  const target: TtsTagTarget = { kind: 'account', id: 'account-1' };
  const submit = vi.fn((event) => event.preventDefault());
  render(<form onSubmit={submit}><AdminVoiceTags api={api} target={target} onSaved={onSaved} /></form>);
  expect(adminVoiceTags).not.toHaveBeenCalled();
  await open();
  expect(adminVoiceTags).toHaveBeenCalledTimes(1);
  expect(adminVoiceTags.mock.calls[0]?.[0]).toMatchObject(target);
  expect(screen.queryByRole('button', { name: '关联 男性' })).toBeNull();
  expect(screen.queryByRole('button', { name: '关联 儿童' })).toBeNull();
  search('女声');
  expect(screen.getByText(/账号不能关联。/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: /创建并关联/ })).toBeNull();
  search('暖 声');
  expect(screen.queryByRole('button', { name: /创建并关联/ })).toBeNull();
  fireEvent.click(button('关联 温暖'));
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  expect(adminSaveVoiceTagBindings.mock.calls[0]?.[0]).toEqual({ target, added: ['warm'], removed: [], revision: '1' });
  expect(adminCreateVoiceTag).not.toHaveBeenCalled();
  expect(submit).not.toHaveBeenCalled();
  search('');
  fireEvent.change(screen.getByRole('combobox', { name: '标签分类' }), { target: { value: '表达' } });
  expect(button('关联 平和')).toBeTruthy();
  fireEvent.click(button('标签'));
  expect(screen.queryByRole('searchbox')).toBeNull();
  expect(adminVoiceTags).toHaveBeenCalledTimes(1);
  await open();
  expect(adminVoiceTags).toHaveBeenCalledTimes(2);
});

test('does not bind a new word to an account if the server classifies it as age', async () => {
  const { api, adminCreateVoiceTag, adminSaveVoiceTagBindings } = fixture();
  adminCreateVoiceTag.mockResolvedValueOnce(tags.find((tag) => tag.id === 'child')!);
  const onSaved = vi.fn();
  render(<AdminVoiceTags api={api} target={{ kind: 'account', id: 'account-1' }} onSaved={onSaved} />);
  await open();
  search('幼龄');
  fireEvent.click(button('创建并关联“幼龄”'));
  expect((await screen.findByRole('alert')).textContent).toContain('账号不能关联该标签');
  expect(adminSaveVoiceTagBindings).not.toHaveBeenCalled();
  expect(onSaved).not.toHaveBeenCalled();
});

test('corrects gender and age as single choices, removes inherited tags and restores inheritance', async () => {
  const { api, adminSaveVoiceTagBindings } = fixture(['male', 'child', 'calm']);
  const onSaved = vi.fn();
  render(<AdminVoiceTags api={api} target={voice} onSaved={onSaved} />);
  await open();
  expect(screen.getByText('音色目录性别')).toBeTruthy();
  fireEvent.click(button('关联 女性'));
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  expect(adminSaveVoiceTagBindings.mock.calls[0]?.[0]).toEqual({ target: voice, added: ['female'], removed: ['male'], revision: '1' });
  fireEvent.click(button('关联 青年'));
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(2));
  expect(adminSaveVoiceTagBindings.mock.calls[1]?.[0]).toEqual({ target: voice, added: ['female', 'young'], removed: ['male', 'child'], revision: '2' });
  fireEvent.click(button('恢复继承 男性'));
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(3));
  expect(adminSaveVoiceTagBindings.mock.calls[2]?.[0]).toEqual({ target: voice, added: ['young'], removed: ['child'], revision: '3' });
  fireEvent.click(button('移除 平和'));
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(4));
  expect(adminSaveVoiceTagBindings.mock.calls[3]?.[0]).toEqual({ target: voice, added: ['young'], removed: ['child', 'calm'], revision: '4' });
  fireEvent.click(button('恢复继承 平和'));
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(5));
  expect(adminSaveVoiceTagBindings.mock.calls[4]?.[0]).toEqual({ target: voice, added: ['young'], removed: ['child'], revision: '5' });
});

test('creates by name, associates the returned synonym ID using a refreshed revision and saves required flags', async () => {
  const { api, adminVoiceTags, adminCreateVoiceTag, adminSaveVoiceTagBindings, adminUpdateVoiceTag } = fixture(['male', 'calm']);
  const onSaved = vi.fn();
  const target: TtsTagTarget = { kind: 'group', id: 'group-1' };
  render(<AdminVoiceTags api={api} target={target} onSaved={onSaved} />);
  await open();
  expect(screen.getByText('组成员共有')).toBeTruthy();
  expect(screen.getByText('组成员继承（共有或多数）')).toBeTruthy();
  search('温润感');
  expect(screen.getByText(/输入内容仅发送词名/)).toBeTruthy();
  fireEvent.click(button('创建并关联“温润感”'));
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  expect(adminCreateVoiceTag.mock.calls[0]?.[0]).toBe('温润感');
  expect(adminVoiceTags).toHaveBeenCalledTimes(2);
  expect(adminSaveVoiceTagBindings.mock.calls[0]?.[0]).toEqual({ target, added: ['warm'], removed: [], revision: '2' });
  fireEvent.click(screen.getByRole('checkbox', { name: '高级设置' }));
  expect(screen.getByRole('checkbox', { name: '男性 必选（内置固定）' })).toHaveProperty('disabled', true);
  fireEvent.click(screen.getByRole('checkbox', { name: '温暖 必选' }));
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(2));
  expect(adminUpdateVoiceTag.mock.calls[0]?.slice(0, 2)).toEqual(['warm', true]);
  expect(adminVoiceTags).toHaveBeenCalledTimes(3);
  expect(screen.getByRole('checkbox', { name: '温暖 必选' })).toHaveProperty('checked', true);
});

test('reloads on a stale revision and leaves invalid input for manual correction', async () => {
  const { api, adminVoiceTags, adminSaveVoiceTagBindings } = fixture();
  const onSaved = vi.fn();
  adminSaveVoiceTagBindings.mockRejectedValueOnce(new ApiError(409, 'changed')).mockRejectedValueOnce(new ApiError(400, 'invalid'));
  render(<AdminVoiceTags api={api} target={voice} onSaved={onSaved} />);
  await open();
  fireEvent.click(button('关联 温暖'));
  expect(await screen.findByText(/已重新加载/)).toBeTruthy();
  expect(adminVoiceTags).toHaveBeenCalledTimes(2);
  expect(adminSaveVoiceTagBindings).toHaveBeenCalledTimes(1);
  expect(onSaved).not.toHaveBeenCalled();
  fireEvent.click(button('关联 温暖'));
  expect(await screen.findByText(/不合法/)).toBeTruthy();
  expect(adminVoiceTags).toHaveBeenCalledTimes(2);
  expect(adminSaveVoiceTagBindings).toHaveBeenCalledTimes(2);
  expect(onSaved).not.toHaveBeenCalled();
});

test('a newly resolved synonym remains selectable after a binding conflict without reporting a successful save', async () => {
  const { api, adminVoiceTags, adminCreateVoiceTag, adminSaveVoiceTagBindings } = fixture();
  const onSaved = vi.fn();
  adminSaveVoiceTagBindings.mockRejectedValueOnce(new ApiError(409, 'changed'));
  render(<AdminVoiceTags api={api} target={voice} onSaved={onSaved} />);
  await open();
  search('温润感');
  fireEvent.click(button('创建并关联“温润感”'));
  expect(await screen.findByText(/已重新加载/)).toBeTruthy();
  expect(onSaved).not.toHaveBeenCalled();
  expect(adminVoiceTags).toHaveBeenCalledTimes(3);
  expect(adminCreateVoiceTag).toHaveBeenCalledTimes(1);
  fireEvent.click(button('关联 温暖'));
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  expect(adminCreateVoiceTag).toHaveBeenCalledTimes(1);
});

test('voice chips stage a single revision, preserve excluded inheritance and replace single choices', async () => {
  const { api, adminSaveVoiceTagBindings, adminCreateVoiceTag } = fixture(['male', 'child', 'calm']);
  const onSaved = vi.fn();
  render(<AdminVoiceTags api={api} target={voice} defaultOpen onSaved={onSaved} />);
  const input = await screen.findByLabelText('音色标签');
  expect(button('保存标签')).toHaveProperty('disabled', true);
  fireEvent.click(button('女性'));
  fireEvent.click(button('青年'));
  fireEvent.click(button('平和'));
  expect(button('男性').getAttribute('aria-pressed')).toBe('false');
  expect(input).toHaveProperty('value', '女性 青年');
  expect(adminSaveVoiceTagBindings).not.toHaveBeenCalled();
  fireEvent.change(input, { target: { value: '女性 青年 暖声 温暖' } });
  fireEvent.click(button('保存标签'));
  await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
  expect(adminSaveVoiceTagBindings.mock.calls[0]![0]).toEqual({ target: voice, revision: '1',
    added: ['female', 'young', 'warm'], removed: ['male', 'child', 'calm'] });
  expect(adminCreateVoiceTag).not.toHaveBeenCalled();
  expect(input).toHaveProperty('value', '女性 青年 温暖');
  search('平静');
  expect(button('平和').getAttribute('aria-pressed')).toBe('false');
  expect(screen.queryByRole('button', { name: '女性' })).toBeNull();
});

test('restoring official tags keeps unrelated manual and excluded account tags intact', async () => {
  const { api, adminVoiceTags, adminSaveVoiceTagBindings } = fixture();
  adminVoiceTags.mockResolvedValueOnce({ tags, official: ['warm', 'child'], inherited: ['warm', 'calm', 'child'],
    added: ['young', 'female'], removed: ['warm', 'calm', 'child'], effective: ['young', 'female'], revision: '15' });
  render(<AdminVoiceTags api={api} target={voice} defaultOpen />);
  fireEvent.click(await screen.findByRole('button', { name: '恢复官方标签' }));
  expect(adminSaveVoiceTagBindings).not.toHaveBeenCalled();
  expect(button('青年').getAttribute('aria-pressed')).toBe('false');
  expect(button('儿童').getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(button('保存标签'));
  await waitFor(() => expect(adminSaveVoiceTagBindings).toHaveBeenCalledOnce());
  expect(adminSaveVoiceTagBindings.mock.calls[0]![0]).toEqual({ target: voice, added: ['female'], removed: ['calm'], revision: '15' });
});

test('does not overwrite a newer binding while resolving a new tag name', async () => {
  const { api, adminVoiceTags, adminSaveVoiceTagBindings, adminCreateVoiceTag } = fixture();
  render(<AdminVoiceTags api={api} target={voice} defaultOpen />);
  fireEvent.change(await screen.findByLabelText('音色标签'), { target: { value: '暖意' } });
  fireEvent.click(button('保存标签'));
  await screen.findByText(/已重新加载/);
  expect(adminCreateVoiceTag).toHaveBeenCalledOnce();
  expect(adminSaveVoiceTagBindings).not.toHaveBeenCalled();
  expect(adminVoiceTags).toHaveBeenCalledTimes(3);
});

test('account page checkboxes save immediately, block forbidden categories and reflect the server response', async () => {
  const { api, adminSaveVoiceTagBindings } = fixture([], ['warm']);
  const target: TtsTagTarget = { kind: 'account', id: 'account-1' };
  render(<AdminVoiceTags api={api} target={target} defaultOpen />);
  const warm = await screen.findByRole('checkbox', { name: '温暖' });
  expect(warm).toHaveProperty('checked', true);
  expect(screen.queryByRole('checkbox', { name: '女性' })).toBeNull();
  expect(screen.queryByRole('checkbox', { name: '青年' })).toBeNull();
  fireEvent.click(warm);
  await waitFor(() => expect(warm).toHaveProperty('checked', false));
  expect(adminSaveVoiceTagBindings.mock.calls[0]![0]).toEqual({ target, added: [], removed: [], revision: '1' });
  fireEvent.click(screen.getByRole('checkbox', { name: '平和' }));
  await waitFor(() => expect(screen.getByLabelText('平和')).toHaveProperty('checked', true));
  expect(adminSaveVoiceTagBindings.mock.calls[1]![0]).toEqual({ target, added: ['calm'], removed: [], revision: '2' });
});

test('defaultOpen mounts the character editor directly once its coordinates are complete', async () => {
  const { api, adminVoiceTags } = fixture(['male']);
  const target: TtsTagTarget = { kind: 'character', id: 'role', book_id: 'book-1' };
  const view = render(<AdminVoiceTags api={api} target={target} defaultOpen />);
  expect(adminVoiceTags).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', { name: '标签' })).toBeNull();
  const completeTarget = { ...target, analysis_revision_id: 'analysis-1' };
  view.rerender(<AdminVoiceTags api={api} target={completeTarget} defaultOpen />);
  expect(await screen.findByRole('searchbox', { name: '搜索标签' })).toBeTruthy();
  expect(screen.getByText('分析继承')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '标签' })).toBeNull();
  expect(adminVoiceTags).toHaveBeenCalledTimes(1);
  expect(adminVoiceTags.mock.calls[0]?.[0]).toEqual(completeTarget);
});

test('waits for a complete character target and discards the previous target load after switching', async () => {
  const { api, adminVoiceTags } = fixture();
  let finish = (_data: TtsTagBindings) => {};
  adminVoiceTags.mockImplementationOnce(() => new Promise<TtsTagBindings>((resolve) => { finish = resolve; }));
  const character: TtsTagTarget = { kind: 'character', id: 'role', book_id: 'book-1' };
  const view = render(<AdminVoiceTags api={api} target={character} />);
  expect(button('标签')).toHaveProperty('disabled', true);
  expect(adminVoiceTags).not.toHaveBeenCalled();
  view.rerender(<AdminVoiceTags api={api} target={{ ...character, analysis_revision_id: 'analysis-1' }} />);
  fireEvent.click(button('标签'));
  await waitFor(() => expect(adminVoiceTags).toHaveBeenCalledTimes(1));
  const signal = adminVoiceTags.mock.calls[0]?.[1];
  view.rerender(<AdminVoiceTags api={api} target={voice} />);
  expect(signal?.aborted).toBe(true);
  await open();
  finish({ tags: [], effective: [], inherited: [], added: [], removed: [], revision: 'stale' });
  await waitFor(() => expect(button('关联 温暖')).toBeTruthy());
  expect(adminVoiceTags).toHaveBeenCalledTimes(2);
});
