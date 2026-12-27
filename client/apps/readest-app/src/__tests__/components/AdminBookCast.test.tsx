import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { AdminBookCast } from '@/components/privateBookshelf/AdminBookCast';
import { ApiError, type AdminBook, type BookCastAdmin, type BookCastBindingInput, type PrivateBookshelfApi } from '@/services/privateBookshelf';
import type { RoleRecordingsRequest } from '@/services/privateBookshelf/adminRoleRecordings';
import type { ChapterMedia } from '@/services/privateBookshelf/adminChapterMedia';

const book = { id: 'book/1', title: '雾港来信' } as AdminBook;
const characters: BookCastAdmin['characters'] = [
  { id: 'lin', name: '林舟', aliases: ['阿舟', 'Lin Zhou'], age: null, gender: 'male', personality: ['谨慎'] },
  { id: 'qiu', name: '小秋', aliases: ['秋秋'], age: '16', gender: 'female', personality: [] },
];
const voices = [
  { id: 'narr', label: '青原', language: 'zh-CN', kind: 'voice' as const, provider: 'qwen' },
  { id: 'lin-v', label: '闻舟', language: 'zh-CN', kind: 'voice' as const, provider: 'fish' },
  { id: 'new', label: '长河', language: 'zh-CN', kind: 'voice' as const, provider: 'azure' },
  { id: 'group', label: '海棠', language: 'zh-CN', kind: 'group' as const, provider: 'group' },
];
function cast(overrides: Partial<BookCastAdmin> = {}): BookCastAdmin {
  return {
    book_id: book.id, content_version: 3, analysis_revision_id: 'analysis-1', cast_revision_id: 'cast-1',
    ready: true, reason: null, characters, voice_options: voices, outdated_voice_roles: ['lin'],
    published: { id: 'cast-1', content_version: 3, analysis_revision_id: 'analysis-1', narration_voice_id: 'narr',
      assignments: [{ character_id: 'lin', voice_id: 'lin-v' }, { character_id: 'qiu', voice_id: null }],
      fallback: 'sentence', updated_at: '', stale_reason: null }, ...overrides,
  };
}
function setup(initial = cast()) {
  let current = structuredClone(initial);
  const adminBookCast = vi.fn(async () => structuredClone(current));
  const binding = vi.fn(async (_book: string, input: BookCastBindingInput) => {
    const base = current.published ?? current.draft;
    const assignments = [...(base?.assignments ?? [])].filter(({ character_id }) => character_id !== input.character_id);
    if (input.character_id !== null) assignments.push({ character_id: input.character_id, voice_id: input.voice_id });
    const next = { id: 'cast-2', content_version: 3, analysis_revision_id: 'analysis-1',
      narration_voice_id: input.character_id === null ? input.voice_id! : base!.narration_voice_id,
      assignments, fallback: 'sentence' as const, updated_at: '', stale_reason: null };
    current = current.published ? { ...current, published: next, cast_revision_id: next.id } : { ...current, draft: next };
    return structuredClone(current);
  });
  const preview = vi.fn(async (_book: string, request: RoleRecordingsRequest) => ({ diff_id: request.scope, expires_at: Date.now() + 60000,
    chapter_count: request.scope === 'chapter' ? 1 : 2, segment_count: 4, estimated_chars: 100, estimates: [], unknown_estimates: 0, same_voice_count: 0 }));
  const execute = vi.fn(async () => ({ job_id: 'job/1', cast_revision_id: 'cast-2', binding_saved: true }));
  const api = {
    adminBookCast, adminSaveBookCastBinding: binding,
    adminBookCastPreviewSample: vi.fn(async () => ({ text: '同一句台词', source: 'dialogue' })),
    adminPreviewBookCast: vi.fn(async () => new Blob(['preview'], { type: 'audio/mpeg' })),
    adminRoleRecordings: { preview, execute },
    adminAudioJob: vi.fn(async () => ({ status: 'queued' })),
    adminAiJobs: vi.fn(async () => [{ id: 'analysis-job', current: true, contentVersion: 3, status: 'ready', completedChapters: 3, totalChapters: 3 }]),
    adminAiJobStatus: vi.fn(async () => ({ latestRevisionId: 'analysis-1', publishedRevisionId: 'analysis-1' })),
    adminSaveAiResult: vi.fn(async (_id: string, input: { patch: { characters: { id: string; aliases?: string[]; mergeInto?: string }[] } }) => {
      const patch = input.patch.characters[0]!;
      current = { ...current, analysis_revision_id: 'analysis-2', characters: current.characters.flatMap((role) =>
        role.id !== patch.id ? [role] : patch.mergeInto ? [] : [{ ...role, aliases: patch.aliases! }]) };
      return { characters: current.characters };
    }),
    adminPublishBookCast: vi.fn(async () => {
      current = { ...current, draft: undefined, published: current.draft, cast_revision_id: current.draft!.id, ready: true };
      return structuredClone(current);
    }),
    adminVoiceTags: vi.fn(async () => ({ tags: [], effective: [], inherited: [], added: [], removed: [], revision: 'tags' })),
    adminVoiceGroups: vi.fn(async () => [{ id: 'group', members: [{ voice_id: 'new' }] }]),
    adminChapterMedia: { detail: vi.fn(async () => ({ roles: [{ character_id: 'lin', actual_voice_ids: ['lin-v'] }], clips: [] })) },
  } as unknown as PrivateBookshelfApi;
  return { api, binding, preview, execute, adminBookCast };
}
beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); window.history.replaceState(null, '', '/'); });

async function selectVoice(group = false) {
  const picker = within(await screen.findByRole('dialog', { name: '为林舟选择音色' }));
  if (group) {
    expect(picker.queryByRole('option', { name: /海棠/ })).toBeNull();
    fireEvent.click(picker.getByRole('button', { name: '绑定音色组' }));
  }
  fireEvent.mouseDown(await picker.findByRole('option', { name: group ? /海棠/ : /长河/ }));
  return within(await screen.findByRole('dialog', { name: '林舟换声' }));
}

test('stock return target survives a trip through narration detail and ignores the current hash', async () => {
  const { api } = setup();
  window.history.replaceState(null, '', '#books/book%2F1/cast/stock');
  render(<AdminBookCast api={api} book={book} returnTo='stock' />);
  expect(screen.getByRole('link', { name: '返回章节列表' })).toHaveProperty('hash', '#books/book%2F1/chapters');
  fireEvent.click(await screen.findByRole('button', { name: '旁白详情' }));
  expect(screen.getByRole('heading', { name: '旁白' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: '别名与合并' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '全部人物与配音' }));
  expect(await screen.findByRole('link', { name: '返回章节列表' })).toHaveProperty('hash', '#books/book%2F1/chapters');
});

test('chapter list deduplicates stable IDs in first appearance order, excludes narration, and opens shared detail', async () => {
  const { api } = setup();
  render(<AdminBookCast api={api} book={book} chapterOrdinal={1} chapterCharacters={['qiu', 'lin', 'qiu', 'missing', 'lin']} />);
  await screen.findByRole('group', { name: '林舟' });
  const rows = screen.getAllByRole('group');
  expect(rows.map((row) => row.getAttribute('aria-label'))).toEqual(['小秋', '林舟']);
  expect(screen.queryByRole('group', { name: '旁白' })).toBeNull();
  expect(screen.getByRole('link', { name: '全书人物与配音' })).toHaveProperty('hash', '#books/book%2F1/cast/1');
  expect(screen.queryByRole('searchbox', { name: '搜索角色' })).toBeNull();
  expect(screen.queryByRole('button', { name: '刷新' })).toBeNull();
  expect(screen.getByRole('heading', { name: '本章角色' }).closest('section')?.classList.contains('pbs-admin-panel')).toBe(false);
  const trigger = screen.getByRole('button', { name: '林舟详情' });
  trigger.focus(); fireEvent.click(trigger);
  const detail = within(await screen.findByRole('region', { name: '林舟' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByRole('group', { name: '小秋' })).toBeNull();
  await detail.findByText('本章已录音色 闻舟');
  expect(detail.getByText('其他章节仍使用旧配音')).toBeTruthy();
  expect(detail.queryByRole('button', { name: '更新已有录音' })).toBeNull();
  expect(detail.getByRole('button', { name: '人物标签' })).toBeTruthy();
  fireEvent.click(detail.getByRole('button', { name: '返回本章角色' }));
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: '林舟详情' })));
  expect(api.adminPreviewBookCast).not.toHaveBeenCalled();
});

test('only the chapter with a different recording shows the old voice, including mixed recordings and narration fallback', async () => {
  const { api } = setup();
  vi.mocked(api.adminChapterMedia.detail).mockImplementation(async (_, ordinal) => ({
    content_version: 3, chapter_ordinal: ordinal, roles: [
      { character_id: 'lin', name: '林舟', voice_id: 'lin-v', actual_voice_ids: ordinal === 1 ? ['lin-v'] : ['lin-v', 'new'] },
      { character_id: 'qiu', name: '小秋', voice_id: 'narr', actual_voice_ids: ['narr'] },
    ],
  } as ChapterMedia));
  const chapter = (ordinal: number) => <AdminBookCast api={api} book={book} chapterOrdinal={ordinal} chapterCharacters={['lin', 'qiu']} />;
  const view = render(chapter(1));
  await screen.findByText('本章已用闻舟');
  expect(screen.queryByText(/录音待更新|录音仍用/)).toBeNull();
  view.rerender(chapter(2));
  expect(await screen.findByText('录音仍用长河')).toBeTruthy();
  expect(within(screen.getByRole('group', { name: '小秋' })).queryByText(/录音仍用/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '林舟详情' }));
  expect(screen.getByText('本章已录音色 闻舟、长河')).toBeTruthy();
  expect(screen.getByText('录音仍用长河')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '更新已有录音' }));
  await screen.findByRole('dialog', { name: '林舟 · 换声后更新录音' });
  expect(screen.queryByText(/所选录音已使用当前音色/)).toBeNull();
  expect(api.adminChapterMedia.detail).toHaveBeenCalledTimes(2);
});

test('a routed group member is valid even when another chapter has old recordings', async () => {
  const { api } = setup(cast({ published: { ...cast().published!, assignments: [{ character_id: 'lin', voice_id: 'group' }] } }));
  vi.mocked(api.adminChapterMedia.detail).mockResolvedValue({ roles: [
    { character_id: 'lin', name: '林舟', voice_id: 'group', actual_voice_ids: ['new'] },
  ] } as ChapterMedia);
  render(<AdminBookCast api={api} book={book} chapterOrdinal={1} chapterCharacters={['lin']} />);
  fireEvent.click(await screen.findByRole('button', { name: '林舟详情' }));
  expect(await screen.findByText('本章已录音色 长河')).toBeTruthy();
  expect(screen.getByText('海棠（音色组）')).toBeTruthy();
  expect(screen.queryByText(/录音仍用/)).toBeNull();
  expect(screen.queryByRole('button', { name: '更新已有录音' })).toBeNull();
});

test('unavailable chapter media never falls back to a book-wide stale flag', async () => {
  const { api } = setup();
  vi.mocked(api.adminChapterMedia.detail).mockRejectedValueOnce(new Error('offline'));
  render(<AdminBookCast api={api} book={book} chapterOrdinal={1} chapterCharacters={['lin']} />);
  fireEvent.click(await screen.findByRole('button', { name: '林舟详情' }));
  await screen.findByText('本章录音暂时无法读取');
  expect(screen.queryByText(/录音仍用|录音待更新|其他章节仍使用/)).toBeNull();
});

test('longer chapter lists retain search and refresh controls', async () => {
  const roles = Array.from({ length: 7 }, (_, index) => ({ ...characters[0]!, id: `role-${index}`, name: `船员${index}` }));
  const { api } = setup(cast({ characters: roles }));
  render(<AdminBookCast api={api} book={book} chapterOrdinal={1} chapterCharacters={roles.map(({ id }) => id)} />);
  await screen.findByRole('group', { name: '船员6' });
  expect(screen.getByRole('button', { name: '刷新' })).toBeTruthy();
  expect(screen.getByRole('link', { name: '全书人物与配音' })).toHaveProperty('hash', '#books/book%2F1/cast/1');
  fireEvent.change(screen.getByRole('searchbox', { name: '搜索角色' }), { target: { value: '船员6' } });
  expect(screen.getAllByRole('group')).toHaveLength(1);
});

test('a stale chapter cast links to the full book with its chapter source', async () => {
  const { api } = setup(cast({ published: { ...cast().published!, stale_reason: 'analysis_changed' } }));
  render(<AdminBookCast api={api} book={book} chapterOrdinal={2} chapterCharacters={['lin']} />);
  expect(await screen.findByText(/正文或人物分析已更新/)).toBeTruthy();
  expect(screen.getByRole('link', { name: '全书人物与配音' })).toHaveProperty('hash', '#books/book%2F1/cast/2');
});

test('row audition stays in place and switching roles aborts the previous request', async () => {
  const state = setup();
  const requests: AbortSignal[] = [];
  vi.mocked(state.api.adminPreviewBookCast).mockImplementation(async (_book, _input, signal) => {
    requests.push(signal!);
    return new Promise<Blob>(() => {});
  });
  render(<AdminBookCast api={state.api} book={book} chapterOrdinal={1} chapterCharacters={['lin', 'qiu']} />);
  fireEvent.click(await screen.findByRole('button', { name: '试听林舟' }));
  await waitFor(() => expect(requests).toHaveLength(1));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(within(screen.getByRole('group', { name: '林舟' })).getByRole('button', { name: '停止试听林舟' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '试听小秋' }));
  await waitFor(() => expect(requests).toHaveLength(2));
  expect(requests[0]?.aborted).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: '停止试听小秋' }));
  expect(requests[1]?.aborted).toBe(true);
  expect(state.binding).not.toHaveBeenCalled();
});

test('distinguishes missing analysis from an analyzed chapter with no speakers', async () => {
  const { api } = setup();
  const view = render(<AdminBookCast api={api} book={book} chapterOrdinal={1} />);
  expect(await screen.findByText(/本章尚无可用的人物分析/)).toBeTruthy();
  view.rerender(<AdminBookCast api={api} book={book} chapterOrdinal={2} chapterCharacters={[]} />);
  expect(await screen.findByText('本章已分析，暂无人物发言。')).toBeTruthy();
  expect(api.adminPreviewBookCast).not.toHaveBeenCalled();
});

test('full book searches hidden aliases and cancellation makes no binding or recording writes', async () => {
  const state = setup();
  render(<AdminBookCast api={state.api} book={book} />);
  await screen.findByRole('group', { name: '旁白' });
  fireEvent.change(screen.getByRole('searchbox', { name: '搜索角色' }), { target: { value: 'Lin Zhou' } });
  const row = within(screen.getByRole('group', { name: '林舟' }));
  expect(row.getByText(/Lin Zhou 等 2 个别名/)).toBeTruthy();
  expect(screen.queryByRole('group', { name: '小秋' })).toBeNull();
  fireEvent.click(row.getByRole('button', { name: '为林舟换声' }));
  const confirm = await selectVoice();
  fireEvent.click(confirm.getByRole('button', { name: '重新选声' }));
  const picker = within(await screen.findByRole('dialog', { name: '为林舟选择音色' }));
  fireEvent.click(picker.getByRole('button', { name: '取消' }));
  expect(state.binding).not.toHaveBeenCalled();
  expect(state.execute).not.toHaveBeenCalled();
  expect(screen.getByRole('searchbox', { name: '搜索角色' })).toHaveProperty('value', 'Lin Zhou');
  expect(row.getByText(/闻舟/)).toBeTruthy();
});

test('search combines voice, character traits and effective tag synonyms, then restores the query after editing', async () => {
  const { api } = setup();
  const tags = [
    { id: 'soft', name: '温柔', aliases: ['柔和'], category: '风格', builtin: true, required: false },
    { id: 'bright', name: '明快', aliases: [], category: '风格', builtin: true, required: false },
  ];
  const snapshot = { tags, effective: ['soft'], inherited: ['soft'], added: [], removed: [], revision: 'tags' };
  vi.mocked(api.adminVoiceTags).mockImplementation(async (target) => target.id === 'qiu' ? snapshot : { ...snapshot, effective: [], inherited: [] });
  api.adminSaveVoiceTagBindings = vi.fn(async () => ({ ...snapshot, effective: ['bright'], added: ['bright'], removed: ['soft'] }));
  render(<AdminBookCast api={api} book={book} />);
  await screen.findByRole('group', { name: '旁白' });
  const search = screen.getByPlaceholderText('搜索人物、别名、音色或标签');
  fireEvent.change(search, { target: { value: '闻舟 谨慎' } });
  expect(screen.getAllByRole('group')).toHaveLength(1);
  expect(screen.getByRole('group', { name: '林舟' })).toBeTruthy();
  fireEvent.change(search, { target: { value: '青原 柔和' } });
  await screen.findByRole('group', { name: '小秋' });
  expect(screen.getAllByRole('group')).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: '小秋详情' }));
  fireEvent.click(screen.getByRole('button', { name: '人物标签' }));
  expect(screen.getByRole('heading', { name: '小秋的人物标签' })).toBeTruthy();
  fireEvent.click(await screen.findByRole('button', { name: '温柔', pressed: true }));
  fireEvent.click(screen.getByRole('button', { name: '明快' }));
  expect(api.adminSaveVoiceTagBindings).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '保存人物标签' }));
  await screen.findByRole('heading', { name: '小秋' });
  expect(api.adminSaveVoiceTagBindings).toHaveBeenCalledWith({ target: { kind: 'character', id: 'qiu', book_id: book.id, analysis_revision_id: 'analysis-1' },
    added: ['bright'], removed: ['soft'], revision: 'tags' });
  expect(screen.getByText('明快')).toBeTruthy();
  window.history.back();
  expect(await screen.findByRole('searchbox', { name: '搜索角色' })).toHaveProperty('value', '青原 柔和');
  expect(screen.queryByRole('group', { name: '小秋' })).toBeNull();
});

test('automatic matching shows a searchable comparison without narrowing the set of saved assignments', async () => {
  const { api, binding } = setup(cast({ published: { ...cast().published!, assignments: [] }, suggested: {
    ...cast().published!, assignments: [{ character_id: 'lin', voice_id: 'lin-v' }, { character_id: 'qiu', voice_id: 'new' }],
  } }));
  render(<AdminBookCast api={api} book={book} />);
  fireEvent.click(await screen.findByRole('button', { name: '自动匹配' }));
  expect(screen.getByRole('heading', { name: '自动匹配' })).toBeTruthy();
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: '长河' } });
  expect(screen.getByText(/→ 长河/)).toBeTruthy();
  expect(screen.queryByRole('group', { name: '林舟' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '确认全书配音' }));
  await screen.findByRole('heading', { name: '人物与配音' });
  expect(binding.mock.calls.map(([, input]) => input.character_id)).toEqual(['lin', 'qiu']);
});

test('browser back closes the confirmation and then the picker without leaving the role page', async () => {
  const state = setup();
  const route = window.location.href;
  render(<AdminBookCast api={state.api} book={book} chapterOrdinal={1} chapterCharacters={['lin']} />);
  fireEvent.click(await screen.findByRole('button', { name: '为林舟换声' }));
  await selectVoice();
  window.history.back();
  await screen.findByRole('dialog', { name: '为林舟选择音色' });
  expect(window.location.href).toBe(route);
  window.history.back();
  await waitFor(() => {
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(window.history.state?.pbsRoleDialog).toBeUndefined();
  });
  expect(window.location.href).toBe(route);
  expect(state.binding).not.toHaveBeenCalled();
  expect(state.execute).not.toHaveBeenCalled();
});

test('future only saves the selected assignment, returns from role detail and shows the recording difference', async () => {
  const state = setup();
  const origin = '#books/book%2F1/chapters/1/roles';
  window.history.replaceState(null, '', origin);
  render(<AdminBookCast api={state.api} book={book} chapterOrdinal={1} chapterCharacters={['lin', 'qiu']} />);
  fireEvent.click(await screen.findByRole('button', { name: '林舟详情' }));
  fireEvent.click(screen.getByRole('button', { name: '换声试听' }));
  const confirm = await selectVoice(true);
  expect(confirm.getByText(/闻舟 → 海棠/)).toBeTruthy();
  fireEvent.click(confirm.getByRole('button', { name: '保存配音，不重录' }));
  await screen.findByText(/林舟的配音已保存/);
  expect(state.binding).toHaveBeenCalledWith(book.id, { content_version: 3, analysis_revision_id: 'analysis-1', expected_revision_id: 'cast-1', character_id: 'lin', voice_id: 'group' });
  expect(state.execute).not.toHaveBeenCalled();
  const row = within(await screen.findByRole('group', { name: '林舟' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(window.location.hash).toBe(origin);
  expect(row.getByText('海棠（音色组）')).toBeTruthy();
  expect(await row.findByText('录音仍用闻舟')).toBeTruthy();
  expect(within(screen.getByRole('group', { name: '小秋' })).getByText('使用旁白 · 青原')).toBeTruthy();
});

test.each(['future', 'chapter'] as const)('returns from full-book casting to the source chapter after %s', async (scope) => {
  const state = setup();
  window.history.replaceState(null, '', '#books/book%2F1/cast/100');
  render(<AdminBookCast api={state.api} book={book} returnTo={100} />);
  fireEvent.click(await screen.findByRole('button', { name: '林舟详情' }));
  fireEvent.click(screen.getByRole('button', { name: '换声试听' }));
  const confirm = await selectVoice();
  await confirm.findByText('共 1 章');
  expect(state.preview).toHaveBeenCalledWith(book.id, {
    expected_cast_revision_id: 'cast-1', scope: 'chapter', chapter_ordinal: 100, character_id: 'lin', voice_id: 'new',
  }, expect.any(AbortSignal));
  if (scope === 'future') {
    fireEvent.click(confirm.getByRole('button', { name: '保存配音，不重录' }));
    await waitFor(() => expect(state.binding).toHaveBeenCalledWith(book.id, {
      content_version: 3, analysis_revision_id: 'analysis-1', expected_revision_id: 'cast-1', character_id: 'lin', voice_id: 'new',
    }));
    expect(state.execute).not.toHaveBeenCalled();
  } else {
    fireEvent.click(confirm.getByRole('radio', { name: '仅重录本章' }));
    fireEvent.click(confirm.getByRole('button', { name: '确认换声重录 1 章' }));
    await waitFor(() => expect(state.execute).toHaveBeenCalledWith(book.id, { diff_id: 'chapter', confirm: true }));
    expect(state.binding).not.toHaveBeenCalled();
  }
  await waitFor(() => expect(window.location.hash).toBe('#books/book%2F1/chapters/100/roles'));
  expect(screen.queryByRole('dialog')).toBeNull();
});

test('confirmed role recording executes once and never separately saves a binding', async () => {
  const state = setup();
  render(<AdminBookCast api={state.api} book={book} chapterOrdinal={100} chapterCharacters={['lin']} />);
  fireEvent.click(await screen.findByRole('button', { name: '林舟详情' }));
  fireEvent.click(await screen.findByRole('button', { name: '换声试听' }));
  const confirm = await selectVoice();
  await confirm.findByText('共 1 章');
  fireEvent.click(confirm.getByRole('radio', { name: '仅重录本章' }));
  fireEvent.click(confirm.getByRole('button', { name: '确认换声重录 1 章' }));
  await screen.findByText(/重录任务已提交/);
  expect(state.execute).toHaveBeenCalledWith(book.id, { diff_id: 'chapter', confirm: true });
  expect(state.binding).not.toHaveBeenCalled();
  expect(state.preview.mock.calls[0]?.[1]).toMatchObject({ chapter_ordinal: 100, character_id: 'lin', voice_id: 'new' });
  await screen.findByRole('group', { name: '林舟' });
  expect(screen.getByRole('link', { name: /林舟 · 录音更新/ }).getAttribute('href')).toContain('job%2F1');
  expect(screen.queryByRole('dialog')).toBeNull();
});

test('detail-origin full book changes return to detail, same-voice recording is in more actions', async () => {
  const state = setup(cast({ outdated_voice_roles: [] }));
  render(<AdminBookCast api={state.api} book={book} />);
  fireEvent.click(await screen.findByRole('button', { name: '林舟详情' }));
  const detail = within(await screen.findByRole('region', { name: '林舟' }));
  fireEvent.click(detail.getByRole('button', { name: '换声试听' }));
  const confirm = await selectVoice();
  fireEvent.click(confirm.getByRole('button', { name: '保存配音，不重录' }));
  await detail.findByText('长河');
  expect(detail.queryByRole('button', { name: '用当前配音重录' })).toBeNull();
  fireEvent.click(detail.getByRole('button', { name: '更多操作' }));
  fireEvent.click(await detail.findByRole('button', { name: '用当前配音重录' }));
  await screen.findByRole('dialog', { name: '林舟 · 用相同音色重录' });
  await waitFor(() => expect(state.preview).toHaveBeenLastCalledWith(book.id, { expected_cast_revision_id: 'cast-2', character_id: 'lin', scope: 'all' }, expect.any(AbortSignal)));
});

test('partial on-demand analysis can save an identity change without waiting for the whole book', async () => {
  const { api } = setup();
  vi.mocked(api.adminAiJobs).mockResolvedValueOnce([{ id: 'analysis-job', current: true, contentVersion: 3,
    status: 'ready', completedChapters: 4, totalChapters: 500 } as Awaited<ReturnType<typeof api.adminAiJobs>>[number]]);
  render(<AdminBookCast api={api} book={book} />);
  fireEvent.click(await screen.findByRole('button', { name: '林舟详情' }));
  fireEvent.click(await screen.findByRole('button', { name: '别名与合并' }));
  const input = await screen.findByRole('textbox', { name: '添加或修改别名' });
  fireEvent.change(input, { target: { value: '临时别名' } });
  const save = screen.getByRole('button', { name: '保存别名' });
  await waitFor(() => expect(save).toHaveProperty('disabled', false));
  fireEvent.click(save);
  await screen.findByText('别名已保存。');
});

test('searches one hundred aliases, edits one, removes one and returns through detail without losing the list', async () => {
  const aliases = Array.from({ length: 100 }, (_, n) => `青舟${n}`);
  const { api } = setup(cast({ characters: [{ ...characters[0]!, aliases }, characters[1]!] }));
  window.history.replaceState(null, '', '#books/book%2F1/cast');
  render(<AdminBookCast api={api} book={book} />);
  fireEvent.change(await screen.findByRole('searchbox', { name: '搜索角色' }), { target: { value: '林舟' } });
  fireEvent.click(screen.getByRole('button', { name: '林舟详情' }));
  fireEvent.click(screen.getByRole('button', { name: '别名与合并' }));
  fireEvent.change(screen.getByRole('searchbox', { name: '搜索别名' }), { target: { value: '青舟97' } });
  fireEvent.click(screen.getByRole('button', { name: '编辑别名青舟97' }));
  const input = screen.getByRole('textbox', { name: '添加或修改别名' });
  expect(input).toHaveProperty('value', '青舟97');
  fireEvent.change(input, { target: { value: 'Old Friend, old friend\nAnother Name' } });
  fireEvent.click(screen.getByRole('button', { name: '移除别名青舟0' }));
  const save = screen.getByRole('button', { name: '保存别名' });
  await waitFor(() => expect(save).toHaveProperty('disabled', false));
  fireEvent.click(save);
  await screen.findByRole('tab', { name: '别名' });
  expect(api.adminSaveAiResult).toHaveBeenCalledWith('analysis-job', { baseRevisionId: 'analysis-1', publish: true,
    expectedCastRevisionId: 'cast-1', expectedDraftRevisionId: null, expectedCompletedChapters: 0,
    patch: { characters: [{ id: 'lin', aliases: [...aliases.slice(1, 97), 'Old Friend', 'Another Name', ...aliases.slice(98)] }], dialogue: [] } });
  fireEvent.click(screen.getByRole('tab', { name: '角色合并' }));
  window.history.back();
  expect(api.adminSaveAiResult).toHaveBeenCalled();
});

test('alias tabs keep unsaved input, prevent conflicts and merge only after explicit confirmation', async () => {
  // An existing third-party alias must not prevent merging in either direction.
  const state = setup(cast({ characters: [...characters, { ...characters[0]!, id: 'other', name: '路人', aliases: ['林舟', '小秋'] }] }));
  render(<AdminBookCast api={state.api} book={book} chapterOrdinal={1} chapterCharacters={['lin', 'qiu', 'lin']} />);
  fireEvent.click(await screen.findByRole('button', { name: '林舟详情' }));
  fireEvent.click(await screen.findByRole('button', { name: '别名与合并' }));
  const aliasDialog = within(await screen.findByRole('region', { name: '林舟' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  const input = aliasDialog.getByRole('textbox', { name: '添加或修改别名' });
  expect(input).toHaveProperty('value', '');
  fireEvent.change(input, { target: { value: 'Lin Zhou, Lin Zhou\n秋秋' } });
  expect(aliasDialog.getByRole('button', { name: '保存别名' })).toHaveProperty('disabled', true);
  expect(aliasDialog.getByRole('alert').textContent).toMatch(/秋秋.*小秋/);
  fireEvent.click(aliasDialog.getByRole('tab', { name: '角色合并' }));
  expect(aliasDialog.getByRole('button', { name: '确认合并人物' })).toHaveProperty('disabled', true);
  fireEvent.click(aliasDialog.getByRole('tab', { name: /^别名$/ }));
  expect(aliasDialog.getByRole('textbox', { name: '添加或修改别名' })).toHaveProperty('value', 'Lin Zhou, Lin Zhou\n秋秋');
  fireEvent.change(aliasDialog.getByRole('textbox', { name: '添加或修改别名' }), { target: { value: '' } });
  // Headless UI ignores duplicate click events until its focus update completes.
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  fireEvent.click(aliasDialog.getByRole('tab', { name: '角色合并' }));
  fireEvent.change(await aliasDialog.findByRole('searchbox', { name: '搜索要保留的人物或别名' }), { target: { value: '秋秋' } });
  fireEvent.click(aliasDialog.getByRole('button', { name: /小秋.*青原/ }));
  expect(aliasDialog.getByText(/林舟和已保存的别名将归入小秋/)).toBeTruthy();
  fireEvent.click(aliasDialog.getByRole('button', { name: '确认合并人物' }));
  const confirm = within(await screen.findByRole('dialog', { name: '确认角色合并' }));
  expect(confirm.getByText(/保留 小秋 的配音/)).toBeTruthy();
  expect(state.api.adminSaveAiResult).not.toHaveBeenCalled();
  fireEvent.click(confirm.getByRole('button', { name: '确认合并' }));
  await screen.findByRole('group', { name: '小秋' });
  expect(state.api.adminSaveAiResult).toHaveBeenCalledWith('analysis-job', { baseRevisionId: 'analysis-1', publish: true,
    expectedCastRevisionId: 'cast-1', expectedDraftRevisionId: null, expectedCompletedChapters: 0,
    patch: { characters: [{ id: 'lin', mergeInto: 'qiu' }], dialogue: [] } });
  await waitFor(() => expect(screen.queryByRole('group', { name: '林舟' })).toBeNull());
  expect(screen.getAllByRole('group', { name: '小秋' })).toHaveLength(1);
});

test('does not silently retry a conflicting binding', async () => {
  const state = setup();
  state.binding.mockRejectedValueOnce(new ApiError(409, 'conflict', 'cast_changed'));
  render(<AdminBookCast api={state.api} book={book} />);
  fireEvent.click(await screen.findByRole('button', { name: '为林舟换声' }));
  const confirm = await selectVoice();
  fireEvent.click(confirm.getByRole('button', { name: '保存配音，不重录' }));
  await confirm.findByRole('alert');
  expect(state.binding).toHaveBeenCalledTimes(1);
  expect(state.execute).not.toHaveBeenCalled();
});
