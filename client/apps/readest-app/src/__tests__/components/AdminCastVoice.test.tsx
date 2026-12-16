import { fireEvent, screen, waitFor, within } from '@testing-library/dom';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { AdminBookCast } from '@/components/privateBookshelf/AdminBookCast';
import { CastVoicePicker } from '@/components/privateBookshelf/AdminCastVoice';
import { VoiceCatalog } from '@/components/privateBookshelf/VoiceCatalog';
import type { AdminBook, PrivateBookshelfApi } from '@/services/privateBookshelf';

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
      characters: [{ id: 'q', name: '小秋', aliases: ['秋秋'], age: '16', gender: 'female' }],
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
  const trigger = await screen.findByRole('button', { name: '小秋的音色' });
  trigger.focus();
  fireEvent.click(trigger);
  const panel = within(await screen.findByRole('dialog', { name: '为小秋选择音色' }));
  expect((panel.getByRole('button', { name: /使用旁白/ }) as HTMLButtonElement).disabled).toBe(
    true,
  );
  expect(document.activeElement).not.toBe(panel.getByRole('combobox'));
  fireEvent.mouseDown(panel.getByRole('option', { name: /海棠/ }));
  await waitFor(() => expect(trigger.textContent).toContain('海棠'));
  fireEvent.click(panel.getByRole('button', { name: '取消' }));
  await waitFor(() => expect(trigger.textContent).toContain('云舒0'));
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
        value='v2'
        narration='v0'
        details=''
        hint=''
        busy={false}
        dirty={false}
        canSave={false}
        onChange={onChange}
        onClose={vi.fn()}
        onSave={vi.fn()}
        onKeep={vi.fn()}
      />,
    ),
  );
  fireEvent.click(button('试听候选 · 云舒1'));
  const text = await screen.findByRole('textbox', { name: '试听文本' });
  await waitFor(() => expect((text as HTMLTextAreaElement).value).toBe('同一句台词'));
  fireEvent.change(text, { target: { value: '😀'.repeat(121) } });
  await waitFor(() => expect((button('试听') as HTMLButtonElement).disabled).toBe(true));
  fireEvent.change(text, { target: { value: '修改后的台词' } });
  await waitFor(() => expect((button('试听') as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(button('试听'));
  await screen.findByRole('button', { name: '停止' });
  fireEvent.click(button('试听候选 · 云舒3'));
  expect(requests[0]?.signal.aborted).toBe(true);
  requests[1]?.resolve(new Blob(['new']));
  requests[0]?.resolve(new Blob(['late']));
  await waitFor(() => expect(play).toHaveBeenCalledTimes(1));
  fireEvent.click(button('试听候选 · 海棠'));
  expect(pause).toHaveBeenCalled();
  await waitFor(() => expect(revoke).toHaveBeenCalledWith('blob:sample'));
  expect(requests.map(({ id, text }) => [id, text])).toEqual(
    ['v1', 'v3', 'group'].map((id) => [id, '修改后的台词']),
  );
  expect(onChange).not.toHaveBeenCalled();
  expect(sample).toHaveBeenCalledTimes(1);
  fireEvent.click(button('停止'));
  expect(requests[2]?.signal.aborted).toBe(true);
});
