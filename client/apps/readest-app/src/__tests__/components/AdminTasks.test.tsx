import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { AdminTasks } from '@/components/privateBookshelf/AdminTasks';
import type { AdminTask, AdminTaskPage, AdminTaskQuery } from '@/services/privateBookshelf/adminTasks';

const analysis: AdminTask = {
  id: 'ai:analysis-1', category: 'ai', operation: 'analysis', status: 'paused', format: null,
  book_id: 'book/1', book_title: '任务测试书', content_version: 2, job_id: 'analysis-1',
  updated_at: '2026-05-01T00:00:00.000Z', progress: { completed: 2, total: 3 },
};

afterEach(cleanup);

test('loads the mounted task page, navigates to existing details, and queries filters and pagination', async () => {
  const load = vi.fn(async ({ category, status, offset }: AdminTaskQuery): Promise<AdminTaskPage> => ({
    tasks: offset === 0 && (!status || status === 'paused') ? [analysis] : [],
    next_offset: offset === 0 && !category && !status ? 30 : null,
    reading_file_queue: category ? null : { pending: 3, due: 1, next_eligible_at: null },
  }));
  render(<AdminTasks load={load} />);
  const link = await screen.findByRole('link', { name: '查看分析任务' });
  expect(link.getAttribute('href')).toBe('#books/book%2F1/characters/analysis-1');
  expect(screen.getByRole('cell', { name: '已暂停' })).toBeTruthy();
  expect(screen.getByRole('progressbar').getAttribute('value')).toBe('2');
  expect(screen.getByText(/队列中有 3 个对象/)).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: '下一页' }));
  await waitFor(() => expect(load).toHaveBeenLastCalledWith({ category: undefined, status: undefined, limit: 30, offset: 30 }));
  expect(await screen.findByText('暂无符合条件的任务。')).toBeTruthy();
  fireEvent.change(screen.getByRole('combobox', { name: '任务分类' }), { target: { value: 'ai' } });
  await waitFor(() => expect(load).toHaveBeenLastCalledWith({ category: 'ai', status: undefined, limit: 30, offset: 0 }));
  fireEvent.change(screen.getByRole('combobox', { name: '任务状态' }), { target: { value: 'ready' } });
  await waitFor(() => expect(load).toHaveBeenLastCalledWith({ category: 'ai', status: 'ready', limit: 30, offset: 0 }));
  expect(await screen.findByText('暂无符合条件的任务。')).toBeTruthy();
});

test('routes supplemental reading analysis and blocked audio work to their own admin entries', async () => {
  const load = vi.fn(async (): Promise<AdminTaskPage> => ({
    tasks: [
      { ...analysis, id: 'reading:r1', operation: 'reading_analysis' as AdminTask['operation'], job_id: 'r/1' },
      { ...analysis, id: 'audio:a1', category: 'audio', operation: 'audio', status: 'failed', reason: 'reconciliation_required' },
      { ...analysis, id: 'audio:a2', category: 'audio', operation: 'audio', status: 'failed', reason: 'redispatch_required' },
    ],
    next_offset: null,
    reading_file_queue: null,
  }));
  render(<AdminTasks load={load} />);
  expect((await screen.findByRole('link', { name: '查看朗读补分析' })).getAttribute('href'))
    .toBe('#books/book%2F1/audio/reading-plan/r%2F1');
  expect(screen.getByRole('link', { name: '处理对账' }).getAttribute('href')).toBe('#tts-usage/book%2F1/unresolved');
  expect(screen.getByRole('link', { name: '处理重发' }).getAttribute('href')).toBe('#tts-usage/book%2F1');
  expect(screen.queryByRole('link', { name: '查看分析任务' })).toBeNull();
});
