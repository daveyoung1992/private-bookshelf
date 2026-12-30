import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { AdminChapters } from '@/components/privateBookshelf/AdminChapters';
import { bookViewport } from './adminBookViewport';
import { ApiError, PrivateBookshelfApi, type AdminBook, type BookAudioPage } from '@/services/privateBookshelf';
import type { ChapterClip, ChapterMedia, ChapterQuery } from '@/services/privateBookshelf/adminChapterMedia';

vi.mock('@/components/privateBookshelf/AdminBookCast', () => ({
  AdminBookCast: ({ chapterOrdinal, chapterCharacters }: { chapterOrdinal: number; chapterCharacters: string[] }) =>
    <output data-testid='cast'>{JSON.stringify([chapterOrdinal, chapterCharacters])}</output>,
}));

const book = { id: 'book/一', title: '测试书', format: null, content_version: 1 } as AdminBook;
const root = `#books/${encodeURIComponent(book.id)}`;
const path = `/api/admin/tts/books/${encodeURIComponent(book.id)}/audio`;
function clip(position: number, ready = true): ChapterClip {
  return { id: `clip-${position}`, source: 'text', text: `台词${position}`, position, character_id: 'role-a',
    start: position, end: position + 1, actual_voice_id: 'v1', ready, bytes: 24, duration_ms: 20000,
    audio_path: ready ? `${path}/2/clips/clip-${position}` : null };
}
function page({ q, page = 1, per_page = 32, status }: ChapterQuery = {}): BookAudioPage {
  const total = q || status ? 1 : 2000;
  const offset = (page - 1) * per_page;
  return { page, per_page, total_chapters: 2000, filtered_total: total, content_version: 1, cast_revision_id: 'cast',
    chapters: Array.from({ length: Math.min(total - offset, per_page) }, (_, i) => {
      const ordinal = q || status ? 1500 : offset + i + 1;
      return { chapter_ordinal: ordinal, title: `标题${ordinal}`, status: status || 'partial', segments: 2,
        expected_segments: 3, bytes: 48 };
    }) };
}
function fixture() {
  const role = { character_id: 'role-a', name: '甲', voice_id: 'v1', actual_voice_ids: ['v1'] };
  const media: ChapterMedia = {
    ...page().chapters[1]!, book_id: book.id, content_version: 1, cast_revision_id: 'cast', manifest_id: 'manifest',
    media_revision: 'a'.repeat(64), can_delete: true, clips: [clip(0), clip(1, false), clip(2)],
    analysis: { ready: true, lines: [
      { ...clip(0), expression: { delivery: 'whisper' } }, { ...clip(1), expression: null, character_id: null },
      { ...clip(2), expression: { emotion: 'angry' } },
    ] }, roles: [role, role], analysis_pending_audio: false, analysis_changed: true,
  };
  const list = vi.fn(async (_id: string, query?: ChapterQuery) => page(query));
  const detail = vi.fn(async (_id: string, ordinal: number) => ({ ...media, chapter_ordinal: ordinal, title: `标题${ordinal}` }));
  const getClip = vi.fn(async (_id: string, _ordinal: number, _clip: ChapterClip, _signal?: AbortSignal) => new Blob(['test']));
  const receipt = { chapter_ordinal: 2, status: 'reclaimed' as const, removed_segments: 4, reclaimed_bytes: 1024 };
  const remove = vi.fn(async () => { media.clips = []; media.can_delete = false; media.status = 'reclaimed'; return receipt; });
  const task = vi.fn<PrivateBookshelfApi['getChapterReprocess']>(async () => null);
  const preview = vi.fn(async () => ({ chapters: [{ ordinal: 2, ai_chars: 0, chars: 10, conflict: false }], missing: [], unknown_usage: false }));
  const inventory = vi.fn<PrivateBookshelfApi['getAnalysisInventory']>(async () => ({ active: false, current: [], ready: [], audio: [], analysis: [] }));
  const api = { adminChapterMedia: { list, detail, clip: getClip, remove }, getChapterReprocess: task, getAnalysisInventory: inventory,
    adminBookCast: vi.fn(async () => ({ voice_options: [{ id: 'v1', label: '录音音色' }], characters: [] })),
    previewChapterReprocess: preview, startChapterReprocess: vi.fn(),
  } as unknown as PrivateBookshelfApi;
  return { api, media, list, detail, getClip, remove, preview, task, inventory };
}
function button(name: string) { return screen.getByRole('button', { name }); }
function link(name: string) { return screen.getByRole('link', { name }).getAttribute('href'); }

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

test('deep link, server-side search, filter invalidation and a late response', async () => {
  const { api, list, detail } = fixture();
  render(<AdminChapters api={api} book={book} ordinal={150} tab='audio' />);
  await screen.findByRole('heading', { name: '标题150' });
  expect(list.mock.calls[0]?.[1]).toMatchObject({ page: 3, per_page: 50 });
  expect(screen.getByRole('link', { name: /标题150 部分可播/ }).getAttribute('aria-current')).toBe('true');
  expect(link('人物与配音')).toBe(`${root}/cast`);
  expect(link('角色')).toBe(`${root}/chapters/150/roles`);
  const pending = Promise.withResolvers<BookAudioPage>();
  list.mockImplementationOnce(() => pending.promise);
  fireEvent.change(screen.getByLabelText('筛选状态'), { target: { value: 'failed' } });
  expect(screen.queryByRole('button', { name: '删除本章音频' })).toBeNull();
  const input = screen.getByLabelText('查找章节');
  fireEvent.change(input, { target: { value: '第 １４７ 章' } });
  expect(list.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
  await screen.findByText('标题1500');
  expect(list.mock.calls.at(-1)?.[1]).toMatchObject({ q: '第 １４７ 章', status: 'failed', page: 1 });
  await act(async () => pending.resolve(page({ page: 5 })));
  expect(screen.queryByText('删除本章音频')).toBeNull();
  expect(detail).toHaveBeenCalledTimes(1);
  expect(screen.getByText('标题1500').closest('a')?.getAttribute('href')).toBe(`${root}/chapters/1500/audio`);
  fireEvent.click(button('清空'));
  await screen.findByRole('heading', { name: '标题150' });
  expect(input).toHaveProperty('value', '');
  expect(screen.getByLabelText('筛选状态')).toHaveProperty('value', '');
});

test('switching chapters crosses a desktop page boundary, keeps the tab and removes old operations', async () => {
  const { api, list } = fixture();
  const view = render(<AdminChapters api={api} book={book} ordinal={50} tab='analysis' />);
  await screen.findByRole('heading', { name: '标题50' });
  fireEvent.click(button('下一章'));
  expect(window.location.hash).toBe(`${root}/chapters/51/analysis`);
  view.rerender(<AdminChapters api={api} book={book} ordinal={51} tab='analysis' />);
  await screen.findByRole('heading', { name: '标题51' });
  expect(list.mock.calls.at(-1)?.[1]).toMatchObject({ page: 2, per_page: 50 });
  expect(screen.getByRole('link', { name: '标题51 部分可播' }).getAttribute('aria-current')).toBe('true');
  expect(link('断句与纠音')).toBe(`${root}/chapters/51/corrections`);
  fireEvent.click(button('上一页'));
  await screen.findByText('请选择章节');
  expect(screen.queryByRole('button', { name: '重新分析本章' })).toBeNull();
});

test('duplicate search hits resolve their actual neighbours and retain the filter across a full-book visit', async () => {
  const { api, list } = fixture();
  list.mockImplementation(async (_id, query) => query?.q ? {
    ...page(query), filtered_total: 2, chapters: [2, 1500].map((ordinal) => ({ ...page().chapters[0]!, chapter_ordinal: ordinal, title: '重名' })),
  } : page(query));
  const view = render(<AdminChapters api={api} book={book} />);
  fireEvent.change(screen.getByLabelText('查找章节'), { target: { value: '重名' } });
  await screen.findByText(/上章 · 标题1499/);
  expect(screen.getByText(/上章 · 标题1 /)).toBeTruthy();
  view.unmount();
  render(<AdminChapters api={api} book={book} />);
  expect(screen.getByLabelText('查找章节')).toHaveProperty('value', '重名');
  expect(await screen.findAllByText('重名')).toHaveLength(2);
});

test('focuses the listening position without opening an old chapter and separates missing analysis from missing audio', async () => {
  const { api, detail, list, inventory } = fixture();
  inventory.mockResolvedValue({ active: true, current: [147, 191], ready: [147], audio: [], analysis: [] });
  const adminTaskBooks = vi.fn().mockResolvedValueOnce({ books: [] }).mockResolvedValue({
    books: [{ book_id: book.id, content_version: 1, replenishment: { focus_ordinal: 191 } }],
  });
  api.adminTaskBooks = adminTaskBooks;
  list.mockImplementation(async (_id, query) => {
    const result = page(query);
    for (const row of result.chapters) row.status = 'empty';
    return result;
  });
  render(<AdminChapters api={api} book={book} />);
  const anchor = await screen.findByRole('link', { name: '标题147 待生成' });
  expect(anchor.getAttribute('aria-current')).toBe('true');
  expect(link('标题148 待分析')).toBe(`${root}/chapters/148/audio`);
  expect(screen.getByText('3 / 40')).toBeTruthy();
  expect(screen.getByText('请选择章节')).toBeTruthy();
  expect(detail).not.toHaveBeenCalled();
  fireEvent.click(button('下一页'));
  await screen.findByText('标题151');
  expect(screen.queryByText('标题147')).toBeNull();
  fireEvent.change(screen.getByLabelText('筛选状态'), { target: { value: 'failed' } });
  await screen.findByText('标题1500');
  fireEvent.click(button('定位最近收听'));
  expect((await screen.findByRole('link', { name: '标题191 待分析' })).getAttribute('aria-current')).toBe('true');
  expect(adminTaskBooks).toHaveBeenLastCalledWith({ book_id: book.id });
  expect(screen.getByLabelText('筛选状态')).toHaveProperty('value', '');
  expect(detail).not.toHaveBeenCalled();
});

test('mobile directory virtualizes, loads near the end and restores the selected row on return', async () => {
  const { main, scroll } = bookViewport();
  const { api, list, detail } = fixture();
  const view = render(<AdminChapters api={api} book={book} />, { baseElement: main });
  await screen.findByText('标题1');
  expect(screen.queryByText('下一页')).toBeNull();
  expect(detail).not.toHaveBeenCalled();
  expect(screen.getByRole('list').closest('[data-managed-scroll="true"]')).toBeTruthy();
  scroll(25 * 62);
  await waitFor(() => expect(list.mock.calls.some(([, query]) => query?.page === 2)).toBe(true));
  scroll(32 * 62 + 9);
  await screen.findByText('标题33');
  expect(screen.getAllByRole('listitem').length).toBeLessThan(24);
  view.rerender(<AdminChapters api={api} book={book} ordinal={33} tab='analysis' />);
  await screen.findByRole('heading', { name: '标题33' });
  const tabs = within(screen.getByRole('navigation', { name: '章节内容' }));
  expect(tabs.getAllByRole('link').map((link) => link.textContent)).toEqual(['音频', '分析', '角色']);
  expect(tabs.getByRole('link', { name: '分析' }).getAttribute('aria-current')).toBe('page');
  expect(screen.queryByRole('list', { name: '章节' })).toBeNull();
  expect(link('章节列表')).toBe(`${root}/chapters`);
  expect(main.querySelector('[data-managed-scroll="true"]')).toBeNull();
  main.scrollTop = 0;
  view.rerender(<AdminChapters api={api} book={book} />);
  expect(main.scrollTop).toBe(180 + 32 * 62 + 9);
  fireEvent.scroll(main);
  const row = await screen.findByText('标题33');
  expect(row.closest('a')?.getAttribute('aria-current')).toBe('true');
});

test('mobile locates a distant chapter without scanning and keeps a new filter when an older lookup finishes', async () => {
  const { main, scroll } = bookViewport(412);
  const { api, list } = fixture();
  const recent = { books: [{ book_id: book.id, content_version: 1, replenishment: { focus_ordinal: 1696 } }] };
  const pending = Promise.withResolvers<typeof recent>();
  api.adminTaskBooks = vi.fn().mockResolvedValueOnce({ books: [] }).mockResolvedValueOnce(recent).mockReturnValue(pending.promise);
  render(<AdminChapters api={api} book={book} />, { baseElement: main });
  await screen.findByText('标题1');
  main.scrollTop = 17;
  fireEvent.click(button('定位最近收听'));
  fireEvent.scroll(main);
  await waitFor(() => expect(main.scrollTop).toBe(412 + 1693 * 62));
  fireEvent.scroll(main);
  expect((await screen.findByText('标题1696')).closest('a')?.getAttribute('aria-current')).toBe('true');
  expect(list.mock.calls.map(([, query]) => query?.page)).toEqual([1, 53, 54]);
  scroll(1994 * 62);
  expect(await screen.findByText('标题2000')).toBeTruthy();
  scroll(-165);
  fireEvent.click(button('定位最近收听'));
  fireEvent.change(screen.getByLabelText('筛选状态'), { target: { value: 'failed' } });
  await screen.findByText('标题1500');
  await act(async () => pending.resolve(recent));
  expect(screen.getByLabelText('筛选状态')).toHaveProperty('value', 'failed');
  expect(screen.queryByText('标题1696')).toBeNull();
});

test('a delayed mobile grid restores the clicked row independently of a filtered directory', async () => {
  const { main, scroll } = bookViewport(730);
  const { api } = fixture();
  const snapshot = { books: [{ book_id: book.id, content_version: 1, replenishment: { state: 'none' },
    chapters: Array.from({ length: 2000 }, (_, i) => ({ ordinal: i + 1, title: `网格${i + 1}`, state: 'empty' })) }] };
  const delayed = Promise.withResolvers<typeof snapshot>();
  api.adminTaskBooks = vi.fn().mockResolvedValueOnce(snapshot).mockReturnValue(delayed.promise);
  const view = render(<AdminChapters api={api} book={book} />, { baseElement: main });
  fireEvent.change(screen.getByLabelText('查找章节'), { target: { value: '标题1500' } });
  await screen.findByText('标题1500');
  fireEvent.click(button('任务与库存总览'));
  await screen.findByText('网格1');
  scroll(412 * 66 + 9);
  fireEvent.click(button('网格1241 · 未开始'));
  view.rerender(<AdminChapters api={api} book={book} ordinal={1241} />);
  await screen.findByRole('heading', { name: '标题1241' });
  main.scrollTop = 0;
  view.rerender(<AdminChapters api={api} book={book} />);
  await screen.findByText('标题1500');
  expect(button('任务与库存总览')).toHaveProperty('ariaExpanded', 'true');
  await act(async () => delayed.resolve(snapshot));
  expect(main.scrollTop).toBe(730 + 412 * 66 + 9);
  fireEvent.scroll(main);
  expect(button('网格1241 · 未开始')).toBeTruthy();
  fireEvent.click(button('任务与库存总览'));
  expect(screen.getByLabelText('查找章节')).toHaveProperty('value', '标题1500');
  expect(screen.queryByText('网格1241')).toBeNull();
});

test('renders every utterance, links corrections, and passes only distinct speaker IDs to the shared cast', async () => {
  const { api, media, preview, getClip } = fixture();
  media.analysis.lines.unshift({ ...clip(3), source: 'heading', text: '不应混入的标题', character_id: null, expression: null });
  const view = render(<AdminChapters api={api} book={book} ordinal={2} tab='analysis' />);
  expect(await screen.findByText('耳语')).toBeTruthy();
  expect(screen.queryByText('不应混入的标题')).toBeNull();
  expect(screen.getAllByRole('article').map((line) => line.querySelector('p')?.textContent)).toEqual(['台词0', '台词1', '台词2']);
  const heading = screen.getByRole('heading', { name: '标题2' });
  expect(screen.getByRole('link', { name: '分析' }).getAttribute('aria-current')).toBe('page');
  expect(screen.getAllByText('甲')).toHaveLength(2);
  expect(screen.getByText('旁白')).toBeTruthy();
  expect(screen.getByText('愤怒')).toBeTruthy();
  expect(link('断句与纠音')).toBe(`${root}/chapters/2/corrections`);
  view.rerender(<AdminChapters api={api} book={book} ordinal={2} tab='roles' />);
  expect((await screen.findByTestId('cast')).textContent).toBe('[2,["role-a"]]');
  expect(screen.getByRole('heading', { name: '标题2' })).toBe(heading);
  expect(screen.getByRole('link', { name: '角色' }).getAttribute('aria-current')).toBe('page');
  media.roles = [];
  view.rerender(<AdminChapters api={api} book={book} ordinal={3} tab='roles' />);
  await screen.findByText('本章没有已识别的说话角色。');
  expect(link('全书人物与配音')).toBe(`${root}/cast/3`);
  media.analysis.ready = false;
  view.rerender(<AdminChapters api={api} book={book} ordinal={4} tab='roles' />);
  await screen.findByText(/尚未分析本章/);
  expect(link('查看分析')).toBe(`${root}/chapters/4/analysis`);
  expect(getClip).not.toHaveBeenCalled();
  expect(preview).not.toHaveBeenCalled();
  expect(api.startChapterReprocess).not.toHaveBeenCalled();
});

test('a heading alone never becomes narration, and unanalysed chapters link to analysis without recording', async () => {
  const { api, media, getClip, preview } = fixture();
  media.clips = [];
  media.can_delete = false;
  media.analysis.lines = [{ ...clip(0), source: 'heading', text: '标题2', character_id: null, expression: null }];
  const view = render(<AdminChapters api={api} book={book} ordinal={2} tab='analysis' />);
  await screen.findByText('本章没有可展示的台词。');
  expect(screen.queryByRole('article')).toBeNull();
  view.rerender(<AdminChapters api={api} book={book} ordinal={2} />);
  await screen.findByText('本章还没有录音，已有分析可用于生成。');
  expect(screen.queryByRole('button', { name: '删除本章音频' })).toBeNull();
  expect(button('生成音频')).toBeTruthy();
  media.analysis.ready = false;
  view.rerender(<AdminChapters api={api} book={book} ordinal={3} />);
  await screen.findByText('请先分析本章，确定人物和对白。');
  expect(link('查看分析')).toBe(`${root}/chapters/3/analysis`);
  view.rerender(<AdminChapters api={api} book={book} ordinal={3} tab='analysis' />);
  expect(await screen.findByRole('button', { name: '分析本章' })).toBeTruthy();
  expect(getClip).not.toHaveBeenCalled();
  expect(preview).not.toHaveBeenCalled();
});

test('plays only ready clips, pauses, seeks, rewinds and releases audio on tab change', async () => {
  const { api, getClip } = fixture();
  const audio = document.createElement('audio');
  vi.stubGlobal('Audio', vi.fn(function () { return audio; }));
  const revoke = vi.fn();
  vi.stubGlobal('URL', class extends URL {
    static override createObjectURL = () => 'blob:test';
    static override revokeObjectURL = revoke;
  });
  const play = vi.spyOn(audio, 'play');
  const view = render(<AdminChapters api={api} book={book} ordinal={2} />);
  fireEvent.click(await screen.findByRole('button', { name: '播放音频' }));
  await waitFor(() => expect(play).toHaveBeenCalledOnce());
  expect(button('删除本章音频')).toHaveProperty('disabled', true);
  expect(screen.getByText('暂停后可删除本章音频')).toBeTruthy();
  expect(screen.getByText('分角色朗读 · 1 个声音')).toBeTruthy();
  fireEvent.click(button('暂停'));
  expect(button('删除本章音频')).toHaveProperty('disabled', false);
  fireEvent.click(button('播放音频'));
  fireEvent.ended(audio);
  await waitFor(() => expect(play).toHaveBeenCalledTimes(3));
  expect(getClip.mock.calls.map((call) => call[2].position)).toEqual([0, 2]);
  fireEvent.change(screen.getByLabelText('播放进度'), { target: { value: '39000' } });
  expect(audio.currentTime).toBe(19);
  fireEvent.click(button('后退 15 秒'));
  expect(audio.currentTime).toBe(4);
  view.rerender(<AdminChapters api={api} book={book} ordinal={2} tab='analysis' />);
  await screen.findByText('耳语');
  expect(revoke).toHaveBeenCalledTimes(2);
  expect(getClip.mock.calls[1]?.[3]?.aborted).toBe(true);
});

test('recording details pause playback, count actual voices and close without restarting audio', async () => {
  const { api, media, getClip } = fixture();
  media.clips[2]!.actual_voice_id = 'old-voice';
  const audio = document.createElement('audio');
  vi.stubGlobal('Audio', vi.fn(function () { return audio; }));
  vi.stubGlobal('URL', class extends URL {
    static override createObjectURL = () => 'blob:clip';
    static override revokeObjectURL = vi.fn();
  });
  const pause = vi.spyOn(audio, 'pause');
  render(<AdminChapters api={api} book={book} ordinal={2} />);
  fireEvent.click(await screen.findByRole('button', { name: '播放音频' }));
  await screen.findByText('分角色朗读 · 2 个声音');
  fireEvent.click(button('录音详情'));
  const sheet = within(await screen.findByRole('dialog'));
  expect(pause).toHaveBeenCalledOnce();
  expect(sheet.getByText(/时长 0:40 · 2 段/)).toBeTruthy();
  expect(sheet.getByText('2 个声音')).toBeTruthy();
  expect(sheet.getByText('生成时间未知')).toBeTruthy();
  await sheet.findByText('录音音色、音色未知');
  expect(sheet.queryByText('old-voice')).toBeNull();
  dragHandle(60);
  expect(button('播放音频')).toBeTruthy();
  expect(getClip).toHaveBeenCalledOnce();
});

test('recording details use recorded voices and unknown durations fall back to segment navigation', async () => {
  const { api, media, getClip } = fixture();
  media.last_generated_at = '2026-05-17T10:15:00.000Z';
  media.clips[0]!.duration_ms = null;
  render(<AdminChapters api={api} book={book} ordinal={2} />);
  await screen.findByRole('button', { name: '上一段' });
  fireEvent.click(button('录音详情'));
  const dialog = within(await screen.findByRole('dialog'));
  await dialog.findByText('录音音色');
  expect(dialog.queryByText('v1')).toBeNull();
  expect(dialog.getByText('1 个声音')).toBeTruthy();
  expect(dialog.getByText(/生成$/, { selector: 'time' }).getAttribute('datetime')).toBe(media.last_generated_at);
  expect(dialog.queryByText(/时长/)).toBeNull();
  fireEvent.click(dialog.getByRole('button', { name: '完成' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(getClip).not.toHaveBeenCalled();
});

function dragHandle(distance: number) {
  const handle = screen.getByRole('dialog').querySelector<HTMLElement>('.pbs-admin-panel > [aria-hidden=true]')!;
  handle.setPointerCapture = vi.fn();
  fireEvent.pointerDown(handle, { pointerId: 1, clientY: 100 });
  fireEvent.pointerUp(handle, { pointerId: 1, clientY: 100 + distance });
}

test('a downward drag dismisses the sheet without deleting or starting a job', async () => {
  const { api, remove } = fixture();
  vi.spyOn(window, 'matchMedia').mockReturnValue({ ...window.matchMedia(''), matches: true });
  render(<AdminChapters api={api} book={book} ordinal={2} />);
  fireEvent.click(await screen.findByRole('button', { name: '删除本章音频' }));
  await screen.findByText(/将删除本章全部录音/);
  dragHandle(-60);
  dragHandle(44);
  expect(button('确认删除音频')).toBeTruthy();
  dragHandle(60);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(remove).not.toHaveBeenCalled();
  expect(api.startChapterReprocess).not.toHaveBeenCalled();
});

test('an in-flight deletion ignores repeated confirmation and sheet dismissal', async () => {
  const { api, remove } = fixture();
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof remove>>>();
  remove.mockImplementationOnce(() => pending.promise);
  render(<AdminChapters api={api} book={book} ordinal={2} />);
  fireEvent.click(await screen.findByRole('button', { name: '删除本章音频' }));
  const confirm = await screen.findByRole('button', { name: '确认删除音频' });
  fireEvent.click(confirm);
  fireEvent.click(confirm);
  dragHandle(60);
  expect(button('关闭')).toHaveProperty('disabled', true);
  await waitFor(() => expect(remove).toHaveBeenCalledTimes(1));
  await act(async () => pending.resolve({ chapter_ordinal: 2, status: 'reclaimed', removed_segments: 4, reclaimed_bytes: 0 }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(await screen.findByText(/实际释放 0 B/)).toBeTruthy();
});

test('deletion requires confirmation, submits the shown revision once and reloads on conflict', async () => {
  const { api, detail, remove } = fixture();
  remove.mockRejectedValueOnce(new ApiError(409, '', 'chapter_audio_conflict'));
  render(<AdminChapters api={api} book={book} ordinal={2} />);
  fireEvent.click(await screen.findByRole('button', { name: '删除本章音频' }));
  const dialog = within(await screen.findByRole('dialog'));
  expect(remove).not.toHaveBeenCalled();
  fireEvent.click(dialog.getByRole('button', { name: '确认删除音频' }));
  await screen.findByText(/本章正在播放或处理中/);
  expect(remove).toHaveBeenCalledExactlyOnceWith(book.id, 2, 'a'.repeat(64));
  expect(detail).toHaveBeenCalledTimes(3);
  fireEvent.click(button('删除本章音频'));
  fireEvent.click(await screen.findByRole('button', { name: '确认删除音频' }));
  await screen.findByText(/本章录音已回收/);
  expect(screen.queryByText('播放音频')).toBeNull();
});

test('separates playable duration from the deletion of all retained recordings and reports actual release', async () => {
  const { api, remove } = fixture();
  render(<AdminChapters api={api} book={book} ordinal={2} />);
  fireEvent.click(await screen.findByRole('button', { name: '删除本章音频' }));
  const dialog = await screen.findByRole('dialog');
  expect(dialog.textContent).toMatch(/测试书.*标题2/);
  expect(dialog.textContent).toMatch(/部分可播.*2 段.*0:40/);
  expect(dialog.textContent).toMatch(/全部录音.*保留.*同一位置/);
  expect(dialog.textContent).toMatch(/无法直接撤销.*重新合成/);
  fireEvent.click(button('确认删除音频'));
  const result = await screen.findByText(/4 条.*实际释放 1 KiB/);
  await waitFor(() => expect(document.activeElement).toBe(result));
  expect(remove).toHaveBeenCalledExactlyOnceWith(book.id, 2, 'a'.repeat(64));
});

test.each([
  ['retained', /没有可播片段.*旧录音/], ['missing', /文件已不可用/], ['version', /正文信息不一致/],
  ['revision', /核对信息不完整/], ['legacy', /缺少与正文绑定的录音清单/],
] as const)('explains unverifiable removal and offers a read-only path without a refresh loop (%s)', async (cause, reason) => {
  const { api, media, remove, detail } = fixture();
  if (cause === 'retained' || cause === 'missing') Object.assign(media, { clips: [], segments: 0, status: 'empty' });
  if (cause === 'version') media.content_version++;
  if (cause === 'revision') media.media_revision = 'not-a-revision';
  if (cause === 'legacy' || cause === 'retained') media.manifest_id = null;
  render(<AdminChapters api={api} book={book} ordinal={2} />);
  const warning = await screen.findByRole('alert');
  expect(warning.textContent).toMatch(reason);
  expect(within(warning).getByRole('link')).toHaveProperty('hash', cause === 'version' ? '#books' : '#storage');
  expect(screen.queryByText(/刷新核对|本章还没有录音/)).toBeNull();
  expect(button('删除本章音频')).toHaveProperty('disabled', true);
  fireEvent.click(button('删除本章音频'));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(detail).toHaveBeenCalledTimes(1);
  expect(remove).not.toHaveBeenCalled();
  expect(api.startChapterReprocess).not.toHaveBeenCalled();
});

test('legacy audio can be inspected without presenting current text as the original transcript', async () => {
  const { api, media, getClip, remove } = fixture();
  media.manifest_id = null;
  const audio = document.createElement('audio');
  vi.stubGlobal('Audio', vi.fn(function () { return audio; }));
  vi.stubGlobal('URL', class extends URL {
    static override createObjectURL = () => 'blob:legacy';
    static override revokeObjectURL = vi.fn();
  });
  render(<AdminChapters api={api} book={book} ordinal={2} />);
  fireEvent.click(await screen.findByRole('button', { name: '播放音频' }));
  await waitFor(() => expect(getClip).toHaveBeenCalledOnce());
  expect(screen.queryByText('台词0')).toBeNull();
  expect(screen.queryByText('暂停后可删除本章音频')).toBeNull();
  fireEvent.click(button('暂停'));
  expect(button('删除本章音频')).toHaveProperty('disabled', true);
  fireEvent.click(button('录音详情'));
  expect((await screen.findByRole('dialog')).textContent).toContain('录音原章名无法核实');
  expect(remove).not.toHaveBeenCalled();
});

test('rechecks the chapter even when a manual replacement keeps the same media revision', async () => {
  const { api, media, detail, remove } = fixture();
  render(<AdminChapters api={api} book={book} ordinal={2} />);
  fireEvent.click(await screen.findByRole('button', { name: '删除本章音频' }));
  detail.mockResolvedValue({ ...media, title: '新首章', clips: [], segments: 0 });
  fireEvent.click(button('确认删除音频'));
  await screen.findByRole('heading', { name: '新首章' });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(remove).not.toHaveBeenCalled();
});

test('a failed preflight and navigation away during a preflight never dispatch DELETE', async () => {
  const { api, detail, media, remove } = fixture();
  const view = render(<AdminChapters api={api} book={book} ordinal={2} />);
  fireEvent.click(await screen.findByRole('button', { name: '删除本章音频' }));
  detail.mockRejectedValueOnce(new TypeError('offline'));
  fireEvent.click(button('确认删除音频'));
  await screen.findByText(/未提交删除/);
  expect(remove).not.toHaveBeenCalled();
  await waitFor(() => expect(button('删除本章音频')).toHaveProperty('disabled', false));
  fireEvent.click(button('删除本章音频'));
  const delayed = Promise.withResolvers<ChapterMedia>();
  detail.mockImplementationOnce(() => delayed.promise);
  fireEvent.click(button('确认删除音频'));
  view.unmount();
  await act(async () => delayed.resolve(media));
  expect(remove).not.toHaveBeenCalled();
});

test.each([409, 503])('refreshes the shown range after DELETE %i without resending the write', async (status) => {
  const { api, media, detail, remove } = fixture();
  remove.mockImplementationOnce(async () => {
    media.media_revision = 'b'.repeat(64);
    media.clips = [clip(0)];
    media.segments = 1;
    throw new ApiError(status, '', status === 409 ? 'media_changed' : 'timeout');
  });
  render(<AdminChapters api={api} book={book} ordinal={2} />);
  fireEvent.click(await screen.findByRole('button', { name: '删除本章音频' }));
  fireEvent.click(button('确认删除音频'));
  await screen.findByText(status === 409 ? /录音已变化/ : /删除结果未知/);
  await screen.findByText(/部分可播.*1 段.*0:20/);
  expect(detail).toHaveBeenCalledTimes(3);
  expect(remove).toHaveBeenCalledTimes(1);
});

test('shows pending analysis and opens differential update for the selected chapter without starting a job', async () => {
  const { api, media } = fixture();
  media.analysis_changed = false;
  media.analysis_pending_audio = true;
  render(<AdminChapters api={api} book={book} ordinal={2} />);
  fireEvent.click(await screen.findByRole('button', { name: '更新音频' }));
  const dialog = within(await screen.findByRole('dialog'));
  await dialog.findByText(/只重录有变化的片段.*不再调用 AI/);
  await dialog.findByText(/标题2/);
  expect(api.previewChapterReprocess).toHaveBeenCalledWith(book.id, { start: 2, end: 2, mode: 'audio', force: false });
  expect(api.startChapterReprocess).not.toHaveBeenCalled();
});

test('a running chapter task blocks deletion and shows one task entry', async () => {
  const { api, task, remove } = fixture();
  task.mockResolvedValue({ id: 'job', mode: 'analysis', status: 'running', start: 2, end: 2, completed: 0, error: null });
  render(<AdminChapters api={api} book={book} ordinal={2} />);
  const chapter = (await screen.findByRole('heading', { name: '标题2' })).closest('section')!;
  await within(chapter).findByRole('link', { name: /分析章节.*进行中/ });
  expect(screen.getAllByText('进行中')).toHaveLength(1);
  expect(button('重新生成音频').matches(':disabled')).toBe(true);
  expect(button('更新音频').matches(':disabled')).toBe(true);
  expect(button('删除本章音频')).toHaveProperty('disabled', true);
  fireEvent.click(button('删除本章音频'));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(remove).not.toHaveBeenCalled();
});

test('completed analysis shows the next step and a compact status without duplicating the chapter title', async () => {
  const { api, task } = fixture();
  task.mockResolvedValue({ id: 'job', mode: 'analysis', status: 'ready', start: 2, end: 2, completed: 1, error: null });
  render(<AdminChapters api={api} book={book} ordinal={2} tab='analysis' />);
  await screen.findByText('分析已完成');
  expect(screen.getByText('原录音仍可播放，可在音频页更新。')).toBeTruthy();
  const entry = screen.getByRole('link', { name: /分析章节.*已完成/ });
  expect(entry.textContent).not.toContain('标题2');
  expect(entry.getAttribute('href')).toBe(`#books/${encodeURIComponent(book.id)}/chapters/2/task`);
});

test('task details are scoped to the chapter and link to its actual audio job', async () => {
  const { api, task } = fixture();
  const job = { id: 'process', mode: 'audio', status: 'waiting', start: 2, end: 4, completed: 0, error: 'quota_exceeded',
    chapters: [{ ordinal: 2, changes: null, audio_job_id: 'audio/job' }] };
  task.mockResolvedValue(job);
  const view = render(<AdminChapters api={api} book={book} ordinal={2} tab='roles' />);
  const chapter = (await screen.findByRole('heading', { name: '标题2' })).closest('section')!;
  const entry = await within(chapter).findByRole('link', { name: /生成音频.*等待中/ });
  expect(entry.getAttribute('href')).toBe(`${root}/chapters/2/task`);
  fireEvent.click(entry);
  await waitFor(() => expect(window.location.hash).toBe(`${root}/chapters/2/task`));
  view.rerender(<AdminChapters api={api} book={book} ordinal={2} tab='task' />);
  const panel = within(screen.getByRole('region', { name: '任务详情' }));
  expect(panel.getByRole('link', { name: '查看音频任务' })).toHaveProperty('hash', '#audio-jobs/book%2F%E4%B8%80/audio%2Fjob');
  expect(panel.getByRole('link', { name: '返回章节' })).toHaveProperty('hash', `${root}/chapters/2/analysis`);
  expect(screen.queryByRole('navigation', { name: '章节内容' })).toBeNull();
  view.rerender(<AdminChapters api={api} book={book} ordinal={1} tab='roles' />);
  await screen.findByRole('heading', { name: '标题1' });
  expect(screen.queryByText(/等待中/)).toBeNull();
  view.rerender(<AdminChapters api={api} book={book} ordinal={1} tab='audio' />);
  await screen.findByRole('button', { name: '播放音频' });
  expect(screen.queryByRole('group', { name: '最近的章节任务' })).toBeNull();
  expect(screen.queryByRole('link', { name: /生成音频.*等待中/ })).toBeNull();
});

test('a clip completing after navigation cannot start playback', async () => {
  const { api, getClip } = fixture();
  const pending = Promise.withResolvers<Blob>();
  getClip.mockImplementationOnce(() => pending.promise);
  const play = vi.spyOn(HTMLMediaElement.prototype, 'play');
  const view = render(<AdminChapters api={api} book={book} ordinal={2} />);
  fireEvent.click(await screen.findByRole('button', { name: '播放音频' }));
  view.unmount();
  await act(async () => pending.resolve(new Blob(['unused'])));
  expect(getClip.mock.calls[0]?.[3]?.aborted).toBe(true);
  expect(play).not.toHaveBeenCalled();
});

test('authenticated transport scopes media paths to this book and refuses missing and cross-chapter clips', async () => {
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json(page()));
  const api = new PrivateBookshelfApi({ host: { baseUrl: 'https://local.invalid' },
    session: () => ({ accessToken: 'test', refreshToken: 'test' }), fetchImpl });
  const service = api.adminChapterMedia;
  await service.list(book.id, { q: '第 147 章', status: 'partial', page: 2 });
  const url = new URL(String(fetchImpl.mock.calls[0]![0]));
  expect(url.pathname).toBe(path);
  expect(Object.fromEntries(url.searchParams)).toEqual({ q: '第 147 章', status: 'partial', page: '2', per_page: '32' });
  expect(new Headers(fetchImpl.mock.calls[0]![1]?.headers).get('authorization')).toBe('Bearer test');
  await expect(service.clip(book.id, 2, clip(1, false))).rejects.toThrow();
  await expect(service.clip(book.id, 3, clip(0))).rejects.toThrow();
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  fetchImpl.mockResolvedValueOnce(new Response('data', { headers: { 'content-type': 'audio/wav' } }));
  expect((await service.clip(book.id, 2, clip(0))).size).toBe(4);
  fetchImpl.mockResolvedValueOnce(Response.json({ code: 'media_changed' }, { status: 409 }));
  await expect(service.remove(book.id, 2, 'first')).rejects.toMatchObject({ code: 'media_changed' });
  expect(fetchImpl.mock.calls[2]).toMatchObject([`https://local.invalid${path}/2`, {
    method: 'DELETE', body: JSON.stringify({ confirm: true, media_revision: 'first' }), redirect: 'error',
  }]);
  expect(fetchImpl).toHaveBeenCalledTimes(3);
});
