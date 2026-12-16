import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { AdminTasks } from '@/components/privateBookshelf/AdminTasks';
import type { AdminBookTaskPage, AdminBookTaskQuery, AdminTask, AdminTaskPage, AdminTaskQuery } from '@/services/privateBookshelf/adminTasks';

const analysis: AdminTask = {
  id: 'ai:analysis-1', category: 'ai', operation: 'analysis', status: 'paused', format: null,
  book_id: 'book/1', book_title: '任务测试书', content_version: 2, job_id: 'analysis-1',
  updated_at: '2026-05-01T00:00:00.000Z', progress: { completed: 2, total: 3 },
};

afterEach(cleanup);

test('labels document imports by book format without treating the epub task channel as the source format', async () => {
  const task = { ...analysis, category: 'import', operation: 'imported', status: 'ready', format: 'epub' } as const;
  const load = vi.fn(async (): Promise<AdminTaskPage> => ({
    tasks: [task, { ...task, id: 'draft', operation: 'awaiting_confirmation', book_id: null },
      { ...task, id: 'text', format: 'txt', book_id: null }], next_offset: null, reading_file_queue: null,
  }));
  render(<AdminTasks load={load} books={[{ id: 'book/1', format: 'DOCX' }]} />);
  expect(await screen.findByText('导入 · DOCX')).toBeTruthy();
  expect(screen.getByText('导入 · 电子书')).toBeTruthy();
  expect(screen.getByText('导入 · TXT')).toBeTruthy();
});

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

test('renders the unified per-book task board when supplied by the admin page', async () => {
  const load = vi.fn(async (): Promise<AdminTaskPage> => ({ tasks: [], next_offset: null, reading_file_queue: null }));
  const loadBookTasks = vi.fn(async (_query: AdminBookTaskQuery): Promise<AdminBookTaskPage> => ({
    books: [{
      book_id: 'book/9', book_title: '统一任务书', content_version: 1, enabled: true,
      analysis: { state: 'waiting', job_id: null, progress: null, retry_at: null, updated_at: null, stale: false, reading: null },
      cast: { state: 'waiting', waiting_for: 'analysis', revision_id: null, updated_at: null },
      synthesis: { state: 'idle', job_id: null, kind: null, automatic: false, progress: null, retry_at: null, updated_at: null, stale: false },
      replenishment: { state: 'none', paused: null, target: null, allocated: null, continuous_ready: null, continuous_end: null, priority: null, next_ordinal: null, playable_ms: null },
      immediate: { state: 'idle', active: 0, stale: 0, updated_at: null },
      playback: { state: 'idle', report: 'none', quality_sessions: 0, stale_quality_sessions: 0, activity_sessions: 0, activity_stale_sessions: 0, stale_sessions: 0, sources: { shared: 0, live: 0, unknown: 0 }, chapters: [], reported_at: null, activity_at: null },
    }],
    next_offset: null,
    checked_at: '2026-06-01T12:00:00.000Z',
  }));
  render(<AdminTasks load={load} loadBookTasks={loadBookTasks} />);
  const region = await screen.findByRole('region', { name: '按书统一任务' });
  await waitFor(() => expect(region.textContent).toContain('统一任务书'));
  expect(loadBookTasks).toHaveBeenCalledWith({ book_id: undefined, limit: 30, offset: 0 });
});

test('routes supplemental reading analysis and audio work to their own admin entries', async () => {
  const load = vi.fn(async (): Promise<AdminTaskPage> => ({
    tasks: [
      { ...analysis, id: 'reading:r1', operation: 'reading_analysis' as AdminTask['operation'], job_id: 'r/1' },
      { ...analysis, id: 'audio:a1', category: 'audio', operation: 'audio', status: 'failed', job_id: null,
        reason: 'attempt_interrupted' },
    ],
    next_offset: null,
    reading_file_queue: null,
  }));
  render(<AdminTasks load={load} />);
  expect((await screen.findByRole('link', { name: '查看朗读补分析' })).getAttribute('href'))
    .toBe('#books/book%2F1/audio/reading-plan/r%2F1');
  expect(screen.getByRole('link', { name: '查看音频库存' }).getAttribute('href')).toBe('#audio-jobs/book%2F1');
  expect(screen.getByText('上次生成中断。')).toBeTruthy();
  expect(screen.queryByRole('link', { name: /处理对账|处理重发/ })).toBeNull();
  expect(screen.queryByRole('link', { name: '查看分析任务' })).toBeNull();
});
