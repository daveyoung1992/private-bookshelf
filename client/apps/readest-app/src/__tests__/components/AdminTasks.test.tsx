import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { AdminTasks } from '@/components/privateBookshelf/AdminTasks';
import type { AdminBook, PrivateBookshelfApi } from '@/services/privateBookshelf';
import type { AdminTask, AdminTaskPage, AdminTaskQuery } from '@/services/privateBookshelf/adminTasks';

const book = { id: 'book/1', title: '任务测试书', format: 'DOCX', content_version: 2, enabled: true } as AdminBook;
const analysis: AdminTask = {
  id: 'ai:analysis/1', category: 'ai', operation: 'analysis', status: 'paused', format: null,
  book_id: book.id, book_title: book.title, content_version: 2, job_id: 'analysis/1',
  updated_at: '2026-05-01T00:00:00.000Z', progress: { completed: 2, total: 3 },
};
const directory = { total_chapters: 3, per_page: 32, content_version: 2,
  chapters: ['序章', '旧港', '来信'].map((title, index) => ({ title, chapter_ordinal: index + 1 })) };
function page(tasks: AdminTask[], next_offset: number | null = null): AdminTaskPage {
  return { tasks, next_offset, reading_file_queue: { pending: 0, due: 0, next_eligible_at: null } };
}
const api = { adminChapterMedia: { list: async () => directory }, adminTaskBooks: vi.fn(), adminAudioJob: vi.fn() } as unknown as PrivateBookshelfApi;
const props = { api, books: [book], load: async () => page([analysis]) };

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

test('one list shows real progress and navigates to analysis, with no zero queue, diagnostic board or manual polling controls', async () => {
  const load = vi.fn(async ({ offset }: AdminTaskQuery) => offset ? page([]) : page([analysis], 30));
  render(<AdminTasks {...props} load={load} />);
  const link = await screen.findByRole('link', { name: /分析章节 · 任务测试书 · 已暂停/ });
  expect(link).toHaveProperty('hash', '#tasks/detail/ai%3Aanalysis%2F1');
  expect(within(link).getByRole('progressbar')).toHaveProperty('value', 2);
  expect(within(link).getByText('67%')).toBeTruthy();
  expect(screen.getByRole('link', { name: /自动准备.*音频与分析库存/ })).toHaveProperty('hash', '#audio-jobs');
  expect(screen.getByRole('link', { name: '全书分析' })).toHaveProperty('hash', '#tasks/analysis/book%2F1');
  expect(screen.getAllByRole('combobox')).toHaveLength(3);
  expect(document.body.textContent).not.toMatch(/统一任务|AI 任务|临时预览|刷新任务|0 个|朗读补分析|租约/);
  expect(api.adminTaskBooks).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '下一页' }));
  expect(await screen.findByText('暂无任务记录。')).toBeTruthy();
  expect(load).toHaveBeenLastCalledWith({ category: undefined, status: undefined, limit: 30, offset: 30 });
  fireEvent.change(screen.getByLabelText('按类型筛选'), { target: { value: 'ai' } });
  fireEvent.change(screen.getByLabelText('任务状态'), { target: { value: 'paused' } });
  await waitFor(() => expect(load).toHaveBeenLastCalledWith({ category: 'ai', status: 'paused', limit: 30, offset: 0 }));
});

test('mobile continues through short pages, deduplicates and restores selected filters after returning', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  const load = vi.fn(async ({ offset }: AdminTaskQuery) => offset ? page([analysis, { ...analysis, id: 'ai:new', job_id: 'new', book_title: '历史任务书' }]) : page([analysis], 30));
  const view = render(<AdminTasks {...props} load={load} />);
  fireEvent.change(screen.getByLabelText('按类型筛选'), { target: { value: 'ai' } });
  const link = await screen.findByRole('link', { name: /历史任务书/ });
  expect(screen.getAllByRole('link', { name: /任务测试书/ })).toHaveLength(1);
  expect(screen.queryByRole('button', { name: '下一页' })).toBeNull();
  link.addEventListener('click', (event) => event.preventDefault());
  fireEvent.click(link);
  view.unmount();
  render(<AdminTasks {...props} load={load} />);
  expect(screen.getByLabelText('按类型筛选')).toHaveProperty('value', 'ai');
  expect(await screen.findByRole('link', { name: /历史任务书/ })).toBeTruthy();
  expect(screen.getByRole('link', { name: /任务测试书/ })).toBeTruthy();
});

test('import details resolve by stable ID and show only the matching original directory and format', async () => {
  const imported: AdminTask = { ...analysis, id: 'version:1/2', category: 'import', operation: 'imported', job_id: null, status: 'ready', format: 'epub', progress: undefined };
  const load = async ({ offset }: AdminTaskQuery) => offset ? page([imported]) : page([analysis], 30);
  const { rerender } = render(<AdminTasks {...props} load={load} route='tasks/detail/version%3A1%2F2' />);
  expect(await screen.findByText('序章 至 来信 · 共 3 章')).toBeTruthy();
  expect(screen.getByText('DOCX')).toBeTruthy();
  expect(screen.getByText('100%')).toBeTruthy();
  expect(screen.getByRole('link', { name: /查看导入书籍/ })).toHaveProperty('hash', '#books/book%2F1/chapters');
  expect(screen.getByRole('button', { name: '处理完成' })).toHaveProperty('disabled', true);
  rerender(<AdminTasks {...props} load={async () => page([{ ...imported, id: 'gone', book_id: null, book_title: null }])} route='tasks/detail/gone' />);
  expect(await screen.findByText('书籍已不可用')).toBeTruthy();
  expect(screen.queryByRole('link', { name: /查看导入书籍/ })).toBeNull();
  expect(screen.queryByRole('progressbar')).toBeNull();
});

test('per-book filtering reaches older failures, ignores late responses and renders real audio and reading routes', async () => {
  const pending = Promise.withResolvers<AdminTaskPage>();
  const failure: AdminTask = { ...analysis, id: 'audio:2', book_id: '新/书', book_title: '旧港', category: 'audio', operation: 'audio',
    job_id: 'job/2', reason: 'quota', status: 'waiting', retry_at: '2026-04-12T00:00:00Z' };
  const load = vi.fn(async ({ category, offset }: AdminTaskQuery) => {
    if (category === 'ai') return pending.promise;
    return offset ? page([failure]) : page([{ ...analysis, operation: 'reading_analysis', job_id: 'r/1' }], 30);
  });
  const adminAudioJob = vi.fn(async () => ({ id: 'job/2', book_id: '新/书', content_version: 2, regeneration: {}, chapter_start: 1, chapter_end: 3,
    progress: { chapters_total: 3 }, selection: { kind: 'range' } }));
  render(<AdminTasks api={{ ...api, adminAudioJob } as unknown as PrivateBookshelfApi} load={load} books={[book, { ...book, id: '新/书', title: '旧港' }]} />);
  expect(await screen.findByRole('link', { name: /分析章节/ })).toHaveProperty('hash', '#audio-jobs/book%2F1/r%2F1');
  fireEvent.change(screen.getByLabelText('按书筛选'), { target: { value: '新/书' } });
  const link = await screen.findByRole('link', { name: /重新生成音频/ });
  expect(link).toHaveProperty('hash', '#audio-jobs/%E6%96%B0%2F%E4%B9%A6/job%2F2');
  await waitFor(() => expect(link.textContent).toContain('序章 至 来信 · 共 3 章'));
  expect(screen.getByText('供应商额度不足。')).toBeTruthy();
  expect(screen.getByText(/预计重试/).querySelector('time')?.dateTime).toBe(failure.retry_at);
  fireEvent.change(screen.getByLabelText('按类型筛选'), { target: { value: 'ai' } });
  fireEvent.change(screen.getByLabelText('按类型筛选'), { target: { value: 'audio' } });
  await screen.findByText('供应商额度不足。');
  pending.resolve(page([]));
  expect(await screen.findByRole('link', { name: /重新生成音频/ })).toBeTruthy();
});

test('opening an aggregate audio record resolves the actual audio job and its allowed actions', async () => {
  const load = async () => page([{ ...analysis, id: 'audio:1', category: 'audio', operation: 'audio', job_id: 'audio/1' }]);
  const adminAudioJob = vi.fn(async () => ({ id: 'audio/1', book_id: book.id, content_version: 2, status: 'paused', actions: ['resume'],
    progress: { chapters_completed: 1, chapters_total: 2 }, chapter_start: 2, chapter_end: 3 }));
  render(<AdminTasks {...props} api={{ ...api, adminAudioJob } as unknown as PrivateBookshelfApi} load={load} route='tasks/detail/audio%3A1' />);
  expect(await screen.findByRole('link', { name: /查看源章节.*旧港/ })).toHaveProperty('hash', '#books/book%2F1/chapters/2/audio');
  expect(screen.getByRole('button', { name: '恢复任务' })).toBeTruthy();
  expect(adminAudioJob).toHaveBeenCalledExactlyOnceWith('audio/1');
});

test('attention keeps partial recovery and nonzero queue information without labeling on-demand work as whole-book completion', async () => {
  const load = async () => ({ ...page([
    { ...analysis, status: 'ready' },
    { ...analysis, category: 'reclaim', operation: 'audio_reclaim', id: 'partial', status: 'partial', book_title: null, job_id: null,
      reclaim: { bytes: 0, chapters: 0, remaining_bytes: 200 }, progress: undefined },
  ]), reading_file_queue: { pending: 3, due: 0, next_eligible_at: null } });
  render(<AdminTasks {...props} load={load} />);
  expect(await screen.findByText('已按需准备')).toBeTruthy();
  fireEvent.change(screen.getByLabelText('任务状态'), { target: { value: 'attention' } });
  expect(await screen.findByText(/还差 200 字节/)).toBeTruthy();
  expect(screen.getByText(/3 个阅读文件待回收/)).toBeTruthy();
  expect(screen.queryByText('已按需准备')).toBeNull();
  expect(document.body.textContent).not.toMatch(/已释放 0|已回收 0|0 个已到/);
});

test('analysis uses the real job ID, service actions and source without exposing account details', async () => {
  const job = { id: 'a/1', bookId: book.id, current: true, contentVersion: 2, status: 'running', completedChapters: 2, totalChapters: 5,
    modelId: 'secret-model', accountId: 'private-account', actions: ['pause', 'cancel'] };
  const adminAiJobStatus = vi.fn(async () => ({ job: { ...job } }));
  const adminAiJobAction = vi.fn(async () => { job.status = 'paused'; job.actions = ['resume']; });
  const client = { ...api, adminAiJobStatus, adminAiJobAction } as unknown as PrivateBookshelfApi;
  render(<AdminTasks {...props} api={client} route='tasks/detail/ai%3Aa%2F1' />);
  expect(await screen.findByText('40%')).toBeTruthy();
  expect(screen.getByText('2 / 5 章')).toBeTruthy();
  expect(screen.getByRole('link', { name: /查看源章节/ })).toHaveProperty('hash', '#books/book%2F1/chapters/1/analysis');
  expect(document.body.textContent).not.toMatch(/secret-model|private-account|重试 0/);
  fireEvent.click(screen.getByRole('button', { name: '暂停任务' }));
  expect(await screen.findByRole('button', { name: '恢复任务' })).toBeTruthy();
  expect(adminAiJobAction).toHaveBeenCalledExactlyOnceWith('a/1', 'pause');
  expect(adminAiJobStatus).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole('button', { name: '取消任务' })).toBeNull();
});
