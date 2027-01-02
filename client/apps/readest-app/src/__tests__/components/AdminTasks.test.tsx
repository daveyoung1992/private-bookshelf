import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
const history = 'view=history';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

test('history shows real progress and navigates to analysis, with no zero queue, diagnostic board or manual polling controls', async () => {
  const load = vi.fn(async () => page([analysis], 30));
  render(<AdminTasks {...props} load={load} search={history} />);
  expect(screen.getByRole('tab', { name: '历史记录', selected: true })).toBeTruthy();
  const link = await screen.findByRole('link', { name: /章节分析 · 任务测试书 · 已暂停/ });
  expect(link).toHaveProperty('hash', '#tasks/detail/ai%3Aanalysis%2F1?view=history');
  expect(within(link).getByRole('progressbar')).toHaveProperty('value', 2);
  expect(within(link).getByText('67%')).toBeTruthy();
  expect(screen.queryByRole('link', { name: /自动准备/ })).toBeNull();
  expect(screen.getByRole('link', { name: '章节分析' })).toHaveProperty('hash', '#tasks/analysis/book%2F1?view=history');
  expect(screen.getByRole('link', { name: '补齐章节音频' })).toHaveProperty('hash', '#tasks/fill/book%2F1?view=history');
  expect(screen.getAllByRole('combobox')).toHaveLength(3);
  expect(document.body.textContent).not.toMatch(/统一任务|AI 任务|临时预览|刷新任务|0 个|朗读补分析|租约/);
  expect(api.adminTaskBooks).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '下一页' }));
  expect(window.location.hash).toBe('#tasks?view=history&page=2');
});

test('history keeps a whole page mounted and only resolves nearby audio rows once', async () => {
  const callbacks = new Map<Element, (visible: boolean) => void>();
  vi.stubGlobal('IntersectionObserver', class {
    private target?: Element;
    private readonly show = (visible: boolean) => this.notify([{ isIntersecting: visible }]);
    constructor(private readonly notify: (items: { isIntersecting: boolean }[]) => void) {}
    observe(el: Element) { this.target = el; callbacks.set(el, this.show); }
    disconnect() {
      if (this.target && callbacks.get(this.target) === this.show) callbacks.delete(this.target);
    }
  });
  const tasks = Array.from({ length: 30 }, (_, i): AdminTask => ({ ...analysis, category: 'audio', operation: 'audio',
    id: 'audio:' + i, job_id: String(i), status: 'ready' }));
  let finish!: (result: AdminTaskPage) => void;
  const load = vi.fn(() => new Promise<AdminTaskPage>(resolve => { finish = resolve; }));
  const adminAudioJob = vi.fn(async (id: string) => ({ id, book_id: book.id, progress: { chapters_total: 3 } }));
  const view = render(<AdminTasks {...props} api={{ ...api, adminAudioJob } as unknown as PrivateBookshelfApi} load={load} search={history} />);
  await waitFor(() => expect(load).toHaveBeenCalledTimes(1));
  expect(callbacks.size).toBe(0);
  expect(adminAudioJob).not.toHaveBeenCalled();
  finish(page(tasks, 30));
  const rows = await screen.findAllByRole('listitem');
  expect(rows).toHaveLength(30);
  expect(adminAudioJob).not.toHaveBeenCalled();
  const last = rows[29]!;
  // The rows can commit before their passive effects register the observers.
  await waitFor(() => expect(rows.every(row => callbacks.has(row))).toBe(true));
  expect(callbacks.size).toBe(30);
  const show = callbacks.get(last)!;
  await act(async () => show(false));
  expect(adminAudioJob).not.toHaveBeenCalled();
  await act(async () => show(true));
  expect(adminAudioJob).toHaveBeenCalledExactlyOnceWith('29');
  await waitFor(() => expect(callbacks.has(last)).toBe(false));
  expect(callbacks.size).toBe(29);
  // Notifications already queued before disconnect must not resolve the row again.
  await act(async () => { show(false); show(true); });
  expect(adminAudioJob).toHaveBeenCalledTimes(1);
  expect(load).toHaveBeenCalledTimes(1);
  expect(screen.getAllByRole('listitem')[29]).toBe(last);
  view.unmount();
  expect(callbacks.size).toBe(0);
});

test('history details read only the opening page and return with its filters and page', async () => {
  const task: AdminTask = { ...analysis, id: 'audit:9', category: 'reclaim', operation: 'audio_reclaim', job_id: null, status: 'failed' };
  const load = vi.fn(async ({ offset }: AdminTaskQuery) => page(offset === 60 ? [task] : [], 90));
  const search = 'view=history&book=book%2F1&category=reclaim&status=failed&page=3';
  const expectedQuery = { view: 'history', book_id: book.id, category: 'reclaim', status: 'failed', limit: 30, offset: 60 };
  const { rerender } = render(<AdminTasks {...props} load={load} search={search} />);
  const row = await screen.findByRole<HTMLAnchorElement>('link', { name: '回收录音 · 任务测试书 · 需处理 · 详情' });
  const [route, detailSearch] = row.hash.slice(1).split('?');
  load.mockClear();
  rerender(<AdminTasks {...props} load={load} route={route} search={detailSearch} />);
  expect(await screen.findByRole('heading', { name: '回收录音' })).toBeTruthy();
  expect(load).toHaveBeenCalledExactlyOnceWith(expectedQuery);
  const back = screen.getByRole<HTMLAnchorElement>('link', { name: '返回任务列表' });
  expect(back.hash).toBe(`#tasks?${search}`);
  rerender(<AdminTasks {...props} load={load} search={back.hash.split('?')[1]} />);
  expect(screen.getByLabelText('按类型筛选')).toHaveProperty('value', 'reclaim');
  expect(screen.getByLabelText('任务状态')).toHaveProperty('value', 'failed');
  expect(screen.getByLabelText('按书筛选')).toHaveProperty('value', book.id);
  expect(await screen.findByText('第 3 页')).toBeTruthy();
});

test('import details resolve by stable ID and show only the matching original directory and format', async () => {
  const imported: AdminTask = { ...analysis, id: 'version:1/2', category: 'import', operation: 'imported', job_id: null, status: 'ready', format: 'epub', progress: undefined };
  const load = async ({ offset }: AdminTaskQuery) => offset ? page([imported]) : page([analysis], 30);
  const { rerender } = render(<AdminTasks {...props} load={load} route='tasks/detail/version%3A1%2F2' />);
  expect(await screen.findByText('序章 至 来信 · 共 3 章')).toBeTruthy();
  expect(screen.getByText('DOCX')).toBeTruthy();
  expect(screen.getByText('100%')).toBeTruthy();
  expect(screen.getByRole('link', { name: /查看导入书籍/ })).toHaveProperty('hash', '#books/book%2F1/chapters');
  expect(screen.queryByRole('button', { name: '处理完成' })).toBeNull();
  expect(screen.getByRole('region', { name: '任务详情' }).querySelector('a')?.textContent).toContain('查看导入书籍');
  rerender(<AdminTasks {...props} load={async () => page([{ ...imported, id: 'gone', book_id: null, book_title: null }])} route='tasks/detail/gone' />);
  expect(await screen.findByText('书籍已不可用')).toBeTruthy();
  expect(screen.queryByRole('link', { name: /查看导入书籍/ })).toBeNull();
  expect(screen.queryByRole('progressbar')).toBeNull();
});

test('per-book filtering reaches older failures and renders real audio and reading routes', async () => {

  const failure: AdminTask = { ...analysis, id: 'audio:2', book_id: '新/书', book_title: '旧港', category: 'audio', operation: 'audio',
    job_id: 'job/2', reason: 'quota', status: 'waiting', retry_at: '2026-04-12T00:00:00Z' };
  const load = vi.fn(async ({ category }: AdminTaskQuery) => page(category === 'ai' ? [] : [failure]));
  const adminAudioJob = vi.fn(async () => ({ id: 'job/2', book_id: '新/书', content_version: 2, regeneration: {}, chapter_start: 1, chapter_end: 3,
    progress: { chapters_total: 3 }, selection: { kind: 'range' } }));
  render(<AdminTasks api={{ ...api, adminAudioJob } as unknown as PrivateBookshelfApi} load={load} books={[book, { ...book, id: '新/书', title: '旧港' }]}
    search='view=history&book=%E6%96%B0%2F%E4%B9%A6' />);
  const link = await screen.findByRole('link', { name: /重新生成音频/ });
  expect(link).toHaveProperty('hash', '#tasks/detail/audio%3A2?view=history&book=%E6%96%B0%2F%E4%B9%A6');
  await waitFor(() => expect(link.textContent).toContain('序章 至 来信 · 共 3 章'));
  expect(screen.getByText('供应商额度不足。')).toBeTruthy();
  expect(screen.getByText(/已到重试时间/).querySelector('time')?.dateTime).toBe(failure.retry_at);
  expect(load).toHaveBeenLastCalledWith({ view: 'history', category: undefined, status: undefined, book_id: '新/书', limit: 30, offset: 0 });
  expect(api.adminTaskBooks).not.toHaveBeenCalled();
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
  const tasks: AdminTask[] = [
    { ...analysis, status: 'ready' },
    { ...analysis, category: 'reclaim', operation: 'audio_reclaim', id: 'partial', status: 'partial', book_title: null, job_id: null,
      reclaim: { bytes: 0, chapters: 0, remaining_bytes: 200 }, progress: undefined },
  ];
  const load = async ({ category }: AdminTaskQuery) => ({ ...page(tasks.filter(task => !category || task.category === category)),
    reading_file_queue: { pending: 3, due: 0, next_eligible_at: null } });
  render(<AdminTasks {...props} load={load} search='view=history&category=reclaim' />);
  expect(await screen.findByText(/还差 200 字节/)).toBeTruthy();
  expect(screen.getByText(/3 个阅读文件待回收/)).toBeTruthy();
  expect(screen.queryByText('已按需准备')).toBeNull();
  expect(document.body.textContent).not.toMatch(/已释放 0|已回收 0|0 个已到/);
});

test.each(['adopt', 'discard'])('review %s requires confirmation against the displayed candidate and disallows retry', async action => {
  const job = { id: 'candidate', bookId: book.id, current: true, contentVersion: 2, status: 'failed', targeted: true,
    error: 'revision_conflict', review: { ordinal: 3, resultId: 77, revisionId: 'reviewed' }, actions: ['retry', 'cancel'],
    ranges: [{ start: 2, end: 3 }], mode: 'rebuild', completedChapters: 1, reusedChapters: 0, totalChapters: 2 };
  const adminAiJobAction = vi.fn(async () => ({ ...job, status: action === 'adopt' ? 'ready' : 'canceled', review: undefined, error: null }));
  const client = { ...api, adminAiJobStatus: async () => ({ job }), adminAiJobAction,
    getAnalysisInventory: async () => ({ ready: [2, 3] }) } as unknown as PrivateBookshelfApi;
  render(<AdminTasks {...props} api={client} route='tasks/detail/ai%3Acandidate' />);
  await screen.findByText('待核对');
  expect(screen.getByRole('link', { name: '查看候选' })).toHaveProperty('hash', '#jobs/candidate');
  expect(screen.getByRole('link', { name: /查看源章节/ })).toHaveProperty('hash', '#books/book%2F1/chapters/3/analysis');
  expect(screen.queryByRole('button', { name: /重试任务|取消任务/ })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: action === 'adopt' ? '采用本章候选' : '放弃' }));
  expect(adminAiJobAction).not.toHaveBeenCalled();
  const confirm = screen.getByRole('button', { name: action === 'adopt' ? '确认采用本章候选' : '确认放弃本章候选' });
  fireEvent.click(confirm);
  fireEvent.click(confirm);
  await waitFor(() => expect(screen.queryByText('待核对')).toBeNull());
  expect(adminAiJobAction).toHaveBeenCalledExactlyOnceWith(job.id, { action, resultId: 77, revisionId: 'reviewed' });
});

test('targeted progress is independent of book coverage and opens the selected chapter', async () => {
  const job = { id: 'target', bookId: book.id, current: true, contentVersion: 2, status: 'ready', targeted: true,
    ranges: [{ start: 500, end: 500 }], mode: 'missing', completedChapters: 1, reusedChapters: 1, totalChapters: 1 };
  const client = { ...api, adminAiJobStatus: async () => ({ job }), getAnalysisInventory: async () => ({ ready: [1, 2, 500] }),
    adminChapterMedia: { list: async () => ({ ...directory, total_chapters: 1000, chapters: [{ chapter_ordinal: 500, title: '夏日' }] }) } } as unknown as PrivateBookshelfApi;
  render(<AdminTasks {...props} api={client} route='tasks/detail/ai%3Atarget' />);
  expect(await screen.findByText('3 / 1000 章')).toBeTruthy();
  expect(screen.getByText('仅补缺 · 第 500 章 · 共 1 章')).toBeTruthy();
  expect(screen.getByText('1 / 1 章')).toBeTruthy();
  expect(screen.getByText('复用 1 章 · 新完成 0 章')).toBeTruthy();
  expect(screen.getByRole('link', { name: /查看章节分析/ })).toHaveProperty('hash', '#books/book%2F1/chapters/500/analysis');
  expect(screen.getByRole('link', { name: '查看人物分析结果' })).toHaveProperty('hash', '#jobs/target');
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
