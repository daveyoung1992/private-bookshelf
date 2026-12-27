import { fireEvent, screen, waitFor, within } from '@testing-library/dom';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { AdminBookCast } from '@/components/privateBookshelf/AdminBookCast';
import { CastVoicePicker } from '@/components/privateBookshelf/AdminCastVoice';
import { AdminTtsGroups, AdminTtsProviders } from '@/components/privateBookshelf/AdminTts';
import { VoiceCatalog } from '@/components/privateBookshelf/VoiceCatalog';
import type { AdminBook, PrivateBookshelfApi, TtsAccount, TtsTagBindings, TtsVoiceGroup } from '@/services/privateBookshelf';

let root: Root;
const voices = [
  ...Array.from(
    { length: 15 },
    (_, i) =>
      ({
        id: `v${i}`,
        label: `云舒${i}`,
        language: 'zh-CN',
        provider: 'azure',
        gender: 'female',
        kind: 'voice',
      }) as const,
  ),
  {
    id: 'group',
    label: '海棠',
    language: 'zh-HK',
    gender: 'male',
    provider: 'group',
    kind: 'group',
  } as const,
];
const button = (name: string) => screen.getByRole('button', { name });
const change = (name: string, value: string) =>
  fireEvent.change(screen.getByRole('combobox', { name }), { target: { value } });

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  flushSync(() => root.unmount());
  document.body.innerHTML = '';
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function ttsTagApi() {
  const account: TtsAccount = {
    id: 'account-1', label: '合成账号', provider: 'mock', local: true, enabled: true, max_parallel: 1, free: true,
    voices: [
      { ...voices[0]!, formats: ['wav'], enabled: true, visibility: 'public' },
      { ...voices[1]!, formats: ['wav'], enabled: false, visibility: 'off' },
    ],
  };
  const group: TtsVoiceGroup = {
    id: 'group-1', label: '旁白组', language: 'zh-CN', gender: 'female', enabled: true, listed: true,
    routing: 'order', members: [{ voice_id: account.voices[0]!.id, weight: 1 }], manual_voice_id: null,
  };
  const tagBindings: TtsTagBindings = {
    tags: [{ id: 'warm', name: '温暖', category: '音质', required: false, aliases: [], builtin: true }],
    effective: [], inherited: [], added: [], removed: [], revision: 'tag-1',
  };
  const api = {
    adminTtsAccounts: vi.fn(async () => ({ managed: true, accounts: [account] })),
    adminVoiceGroups: vi.fn(async () => [group]),
    adminVoiceTags: vi.fn(async () => tagBindings),
    adminSaveVoiceTagBindings: vi.fn(async () => ({ ...tagBindings, effective: ['warm'], added: ['warm'], revision: 'tag-2' })),
  } as unknown as PrivateBookshelfApi;
  return { api, account, group };
}

test('loads saved supplier account and concrete voice tags only when opened, including disabled voices', async () => {
  const { api, account } = ttsTagApi();
  flushSync(() => root.render(<AdminTtsProviders api={api} accountId='' />));
  const accountEntry = within(await screen.findByRole('group', { name: '合成账号的标签' }));
  expect(api.adminVoiceTags).not.toHaveBeenCalled();
  fireEvent.click(accountEntry.getByRole('button', { name: '标签' }));
  await accountEntry.findByRole('searchbox', { name: '搜索标签' });
  expect(api.adminVoiceTags).toHaveBeenCalledWith({ kind: 'account', id: account.id }, expect.any(AbortSignal));
  fireEvent.click(button('新增 TTS 账号'));
  expect(within(await screen.findByRole('form', { name: '新增 TTS 账号' })).queryByRole('button', { name: '标签' })).toBeNull();
  flushSync(() => root.render(<AdminTtsProviders key='detail' api={api} accountId={account.id} />));
  const voiceEntry = within(await screen.findByRole('group', { name: '云舒1的标签' }));
  expect(api.adminVoiceTags).toHaveBeenCalledTimes(1);
  fireEvent.click(voiceEntry.getByRole('button', { name: '标签' }));
  await voiceEntry.findByRole('searchbox', { name: '搜索标签' });
  expect(api.adminVoiceTags).toHaveBeenCalledWith({ kind: 'voice', id: 'v1' }, expect.any(AbortSignal));
  expect(api.adminVoiceTags).toHaveBeenCalledTimes(2);
});

test('opens group tags for a saved group and keeps its unsaved settings while editing tags', async () => {
  const { api, group } = ttsTagApi();
  flushSync(() => root.render(<AdminTtsGroups api={api} groupId='' creating={false} />));
  const voiceEntry = within(await screen.findByRole('group', { name: '云舒0的标签' }));
  expect(api.adminVoiceTags).not.toHaveBeenCalled();
  fireEvent.click(voiceEntry.getByRole('button', { name: '标签' }));
  await voiceEntry.findByRole('searchbox', { name: '搜索标签' });
  expect(api.adminVoiceTags).toHaveBeenCalledWith({ kind: 'voice', id: 'v0' }, expect.any(AbortSignal));
  flushSync(() => root.render(<AdminTtsGroups key='detail' api={api} groupId={group.id} creating={false} />));
  const groupEntry = within(await screen.findByRole('group', { name: '旁白组的标签' }));
  const label = screen.getByRole('textbox', { name: '组名' });
  fireEvent.change(label, { target: { value: '新旁白组名' } });
  expect(api.adminVoiceTags).toHaveBeenCalledTimes(1);
  fireEvent.click(groupEntry.getByRole('button', { name: '标签' }));
  await groupEntry.findByRole('button', { name: '关联 温暖' });
  await waitFor(() => expect(groupEntry.queryByRole('status')).toBeNull());
  fireEvent.click(groupEntry.getByRole('button', { name: '关联 温暖' }));
  await groupEntry.findByRole('button', { name: '移除 温暖' });
  expect(api.adminVoiceTags).toHaveBeenCalledWith({ kind: 'group', id: group.id }, expect.any(AbortSignal));
  expect(api.adminSaveVoiceTagBindings).toHaveBeenCalledWith({
    target: { kind: 'group', id: group.id }, added: ['warm'], removed: [], revision: 'tag-1',
  }, expect.any(AbortSignal));
  expect(label).toHaveProperty('value', '新旁白组名');
  flushSync(() => root.render(<AdminTtsGroups key='new' api={api} groupId='' creating />));
  await screen.findByRole('heading', { name: '组设置' });
  expect(screen.queryByRole('button', { name: '标签' })).toBeNull();
  expect(api.adminVoiceTags).toHaveBeenCalledTimes(2);
});

test('keeps the entire authorized catalog, pins current, and isolates recent, extra actions and audition', async () => {
  const select = vi.fn();
  const preview = vi.fn();
  flushSync(() =>
    root.render(
      <VoiceCatalog
        voices={[...voices, { id: 'off', label: '停用', language: 'en', disabled: true }]}
        recent={['group', 'missing', 'group']}
        current='v14'
        value='v1'
        onSelect={select}
        onPreview={preview}
      >
        <button type='button'>分角色朗读</button>
      </VoiceCatalog>,
    ),
  );
  const input = screen.getByRole('combobox');
  expect(document.activeElement).toBe(input);
  const list = within(screen.getByRole('listbox'));
  expect(list.getAllByRole('option')).toHaveLength(17);
  expect(list.getAllByRole('option')[0]?.textContent).toContain('云舒14');
  expect(list.getByRole('option', { selected: true }).textContent).toContain('云舒1');
  expect((button('试听候选 · 停用') as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(button('最近'));
  await waitFor(() => expect(list.getAllByRole('option')).toHaveLength(1));
  fireEvent.click(button('试听候选 · 海棠'));
  expect(preview).toHaveBeenCalledWith('group');
  expect(select).not.toHaveBeenCalled();
  fireEvent.click(button('本书可用 16'));
  await waitFor(() => expect(list.getAllByRole('option')).toHaveLength(17));
  expect(button('分角色朗读')).toBeTruthy();
});

test('combines filters and clears them without losing the search text on touch screens', async () => {
  const match = window.matchMedia;
  vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({
    ...match(query),
    matches: query.includes('pointer: coarse'),
  }));
  flushSync(() =>
    root.render(
      <VoiceCatalog
        voices={voices}
        current=''
        value=''
        searchLabel='找音色'
        onSelect={vi.fn()}
        onPreview={vi.fn()}
      />,
    ),
  );
  const input = screen.getByRole('combobox') as HTMLInputElement;
  expect(document.activeElement).not.toBe(input);
  fireEvent.click(button('筛选'));
  await screen.findByRole('combobox', { name: '语言' });
  change('语言', '普通话');
  change('供应商', 'Azure Speech');
  change('性别', '女声');
  change('类型', '独立音色');
  await waitFor(() => expect(screen.getAllByRole('option', { name: /云舒/ })).toHaveLength(15));
  change('找音色', '粤语');
  fireEvent.click(await screen.findByRole('button', { name: '清除筛选' }));
  expect(await screen.findByRole('option', { name: /海棠/ })).toBeTruthy();
  expect(input.value).toBe('粤语');
  fireEvent.click(button('清空搜索'));
  await waitFor(() => expect(screen.getAllByRole('option')).toHaveLength(16));
  expect(input.value).toBe('');
});

test('cancelling a mobile choice restores the row and unavailable narration cannot be inherited', async () => {
  const match = window.matchMedia;
  vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({
    ...match(query),
    matches: query.includes('pointer: coarse') || query.includes('max-width: 860px'),
  }));
  const api = {
    adminBookCast: async () => ({
      content_version: 1,
      analysis_revision_id: 'a',
      voice_options: voices,
      characters: [{ id: 'q', name: '小秋', aliases: ['秋秋'], age: '16', gender: 'female', personality: [] }],
      published: {
        id: 'r',
        stale_reason: null,
        narration_voice_id: 'gone',
        fallback: 'sentence',
        assignments: [{ character_id: 'q', voice_id: 'v0' }],
      },
    }),
    adminBookCastPreviewSample: async () => ({ text: '试读', source: 'dialogue' }),
    adminSaveBookCastBinding: vi.fn(),
  } as unknown as PrivateBookshelfApi;
  flushSync(() => root.render(<AdminBookCast api={api} book={{ id: 'b' } as AdminBook} />));
  const trigger = await screen.findByRole('button', { name: '为小秋换声' });
  trigger.focus();
  fireEvent.click(trigger);
  const panel = within(await screen.findByRole('dialog', { name: '为小秋选择音色' }));
  expect((panel.getByRole('button', { name: /使用旁白/ }) as HTMLButtonElement).disabled).toBe(
    true,
  );
  expect(document.activeElement).not.toBe(panel.getByRole('combobox', { name: '搜索小秋的音色' }));
  expect(panel.getByRole('option', { name: /云舒0/, selected: true })).toBeTruthy();
  fireEvent.mouseDown(panel.getByRole('option', { name: /^云舒1 / }));
  const firstConfirmation = within(await screen.findByRole('dialog', { name: '小秋换声' }));
  expect(firstConfirmation.getByText('云舒0 → 云舒1')).toBeTruthy();
  fireEvent.click(firstConfirmation.getByRole('button', { name: '重新选声' }));
  const reopened = within(await screen.findByRole('dialog', { name: '为小秋选择音色' }));
  expect(reopened.getByRole('option', { name: /云舒0/, selected: true })).toBeTruthy();
  fireEvent.click(reopened.getByRole('button', { name: '绑定音色组' }));
  fireEvent.mouseDown(await reopened.findByRole('option', { name: /海棠/ }));
  const confirmation = within(await screen.findByRole('dialog', { name: '小秋换声' }));
  expect(confirmation.getByText('云舒0 → 海棠（音色组）')).toBeTruthy();
  fireEvent.click(confirmation.getByRole('button', { name: '重新选声' }));
  const restored = await screen.findByRole('dialog', { name: '为小秋选择音色' });
  fireEvent.click(within(restored).getByRole('button', { name: '取消' }));
  await waitFor(() => expect(screen.getByRole('group', { name: '小秋' }).textContent).toContain('云舒0'));
  await waitFor(() => expect(document.activeElement).toBe(trigger));
  expect(api.adminSaveBookCastBinding).not.toHaveBeenCalled();
});

test('keeps one editable sample across voices, cancels stale responses and stops the previous player', async () => {
  const requests: Array<{
    signal: AbortSignal;
    id: string;
    text: string;
    resolve: (blob: Blob) => void;
  }> = [];
  const sample = vi.fn(async () => ({ text: '同一句台词', source: 'dialogue' }));
  const api = {
    adminBookCastPreviewSample: sample,
    adminPreviewBookCast: (
      _: string,
      input: { voice_id: string; text: string },
      signal: AbortSignal,
    ) =>
      new Promise<Blob>((resolve) =>
        requests.push({ signal, id: input.voice_id, text: input.text, resolve }),
      ),
  } as unknown as PrivateBookshelfApi;
  const onChange = vi.fn();
  const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async function (
    this: HTMLMediaElement,
  ) {
    this.dispatchEvent(new Event('play'));
  });
  const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause');
  const revoke = vi.fn();
  vi.stubGlobal(
    'URL',
    class extends URL {
      static override createObjectURL = () => 'blob:sample';
      static override revokeObjectURL = revoke;
    },
  );
  flushSync(() =>
    root.render(
      <CastVoicePicker
        api={api}
        bookId='b'
        target={{ name: '小秋', characterId: 'q' }}
        options={voices}
        recent={[]}
        current='v2'
        narration='v0'
        onSelect={onChange}
        onClose={vi.fn()}
      />,
    ),
  );
  fireEvent.click(button('编辑试听文本'));
  const text = await screen.findByRole('textbox', { name: '试听文本' });
  await waitFor(() => expect((text as HTMLTextAreaElement).value).toBe('同一句台词'));
  fireEvent.change(text, { target: { value: '😀'.repeat(121) } });
  await waitFor(() => expect((button('试听候选 · 云舒1') as HTMLButtonElement).disabled).toBe(true));
  fireEvent.change(text, { target: { value: '修改后的台词' } });
  await waitFor(() => expect((button('试听候选 · 云舒1') as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(button('试听候选 · 云舒1'));
  await waitFor(() => expect(button('试听候选 · 云舒1').getAttribute('aria-busy')).toBe('true'));
  fireEvent.click(button('试听候选 · 云舒3'));
  expect(requests[0]?.signal.aborted).toBe(true);
  requests[1]?.resolve(new Blob(['new']));
  requests[0]?.resolve(new Blob(['late']));
  await waitFor(() => expect(play).toHaveBeenCalledTimes(1));
  fireEvent.click(button('绑定音色组'));
  await waitFor(() => expect(button('绑定音色组').getAttribute('aria-pressed')).toBe('true'));
  fireEvent.click(await screen.findByRole('button', { name: '试听候选 · 海棠' }));
  expect(pause).toHaveBeenCalled();
  await waitFor(() => expect(revoke).toHaveBeenCalledWith('blob:sample'));
  expect(requests.map(({ id, text }) => [id, text])).toEqual(
    ['v1', 'v3', 'group'].map((id) => [id, '修改后的台词']),
  );
  expect(onChange).not.toHaveBeenCalled();
  expect(sample).toHaveBeenCalledTimes(1);
  fireEvent.click(button('绑定音色组'));
  await waitFor(() => expect(button('绑定音色组').getAttribute('aria-pressed')).toBe('true'));
  fireEvent.click(await screen.findByRole('button', { name: '试听候选 · 海棠' }));
  expect(requests[2]?.signal.aborted).toBe(true);
  fireEvent.click(button('试听候选 · 海棠'));
  await waitFor(() => expect(requests).toHaveLength(4));
  requests[3]!.resolve(Object.assign(new Blob(['group-preview']), { actualVoiceLabel: '云舒5' }));
  expect(await screen.findByText('实际发声 · 云舒5')).toBeTruthy();
  expect(onChange).not.toHaveBeenCalled();
  fireEvent.mouseDown(screen.getByRole('option', { name: /海棠/ }));
  expect(onChange).toHaveBeenCalledExactlyOnceWith('group');
});
