import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import type { AdminBook, PrivateBookshelfApi } from '@/services/privateBookshelf';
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
    { ...audio, id: 'audio:b', job_id: 'b', status: 'queued', actions: ['retry'], blocked_by_ids: ['audio:a', 'reprocess:r'] },
    parent, audio,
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
  const waiting = within(screen.getByRole('article', { name: /范围补齐/ }));
  expect(waiting.getAllByRole('button').map(node => node.textContent)).toEqual(['重试任务']);
  const paused = within(screen.getByRole('button', { name: '恢复任务' }).closest('article')!);
  expect(paused.getByText('章节音频更新')).toBeTruthy();
  expect(paused.getAllByRole('button')).toHaveLength(1);
  fireEvent.click(paused.getByRole('button'));
  expect(adminAudioJobAction).toHaveBeenCalledExactlyOnceWith('child', 'resume');
});

test('supplier capacity shows its reason and retry time even without a blocker', async () => {
  const retryAt = new Date(Date.now() + 60_000).toISOString();
  mount([{ ...audio, id: 'audio:b', job_id: 'b', status: 'waiting', wait_reason: 'capacity', retry_at: retryAt, actions: [], blocked_by_ids: [] }]);
  const row = within(await screen.findByRole('article', { name: /范围补齐/ }));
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
