import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { AdminAiJobs } from '@/components/privateBookshelf/AdminAiJobs';
import { ApiError, type AiJob, type PrivateBookshelfApi } from '@/services/privateBookshelf';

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
