import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { AdminAudioForm } from '@/components/privateBookshelf/AdminAudioForm';
import { AdminTasks } from '@/components/privateBookshelf/AdminTasks';
import type { AdminBook, PrivateBookshelfApi } from '@/services/privateBookshelf';

const book = { id: 'book/1', title: '雾港来信', enabled: true, content_version: 1 } as AdminBook;
const directory = {
  content_version: 1, analysis_base: 'snapshot', cast_revision_id: 'cast', total_chapters: 5, per_page: 32,
  chapters: ['序幕', '来信', '旧港', '风暴', '归来'].map((title, index) => ({
    title, chapter_ordinal: index + 1, status: index % 2 ? 'complete' : 'partial',
  })),
};
function setup(mode: 'fill' | 'analysis', extra = {}) {
  const onSubmitted = vi.fn();
  const adminStartAudioJob = vi.fn(async () => ({ id: 'job/1' }));
  const adminStartAiJob = vi.fn(async () => ({ id: 'analysis/1' }));
  const api = {
    adminChapterMedia: { list: async () => directory }, adminStartAudioJob,
    adminBookCast: async () => ({ content_version: 1, cast_revision_id: 'cast', ready: true }),
    adminAudioInventory: async () => [], adminAudioJobs: async () => [],
    adminAiSettings: async () => ({ models: [{ enabled: true, active: true, account_id: 'secret-account', model_id: 'secret-model' }] }),
    previewChapterReprocess: async (_book: string, { start, end }: { start: number; end: number }) => ({
      chapters: directory.chapters.slice(start - 1, end).map(({ chapter_ordinal }) => ({ ordinal: chapter_ordinal, ai_chars: 50 })),
      missing: [start], unknown_usage: true,
    }),
    adminAiJobs: async () => [], adminStartAiJob, ...extra,
  } as unknown as PrivateBookshelfApi;
  const props = { api, mode, books: [book, { ...book, id: 'book2', title: '雪山' }], initialBookId: book.id, onSubmitted };
  const view = render(<AdminAudioForm {...props} />);
  return { onSubmitted, adminStartAudioJob, adminStartAiJob, api, view };
}
afterEach(cleanup);

test('only missing runs are submitted and a lost response stops subsequent submissions', async () => {
  const { adminStartAudioJob, onSubmitted } = setup('fill');
  adminStartAudioJob.mockResolvedValueOnce({ id: 'job/1' }).mockRejectedValueOnce(new Error('private network error'));
  expect(await screen.findByText('需补齐 3 章')).toBeTruthy();
  expect(screen.getByText('已可播 2 章')).toBeTruthy();
  expect(screen.getByText(/可能消耗分析及合成额度/)).toBeTruthy();
  expect(adminStartAudioJob).not.toHaveBeenCalled();
  const submit = screen.getByRole('button', { name: '确认补齐 3 章' });
  fireEvent.click(submit);
  fireEvent.click(submit);
  expect((await screen.findByRole('alert')).textContent).toContain('已确认创建 1 个任务');
  expect(adminStartAudioJob.mock.calls).toEqual([[book.id, { start: 1, end: 1 }], [book.id, { start: 3, end: 3 }]]);
  expect(screen.queryByText(/private network error/)).toBeNull();
  expect(screen.getByRole('link', { name: '查看已提交的任务' })).toHaveProperty('hash', '#audio-jobs/book%2F1/job%2F1');
  expect(onSubmitted).not.toHaveBeenCalled();
});

test('a fill starts at the listening position and excludes complete chapters', async () => {
  const { adminStartAudioJob, onSubmitted } = setup('fill', { adminAudioInventory: async () => [{ book_id: book.id, focus_ordinal: 3 }] });
  expect(await screen.findByRole('button', { name: /选择起始章节.*旧港/ })).toBeTruthy();
  expect(screen.queryByRole('spinbutton')).toBeNull();
  fireEvent.click(await screen.findByRole('button', { name: '确认补齐 2 章' }));
  await waitFor(() => expect(onSubmitted).toHaveBeenCalledExactlyOnceWith(book.id));
  expect(adminStartAudioJob.mock.calls).toEqual([[book.id, { start: 3, end: 3 }], [book.id, { start: 5, end: 5 }]]);
});

test('leaving while a fill request is in flight stops the remaining writes and navigation', async () => {
  const pending = Promise.withResolvers<{ id: string }>();
  const { adminStartAudioJob, onSubmitted, view } = setup('fill');
  adminStartAudioJob.mockReturnValueOnce(pending.promise);
  fireEvent.click(await screen.findByRole('button', { name: '确认补齐 3 章' }));
  expect(adminStartAudioJob).toHaveBeenCalledTimes(1);
  view.unmount();
  pending.resolve({ id: 'first' });
  await pending.promise;
  expect(adminStartAudioJob).toHaveBeenCalledTimes(1);
  expect(onSubmitted).not.toHaveBeenCalled();
});

test('overlapping work prevents duplicate fills and links to the existing task', async () => {
  const { adminStartAudioJob } = setup('fill', { adminAudioJobs: async () => [{ book_id: book.id, id: 'job/1', status: 'paused',
    content_version: 1, chapter_start: 3, chapter_end: 4 }] });
  expect(await screen.findByRole('link', { name: /范围内已有未完成/ })).toHaveProperty('hash', '#audio-jobs/book%2F1/job%2F1');
  expect(screen.queryByRole('button', { name: /确认补齐/ })).toBeNull();
  expect(adminStartAudioJob).not.toHaveBeenCalled();
});

test('a complete range has no zero count or confirmation', async () => {
  setup('fill', { adminChapterMedia: { list: async () => ({ ...directory, chapters: directory.chapters.map((chapter) => ({ ...chapter, status: 'complete' })) }) } });
  expect(await screen.findByText(/无需补齐/)).toBeTruthy();
  expect(screen.queryByText(/补齐 0 章|确认补齐/)).toBeNull();
});

test('missing cast directs the administrator back to the task context', async () => {
  setup('fill', { adminBookCast: async () => ({ ready: false, reason: 'cast_not_published' }) });
  expect(await screen.findByRole('link', { name: '查看本书配音' })).toHaveProperty('hash', '#books/book%2F1/cast/tasks');
  expect(screen.queryByText(/确认补齐/)).toBeNull();
});

async function confirmScope(all = true) {
  const next = await screen.findByRole('button', { name: '下一步，核对范围' });
  await waitFor(() => expect(next).toHaveProperty('disabled', false));
  if (all) fireEvent.click(screen.getByRole('button', { name: '全书' }));
  await waitFor(() => expect(next).toHaveProperty('disabled', false));
  fireEvent.click(next);
  return screen.findByRole('button', { name: `确认分析 ${all ? 5 : 1} 章` });
}

test('whole-book analysis confirms the selected title range and budget without revealing service identifiers', async () => {
  const { adminStartAiJob, onSubmitted } = setup('analysis');
  fireEvent.change(screen.getByLabelText('选择书籍'), { target: { value: 'book2' } });
  const submit = await confirmScope();
  expect(screen.getByText('序幕 至 归来')).toBeTruthy();
  expect(screen.getByText('全书 · 共 5 章')).toBeTruthy();
  expect(screen.getByText(/保留现有录音，不更新音频/)).toBeTruthy();
  expect(screen.getByText(/预计 AI 字符数 50。可能消耗分析额度/)).toBeTruthy();
  expect(document.body.textContent).not.toMatch(/secret-account|secret-model/);
  expect(adminStartAiJob).not.toHaveBeenCalled();
  fireEvent.click(submit);
  await waitFor(() => expect(onSubmitted).toHaveBeenCalledExactlyOnceWith('book2', 'ai:analysis/1'));
  expect(adminStartAiJob).toHaveBeenCalledExactlyOnceWith({ target: { book_id: 'book2', analysis_base: 'snapshot', ranges: [{ start: 1, end: 5 }] },
    mode: 'missing', request_id: expect.any(String) });
});

test('a paused task can be inspected without blocking overlap', async () => {
  const { adminStartAiJob } = setup('analysis', { adminAiJobs: async () => [{ current: true, bookId: book.id, id: 'ai/1', status: 'paused' }] });
  const submit = await confirmScope(false);
  expect(screen.getByRole('link', { name: '查看已有任务' })).toHaveProperty('hash', '#tasks/detail/ai%3Aai%2F1');
  fireEvent.click(submit);
  expect(adminStartAiJob).toHaveBeenCalledOnce();
});

test('unknown receipt reads jobs and only explicit reconciliation resends the same request ID', async () => {
  const adminAiJobs = vi.fn(async () => []);
  const { adminStartAiJob, onSubmitted } = setup('analysis', { adminAiJobs });
  adminStartAiJob.mockRejectedValueOnce(new Error('offline'));
  const submit = await confirmScope(false);
  fireEvent.click(submit);
  fireEvent.click(submit);
  const retry = await screen.findByRole('button', { name: '用原请求核实' });
  expect(adminAiJobs).toHaveBeenCalledTimes(2);
  expect(adminStartAiJob).toHaveBeenCalledTimes(1);
  expect(onSubmitted).not.toHaveBeenCalled();
  fireEvent.click(retry);
  await waitFor(() => expect(onSubmitted).toHaveBeenCalledOnce());
  expect(adminStartAiJob.mock.calls[0]).toEqual(adminStartAiJob.mock.calls[1]);
});

test('an accepted whole-book job opens by ID even if it finished before the first active read', async () => {
  const { api, view } = setup('analysis');
  view.unmount();
  const adminAiJobStatus = vi.fn(async () => ({ job: { id: 'analysis/1', bookId: book.id, current: true, contentVersion: 1,
    status: 'ready', completedChapters: 5, totalChapters: 5 } }));
  const props = { api: { ...api, adminAiJobStatus } as unknown as PrivateBookshelfApi, books: [book],
    load: async () => ({ tasks: [], reading_file_queue: null, next_offset: null }) };
  const route = 'tasks/analysis/book%2F1';
  window.history.replaceState(null, '', `#${route}`);
  const { rerender } = render(<AdminTasks {...props} route={route} />);
  fireEvent.click(await confirmScope());
  await waitFor(() => expect(window.location.hash).toBe('#tasks/detail/ai%3Aanalysis%2F1?view=active&book=book%2F1'));
  rerender(<AdminTasks {...props} route='tasks/detail/ai%3Aanalysis%2F1' search='view=active&book=book%2F1' />);
  expect(await screen.findByRole('heading', { name: '章节分析' })).toBeTruthy();
  expect(await screen.findByRole('link', { name: '查看人物分析结果' })).toHaveProperty('hash', '#jobs/analysis%2F1');
  expect(adminAiJobStatus).toHaveBeenCalledWith('analysis/1', expect.any(AbortSignal));
  expect(screen.getByRole('link', { name: /查看章节分析/ })).toHaveProperty('hash', '#books/book%2F1/chapters/1/analysis');
  expect(screen.getByRole('link', { name: '返回任务列表' })).toHaveProperty('hash', '#tasks?view=active&book=book%2F1');
  rerender(<AdminTasks {...props} route='tasks' search='view=active&book=book%2F1' />);
  expect(await screen.findByText('筛选书籍 · 雾港来信')).toBeTruthy();
  expect(screen.getByRole('link', { name: '清除筛选' })).toHaveProperty('hash', '#tasks?view=active');
});
