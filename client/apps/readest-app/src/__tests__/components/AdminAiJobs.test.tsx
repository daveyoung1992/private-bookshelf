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
  vi.unstubAllGlobals();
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
  expect(button('选择分析范围')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '开始复核' })).toBeNull();
  expect(adminAiJobReview).not.toHaveBeenCalled();
  expect(adminSaveAiResult).not.toHaveBeenCalled();
});

test('conflict candidates remain browsable at zero completed chapters with no normal retry', async () => {
  const pending = { ...job, targeted: true, mode: 'rebuild', status: 'failed', error: 'revision_conflict', completedChapters: 0, totalChapters: 1,
    review: { ordinal: 500, resultId: 12, revisionId: 'r' } };
  const api = { adminAiJobStatus: async () => ({ ...status, job: pending }), adminAiJobPage: async () => page } as unknown as PrivateBookshelfApi;
  render(<AdminAiJobs api={api} books={[]} jobId={job.id} />);
  await screen.findByText('发言 1');
  expect(screen.getByText('待核对')).toBeTruthy();
  expect(screen.getByRole('link', { name: '返回任务核对候选' })).toHaveProperty('hash', '#tasks/detail/ai%3Ajob');
  expect(screen.queryByRole('button', { name: /重试|取消任务|开始复核/ })).toBeNull();
});

test('a targeted result browses chapter 500 without offering whole-book publication', async () => {
  const target = { ...job, targeted: true, mode: 'missing', ranges: [{ start: 500, end: 500 }], completedChapters: 1, totalChapters: 1, reusedChapters: 0 };
  const api = { adminAiJobStatus: async () => ({ ...status, job: target }), adminAiJobPage: async () => page } as unknown as PrivateBookshelfApi;
  render(<AdminAiJobs api={api} books={[{ id: job.bookId, chapter_count: 1000 } as AdminBook]} jobId={job.id} />);
  await screen.findByText('发言 1');
  expect(screen.getByText('仅补缺 · 第 500 章')).toBeTruthy();
  expect(screen.getByRole('link', { name: '查看章节分析' })).toHaveProperty('hash', '#books/book/chapters/500/analysis');
  expect(screen.queryByRole('button', { name: '开始复核' })).toBeNull();
  expect(screen.queryByText('全书分析完成')).toBeNull();
});

async function previewChapterReprocess(_id: string, { start, end }: { start: number; end: number }) {
  return { chapters: Array.from({ length: end - start + 1 }, (_, i) => ({ ordinal: start + i, ai_chars: 100 })), missing: [end] };
}

async function reviewAll() {
  const next = '下一步，核对范围';
  await waitFor(() => expect(button(next).disabled).toBe(false));
  fireEvent.click(button('全书'));
  await waitFor(() => expect(button(next).disabled).toBe(false));
  fireEvent.click(button(next));
}

test('continuing from the book opens the returned independent target job', async () => {
  const partial = { ...job, completedChapters: 4 };
  const running = { ...partial, id: 'new', status: 'running' as const };
  let current = partial;
  const adminAiJobs = vi.fn(async () => [current]);
  const adminAiJobStatus = vi.fn(async () => ({ ...status, job: current }));
  const adminStartAiJob = vi.fn(async () => { current = running; return running; });
  const api = {
    adminAiJobs, adminAiJobStatus, adminStartAiJob, adminAiJobPage: vi.fn(async () => page),
    previewChapterReprocess,
    adminChapterMedia: { list: vi.fn(async () => ({ analysis_base: 'snapshot', total_chapters: 1000, per_page: 32, content_version: 1,
      chapters: [{ title: '开篇', chapter_ordinal: 1 }, { title: '尾声', chapter_ordinal: 1000 }] })) },
    adminAiSettings: vi.fn(async () => ({ models: [{ enabled: true, active: true, account_id: 'account', model_id: 'model' }] })),
  } as unknown as PrivateBookshelfApi;
  const book = { id: job.bookId, title: '测试书' } as AdminBook;
  render(<AdminAiBook api={api} book={book} jobId={job.id} />);

  await screen.findByText('如需复核全书，可手动继续分析剩余章节。');
  fireEvent.click(button('继续分析'));
  await reviewAll();
  expect(adminStartAiJob).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByRole('button', { name: '确认分析 1000 章' }));
  await waitFor(() => expect(window.location.hash).toBe('#tasks/detail/ai%3Anew'));
  expect(adminStartAiJob).toHaveBeenCalledExactlyOnceWith({ target: { book_id: job.bookId, analysis_base: 'snapshot', ranges: [{ start: 1, end: 1000 }] },
    mode: 'missing', request_id: expect.any(String) });
  expect(screen.queryByRole('button', { name: '开始复核' })).toBeNull();
});

test('whole-book analysis requires a title and quota review and opens the returned task ID', async () => {
  const book = { id: 'book/1', title: '雾港', enabled: true } as AdminBook;
  const adminStartAiJob = vi.fn(async () => ({ ...job, id: 'new/job' }));
  const api = {
    adminAiJobs: vi.fn(async () => []), adminStartAiJob, previewChapterReprocess,
    adminChapterMedia: { list: vi.fn(async (_id: string, { page }: { page: number }) => ({
      analysis_base: 'snapshot', total_chapters: 33, per_page: 32, content_version: 4, chapters: [{ title: page === 1 ? '序章' : '终曲', chapter_ordinal: page === 1 ? 1 : 33 }],
    })) },
    adminAiSettings: vi.fn(async () => ({ models: [{ enabled: true, active: true, account_id: 'a', model_id: 'm' }] })),
  } as unknown as PrivateBookshelfApi;
  render(<AdminAiJobs api={api} books={[book]} jobId='' />);
  fireEvent.change(screen.getByLabelText('选择分析书籍'), { target: { value: book.id } });
  await waitFor(() => expect(button('选择分析范围').disabled).toBe(false));
  fireEvent.click(button('选择分析范围'));
  await reviewAll();
  expect(await screen.findByText('序章 至 终曲')).toBeTruthy();
  expect(await screen.findByText(/可能消耗分析额度/)).toBeTruthy();
  expect(adminStartAiJob).not.toHaveBeenCalled();
  fireEvent.click(button('确认分析 33 章'));
  await waitFor(() => expect(window.location.hash).toBe('#tasks/detail/ai%3Anew%2Fjob'));
  expect(adminStartAiJob).toHaveBeenCalledExactlyOnceWith({ target: { book_id: book.id, analysis_base: 'snapshot', ranges: [{ start: 1, end: 33 }] },
    mode: 'missing', request_id: expect.any(String) });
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

function phone() {
  const media = window.matchMedia('');
  vi.spyOn(window, 'matchMedia').mockReturnValue({ ...media, matches: true });
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(4000);
  const listeners = new Set<() => void>();
  vi.stubGlobal('IntersectionObserver', class {
    #notify: () => void;
    constructor(notify: (entries: { isIntersecting: boolean }[]) => void) {
      this.#notify = () => notify([{ isIntersecting: true }]);
    }
    observe() { listeners.add(this.#notify); }
    disconnect() { listeners.delete(this.#notify); }
  });
  const emit = (pulses: number) => act(() => {
    for (const notify of Array.from(listeners)) {
      for (let i = 0; i < pulses; i++) notify();
    }
  });
  return {
    observed: () => listeners.size,
    emit,
    // A dialogue row can commit before the passive effect calls observe().
    more: (pulses = 1) => waitFor(() => {
      expect(listeners.size).toBeGreaterThan(0);
      emit(pulses);
    }),
  };
}

test.each([0, 1, 20, 21])('mobile browsing stops at the exact end of %i lines', async count => {
  const tail = phone();
  const adminAiJobPage = vi.fn(async (_id: string, index: number) => ({ ...page, page: index, dialogueCount: count,
    dialogue: dialogue.slice(index * 20, Math.min(count, (index + 1) * 20)) }));
  const api = { adminAiJobStatus: async () => status, adminAiJobPage } as unknown as PrivateBookshelfApi;
  render(<main className='pbs-admin-main'><AdminAiJobs api={api} books={[]} jobId={job.id} /></main>);
  await screen.findByRole('button', { name: '开始复核' });
  if (count > 20) {
    await tail.more(2);
    await screen.findByText('发言 21');
  }
  expect(screen.queryByRole('button', { name: '下一页' })).toBeNull();
  expect(tail.observed()).toBe(0);
  expect(adminAiJobPage.mock.calls.map(call => call[1])).toEqual(count > 20 ? [0, 1] : [0]);
});

test('mobile discards the old continuation after a character change and retries only the failed batch', async () => {
  const tail = phone();
  const first = Promise.withResolvers<typeof page>();
  const changed = Promise.withResolvers<typeof page>();
  const pending = Promise.withResolvers<typeof page>();
  const adminAiJobPage = vi.fn(async (_id: string, index: number, selected?: string, _signal?: AbortSignal) => {
    if (!index) return selected ? changed.promise : first.promise;
    if (!selected) return pending.promise;
    throw new ApiError(503, 'unavailable');
  });
  const api = { adminAiJobStatus: async () => status, adminAiJobPage } as unknown as PrivateBookshelfApi;
  render(<main className='pbs-admin-main'><AdminAiJobs api={api} books={[]} jobId={job.id} /></main>);
  await waitFor(() => expect(adminAiJobPage).toHaveBeenCalledTimes(1));
  expect(tail.observed()).toBe(0);
  tail.emit(1);
  expect(adminAiJobPage.mock.calls.map(call => call[1])).toEqual([0]);
  first.resolve(page);
  await screen.findByText('发言 1');
  await tail.more();
  expect(adminAiJobPage.mock.calls.map(call => call[1])).toEqual([0, 1]);
  fireEvent.change(screen.getByLabelText('选择人物'), { target: { value: 'second' } });
  await waitFor(() => expect(adminAiJobPage).toHaveBeenCalledTimes(3));
  expect(adminAiJobPage.mock.calls[1]?.[3]?.aborted).toBe(true);
  await act(async () => pending.resolve({ ...page, page: 1, dialogue: [{ ...dialogue[20]!, quote: '过期结果' }] }));
  expect(screen.queryByText('过期结果')).toBeNull();
  // Changing the character retires the observer while its new first page loads.
  expect(tail.observed()).toBe(0);
  tail.emit(1);
  expect(adminAiJobPage.mock.calls.map(call => call[1])).toEqual([0, 1, 0]);
  changed.resolve({ ...page, character: characters[1]! });
  await waitFor(() => expect(screen.getByLabelText('选择人物')).toHaveProperty('value', 'second'));
  await tail.more();
  await screen.findByText(/发言读取失败/);
  expect(screen.getByText('发言 1')).toBeTruthy();
  adminAiJobPage.mockResolvedValueOnce({ ...page, page: 1, dialogue: dialogue.slice(20) });
  fireEvent.click(button('重新读取'));
  await screen.findByText('发言 21');
  expect(adminAiJobPage.mock.calls.map(call => [call[1], call[2]])).toEqual([
    [0, undefined], [1, undefined], [0, 'second'], [1, 'second'], [1, 'second'],
  ]);
  expect(screen.queryByText('过期结果')).toBeNull();
  expect(tail.observed()).toBe(0);
});

test('mobile review changes survive virtual row unmount and submit only on explicit save', async () => {
  phone();
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(400);
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(148);
  const lines = Array.from({ length: 81 }, (_, index) => ({ ...dialogue[0]!, quote: `复核行 ${index + 1}`,
    start: index * 10, end: index * 10 + 2 }));
  const adminSaveAiResult = vi.fn(async () => { throw new ApiError(409, 'conflict', 'revision_conflict'); });
  const api = { adminAiJobStatus: async () => status, adminAiJobPage: async () => page, adminSaveAiResult,
    adminAiJobReview: async () => ({ ...review, result: { characters, dialogue: lines } }) } as unknown as PrivateBookshelfApi;
  const { container } = render(<main className='pbs-admin-main'><AdminAiJobs api={api} books={[]} jobId={job.id} /></main>);
  fireEvent.click(await screen.findByRole('button', { name: '开始复核' }));
  await screen.findByText('发言证据');
  const first = await screen.findByRole('combobox', { name: '第 1 条发言的归属' });
  fireEvent.change(first, { target: { value: 'second' } });
  const main = container.querySelector('main')!;
  fireEvent.scroll(main, { target: { scrollTop: 11600 } });
  fireEvent.change(await screen.findByRole('combobox', { name: '第 81 条发言的归属' }), { target: { value: '' } });
  expect(first.isConnected).toBe(false);
  fireEvent.scroll(main, { target: { scrollTop: 0 } });
  expect(await screen.findByRole('combobox', { name: '第 1 条发言的归属' })).toHaveProperty('value', 'second');
  expect(adminSaveAiResult).not.toHaveBeenCalled();
  fireEvent.click(button('保存复核草稿'));
  await screen.findByRole('alert');
  expect(adminSaveAiResult).toHaveBeenCalledExactlyOnceWith(job.id, {
    baseRevisionId: null, publish: false, patch: { characters: [], dialogue: [
      { chapterId: 'chapter', start: 0, end: 2, characterId: 'second' },
      { chapterId: 'chapter', start: 800, end: 802, characterId: null },
    ] },
  });
});
