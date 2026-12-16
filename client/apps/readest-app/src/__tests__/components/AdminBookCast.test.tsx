import {
  fireEvent,
  getByRole,
  findByRole,
  findByText,
  queryByRole,
  screen,
  waitFor,
  within,
} from '@testing-library/dom';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, test, vi } from 'vitest';

if (typeof globalThis.ResizeObserver === 'undefined') {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
}
import { AdminBookCast } from '@/components/privateBookshelf/AdminBookCast';
import {
  ApiError,
  type AdminBook,
  type BookCastAdmin,
  type BookCastBindingInput,
  type PrivateBookshelfApi,
} from '@/services/privateBookshelf';

const book = {
  id: 'book/1',
  title: '雾港来信',
  author: '林舟',
  summary: '',
  language: 'zh-CN',
  tags: [],
  age_min: null,
  has_cover: false,
  created_at: '2026-05-01T00:00:00.000Z',
  updated_at: '2026-05-01T00:00:00.000Z',
  enabled: true,
} satisfies AdminBook;

const voices = [
  { id: 'v-narr', label: '青原', language: 'zh-CN', kind: 'voice' as const, provider: 'qwen' },
  { id: 'v-lin', label: '闻舟', language: 'zh-CN', kind: 'voice' as const, provider: 'fish' },
  { id: 'v-long', label: '长河', language: 'zh-CN', kind: 'voice' as const, provider: 'speechify' },
  { id: 'v-qiu', label: '晚晴', language: 'zh-CN', kind: 'voice' as const, provider: 'azure' },
  {
    id: 'g-story',
    label: '雾港旁白组',
    language: 'zh-CN',
    kind: 'group' as const,
    provider: 'group',
  },
];

const characters: BookCastAdmin['characters'] = [
  { id: 'lin', name: '林舟', aliases: ['阿舟'], gender: 'male', age: null, personality: ['谨慎'] },
  { id: 'qiu', name: '小秋', aliases: [], gender: 'female', age: '16', personality: [] },
];

const chapterResults = Array.from({ length: 6 }, (_, index) => ({
  chapter_ordinal: index + 1,
  analysis_ready: index < 3,
  ready: index < 3,
  reason: index < 3 ? null : ('chapter_analysis_pending' as const),
}));

function cast(overrides: Partial<BookCastAdmin> = {}): BookCastAdmin {
  return {
    book_id: book.id,
    content_version: 3,
    analysis_revision_id: 'analysis-1',
    cast_revision_id: 'cast-1',
    ready: true,
    reason: null,
    characters,
    voice_options: voices,
    analyzed_chapters: [1, 2, 3],
    chapter_results: chapterResults,
    published: {
      id: 'cast-1',
      content_version: 3,
      analysis_revision_id: 'analysis-1',
      narration_voice_id: 'v-narr',
      assignments: [
        { character_id: 'lin', voice_id: 'v-lin' },
        { character_id: 'qiu', voice_id: null },
      ],
      fallback: 'sentence',
      updated_at: '2026-05-01T00:00:00.000Z',
      stale_reason: null,
    },
    outdated_voice_roles: ['lin'],
    ...overrides,
  };
}

function applyBinding(
  current: BookCastAdmin,
  input: BookCastBindingInput,
  revisionId: string,
): BookCastAdmin {
  const base = current.published ?? current.draft;
  if (!base) {
    if (input.character_id !== null) throw new ApiError(409, 'conflict', 'narrator_required');
    return {
      ...current,
      cast_revision_id: null,
      draft: {
        id: revisionId,
        content_version: current.content_version,
        analysis_revision_id: input.analysis_revision_id,
        narration_voice_id: input.voice_id!,
        assignments: [],
        fallback: 'sentence',
        updated_at: '2026-05-01T00:00:01.000Z',
        stale_reason: null,
      },
    };
  }
  const assignments = base.assignments.map((assignment) => ({ ...assignment }));
  if (input.character_id === null) {
    base.narration_voice_id = input.voice_id!;
  } else {
    const assignment = assignments.find(({ character_id }) => character_id === input.character_id);
    if (assignment) assignment.voice_id = input.voice_id;
    else assignments.push({ character_id: input.character_id, voice_id: input.voice_id });
  }
  const revision = { ...base, assignments, id: revisionId, updated_at: '2026-05-01T00:00:01.000Z' };
  return current.published
    ? { ...current, published: revision, cast_revision_id: revision.id }
    : { ...current, draft: revision };
}

function makeApi(
  initial: BookCastAdmin,
  options: {
    onBinding?: (input: BookCastBindingInput, current: BookCastAdmin) => Promise<BookCastAdmin>;
    onPublish?: (draftId: string, current: BookCastAdmin) => Promise<BookCastAdmin>;
  } = {},
) {
  let current = structuredClone(initial);
  let serial = 0;
  const adminSaveBookCastBinding = vi.fn(async (_bookId: string, input: BookCastBindingInput) => {
    current = options.onBinding
      ? await options.onBinding(input, current)
      : applyBinding(current, input, `revision-${++serial}`);
    return structuredClone(current);
  });
  const adminSaveBookCastFallback = vi.fn(
    async (_bookId: string, input: { fallback: 'sentence' | 'hold' }) => {
      current = current.published
        ? { ...current, published: { ...current.published, fallback: input.fallback } }
        : { ...current };
      return structuredClone(current);
    },
  );
  const adminPublishBookCast = vi.fn(async (_bookId: string, draftId: string) => {
    if (options.onPublish) {
      current = await options.onPublish(draftId, current);
      return structuredClone(current);
    }
    const draft = current.draft;
    if (!draft) throw new ApiError(409, 'conflict', 'draft_changed');
    const published = { ...draft, id: `published-${++serial}`, stale_reason: null as null };
    current = {
      ...current,
      published,
      draft: undefined,
      cast_revision_id: published.id,
      ready: true,
      reason: null,
      outdated_voice_roles: [],
    };
    return structuredClone(current);
  });
  const api = {
    adminBookCast: vi.fn(async () => structuredClone(current)),
    adminSuggestBookCast: vi.fn(async () => ({
      suggested: null,
      pending: false,
      source: 'metadata' as const,
    })),
    adminBookCastPreviewSample: vi.fn(async () => ({
      text: '傍晚之前，我会把这封信送到灯塔。',
      source: 'dialogue' as const,
    })),
    adminPreviewBookCast: vi.fn(async () => new Blob(['preview'], { type: 'audio/mpeg' })),
    adminSaveBookCastBinding,
    adminSaveBookCastFallback,
    adminPublishBookCast,
    adminSaveBookCast: vi.fn(async () => structuredClone(current)),
    voices: vi.fn(async () => voices),
  } as unknown as PrivateBookshelfApi;
  const setCurrent = (next: BookCastAdmin) => {
    current = structuredClone(next);
  };
  return {
    api,
    adminSaveBookCastBinding,
    adminSaveBookCastFallback,
    adminPublishBookCast,
    setCurrent,
  };
}

const roots: Array<{ root: Root; container: HTMLElement }> = [];

async function renderCast(
  api: PrivateBookshelfApi,
  onRegenerate?: (characterId: string | null) => void,
) {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  roots.push({ root, container });
  flushSync(() => root.render(<AdminBookCast api={api} book={book} onRegenerate={onRegenerate} />));
  await findByRole(container, 'heading', { name: '角色配音' });
  return { container, row: getByRole(container, 'group', { name: '林舟' }) };
}

async function chooseVoice(
  container: HTMLElement,
  role: string,
  query: string,
  optionName: RegExp,
  expected: string,
) {
  fireEvent.click(getByRole(container, 'button', { name: `${role}的音色` }));
  const input = await findByRole(document.body, 'combobox', { name: `搜索${role}的音色` });
  fireEvent.change(input, { target: { value: query } });
  const option = await findByRole(document.body, 'option', { name: optionName });
  fireEvent.mouseDown(option);
  await waitFor(() =>
    expect(getByRole(container, 'button', { name: `${role}的音色` }).textContent).toContain(
      expected,
    ),
  );
}

afterEach(() => {
  for (const { root, container } of roots.splice(0)) {
    flushSync(() => root.unmount());
    container.remove();
  }
  document.body.innerHTML = '';
});

describe('AdminBookCast row workflow', () => {
  test('paginates roles after searching them and keeps narration on every page', async () => {
    const extra = Array.from({ length: 32 }, (_, index) => ({
      ...characters[1]!, id: `role-${index + 1}`, name: `船员${index + 1}`, aliases: [`编号${index + 1}`],
    }));
    const { api } = makeApi(cast({ characters: [...characters, ...extra] }));
    const { container } = await renderCast(api);
    const list = within(container);
    expect(list.getByRole('group', { name: '旁白' })).toBeTruthy();
    expect(list.queryByRole('group', { name: '船员32' })).toBeNull();
    fireEvent.click(list.getByRole('button', { name: '下一页' }));
    expect(await list.findByRole('group', { name: '船员32' })).toBeTruthy();
    expect(list.queryByRole('group', { name: '林舟' })).toBeNull();
    expect(list.getByRole('group', { name: '旁白' })).toBeTruthy();
    const search = list.getByRole('searchbox', { name: '搜索角色' });
    fireEvent.change(search, { target: { value: '编号32' } });
    await waitFor(() => expect(list.queryByRole('button', { name: '下一页' })).toBeNull());
    expect(list.getByRole('group', { name: '船员32' })).toBeTruthy();
    fireEvent.change(search, { target: { value: '' } });
    expect(await list.findByRole('group', { name: '林舟' })).toBeTruthy();
  });

  test('displays saving inside the picker, guards repeated clicks and keeps the selected voice on failure', async () => {
    const pending = Promise.withResolvers<BookCastAdmin>();
    const { api, adminSaveBookCastBinding } = makeApi(cast(), { onBinding: () => pending.promise });
    const { container, row } = await renderCast(api);
    await chooseVoice(container, '林舟', '长河', /长河/, '长河');
    const picker = within(screen.getByRole('region', { name: '为林舟选择音色' }));
    const save = picker.getByRole('button', { name: '保存给林舟' });
    flushSync(() => {
      fireEvent.click(save);
      fireEvent.click(save);
    });
    const saving = picker.getByRole('button', { name: '正在保存…' });
    expect(saving).toHaveProperty('disabled', true);
    expect(saving.getAttribute('aria-busy')).toBe('true');
    expect(adminSaveBookCastBinding).toHaveBeenCalledTimes(1);
    pending.reject(new Error('network failure'));
    expect((await picker.findByRole('alert')).textContent).toContain('保存配音未完成');
    expect(picker.getByRole('button', { name: '保存给林舟' })).toHaveProperty('disabled', false);
    expect(within(row).getByRole('button', { name: '林舟的音色' }).textContent).toContain('长河');
  });

  test('keeps long alias lists out of the row and still searches every alias', async () => {
    const data = cast();
    const aliases = Array.from({ length: 55 }, (_, i) => '曾用名' + (i + 1));
    data.characters = characters.map((role) => role.id === 'lin' ? { ...role, aliases } : role);
    const { api } = makeApi(data);
    const { row, container } = await renderCast(api);
    expect(row.textContent).toContain('55 个别名');
    expect(row.textContent).not.toContain('曾用名');
    fireEvent.change(getByRole(container, 'searchbox', { name: '搜索角色' }), { target: { value: '曾用名55' } });
    expect(getByRole(container, 'group', { name: '林舟' })).toBe(row);
    expect(within(container).queryByRole('group', { name: '小秋' })).toBeNull();
    fireEvent.click(within(row).getByRole('button', { name: '林舟的音色' }));
    const expand = await findByRole(document.body, 'button', { name: '查看全部 55 个别名' });
    expect(within(document.body).queryByText('曾用名55')).toBeNull();
    fireEvent.click(expand);
    expect((await findByRole(document.body, 'list', { name: '全部别名' })).children).toHaveLength(55);
    fireEvent.click(expand);
    await waitFor(() => expect(within(document.body).queryByText('曾用名55')).toBeNull());
  });

  test('searches voices and auditions a sibling button without selecting it', async () => {
    const { api, adminSaveBookCastBinding } = makeApi(cast());
    const { row } = await renderCast(api);
    fireEvent.click(within(row).getByRole('button', { name: '林舟的音色' }));
    const input = await findByRole(document.body, 'combobox', { name: '搜索林舟的音色' });
    fireEvent.change(input, { target: { value: '长河' } });
    const option = await findByRole(document.body, 'option', { name: /长河/ });
    fireEvent.pointerMove(option);
    fireEvent.pointerEnter(option);
    expect(within(row).getByRole('button', { name: '林舟的音色' }).textContent).toContain('闻舟');
    expect(within(row).queryByRole('button', { name: '保存林舟的配音' })).toBeNull();

    fireEvent.pointerDown(getByRole(document.body, 'button', { name: '试听候选 · 长河' }));
    await findByRole(document.body, 'heading', { name: '试听 · 林舟' });
    expect(api.adminBookCastPreviewSample).toHaveBeenCalledWith(
      book.id,
      'lin',
      expect.any(AbortSignal),
    );
    expect(api.adminPreviewBookCast).not.toHaveBeenCalled();
    expect(within(row).getByRole('button', { name: '林舟的音色' }).textContent).toContain('闻舟');
    expect(adminSaveBookCastBinding).not.toHaveBeenCalled();

    const preview = getByRole(document.body, 'button', { name: '试听' }) as HTMLButtonElement;
    await waitFor(() => expect(preview.disabled).toBe(false));
    fireEvent.click(preview);
    await waitFor(() =>
      expect(api.adminPreviewBookCast).toHaveBeenCalledWith(
        book.id,
        {
          voice_id: 'v-long',
          character_id: 'lin',
          text: '傍晚之前，我会把这封信送到灯塔。',
        },
        expect.any(AbortSignal),
      ),
    );
    fireEvent.click(getByRole(document.body, 'button', { name: '关闭' }));
    await waitFor(() =>
      expect(queryByRole(document.body, 'heading', { name: '试听 · 林舟' })).toBeNull(),
    );
  });

  test('selects a voice with search and keyboard, then saves only that row', async () => {
    const { api, adminSaveBookCastBinding } = makeApi(cast());
    const { container, row } = await renderCast(api);
    expect(within(row).getByRole('link', { name: '重生成林舟的音频' })).toBeTruthy();

    fireEvent.click(within(row).getByRole('button', { name: '林舟的音色' }));
    const input = await findByRole(document.body, 'combobox', { name: '搜索林舟的音色' });
    fireEvent.change(input, { target: { value: '长河' } });
    await findByRole(document.body, 'option', { name: /长河/ });
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() =>
      expect(within(row).getByRole('button', { name: '保存林舟的配音' })).toBeTruthy(),
    );
    const qiu = getByRole(container, 'group', { name: '小秋' });
    expect(within(qiu).queryByRole('button', { name: /保存/ })).toBeNull();
    expect(within(row).queryByRole('link', { name: '重生成林舟的音频' })).toBeNull();
    expect(within(row).getByRole('button', { name: '林舟的音色' }).textContent).toContain('长河');

    fireEvent.click(within(row).getByRole('button', { name: '保存林舟的配音' }));
    await waitFor(() =>
      expect(adminSaveBookCastBinding).toHaveBeenCalledWith(book.id, {
        content_version: 3,
        analysis_revision_id: 'analysis-1',
        expected_revision_id: 'cast-1',
        character_id: 'lin',
        voice_id: 'v-long',
      }),
    );
    await waitFor(() =>
      expect(within(row).queryByRole('button', { name: '保存林舟的配音' })).toBeNull(),
    );
    expect(within(row).getByRole('link', { name: '重生成林舟的音频' })).toBeTruthy();
    expect(screen.getByText(/林舟的配音已保存/)).toBeTruthy();
  });

  test('keeps other unsaved rows and this row edit on a revision conflict', async () => {
    const apiState = makeApi(cast(), {
      onBinding: async () => {
        throw new ApiError(409, 'conflict', 'cast_changed');
      },
    });
    const { container, row } = await renderCast(apiState.api);
    await chooseVoice(container, '林舟', '长河', /长河/, '长河');
    await chooseVoice(container, '小秋', '晚晴', /晚晴/, '晚晴');
    const qiu = getByRole(container, 'group', { name: '小秋' });
    expect(within(qiu).getByRole('button', { name: '小秋的音色' }).textContent).toContain('晚晴');
    expect(within(qiu).getByRole('button', { name: '保存小秋的配音' })).toBeTruthy();

    fireEvent.click(within(row).getByRole('button', { name: '保存林舟的配音' }));
    expect((await within(row).findByRole('alert')).textContent).toMatch(/其他管理员更新/);
    expect(within(row).getByRole('button', { name: '保存林舟的配音' })).toBeTruthy();
    expect(within(row).getByRole('button', { name: '林舟的音色' }).textContent).toContain('长河');
    expect(within(qiu).getByRole('button', { name: '小秋的音色' }).textContent).toContain('晚晴');
    expect(within(qiu).getByRole('button', { name: '保存小秋的配音' })).toBeTruthy();
    expect(apiState.adminSaveBookCastBinding).toHaveBeenCalledTimes(1);
  });

  test('saves the first narration as a draft and publishes it with the enable confirmation', async () => {
    const initial = cast({
      cast_revision_id: null,
      ready: false,
      reason: 'cast_not_published',
      published: undefined,
      draft: undefined,
      outdated_voice_roles: [],
    });
    const state = makeApi(initial);
    const { container } = await renderCast(state.api);
    await chooseVoice(container, '旁白', '青原', /青原/, '青原');
    const save = await findByRole(container, 'button', { name: '保存旁白的配音' });
    fireEvent.click(save);
    await waitFor(() =>
      expect(state.adminSaveBookCastBinding).toHaveBeenCalledWith(book.id, {
        content_version: 3,
        analysis_revision_id: 'analysis-1',
        expected_revision_id: null,
        character_id: null,
        voice_id: 'v-narr',
      }),
    );
    const enable = await findByRole(container, 'button', { name: '启用分角色朗读' });
    await waitFor(() => expect((enable as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(enable);
    await findByRole(document.body, 'heading', { name: '启用分角色朗读' });
    fireEvent.click(getByRole(document.body, 'button', { name: '确认启用' }));
    await waitFor(() =>
      expect(state.adminPublishBookCast).toHaveBeenCalledWith(book.id, 'revision-1'),
    );
    await findByText(container, /分角色朗读已启用/);
  });

  test('refreshes the expected revision after conflict and keeps both row edits', async () => {
    let calls = 0;
    const initial = cast();
    const state = makeApi(initial, {
      onBinding: async (input, current) => {
        calls += 1;
        if (calls === 1) throw new ApiError(409, 'conflict', 'cast_changed');
        return applyBinding(current, input, 'revision-2');
      },
    });
    const { container, row } = await renderCast(state.api);
    await chooseVoice(container, '林舟', '长河', /长河/, '长河');
    await chooseVoice(container, '小秋', '晚晴', /晚晴/, '晚晴');
    state.setCurrent(
      cast({
        cast_revision_id: 'cast-2',
        published: { ...initial.published!, id: 'cast-2' },
      }),
    );

    fireEvent.click(within(row).getByRole('button', { name: '保存林舟的配音' }));
    expect((await within(row).findByRole('alert')).textContent).toMatch(/已读取最新绑定/);
    expect(state.adminSaveBookCastBinding).toHaveBeenCalledTimes(1);
    expect(within(row).getByRole('button', { name: '保存林舟的配音' })).toBeTruthy();
    expect(
      within(screen.getByRole('group', { name: '小秋' })).getByRole('button', {
        name: '保存小秋的配音',
      }),
    ).toBeTruthy();

    fireEvent.click(within(row).getByRole('button', { name: '保存林舟的配音' }));
    await waitFor(() =>
      expect(state.adminSaveBookCastBinding).toHaveBeenLastCalledWith(book.id, {
        content_version: 3,
        analysis_revision_id: 'analysis-1',
        expected_revision_id: 'cast-2',
        character_id: 'lin',
        voice_id: 'v-long',
      }),
    );
    expect(state.adminSaveBookCastBinding).toHaveBeenCalledTimes(2);
  });

  test('saves fallback through the dedicated method without clearing dirty rows', async () => {
    const state = makeApi(cast());
    const { container, row } = await renderCast(state.api);
    await chooseVoice(container, '林舟', '长河', /长河/, '长河');
    const summary = container.querySelectorAll('summary')[0];
    expect(summary).toBeTruthy();
    fireEvent.click(summary!);
    fireEvent.click(getByRole(container, 'radio', { name: /保持原声/ }));
    fireEvent.click(await findByRole(container, 'button', { name: '保存换声设置' }));
    await waitFor(() =>
      expect(state.adminSaveBookCastFallback).toHaveBeenCalledWith(book.id, {
        content_version: 3,
        analysis_revision_id: 'analysis-1',
        expected_revision_id: 'cast-1',
        fallback: 'hold',
      }),
    );
    expect(within(row).getByRole('button', { name: '保存林舟的配音' })).toBeTruthy();
  });

  test('calls the regenerate route target only from the outdated action', async () => {
    const onRegenerate = vi.fn();
    const { api } = makeApi(cast({ outdated_voice_roles: [null, 'lin'] }));
    const { container } = await renderCast(api, onRegenerate);
    fireEvent.click(await findByRole(container, 'button', { name: '重生成林舟的音频' }));
    expect(onRegenerate).toHaveBeenCalledWith('lin');
    fireEvent.click(getByRole(container, 'button', { name: '重生成旁白的音频' }));
    expect(onRegenerate).toHaveBeenLastCalledWith(null);
  });
});
