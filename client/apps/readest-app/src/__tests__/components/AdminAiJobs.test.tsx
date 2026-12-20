import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { AdminAiBook, AdminAiJobs } from '@/components/privateBookshelf/AdminAiJobs';
import { ApiError, type AdminBook, type AiJob, type PrivateBookshelfApi } from '@/services/privateBookshelf';

type JobStatus = Awaited<ReturnType<PrivateBookshelfApi['adminAiJobStatus']>>;
const job = {
  id: 'job', bookId: 'book', current: true, contentVersion: 1, status: 'ready', completedChapters: 1000, totalChapters: 1000,
} as AiJob;
const status: JobStatus = { job, completedSequence: 1000, latestRevisionId: null, publishedRevisionId: null, resultVersion: 'initial' };
const dialogue = Array.from({ length: 21 }, (_, index) => ({
  chapterId: 'chapter', start: index * 10, end: index * 10 + 2, quote: `发言 ${index + 1}`,
  paragraphIndex: index, endParagraphIndex: index, characterId: 'first',
}));
const characters = ['first', 'second'].map((id, index) => ({
  id, name: index === 0 ? '林青' : '周明', aliases: [], gender: null, age: null, personality: [], evidence: [],
}));
const review = {
  revision: null, publishedRevision: null, resultVersion: 'initial',
  chapters: [{ chapterId: 'chapter', ordinal: 1 }], result: { characters, dialogue },
};
const page = {
  chapters: review.chapters, revision: null, publishedRevision: null, resultVersion: 'initial',
  characters: characters.map(({ id, name }) => ({ id, name })), character: characters[0]!,
  dialogue: dialogue.slice(0, 20), page: 0, pageSize: 20, dialogueCount: 21,
};

function button(name: string) {
  return screen.getByRole<HTMLButtonElement>('button', { name });
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  window.location.hash = '';
});

test('a ready on-demand inventory is browsable without fetching or saving a whole-book review', async () => {
  const partial = { ...job, completedChapters: 4 };
  const adminAiJobStatus = vi.fn(async () => ({ ...status, job: partial }));
  const adminAiJobPage = vi.fn(async () => page);
  const adminAiJobReview = vi.fn();
  const adminSaveAiResult = vi.fn();
  const api = { adminAiJobStatus, adminAiJobPage, adminAiJobReview, adminSaveAiResult } as unknown as PrivateBookshelfApi;
  render(<AdminAiJobs api={api} books={[]} jobId={job.id} />);

  expect(await screen.findByText('发言 1')).toBeTruthy();
  expect(screen.getByText('按需库存已达标')).toBeTruthy();
  expect(screen.getByText('已分析 4 / 1000 章')).toBeTruthy();
  expect(screen.getByRole('link', { name: '查看章节分析' })).toHaveProperty('hash', '#books/book/chapters/1/analysis');
  expect(screen.getByRole('link', { name: '查看角色配音' })).toHaveProperty('hash', '#books/book/cast');
  expect(button('全书分析')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '开始复核' })).toBeNull();
  expect(adminAiJobReview).not.toHaveBeenCalled();
  expect(adminSaveAiResult).not.toHaveBeenCalled();
});

test('continuing from the book uses manual analysis and refreshes the status of the same job', async () => {
  const partial = { ...job, completedChapters: 4 };
  const running = { ...partial, status: 'running' as const };
  let current = partial;
  const adminAiJobs = vi.fn(async () => [current]);
  const adminAiJobStatus = vi.fn(async () => ({ ...status, job: current }));
  const adminStartAiJob = vi.fn(async () => { current = running; return running; });
  const api = {
    adminAiJobs, adminAiJobStatus, adminStartAiJob, adminAiJobPage: vi.fn(async () => page),
    adminChapterMedia: { list: vi.fn(async () => ({ total_chapters: 1000, per_page: 32, content_version: 1, chapters: [{ title: '章名' }] })) },
    adminAiSettings: vi.fn(async () => ({ models: [{ enabled: true, active: true, account_id: 'account', model_id: 'model' }] })),
  } as unknown as PrivateBookshelfApi;
  const book = { id: job.bookId, title: '测试书' } as AdminBook;
  render(<AdminAiBook api={api} book={book} jobId={job.id} />);

  await screen.findByText('如需复核全书，可手动继续分析剩余章节。');
  fireEvent.click(button('继续分析全书'));
  await waitFor(() => expect(button('确认全书分析').disabled).toBe(false));
  expect(adminStartAiJob).not.toHaveBeenCalled();
  fireEvent.click(button('确认全书分析'));
  expect(await screen.findByText('分析任务已提交。')).toBeTruthy();
  expect(adminStartAiJob).toHaveBeenCalledExactlyOnceWith(job.bookId);
  await waitFor(() => expect(screen.getAllByText('分析中')).toHaveLength(2));
  expect(adminAiJobStatus).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole('button', { name: '开始复核' })).toBeNull();
});

test('whole-book analysis requires a title and quota review and opens the returned task ID', async () => {
  const book = { id: 'book/1', title: '雾港', enabled: true } as AdminBook;
  const adminStartAiJob = vi.fn(async () => ({ ...job, id: 'new/job' }));
  const api = {
    adminAiJobs: vi.fn(async () => []), adminStartAiJob,
    adminChapterMedia: { list: vi.fn(async (_id: string, { page }: { page: number }) => ({
      total_chapters: 33, per_page: 32, content_version: 4, chapters: [{ title: page === 1 ? '序章' : '终曲' }],
    })) },
    adminAiSettings: vi.fn(async () => ({ models: [{ enabled: true, active: true, account_id: 'a', model_id: 'm' }] })),
  } as unknown as PrivateBookshelfApi;
  render(<AdminAiJobs api={api} books={[book]} jobId='' />);
  fireEvent.change(screen.getByLabelText('选择分析书籍'), { target: { value: book.id } });
  await waitFor(() => expect(button('全书分析').disabled).toBe(false));
  fireEvent.click(button('全书分析'));
  expect(await screen.findByText('序章 至 终曲 · 共 33 章')).toBeTruthy();
  expect(screen.getByText(/可能消耗分析额度/)).toBeTruthy();
  expect(adminStartAiJob).not.toHaveBeenCalled();
  await waitFor(() => expect(button('确认全书分析').disabled).toBe(false));
  fireEvent.click(button('确认全书分析'));
  await waitFor(() => expect(window.location.hash).toBe('#jobs/new%2Fjob'));
  expect(adminStartAiJob).toHaveBeenCalledExactlyOnceWith(book.id);
});

test('historical AI failures are read-only and never expose raw errors', async () => {
  const old = { ...job, current: false, status: 'failed', completedChapters: 0, error: 'untrusted provider text' };
  const api = { adminAiJobStatus: async () => ({ ...status, job: old }) } as unknown as PrivateBookshelfApi;
  render(<AdminAiJobs api={api} books={[]} jobId={old.id} />);
  expect(await screen.findByText(/历史任务，仅供查看/)).toBeTruthy();
  expect(screen.queryByText(old.error)).toBeNull();
  expect(screen.queryByRole('button', { name: /重试|取消任务|恢复/ })).toBeNull();
});

test('losing whole-book readiness locks an already opened review', async () => {
  const adminAiJobStatus = vi.fn(async () => status);
  const adminAiJobPage = vi.fn(async () => page);
  const adminAiJobReview = vi.fn(async () => review);
  const adminSaveAiResult = vi.fn();
  const api = { adminAiJobStatus, adminAiJobPage, adminAiJobReview, adminSaveAiResult } as unknown as PrivateBookshelfApi;
  render(<AdminAiJobs api={api} books={[]} jobId={job.id} />);
  fireEvent.click(await screen.findByRole('button', { name: '开始复核' }));
  const name = await screen.findByLabelText<HTMLInputElement>('姓名');
  fireEvent.change(name, { target: { value: '修订姓名' } });
  adminAiJobStatus.mockResolvedValueOnce({ ...status, job: { ...job, completedChapters: 4 } });
  fireEvent.click(button('刷新结果'));
  expect(await screen.findByText('按需库存已达标')).toBeTruthy();
  expect(name.closest('fieldset')).toHaveProperty('disabled', true);
  expect(screen.queryByRole('button', { name: '保存复核草稿' })).toBeNull();
  expect(screen.queryByRole('button', { name: '确认人物复核' })).toBeNull();
  fireEvent.submit(name.form!);
  expect(adminSaveAiResult).not.toHaveBeenCalled();
});

test('the detail polls status only, skipping hidden, pending and finished work', async () => {
  vi.useFakeTimers();
  const visibility = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  const running = { ...status, job: { ...job, status: 'running' as const, totalChapters: 1001 } };
  const adminAiJobStatus = vi.fn(async (): Promise<JobStatus> => running);
  const adminAiJobPage = vi.fn(async () => page);
  const adminAiJobReview = vi.fn(async () => review);
  const api = { adminAiJobStatus, adminAiJobPage, adminAiJobReview } as unknown as PrivateBookshelfApi;
  await act(async () => { render(<AdminAiJobs api={api} books={[]} jobId={job.id} />); });
  expect(adminAiJobPage).toHaveBeenCalledTimes(1);
  for (let tick = 0; tick < 3; tick++) await act(() => vi.advanceTimersByTimeAsync(5000));
  expect(adminAiJobStatus).toHaveBeenCalledTimes(4);
  expect(adminAiJobPage).toHaveBeenCalledTimes(1);
  expect(adminAiJobReview).not.toHaveBeenCalled();

  visibility.mockReturnValue(true);
  await act(() => vi.advanceTimersByTimeAsync(5000));
  expect(adminAiJobStatus).toHaveBeenCalledTimes(4);
  visibility.mockReturnValue(false);
  const pending = Promise.withResolvers<JobStatus>();
  adminAiJobStatus.mockReturnValueOnce(pending.promise);
  await act(() => vi.advanceTimersByTimeAsync(15_000));
  expect(adminAiJobStatus).toHaveBeenCalledTimes(5);
  await act(async () => pending.resolve({ ...status, resultVersion: 'ready' }));
  expect(adminAiJobPage).toHaveBeenCalledTimes(2);
  await act(() => vi.advanceTimersByTimeAsync(5000));
  expect(adminAiJobStatus).toHaveBeenCalledTimes(5);
});

test('cross-page edits preserve the original revision and survive a conflicting refresh', async () => {
  const adminAiJobStatus = vi.fn(async () => status);
  const adminAiJobPage = vi.fn(async () => page);
  const adminAiJobReview = vi.fn(async () => review);
  const adminSaveAiResult = vi.fn(async () => { throw new ApiError(409, 'conflict', 'revision_conflict'); });
  const api = { adminAiJobStatus, adminAiJobPage, adminAiJobReview, adminSaveAiResult } as unknown as PrivateBookshelfApi;
  render(<AdminAiJobs api={api} books={[]} jobId={job.id} />);
  await screen.findByRole('button', { name: '开始复核' });
  expect(adminAiJobReview).not.toHaveBeenCalled();
  fireEvent.click(button('开始复核'));
  const first = await screen.findByRole<HTMLSelectElement>('combobox', { name: '第 1 条发言的归属' });
  fireEvent.change(first, { target: { value: 'second' } });
  fireEvent.click(button('下一页'));
  const last = screen.getByRole<HTMLSelectElement>('combobox', { name: '第 21 条发言的归属' });
  fireEvent.change(last, { target: { value: '' } });
  adminAiJobStatus.mockResolvedValueOnce({ ...status, latestRevisionId: 'other-revision', resultVersion: 'other' });
  await act(async () => { fireEvent.click(button('刷新结果')); });
  expect(screen.getByRole<HTMLSelectElement>('combobox', { name: '第 21 条发言的归属' }).value).toBe('');
  expect(adminAiJobReview).toHaveBeenCalledTimes(1);
  fireEvent.click(button('保存复核草稿'));
  await screen.findByRole('alert');
  expect(adminSaveAiResult).toHaveBeenCalledWith(job.id, {
    baseRevisionId: null, publish: false, patch: { characters: [], dialogue: [
      { chapterId: 'chapter', start: 0, end: 2, characterId: 'second' },
      { chapterId: 'chapter', start: 200, end: 202, characterId: null },
    ] },
  });
  fireEvent.click(button('上一页'));
  expect(screen.getByRole<HTMLSelectElement>('combobox', { name: '第 1 条发言的归属' }).value).toBe('second');
});
