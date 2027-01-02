import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { AdminTtsGroups, AdminTtsProviders } from '@/components/privateBookshelf/AdminTts';
import type { PrivateBookshelfApi, TtsAccount, TtsVoiceGroup } from '@/services/privateBookshelf';

const button = (name: string) => screen.getByRole('button', { name });
const click = (name: string) => fireEvent.click(button(name));
const groups = () => fireEvent.click(screen.getByRole('tab', { name: '音色组' }));
const type = (field: HTMLElement, value: string) => fireEvent.change(field, { target: { value } });

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '#voice-groups');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function fixture(count = 3) {
  const account: TtsAccount = {
    id: 'cloud', label: '合成一号', provider: 'fish', enabled: true, local: false, free: false, max_parallel: 2,
    voices: Array.from({ length: count }, (_, i) => ({ id: `v${i}`, label: `清音${i}`, gender: 'female', language: 'zh-CN',
      formats: ['mp3'], enabled: i !== 2, visibility: i === 2 ? 'off' : i === 1 ? 'group' : 'public', provider: 'fish' })),
  };
  const group: TtsVoiceGroup = {
    id: 'group:1', label: '叙述组', language: 'zh-CN', gender: 'female', listed: false, enabled: true,
    routing: 'order', members: [{ voice_id: 'v0', weight: 1 }, { voice_id: 'v1', weight: 2 }], manual_voice_id: null,
  };
  const impact = { group_count: 0, groups: [], reader_targets_hidden: 1, book_count: 1,
    binding_counts: { draft: 0, published: 1 }, bindings: [{ book_title: '测试书', character_id: null, target_label: '清音0', effect: 'unavailable' }] };
  const calls = {
    adminTtsAccounts: vi.fn(async () => ({ managed: true, accounts: [account] })),
    adminVoiceGroups: vi.fn(async () => [group]),
    adminVoiceTags: vi.fn(async ({ id }: { id: string }) => ({
      tags: [{ id: 't', name: '温暖', category: '音质', aliases: ['暖声'], builtin: true, required: false }],
      effective: id === 'v1' ? ['t'] : [], removed: id === 'v1' ? [] : ['t'], added: [], inherited: ['t'], official: ['t'], revision: '1',
    })),
    adminTtsImpact: vi.fn(async () => impact),
    adminTtsPreview: vi.fn<PrivateBookshelfApi['adminTtsPreview']>(async () => new Blob(['audio'])),
    adminUpdateVoiceGroup: vi.fn(async () => group), adminCreateVoiceGroup: vi.fn(async () => group),
    adminUpdateTtsAccount: vi.fn(), adminDeleteVoiceGroup: vi.fn(), adminSetTtsVoice: vi.fn(),
    adminTtsAccountConfig: vi.fn(async () => ({ ...account, credential_configured: true })),
    adminSaveTtsAccountConfig: vi.fn(), adminSaveTtsVoiceConfig: vi.fn(), adminCreateTtsVoice: vi.fn(async () => ({ id: 'new-voice' })),
    adminSaveVoiceTagBindings: vi.fn(), adminCreateTtsAccount: vi.fn(async () => ({ id: 'second' })),
  };
  return { api: calls as unknown as PrivateBookshelfApi, calls, group, account };
}

test('opens the voice tab, searches the full catalog and separates ordered groups from voices', async () => {
  const { api, calls } = fixture(200);
  render(<AdminTtsGroups api={api} groupId='' creating={false} />);
  expect(screen.getByRole('heading', { name: '音色库' })).toBeTruthy();
  expect(screen.getByRole('tab', { selected: true }).textContent).toBe('音色');
  expect(screen.getByRole('link', { name: '合成供应商' }).getAttribute('href')).toBe('#speech');
  const search = await screen.findByRole('searchbox', { name: '搜索音色或标签' });
  expect(screen.getAllByRole('button', { name: /^试听 / }).length).toBeLessThan(20);
  expect(button('试听 清音2')).toHaveProperty('disabled', true);
  expect(button('试听 清音1')).toHaveProperty('disabled', false);
  expect(screen.queryByText('叙述组')).toBeNull();
  expect(calls.adminVoiceTags).not.toHaveBeenCalled();
  type(search, '清音１９９ 合成一号');
  expect(button('试听 清音199')).toBeTruthy();
  groups();
  expect(screen.getByRole('tab', { selected: true }).textContent).toBe('音色组');
  expect(screen.getByRole('link', { name: '编辑 叙述组' }).getAttribute('href')).toBe('#voice-groups/edit/group%3A1');
  expect(screen.getByText('清音0 → 清音1')).toBeTruthy();
  expect(screen.getByRole('link', { name: '新建音色组' }).getAttribute('href')).toBe('#voice-groups/new');
  type(screen.getByRole('searchbox'), '清音1');
  expect(button('试听 叙述组')).toHaveProperty('disabled', false);
  type(screen.getByRole('searchbox'), '清音2');
  expect(screen.queryByText('叙述组')).toBeNull();
  expect(calls.adminTtsPreview).not.toHaveBeenCalled();
});

test('remembers search and filters per tab and ignores an outdated tag response', async () => {
  const { api, calls, account } = fixture(50);
  account.voices[2]!.gender = 'male';
  let finish!: () => void;
  calls.adminVoiceTags.mockImplementationOnce(() => new Promise((resolve) => {
    finish = () => resolve({ tags: [], removed: [], added: [], inherited: [], effective: [], official: [], revision: '2' });
  }));
  render(<AdminTtsGroups api={api} groupId='' creating={false} />);
  const search = await screen.findByRole('searchbox');
  type(search, '暖声');
  await waitFor(() => expect(calls.adminVoiceTags).toHaveBeenCalledOnce());
  type(search, '清音4');
  const signal = vi.mocked(api.adminVoiceTags).mock.calls[0]![1];
  expect(signal?.aborted).toBe(true);
  finish();
  await waitFor(() => expect(screen.getByRole('button', { name: '筛选' }).getAttribute('aria-expanded')).toBe('false'));
  click('筛选');
  await waitFor(() => expect(screen.getByRole('button', { name: '筛选' }).getAttribute('aria-expanded')).toBe('true'));
  type(screen.getByRole('combobox', { name: '性别' }), 'female');
  groups();
  expect(screen.getByRole('searchbox')).toHaveProperty('value', '');
  fireEvent.click(screen.getByRole('tab', { name: '音色' }));
  expect(screen.getByRole('searchbox')).toHaveProperty('value', '清音4');
  click('筛选');
  expect(screen.getByRole('combobox', { name: '性别' })).toHaveProperty('value', 'female');
  expect(button('试听 清音4')).toBeTruthy();
});

test('searches effective tag aliases and keeps explicitly excluded official tags out of results', async () => {
  const { api, calls } = fixture();
  render(<AdminTtsGroups api={api} groupId='' creating={false} />);
  type(await screen.findByRole('searchbox'), '暖声');
  await screen.findByRole('button', { name: '试听 清音1' });
  expect(screen.queryByRole('button', { name: '试听 清音0' })).toBeNull();
  expect(calls.adminVoiceTags).toHaveBeenCalledTimes(3);
  expect(calls.adminTtsPreview).not.toHaveBeenCalled();
});

test('switching, filtering and leaving cancel stale requests, show real progress and release object URLs', async () => {
  const { api, calls } = fixture();
  const audio = document.createElement('audio');
  const play = vi.spyOn(audio, 'play').mockResolvedValue(undefined);
  const pause = vi.spyOn(audio, 'pause').mockImplementation(() => {});
  Object.defineProperty(audio, 'duration', { value: 10 });
  vi.stubGlobal('Audio', vi.fn(function Audio() { return audio; }));
  const revoke = vi.fn();
  vi.stubGlobal('URL', class extends URL { static override createObjectURL = () => 'blob:test'; static override revokeObjectURL = revoke; });
  let finish!: (clip: Blob) => void;
  calls.adminTtsPreview.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  const view = render(<AdminTtsGroups api={api} groupId='' creating={false} />);
  fireEvent.click(await screen.findByRole('button', { name: '试听 清音0' }));
  expect(button('停止试听 清音0').getAttribute('aria-busy')).toBe('true');
  click('试听 清音1');
  expect(calls.adminTtsPreview.mock.calls[0]![1]?.aborted).toBe(true);
  finish(new Blob(['stale']));
  await screen.findByRole('progressbar');
  audio.currentTime = 4;
  fireEvent.timeUpdate(audio);
  expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('40');
  expect(play).toHaveBeenCalledOnce();
  type(screen.getByRole('searchbox'), '清音');
  expect(pause).toHaveBeenCalledOnce();
  expect(revoke).toHaveBeenCalledWith('blob:test');
  click('试听 清音0');
  await screen.findByRole('progressbar');
  groups();
  expect(revoke).toHaveBeenCalledTimes(2);
  click('试听 叙述组');
  await screen.findByRole('progressbar');
  expect(calls.adminTtsPreview).toHaveBeenLastCalledWith('group:1', expect.any(AbortSignal));
  view.unmount();
  expect(revoke).toHaveBeenCalledTimes(3);
});

test('shows the member that actually spoke a group preview in the same row', async () => {
  const { api, calls } = fixture();
  const audio = document.createElement('audio');
  vi.spyOn(audio, 'play').mockResolvedValue(undefined);
  vi.spyOn(audio, 'pause').mockImplementation(() => {});
  vi.stubGlobal('Audio', vi.fn(function Audio() { return audio; }));
  vi.stubGlobal('URL', class extends URL {
    static override createObjectURL = () => 'blob:member';
    static override revokeObjectURL = () => {};
  });
  calls.adminTtsPreview.mockResolvedValueOnce(Object.assign(new Blob(['audio']), { actualVoiceLabel: '清音1' }));
  render(<AdminTtsGroups api={api} groupId='' creating={false} />);
  await screen.findByRole('tab', { name: '音色组' });
  groups();
  fireEvent.click(await screen.findByRole('button', { name: '试听 叙述组' }));
  expect(await screen.findByText('实际发声 · 清音1')).toBeTruthy();
});

test('a blocked play retries the same audio on a fresh gesture, and explicit stop releases it', async () => {
  const { api, calls } = fixture();
  const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockRejectedValueOnce(new DOMException('', 'NotAllowedError')).mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  const revoke = vi.fn();
  vi.stubGlobal('URL', class extends URL { static override createObjectURL = () => 'blob:test'; static override revokeObjectURL = revoke; });
  render(<AdminTtsGroups api={api} groupId='' creating={false} />);
  fireEvent.click(await screen.findByRole('button', { name: '试听 清音0' }));
  fireEvent.click(await screen.findByRole('button', { name: '播放试听 清音0' }));
  await screen.findByRole('progressbar');
  click('停止试听 清音0');
  expect(play).toHaveBeenCalledTimes(2);
  expect(calls.adminTtsPreview).toHaveBeenCalledOnce();
  expect(revoke).toHaveBeenCalledOnce();
  expect(screen.queryByRole('progressbar')).toBeNull();
});

test('keeps failures in the originating row, sanitizes errors and never resubmits automatically', async () => {
  const { api, calls } = fixture();
  calls.adminTtsPreview.mockRejectedValueOnce(new Error('private failure'));
  render(<AdminTtsGroups api={api} groupId='' creating={false} />);
  const trigger = await screen.findByRole('button', { name: '试听 清音0' });
  fireEvent.click(trigger);
  const alert = await screen.findByRole('alert');
  expect(alert.closest('.pbs-tts-row')).toBe(trigger.closest('.pbs-tts-row'));
  expect(alert.textContent).not.toContain('private');
  expect(calls.adminTtsPreview).toHaveBeenCalledOnce();
});

test('voice visibility is previewed before saving and closing the dialog never writes', async () => {
  const { api, calls } = fixture();
  render(<AdminTtsGroups api={api} groupId='' creating={false} />);
  fireEvent.click(await screen.findByRole('button', { name: '音色标签 清音0' }));
  await screen.findByText(/供应商官方目录/);
  expect(screen.getByText('已排除')).toBeTruthy();
  expect(screen.queryByRole('combobox', { name: '清音0的可见性' })).toBeNull();
  click('音色设置 合成一号');
  type(screen.getByRole('combobox', { name: '清音0的可见性' }), 'off');
  click('保存 清音0 的可见性');
  await screen.findByText('测试书');
  expect(calls.adminTtsImpact).toHaveBeenCalledWith({ kind: 'voice', id: 'v0', visibility: 'off' });
  click('取消');
  expect(calls.adminSetTtsVoice).not.toHaveBeenCalled();
  expect(calls.adminTtsPreview).not.toHaveBeenCalled();
});

test('returns from voice settings to the same uncommitted tags without a write or a second load', async () => {
  const { api, calls } = fixture();
  render(<AdminTtsGroups api={api} groupId='' creating={false} />);
  fireEvent.click(await screen.findByRole('button', { name: '音色标签 清音0' }));
  const text = await screen.findByLabelText('音色标签');
  type(text, '温暖 清晰');
  click('音色设置 合成一号');
  expect(screen.getByRole('dialog', { name: '音色设置' })).toBeTruthy();
  click('返回');
  expect(screen.getByRole('dialog', { name: '清音0' })).toBeTruthy();
  expect(screen.getByLabelText('音色标签')).toHaveProperty('value', '温暖 清晰');
  expect(calls.adminVoiceTags).toHaveBeenCalledOnce();
  expect(calls.adminSaveVoiceTagBindings).not.toHaveBeenCalled();
  expect(calls.adminSaveTtsVoiceConfig).not.toHaveBeenCalled();
});

test('system back closes the voice panel first and returns focus to its trigger', async () => {
  const { api } = fixture();
  window.history.replaceState(null, '', '#voice-groups');
  render(<AdminTtsGroups api={api} groupId='' creating={false} />);
  const trigger = await screen.findByRole('button', { name: '音色标签 清音1' });
  trigger.focus();
  fireEvent.click(trigger);
  await waitFor(() => expect(window.history.state?.pbsTtsDialog).toBeTruthy());
  window.history.back();
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(window.location.hash).toBe('#voice-groups');
  expect(document.activeElement).toBe(trigger);
});

test('checks exact member order and weights, retaining edits on cancel and applying once on confirmation', async () => {
  const { api, calls, group } = fixture();
  render(<AdminTtsGroups api={api} groupId={group.id} creating={false} />);
  fireEvent.click(await screen.findByRole('button', { name: '置顶 清音1 · 合成一号' }));
  expect(screen.getByText('首选 · 清音1')).toBeTruthy();
  click('保存音色组');
  await screen.findByText('测试书');
  const members = group.members.slice().reverse();
  expect(calls.adminTtsImpact).toHaveBeenCalledWith(expect.objectContaining({ kind: 'group', id: group.id, members }));
  click('取消');
  expect(calls.adminUpdateVoiceGroup).not.toHaveBeenCalled();
  click('保存音色组');
  await screen.findByText('测试书');
  click('确认更新音色组路由');
  await screen.findByText('音色组已保存。');
  expect(calls.adminUpdateVoiceGroup).toHaveBeenCalledExactlyOnceWith(group.id, expect.objectContaining({ members, same_voice: false }));
  expect(calls.adminTtsPreview).not.toHaveBeenCalled();
});

test.each([false, true])('creates an ordered group with a designated manual member and same_voice=%s', async (sameVoice) => {
  const { api, calls } = fixture();
  render(<AdminTtsGroups api={api} groupId='' creating />);
  type(await screen.findByRole('textbox', { name: '组名' }), '新组');
  const sameVoiceCheckbox = screen.getByRole('checkbox', {
    name: '组内音色一致', description: /同一声音的不同实例.*章内切换.*手动路由仍只使用指定成员/,
  });
  expect(sameVoiceCheckbox).toHaveProperty('checked', false);
  click('加入 清音1 · 合成一号');
  expect(button('保存音色组')).toHaveProperty('disabled', true);
  click('加入 清音0 · 合成一号');
  type(screen.getByRole('combobox', { name: '分组路由' }), 'manual');
  type(screen.getByRole('combobox', { name: '指定候选音色' }), 'v0');
  if (sameVoice) fireEvent.click(sameVoiceCheckbox);
  click('保存音色组');
  await waitFor(() => expect(calls.adminCreateVoiceGroup).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    label: '新组', language: 'zh-CN', routing: 'manual', manual_voice_id: 'v0', same_voice: sameVoice,
    members: [{ voice_id: 'v1', weight: 1 }, { voice_id: 'v0', weight: 1 }],
  })));
});

test.each([undefined, true])('previews and confirms a same-voice change from %s, retaining the manual member', async (initialSameVoice) => {
  const { api, calls, group } = fixture();
  Object.assign(group, { same_voice: initialSameVoice, routing: 'manual', manual_voice_id: 'v1' });
  const sameVoice = !initialSameVoice;
  vi.mocked(api.adminUpdateVoiceGroup).mockImplementation(async (id, draft) => {
    const saved = { id, ...draft };
    calls.adminVoiceGroups.mockResolvedValue([saved]);
    return saved;
  });
  const editor = <AdminTtsGroups api={api} groupId={group.id} creating={false} />;
  const view = render(editor);
  const sameVoiceCheckbox = await screen.findByRole('checkbox', { name: '组内音色一致' });
  expect(sameVoiceCheckbox).toHaveProperty('checked', initialSameVoice ?? false);
  fireEvent.click(sameVoiceCheckbox);
  click('保存音色组');
  await screen.findByText('测试书');
  const routing = { same_voice: sameVoice, routing: 'manual', manual_voice_id: 'v1' };
  const impactInput = expect.objectContaining({ kind: 'group', id: group.id, ...routing });
  expect(calls.adminTtsImpact).toHaveBeenCalledExactlyOnceWith(impactInput);
  expect(calls.adminUpdateVoiceGroup).not.toHaveBeenCalled();
  click('取消');
  expect(await screen.findByRole('checkbox', { name: '组内音色一致' })).toHaveProperty('checked', sameVoice);
  expect(calls.adminUpdateVoiceGroup).not.toHaveBeenCalled();
  click('保存音色组');
  await screen.findByText('测试书');
  expect(calls.adminTtsImpact).toHaveBeenLastCalledWith(impactInput);
  click('确认更新音色组路由');
  await screen.findByText('音色组已保存。');
  expect(calls.adminUpdateVoiceGroup).toHaveBeenCalledExactlyOnceWith(group.id, expect.objectContaining(routing));
  view.unmount();
  render(editor);
  expect(await screen.findByRole('checkbox', { name: '组内音色一致' })).toHaveProperty('checked', sameVoice);
  expect(screen.getByRole('combobox', { name: '指定候选音色' })).toHaveProperty('value', 'v1');
});

test('creates a voice in the selected account and never sends a provider voice identifier on an unrelated edit', async () => {
  const { api, calls, account } = fixture();
  calls.adminTtsAccounts.mockResolvedValue({ managed: true, accounts: [account, { ...account, id: 'other', label: '另一账号', voices: [] }] });
  render(<AdminTtsGroups api={api} groupId='' creating={false} />);
  fireEvent.click(await screen.findByRole('button', { name: '添加音色' }));
  type(screen.getByRole('combobox', { name: '来自合成账号' }), 'other');
  const form = within(screen.getByRole('form', { name: '新增音色' }));
  type(form.getByLabelText('音色 ID'), 'new-voice');
  type(form.getByLabelText('音色名称'), '新音色');
  type(form.getByLabelText('语言'), 'zh-CN');
  type(form.getByLabelText('供应商音色 ID'), 'sample');
  fireEvent.click(form.getByRole('button', { name: '保存音色' }));
  await screen.findByText('音色已创建。');
  expect(calls.adminCreateTtsVoice).toHaveBeenCalledExactlyOnceWith('other', expect.objectContaining({ id: 'new-voice', label: '新音色' }));
  click('音色标签 清音0');
  click('音色设置 合成一号');
  expect(screen.getByLabelText('供应商音色 ID')).toHaveProperty('value', '');
  type(screen.getByLabelText('音色名称'), '清音新版');
  click('保存音色');
  await screen.findByText('音色已保存。');
  expect(calls.adminSaveTtsVoiceConfig).toHaveBeenCalledExactlyOnceWith('cloud', 'v0', { label: '清音新版', language: 'zh-CN', gender: 'female' });
});

test('deletion previews the exact group and keeps the group intact on dismissal', async () => {
  const { api, calls, group } = fixture();
  render(<AdminTtsGroups api={api} groupId={group.id} creating={false} />);
  fireEvent.click(await screen.findByRole('button', { name: '删除音色组' }));
  await screen.findByText('测试书');
  expect(calls.adminTtsImpact).toHaveBeenCalledExactlyOnceWith({ kind: 'group', id: group.id, delete: true });
  click('取消');
  expect(calls.adminDeleteVoiceGroup).not.toHaveBeenCalled();
  click('删除音色组');
  await screen.findByText('测试书');
  click('确认删除音色组');
  await waitFor(() => expect(calls.adminDeleteVoiceGroup).toHaveBeenCalledExactlyOnceWith(group.id));
  expect(calls.adminTtsPreview).not.toHaveBeenCalled();
});

test('provider deep links keep authorization write-only and disabling requires successful impact review', async () => {
  const { api, calls, account } = fixture();
  const view = render(<AdminTtsProviders api={api} accountId='' />);
  expect(screen.getByRole('heading', { name: '合成供应商' })).toBeTruthy();
  expect((await screen.findByRole('link', { name: '管理 合成一号' })).getAttribute('href')).toBe('#speech/account/cloud');
  expect(calls.adminVoiceGroups).not.toHaveBeenCalled();
  view.rerender(<AdminTtsProviders key='account' api={api} accountId={account.id} />);
  fireEvent.click(await screen.findByRole('button', { name: '编辑 TTS 账号' }));
  const form = within(await screen.findByRole('form', { name: '编辑 TTS 账号' }));
  expect(form.getByLabelText('API 密钥')).toHaveProperty('value', '');
  fireEvent.click(form.getByRole('button', { name: '保存 TTS 账号' }));
  await screen.findByText('TTS 账号配置已保存。');
  expect(calls.adminSaveTtsAccountConfig.mock.calls[0]![1]).not.toHaveProperty('api_key');
  calls.adminTtsImpact.mockRejectedValueOnce(new Error('unavailable'));
  fireEvent.click(screen.getByLabelText('启用此供应商账号'));
  expect(calls.adminUpdateTtsAccount).not.toHaveBeenCalled();
  await screen.findByText('暂时无法预览影响。');
  expect(button('确认停用账号')).toHaveProperty('disabled', true);
  expect(calls.adminUpdateTtsAccount).not.toHaveBeenCalled();
  click('重新读取');
  await screen.findByText('测试书');
  click('确认停用账号');
  await screen.findByText('账号设置已保存。');
  expect(calls.adminUpdateTtsAccount).toHaveBeenCalledExactlyOnceWith(account.id, { enabled: false });
});

test('paginates 32 voices on desktop and keeps the full virtual list on narrow screens', async () => {
  const { api } = fixture(81);
  vi.stubGlobal('innerWidth', 1200);
  const media = Object.assign(new EventTarget(), { matches: false });
  vi.stubGlobal('matchMedia', () => media);
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.matches('main') ? 640 : 88;
  });
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(640);
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return new DOMRect(0, this.matches('main') ? 0 : -(this.closest('main')?.scrollTop ?? 0), 390, this.offsetHeight);
  });
  render(<main className='pbs-admin-main'><AdminTtsGroups api={api} groupId='' creating={false} /></main>);
  await screen.findByText('1 / 3');
  click('下一页');
  expect(button('试听 清音32')).toBeTruthy();
  groups();
  fireEvent.click(screen.getByRole('tab', { name: '音色' }));
  expect(screen.getByText('2 / 3')).toBeTruthy();
  vi.stubGlobal('innerWidth', 390);
  media.matches = true;
  act(() => { media.dispatchEvent(new Event('change')); });
  fireEvent.scroll(screen.getByRole('main'));
  expect(screen.queryByRole('button', { name: '下一页' })).toBeNull();
  await screen.findByRole('button', { name: '试听 清音32' });
  type(screen.getByRole('searchbox'), '清音80');
  expect(button('试听 清音80')).toBeTruthy();
  type(screen.getByRole('searchbox'), '不存在');
  fireEvent.click(await screen.findByRole('button', { name: '没有匹配音色，清空筛选' }));
  expect(button('试听 清音0')).toBeTruthy();
});

test('keeps voice creation separate from tag failure and honors 参与选声', async () => {
  const { api, calls } = fixture();
  calls.adminSaveVoiceTagBindings.mockRejectedValueOnce(new Error('private failure'));
  render(<AdminTtsGroups api={api} groupId='' creating={false} />);
  fireEvent.click(await screen.findByRole('button', { name: '添加音色' }));
  const form = within(screen.getByRole('form', { name: '新增音色' }));
  for (const [label, value] of Object.entries({ '音色 ID': 'new-voice', 音色名称: '音色乙', 语言: 'zh-CN', '供应商音色 ID': 'sample', 初始标签: '暖声' })) {
    type(form.getByLabelText(label), value);
  }
  fireEvent.click(form.getByLabelText('参与选声'));
  click('保存音色');
  await screen.findByText(/初始标签未能确认/);
  expect(calls.adminCreateTtsVoice).toHaveBeenCalledExactlyOnceWith('cloud', expect.objectContaining({ visibility: 'off' }));
  expect(calls.adminSaveVoiceTagBindings.mock.calls[0]![0]).toEqual({ target: { kind: 'voice', id: 'new-voice' }, revision: '1', added: [], removed: [] });
  expect(screen.queryByRole('form')).toBeNull();
  expect(screen.queryByText('private failure')).toBeNull();
});

test('navigates from voice tags to group order and preserves draft grouping until explicit submission', async () => {
  const { api, calls } = fixture();
  render(<AdminTtsGroups api={api} groupId='' creating={false} />);
  fireEvent.click(await screen.findByRole('button', { name: '音色标签 清音1' }));
  await screen.findByLabelText('音色标签');
  expect(screen.getByRole('link', { name: /叙述组.*清音0 → 清音1/ }).getAttribute('href')).toBe('#voice-groups/edit/group%3A1');
  click('管理音色组');
  expect(screen.getByRole('tab', { selected: true }).textContent).toBe('音色组');
  expect(calls.adminSaveVoiceTagBindings).not.toHaveBeenCalled();
});

test('validates duplicate group names and writes tags against the returned group id only after creation', async () => {
  const { api, calls } = fixture();
  render(<AdminTtsGroups api={api} groupId='' creating />);
  const label = await screen.findByLabelText('组名');
  type(label, '叙述组');
  type(screen.getByLabelText('组标签'), '温暖');
  click('加入 清音0 · 合成一号');
  click('加入 清音1 · 合成一号');
  expect(screen.getByText('组名重复')).toBeTruthy();
  expect(button('保存音色组')).toHaveProperty('disabled', true);
  await screen.findByText('成员共有特征 · 暂无');
  expect(calls.adminVoiceTags.mock.calls.map(([target]) => target)).toEqual([{ kind: 'voice', id: 'v0' }, { kind: 'voice', id: 'v1' }]);
  expect(calls.adminSaveVoiceTagBindings).not.toHaveBeenCalled();
  type(label, '第二组');
  click('保存音色组');
  await waitFor(() => expect(calls.adminSaveVoiceTagBindings).toHaveBeenCalledOnce());
  expect(calls.adminVoiceTags.mock.calls.at(-1)![0]).toEqual({ kind: 'group', id: 'group:1' });
  expect(calls.adminCreateVoiceGroup).toHaveBeenCalledOnce();
});

test('creates an Azure account with explicit billing, concurrency and storage permissions', async () => {
  const { api, calls } = fixture();
  render(<AdminTtsProviders api={api} accountId='' />);
  const library = await screen.findByRole('link', { name: '统一音色列表' });
  expect(library.getAttribute('href')).toBe('#voice-groups');
  click('新增 TTS 账号');
  expect(screen.getByRole('heading', { name: '新增合成账号' })).toBeTruthy();
  const form = within(screen.getByRole('form', { name: '新增 TTS 账号' }));
  type(form.getByLabelText('供应商'), 'azure');
  expect(form.queryByLabelText('服务地址')).toBeNull();
  for (const [label, value] of Object.entries({ '账号 ID': 'second', 账号名称: '语音套餐', 'Azure 区域': 'eastus',
    并发上限: '5', 后台预留字符数: '10000', 计费方式: 'plan', 'API 密钥': 'example' })) type(form.getByLabelText(label), value);
  click('保存 TTS 账号');
  await waitFor(() => expect(calls.adminCreateTtsAccount).toHaveBeenCalledExactlyOnceWith({
    id: 'second', label: '语音套餐', provider: 'azure', region: 'eastus', max_parallel: 5, local: false, free: false,
    background_reserve_chars: 10000, billing: 'plan', api_key: 'example',
  }));
  expect(window.location.hash).toBe('#speech/account/second');
});

test('account pages link to scoped usage and keep tag binding writes isolated from configuration', async () => {
  const { api, calls } = fixture();
  calls.adminSaveVoiceTagBindings.mockResolvedValue({ tags: [], inherited: [], effective: [], removed: [], added: [], revision: '2' });
  render(<AdminTtsProviders api={api} accountId='cloud' />);
  const usage = await screen.findByRole('link', { name: /^用量与额度/ });
  expect(usage.getAttribute('href')).toBe('#tts-usage/account/tts/cloud');
  expect(calls.adminVoiceTags).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: /^账号通用标签/ }));
  fireEvent.click(await screen.findByRole('checkbox', { name: '温暖' }));
  await waitFor(() => expect(calls.adminSaveVoiceTagBindings).toHaveBeenCalledOnce());
  expect(calls.adminSaveVoiceTagBindings.mock.calls[0]![0].target).toEqual({ kind: 'account', id: 'cloud' });
  expect(calls.adminSaveTtsAccountConfig).not.toHaveBeenCalled();
});

test('recomputes shared traits from effective tags, ignores excluded tags and reuses loaded member profiles', async () => {
  const { api, calls } = fixture();
  render(<AdminTtsGroups api={api} groupId='' creating />);
  fireEvent.click(await screen.findByRole('button', { name: '加入 清音1 · 合成一号' }));
  await screen.findByText('成员共有特征 · 温暖');
  click('加入 清音0 · 合成一号');
  await screen.findByText('成员共有特征 · 暂无');
  click('移除 清音0 · 合成一号');
  expect(screen.getByText('成员共有特征 · 温暖')).toBeTruthy();
  expect(calls.adminVoiceTags).toHaveBeenCalledTimes(2);
  expect(calls.adminSaveVoiceTagBindings).not.toHaveBeenCalled();
  expect(calls.adminTtsPreview).not.toHaveBeenCalled();
});

test('member details keep audition and fine ordering separate from weight changes', async () => {
  const { api, calls, group } = fixture();
  render(<AdminTtsGroups api={api} groupId={group.id} creating={false} />);
  fireEvent.click(await screen.findByRole('button', { name: '成员详情 清音0 · 合成一号' }));
  expect(button('试听 清音0 · 合成一号')).toBeTruthy();
  click('下移 清音0 · 合成一号');
  type(screen.getByRole('combobox', { name: '分组路由' }), 'weight');
  type(screen.getByLabelText('清音0 · 合成一号的权重'), '0');
  expect(button('保存音色组')).toHaveProperty('disabled', true);
  type(screen.getByLabelText('清音0 · 合成一号的权重'), '4');
  click('保存音色组');
  await screen.findByText('测试书');
  expect(calls.adminTtsImpact).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ routing: 'weight', members: [
    { voice_id: 'v1', weight: 2 }, { voice_id: 'v0', weight: 4 },
  ] }));
  expect(calls.adminTtsPreview).not.toHaveBeenCalled();
  expect(calls.adminUpdateVoiceGroup).not.toHaveBeenCalled();
});

test('account authorization is write-only and updates only the selected account', async () => {
  const { api, calls } = fixture();
  render(<AdminTtsProviders api={api} accountId='cloud' />);
  fireEvent.click(await screen.findByRole('button', { name: /^账号授权/ }));
  const key = await screen.findByLabelText('API 密钥');
  expect(key).toHaveProperty('value', '');
  expect(key).toHaveProperty('type', 'password');
  expect(screen.queryByLabelText('并发上限')).toBeNull();
  type(key, 'replacement');
  click('保存授权');
  await screen.findByText('账号授权已保存。');
  expect(calls.adminSaveTtsAccountConfig).toHaveBeenCalledExactlyOnceWith('cloud', {
    label: '合成一号', provider: 'fish', local: false, api_key: 'replacement',
  });
  expect(screen.queryByLabelText('API 密钥')).toBeNull();
  expect(calls.adminTtsPreview).not.toHaveBeenCalled();
});

test('tests the first usable voice only on demand, blocks double submission and cancels on exit', async () => {
  const { api, account, calls } = fixture();
  account.voices[0]!.visibility = 'off';
  const view = render(<AdminTtsProviders api={api} accountId='cloud' />);
  const probe = await screen.findByRole('button', { name: '测试连接' });
  expect(calls.adminTtsPreview).not.toHaveBeenCalled();
  expect(screen.getByText(/可能消耗额度/)).toBeTruthy();
  fireEvent.click(probe);
  await screen.findByText(/^连通 · /);
  expect(calls.adminTtsPreview).toHaveBeenCalledExactlyOnceWith('v1', expect.any(AbortSignal));
  calls.adminTtsPreview.mockRejectedValueOnce(new Error('private failure'));
  fireEvent.click(probe);
  await screen.findByText(/测试失败/);
  expect(screen.queryByText('private failure')).toBeNull();
  calls.adminTtsPreview.mockImplementationOnce(() => new Promise(() => {}));
  fireEvent.click(probe);
  expect(button('测试中…')).toHaveProperty('disabled', true);
  view.unmount();
  expect(calls.adminTtsPreview).toHaveBeenCalledTimes(3);
  expect(calls.adminTtsPreview.mock.calls[2]![1]?.aborted).toBe(true);
});

test('enables disabled accounts explicitly and never probes accounts with no voices', async () => {
  const { api, account, calls } = fixture(0);
  account.enabled = false;
  render(<AdminTtsProviders api={api} accountId='cloud' />);
  expect(await screen.findByRole('button', { name: '测试连接' })).toHaveProperty('disabled', true);
  fireEvent.click(screen.getByLabelText('启用此供应商账号'));
  await screen.findByText('账号设置已保存。');
  expect(calls.adminUpdateTtsAccount).toHaveBeenCalledExactlyOnceWith('cloud', { enabled: true });
  expect(calls.adminTtsImpact).not.toHaveBeenCalled();
  expect(calls.adminTtsPreview).not.toHaveBeenCalled();
});
