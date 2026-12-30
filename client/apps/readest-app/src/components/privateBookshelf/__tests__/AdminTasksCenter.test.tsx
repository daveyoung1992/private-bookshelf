import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { ApiError, type AdminBook, type PrivateBookshelfApi } from '@/services/privateBookshelf';
import type { ActiveTaskPage, AdminTask, AdminTaskQuery } from '@/services/privateBookshelf/adminTasks';
import { createAdminTasksApi } from '@/services/privateBookshelf/apiAdminTasks';
import { AdminTasks } from '../AdminTasks';

const book = { id: '风/雨 ?#%2F+&', title: '雾港', enabled: true } as AdminBook;
const audio: AdminTask = {
  id: 'audio:a', category: 'audio', operation: 'audio', status: 'running', format: null, actions: ['pause', 'cancel'],
  book_id: book.id, book_title: book.title, content_version: 2, job_id: 'a',
  updated_at: '2026-06-01T00:00:00Z', progress: { completed: 2, total: 3 },
};
const parent: AdminTask = { ...audio, operation: 'chapter_reprocess', id: 'reprocess:r', job_id: 'child', status: 'paused', actions: ['resume'] };
function active(tasks: AdminTask[]): ActiveTaskPage {
  return { tasks, reading_file_queue: null, next_offset: null,
    summary: { workers_used: 2, workers_limit: 5, running_count: 7, queued_count: 13, immediate_active_count: 4 } };
}
function mount(tasks: AdminTask[], search = '') {
  const load = vi.fn(async (_query: AdminTaskQuery) => active(tasks));
  const adminAudioJobAction = vi.fn(async () => ({}));
  const getChapterReprocess = vi.fn(async () => ({ id: 'confirm', start: 7, completed: 2, end: 10 }));
  const adminTaskBooks = vi.fn(async () => ({ books: [{ book_id: book.id, active_tasks: [
    { id: 'audio:a', kind: 'replenishment', range_label: '序言 至 归途' },
    { id: 'audio:b', kind: 'targeted', range_label: '尾声' },
  ] }] }));
  const api = { adminAudioJobAction, getChapterReprocess, adminTaskBooks } as unknown as PrivateBookshelfApi;
  const view = render(<AdminTasks api={api} books={[book]} load={load} search={search} />);
  return { ...view, load, adminAudioJobAction, getChapterReprocess, adminTaskBooks };
}
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  window.history.replaceState(null, '', '/');
});

test('global counts, projected groups, blocker links and permitted actions use the active snapshot', async () => {
  const { load, adminTaskBooks, adminAudioJobAction, getChapterReprocess } = mount([
    { ...audio, id: 'audio:b', job_id: 'b', status: 'waiting', actions: ['retry'], blocked_by_ids: ['audio:a', 'reprocess:r'] },
    parent, { ...audio, actions: ['pause', 'cancel', 'resume', 'retry'] },
    { ...parent, id: 'reprocess:confirm', status: 'awaiting_confirmation', actions: [], job_id: null },
    { ...audio, category: 'import', operation: 'invalid_preview', status: 'failed', id: 'draft:d', job_id: null, actions: [] },
  ], `view=active&book=${encodeURIComponent(book.id)}`);
  expect(await screen.findByRole('link', { name: '前往确认' })).toHaveProperty('hash', `#books/${encodeURIComponent(book.id)}/chapters/9/audio`);
  expect(getChapterReprocess).toHaveBeenCalledExactlyOnceWith(book.id);
  expect(load).toHaveBeenCalledExactlyOnceWith({ view: 'active', book_id: book.id, blocked_by: undefined });
  expect(adminTaskBooks).toHaveBeenCalledExactlyOnceWith({ book_id: book.id });
  expect(screen.getByRole('tab', { name: '进行中', selected: true })).toBeTruthy();
  const counts = screen.getByLabelText('全站运行摘要');
  expect(Array.from(counts.querySelectorAll('dd'), node => node.textContent)).toEqual(['2 / 5', '7', '13', '4']);
  expect(screen.getAllByRole('heading', { level: 2 }).map(node => node.textContent)).toEqual(['进行中', '排队中', '已暂停', '待确认', '需处理']);
  expect(screen.getByRole('link', { name: '查看阻塞任务' })).toHaveProperty('hash', '#tasks?view=active&blocked_by=audio:a,reprocess:r');
  expect(screen.getByRole('link', { name: '清除筛选' })).toHaveProperty('hash', '#tasks?view=active');
  expect(screen.getByText('等待阻塞任务释放占用。')).toBeTruthy();
  const running = within(screen.getByRole('article', { name: /自动补货/ }));
  expect(running.getByRole('progressbar')).toHaveProperty('value', 2);
  expect(running.getByText(/序言 至 归途/)).toBeTruthy();
  expect(running.getAllByRole('button').map(node => node.textContent)).toEqual(['暂停任务', '取消任务']);
  const waiting = within(screen.getByRole('article', { name: /补齐章节音频/ }));
  expect(waiting.getAllByRole('button').map(node => node.textContent)).toEqual(['重试任务']);
  const paused = within(screen.getByRole('button', { name: '恢复任务' }).closest('article')!);
  expect(paused.getByText('章节重新处理')).toBeTruthy();
  expect(paused.getAllByRole('button')).toHaveLength(1);
  fireEvent.click(paused.getByRole('button'));
  expect(adminAudioJobAction).toHaveBeenCalledExactlyOnceWith('child', 'resume');
});

test('supplier capacity shows its reason and retry time even without a blocker', async () => {
  const retryAt = new Date(Date.now() + 60_000).toISOString();
  mount([{ ...audio, id: 'audio:b', job_id: 'b', status: 'waiting', wait_reason: 'capacity', retry_at: retryAt, actions: [], blocked_by_ids: [] }]);
  const row = within(await screen.findByRole('article', { name: /补齐章节音频/ }));
  expect(row.getByText('等待合成服务释放可用容量。')).toBeTruthy();
  expect(row.getByText('等待中')).toBeTruthy();
  expect(row.getByText(/预计重试/).querySelector('time')).toHaveProperty('dateTime', retryAt);
  expect(row.queryByRole('link', { name: '查看阻塞任务' })).toBeNull();
});

test('a replaced reprocess request never confirms the newer job or offers child controls', async () => {
  mount([{ ...parent, status: 'awaiting_confirmation', actions: [], job_id: null }]);
  expect(await screen.findByRole('link', { name: '查看本书章节' })).toBeTruthy();
  expect(screen.queryByRole('link', { name: '前往确认' })).toBeNull();
  expect(screen.queryByRole('button')).toBeNull();
});

test('empty blocker results keep the filter across visible polls and pause when hidden', async () => {
  vi.useFakeTimers();
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  const { load } = mount([], 'view=active&blocked_by=audio:x,reprocess:y');
  await act(async () => {});
  expect(screen.getByText(/阻塞任务已结束或不存在/)).toBeTruthy();
  expect(screen.getByRole('link', { name: '查看全部进行中任务' })).toHaveProperty('hash', '#tasks?view=active');
  visibility.mockReturnValue('hidden');
  await act(() => vi.advanceTimersByTimeAsync(10000));
  expect(load).toHaveBeenCalledTimes(1);
  visibility.mockReturnValue('visible');
  await act(() => vi.advanceTimersByTimeAsync(5000));
  expect(load).toHaveBeenCalledTimes(2);
  for (const [query] of load.mock.calls) expect(query).toEqual({ view: 'active', blocked_by: 'audio:x,reprocess:y' });
});

test('background tabs defer the first read and refresh on return', async () => {
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  const { load } = mount([]);
  expect(load).not.toHaveBeenCalled();
  visibility.mockReturnValue('visible');
  fireEvent(document, new Event('visibilitychange'));
  await screen.findByText('暂无进行中的任务。');
  expect(load).toHaveBeenCalledTimes(1);
});

test('history ignores invalid filters and offsets beyond the server integer range', async () => {
  const { load } = mount([], 'view=history&category=constructor&status=unknown&page=9999999999999999');
  await screen.findByText('暂无任务记录。');
  expect(load).toHaveBeenCalledExactlyOnceWith({ view: 'history', limit: 30, offset: 0 });
});

test('history restores the requested page, preserves the book and does not poll', async () => {
  vi.useFakeTimers();
  const { load } = mount([], `view=history&category=audio&status=failed&page=3&book=${encodeURIComponent(book.id)}&blocked_by=audio:a`);
  await act(() => vi.advanceTimersByTimeAsync(15000));
  expect(load).toHaveBeenCalledExactlyOnceWith({ view: 'history', category: 'audio', status: 'failed', offset: 60, limit: 30, book_id: book.id });
  expect(screen.getByLabelText('按书筛选')).toHaveProperty('value', book.id);
  fireEvent.click(screen.getByRole('button', { name: '上一页' }));
  expect(window.location.hash).toBe(`#tasks?view=history&book=${encodeURIComponent(book.id)}&category=audio&status=failed&page=2`);
});

test.each(['view=other&book=%E0%A4&blocked_by=unknown', 'view=active&book=a%00b&blocked_by=audio:x,', `book=${'b'.repeat(201)}&blocked_by=audio:x&blocked_by=ai:b`])('ignores malformed filters %s', async search => {
  const { load } = mount([], search);
  await screen.findByText('暂无进行中的任务。');
  expect(load).toHaveBeenCalledExactlyOnceWith({ view: 'active', book_id: undefined, blocked_by: undefined });
});

test('detail opens the actual blocker across books and returns to the original task and filter', async () => {
  const other = { id: 'other', title: '远岸', enabled: true } as AdminBook;
  const blocker = { ...audio, book_id: other.id, book_title: other.title };
  const queued = { ...audio, id: 'audio:queued', job_id: 'queued', status: 'waiting' as const,
    blocked_by_ids: [blocker.id], progress: { completed: 0, total: 3 }, actions: [] };
  const load = vi.fn(async (query: AdminTaskQuery) => active([queued, blocker].filter(task =>
    (!query.book_id || query.book_id === task.book_id) && (!query.blocked_by || query.blocked_by === task.id))));
  let status = 'running';
  const adminAudioJob = vi.fn(async (id: string) => ({ id, book_id: id === 'a' ? other.id : book.id, content_version: 2,
    status: id === 'a' ? status : queued.status, actions: id !== 'a' ? [] : status === 'running' ? ['pause'] : ['resume'],
    progress: { chapters_completed: id === 'a' ? 2 : 0, chapters_total: 3, segments_completed: 9, segments_total: 14 },
    current: id === 'a' ? { live: true, chapter_title: '潮声', chapter_segments_total: 5, chapter_segments_remaining: 2, text: '当前片段。' } : undefined,
  }));
  const adminAudioJobAction = vi.fn(async () => { status = 'paused'; });
  const api = { adminAudioJob, adminAudioJobAction, adminTaskBooks: async () => ({ books: [] }) } as unknown as PrivateBookshelfApi;
  const origin = `view=active&book=${encodeURIComponent(book.id)}&blocked_by=${queued.id}`;
  window.history.replaceState(null, '', `#tasks?${origin}`);
  const props = { api, books: [book, other], load };
  const { rerender } = render(<AdminTasks {...props} search={origin} />);
  async function follow(name: string | RegExp) {
    const link = await screen.findByRole<HTMLAnchorElement>('link', { name });
    fireEvent.click(link);
    await waitFor(() => expect(window.location.hash).toBe(link.hash));
    const [route, search] = link.hash.slice(1).split('?');
    rerender(<AdminTasks {...props} route={route} search={search} />);
    return link.hash;
  }
  const originalDetail = await follow(/生成音频 · 雾港 · 等待中 · 详情/);
  expect(await screen.findByText('0 / 3 章')).toBeTruthy();
  const blockerHref = await follow('查看阻塞任务 · audio:a');
  expect(blockerHref).toContain('return_task=audio%3Aqueued');
  expect(await screen.findByText('当前片段。')).toBeTruthy();
  expect(screen.getByText('9 / 14 段')).toBeTruthy();
  expect(load).toHaveBeenLastCalledWith({ view: 'active', blocked_by: 'audio:a' });
  fireEvent.click(screen.getByRole('button', { name: '暂停任务' }));
  expect(await screen.findByRole('button', { name: '恢复任务' })).toBeTruthy();
  expect(adminAudioJobAction).toHaveBeenCalledExactlyOnceWith('a', 'pause');
  expect(await follow('返回原任务')).toBe(originalDetail);
  expect(await screen.findByRole('link', { name: '查看阻塞任务 · audio:a' })).toBeTruthy();
  expect(await follow('返回任务列表')).toBe(`#tasks?${origin}`);
  expect(screen.getByLabelText('按书筛选')).toHaveProperty('value', book.id);
  expect(await screen.findByRole('link', { name: /生成音频 · 雾港 · 等待中 · 详情/ })).toBeTruthy();
  expect(load.mock.calls.every(([query]) => query.view === 'active')).toBeTruthy();
});

test('an expired audio blocker does one exact lookup and offers no task controls', async () => {
  const load = vi.fn(async (_query: AdminTaskQuery) => ({ ...active([audio]), next_offset: 30 }));
  const adminAudioJob = vi.fn(async () => { throw new ApiError(404, 'Missing'); });
  const adminAudioJobAction = vi.fn();
  const api = { adminAudioJob, adminAudioJobAction } as unknown as PrivateBookshelfApi;
  render(<AdminTasks api={api} books={[book]} load={load} route='tasks/detail/audio%3Agone'
    search={`view=active&book=${encodeURIComponent(book.id)}&return_task=audio%3Aoriginal`} />);
  expect((await screen.findByRole('alert')).textContent).toContain('该项目已不可用');
  expect(screen.queryByRole('region', { name: '任务详情' })).toBeNull();
  expect(screen.getByRole('link', { name: '返回原任务' })).toHaveProperty('hash',
    `#tasks/detail/audio%3Aoriginal?view=active&book=${encodeURIComponent(book.id)}`);
  expect(load).toHaveBeenCalledExactlyOnceWith({ view: 'active', blocked_by: 'audio:gone' });
  expect(adminAudioJob).toHaveBeenCalledExactlyOnceWith('gone');
  expect(adminAudioJobAction).not.toHaveBeenCalled();
});

test('reprocess retry stops if the task is replaced after preview', async () => {
  const failed: AdminTask = { ...parent, status: 'failed', job_id: null };
  const job = { id: 'r', status: 'failed', start: 1, end: 3, mode: 'audio', completed: 2 };
  const getChapterReprocess = vi.fn(async () => ({ ...job }));
  const previewChapterReprocess = vi.fn(async () => { job.id = 'replacement'; });
  const startChapterReprocess = vi.fn();
  const cancelChapterReprocess = vi.fn();
  const adminChapterMedia = { list: async () => ({ per_page: 32, total_chapters: 3, chapters: [
    { chapter_ordinal: 1, title: '归途' }, { chapter_ordinal: 3, title: '渡口' },
  ] }) };
  const api = { adminChapterMedia, getChapterReprocess, previewChapterReprocess, startChapterReprocess, cancelChapterReprocess } as unknown as PrivateBookshelfApi;
  render(<AdminTasks api={api} books={[book]} load={async query => active(query.view === 'history' ? [failed] : [])}
    route='tasks/detail/reprocess%3Ar' search='view=history&status=failed' />);
  expect(await screen.findByText('归途 至 渡口')).toBeTruthy();
  fireEvent.click(await screen.findByRole('button', { name: '重试任务' }));
  expect((await screen.findByRole('alert')).textContent).toContain('任务状态已变化');
  expect(previewChapterReprocess).toHaveBeenCalledExactlyOnceWith(book.id, { start: 1, end: 3, mode: 'audio', force: false });
  expect(startChapterReprocess).not.toHaveBeenCalled();
  expect(cancelChapterReprocess).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', { name: /重试任务|取消任务/ })).toBeNull();
});

test('service sends pagination only for history and legacy queries', async () => {
  const request = vi.fn();
  const api = createAdminTasksApi(request);
  await api.adminTasks({ view: 'active', book_id: book.id, blocked_by: 'audio:a', limit: 30, offset: 60 });
  const query = request.mock.calls[0]![4];
  expect(query).toMatchObject({ view: 'active', book_id: book.id, blocked_by: 'audio:a' });
  expect(query).not.toHaveProperty('limit');
  expect(query).not.toHaveProperty('offset');
  await api.adminTasks({ limit: 30, offset: 0 });
  expect(request.mock.calls[1]![4]).toMatchObject({ limit: '30', offset: '0' });
});
