import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { AdminChapters } from '@/components/privateBookshelf/AdminChapters';
import type { AdminBook, PrivateBookshelfApi } from '@/services/privateBookshelf';
import type { ActiveTaskSummary, AdminBookReplenishment, ChapterGridCell } from '@/services/privateBookshelf/adminTasks';

const book = { id: '书/甲 &乙', title: '测试书', enabled: true, content_version: 3 } as AdminBook;
const root = `#books/${encodeURIComponent(book.id)}/chapters`;
function fixture() {
  const stock: AdminBookReplenishment = { state: 'pending', focus_ordinal: 2, continuous_end: 3, continuous_ready: 1,
    paused: false, allocated: 1, target: 3, priority: 1, next_ordinal: 4, playable_ms: null };
  const tasks: ActiveTaskSummary[] = [
    { id: 'audio:a', kind: 'targeted', status: 'waiting', reason: 'storage_full', range_label: '序 · 共 2 章', retry_at: null },
    { id: 'reprocess:b', kind: 'chapter_reprocess', status: 'awaiting_confirmation', reason: null, range_label: '海风 · 共 1 章', retry_at: null },
  ];
  const chapters = ['序', '灯塔', '海风'].map((title, index): ChapterGridCell => ({
    ordinal: index + 1, title, state: 'audio_processing', queued: index < 2, paused: false, awaiting_confirmation: index === 2,
    audio_partial: false, task_ids: [tasks[index === 2 ? 1 : 0]!.id], primary_task_id: tasks[index === 2 ? 1 : 0]!.id, reason: null,
  }));
  const adminTaskBooks = vi.fn(async () => ({ books: [{ book_id: book.id, content_version: 3, enabled: true,
    chapters, active_tasks: tasks, replenishment: { ...stock } }] }));
  const adminAudioInventoryAction = vi.fn(async (_id: string, action: string) => {
    stock.paused = action === 'pause';
    stock.state = stock.paused ? 'paused' : 'pending';
    return [];
  });
  const api = { adminTaskBooks, adminAudioInventoryAction,
    getAnalysisInventory: async () => ({ ready: [], current: [] }), getChapterReprocess: async () => null,
    adminChapterMedia: {
      list: async (_id: string, { per_page }: { per_page: number }) => ({ page: 1, per_page, filtered_total: 3, total_chapters: 3,
        content_version: 3, chapters: chapters.map(({ ordinal, title }) => ({ chapter_ordinal: ordinal, title, status: 'empty' })) }),
      detail: async () => ({ title: '灯塔', analysis: { ready: false, lines: [] }, roles: [], clips: [] }),
    },
  } as unknown as PrivateBookshelfApi;
  return { api, adminTaskBooks, adminAudioInventoryAction, tasks, stock, chapters };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});

test.each([false, true])('loads one book snapshot beside or before the unchanged directory (mobile=%s)', async (mobile) => {
  vi.spyOn(window, 'matchMedia').mockReturnValue({ ...window.matchMedia(''), matches: mobile });
  const { api, adminTaskBooks } = fixture();
  const view = render(<AdminChapters api={api} book={book} />);
  const directory = screen.getByRole('heading', { name: '章节列表' }).closest('section');
  const toggle = screen.queryByRole('button', { name: '任务与库存总览' });
  if (mobile) {
    expect(toggle).toHaveProperty('ariaExpanded', 'false');
    expect(screen.queryByRole('region', { name: '任务与库存总览' })).toBeNull();
    expect(toggle?.closest('section')?.nextElementSibling).toBe(directory);
    fireEvent.click(toggle!);
    expect(toggle).toHaveProperty('ariaExpanded', 'true');
  } else expect(toggle).toBeNull();
  const overview = screen.getByRole('region', { name: '任务与库存总览' });
  const panel = within(overview);
  expect(await panel.findByRole('link', { name: '灯塔' })).toHaveProperty('hash', `${root}/2/audio`);
  expect(panel.getByRole('link', { name: '海风' })).toHaveProperty('hash', `${root}/3/audio`);
  expect(panel.getByText('连续可播').nextElementSibling?.textContent).toBe('1 章');
  expect(panel.getByText('库存待补')).toBeTruthy();
  expect(panel.getByRole('link', { name: '补齐章节音频' })).toHaveProperty('hash', '#tasks/fill/' + encodeURIComponent(book.id));
  expect(panel.getByText(/暂无补货任务/)).toBeTruthy();
  expect(panel.getByRole('link', { name: '第 4 章' })).toHaveProperty('hash', `${root}/4/audio`);
  expect(panel.getByRole('link', { name: '查看本书全部任务' })).toHaveProperty('hash', `#tasks?view=active&book=${encodeURIComponent(book.id)}`);
  const summary = within(panel.getByRole('region', { name: '本书活动任务' }));
  expect(summary.getAllByRole('article')).toHaveLength(2);
  for (const label of ['补齐章节音频', '等待中', '序 · 共 2 章', '音频存储空间不足。', '章节重新处理', '待确认']) {
    expect(summary.getByText(label)).toBeTruthy();
  }
  expect(summary.getByRole('link', { name: '前往确认' })).toHaveProperty('hash', `${root}/3/audio`);
  expect(overview.textContent).not.toMatch(/audio:a|reprocess:b|storage_full/);
  expect(panel.getByRole('button', { name: /海风.*待确认/ })).toBeTruthy();
  if (mobile) {
    fireEvent.click(toggle!);
    expect(screen.queryByRole('region', { name: '任务与库存总览' })).toBeNull();
  } else expect(overview.previousElementSibling).toBe(directory);
  expect(screen.getByRole('link', { name: /灯塔 待分析/ })).toHaveProperty('hash', `${root}/2/audio`);
  expect(adminTaskBooks).toHaveBeenCalledExactlyOnceWith({ book_id: book.id });
  view.rerender(<AdminChapters api={api} book={book} ordinal={2} />);
  await screen.findByRole('heading', { name: '灯塔' });
  expect(screen.queryByRole('region', { name: '任务与库存总览' })).toBeNull();
  expect(adminTaskBooks).toHaveBeenCalledOnce();
});

test('mobile book heading exposes the same direct management routes as the shelf menu', async () => {
  vi.spyOn(window, 'matchMedia').mockReturnValue({ ...window.matchMedia(''), matches: true });
  const { api, adminAudioInventoryAction } = fixture();
  const details = { ...book, author: '林舟', chapter_count: 3 };
  window.history.replaceState(null, '', root);
  render(<AdminChapters api={api} book={details} />);
  expect(screen.getByRole('heading', { level: 1, name: book.title })).toBeTruthy();
  expect(screen.getByText('林舟')).toBeTruthy();
  expect(screen.getByText('已上架')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '更多操作' }));
  const menu = within(await screen.findByRole('dialog', { name: book.title }));
  const access = menu.getByRole('link', { name: '读者权限' });
  const info = `#books/${encodeURIComponent(book.id)}/info`;
  expect(access).toHaveProperty('hash', `${info}/access`);
  expect(menu.getByRole('link', { name: '永久删除' })).toHaveProperty('hash', `${info}/delete`);
  expect(window.location.hash).toBe(root);
  fireEvent.click(access);
  expect(window.location.hash).toBe(`${info}/access`);
  expect(adminAudioInventoryAction).not.toHaveBeenCalled();
});

test('can navigate from the overview to a different page while the first directory request is pending', async () => {
  const { api, chapters } = fixture();
  chapters.forEach((chapter) => { chapter.ordinal += 50; });
  const list = vi.spyOn(api.adminChapterMedia, 'list').mockImplementation(async (_id, query) => {
    if (query?.page !== 2) return new Promise(() => {});
    return { page: 2, per_page: 50, filtered_total: 53, total_chapters: 53, content_version: 3, cast_revision_id: null,
      chapters: chapters.map(({ ordinal, title }) => ({ chapter_ordinal: ordinal, title, status: 'empty' as const,
        segments: 0, expected_segments: 0, bytes: 0 })) };
  });
  const view = render(<AdminChapters api={api} book={book} />);
  fireEvent.click(await screen.findByRole('button', { name: /灯塔.*排队中/ }));
  expect(window.location.hash).toBe(`${root}/52/audio`);
  view.rerender(<AdminChapters api={api} book={book} ordinal={52} />);
  await screen.findByRole('heading', { name: '灯塔' });
  expect(list.mock.calls.at(-1)?.[1]?.page).toBe(2);
});

test('handles missing titles and no listening record, and only displays demand without a replenishment job', async () => {
  const { api, tasks, stock, adminAudioInventoryAction } = fixture();
  stock.focus_ordinal = null;
  stock.continuous_end = 8;
  tasks[0]!.kind = 'replenishment';
  render(<AdminChapters api={api} book={book} />);
  expect(await screen.findByText('尚无收听记录')).toBeTruthy();
  expect(screen.getByRole('link', { name: '第 8 章' })).toHaveProperty('hash', `${root}/8/audio`);
  expect(screen.queryByText(/暂无补货任务/)).toBeNull();
  const pause = screen.getByRole('button', { name: '暂停库存' });
  fireEvent.click(pause);
  fireEvent.click(pause);
  await screen.findByText('库存已暂停');
  fireEvent.click(screen.getByRole('button', { name: '恢复库存' }));
  await screen.findByText('自动准备已恢复。');
  expect(adminAudioInventoryAction.mock.calls).toEqual([[book.id, 'pause'], [book.id, 'resume']]);
});

test.each([
  { state: 'none', paused: null, label: '未登记自动补货' },
  { state: 'satisfied', paused: false, label: '库存已满足' },
] as const)('shows $label without implying a replenishment job', async ({ state, paused, label }) => {
  const { api, stock, tasks } = fixture();
  const retryAt = new Date(Date.now() + 60_000).toISOString();
  Object.assign(stock, { state, paused, next_ordinal: null });
  Object.assign(tasks[0]!, { reason: 'capacity', retry_at: retryAt });
  render(<AdminChapters api={api} book={book} />);
  const panel = within(screen.getByRole('region', { name: '任务与库存总览' }));
  expect(await panel.findByText(label)).toBeTruthy();
  expect(panel.getByRole('button', { name: '暂停库存' })).toHaveProperty('disabled', paused === null);
  expect(panel.queryByText(/暂无补货任务/)).toBeNull();
  expect(panel.getByText('等待合成服务释放可用容量。')).toBeTruthy();
  expect(panel.getByText(/预计重试/).querySelector('time')).toHaveProperty('dateTime', retryAt);
});

test('inventory capacity without an automatic job is separate from provider backoff, and failure links preserve book filters', async () => {
  const { api, stock, tasks } = fixture();
  tasks.length = 0;
  Object.assign(stock, { state: 'waiting', next_ordinal: null, reason: 'capacity' });
  const view = render(<AdminChapters api={api} book={book} />);
  expect(await screen.findByText('当前没有可调度的补货章节。')).toBeTruthy();
  expect(screen.getByText('暂无补货任务')).toBeTruthy();
  expect(screen.queryByText(/合成服务/)).toBeNull();
  view.unmount();
  Object.assign(stock, { state: 'failed', reason: null });
  render(<AdminChapters api={api} book={book} />);
  expect(await screen.findByRole('link', { name: '查看音频任务失败记录' }))
    .toHaveProperty('hash', `#tasks?view=history&book=${encodeURIComponent(book.id)}&category=audio&status=failed`);
});

test('defers the first snapshot while hidden, polls every five seconds while visible and stops on unmount', async () => {
  vi.useFakeTimers();
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  const { api, adminTaskBooks } = fixture();
  const view = render(<AdminChapters api={api} book={book} />);
  await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
  expect(adminTaskBooks).not.toHaveBeenCalled();
  visibility.mockReturnValue('visible');
  await act(async () => { fireEvent(document, new Event('visibilitychange')); });
  expect(adminTaskBooks).toHaveBeenCalledOnce();
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  expect(adminTaskBooks).toHaveBeenCalledTimes(2);
  visibility.mockReturnValue('hidden');
  await act(async () => { await vi.advanceTimersByTimeAsync(15000); });
  expect(adminTaskBooks).toHaveBeenCalledTimes(2);
  view.unmount();
  visibility.mockReturnValue('visible');
  fireEvent(document, new Event('visibilitychange'));
  await vi.advanceTimersByTimeAsync(5000);
  expect(adminTaskBooks).toHaveBeenCalledTimes(2);
});
