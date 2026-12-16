import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { AdminBookTaskBoard } from '@/components/privateBookshelf/AdminBookTaskBoard';
import type {
  AdminBookTask,
  AdminBookTaskPage,
  AdminBookTaskQuery,
} from '@/services/privateBookshelf/adminTasks';

function task(overrides: {
  id: string; title: string; analysis?: Partial<AdminBookTask['analysis']>;
  cast?: Partial<AdminBookTask['cast']>; synthesis?: Partial<AdminBookTask['synthesis']>;
  replenishment?: Partial<AdminBookTask['replenishment']>; immediate?: Partial<AdminBookTask['immediate']>;
  playback?: Partial<AdminBookTask['playback']>;
}): AdminBookTask {
  return {
    book_id: overrides.id,
    book_title: overrides.title,
    content_version: 2,
    enabled: true,
    analysis: {
      state: 'waiting', job_id: null, progress: null, retry_at: null, updated_at: null, stale: false, reading: null,
      ...overrides.analysis,
    },
    cast: {
      state: 'waiting', waiting_for: 'voice', revision_id: null, updated_at: null,
      ...overrides.cast,
    },
    synthesis: {
      state: 'idle', job_id: null, kind: null, automatic: false, progress: null, retry_at: null,
      updated_at: null, stale: false, ...overrides.synthesis,
    },
    replenishment: {
      state: 'none', paused: null, target: null, allocated: null, continuous_ready: null,
      continuous_end: null, priority: null, next_ordinal: null, playable_ms: null,
      ...overrides.replenishment,
    },
    immediate: {
      state: 'idle', active: 0, stale: 0, updated_at: null, ...overrides.immediate,
    },
    playback: {
      state: 'idle', report: 'none', quality_sessions: 0, stale_quality_sessions: 0,
      activity_sessions: 0, activity_stale_sessions: 0, stale_sessions: 0,
      sources: { shared: 0, live: 0, unknown: 0 }, chapters: [], reported_at: null, activity_at: null,
      ...overrides.playback,
    },
  };
}

const activeBook = task({
  id: 'book/1', title: '雾港来信',
  analysis: {
    state: 'running', job_id: 'ai-1', progress: { completed: 1, total: 3 }, updated_at: '2026-06-01T11:00:00.000Z',
    reading: { state: 'paused', job_id: 'reading-1', progress: { completed: 2, total: 4 }, retry_at: null, updated_at: null, stale: false },
  },
  cast: { state: 'waiting', waiting_for: 'voice' },
  synthesis: {
    state: 'running', job_id: 'job/1', kind: 'replenishment', automatic: true,
    progress: { chapters_completed: 1, chapters_total: 2, segments_completed: 3, segments_total: 4, current_chapter_ordinal: 2 },
    updated_at: '2026-06-01T11:00:00.000Z', stale: false,
  },
  replenishment: {
    state: 'waiting', paused: false, target: 3, allocated: 2, continuous_ready: 1, continuous_end: 1,
    priority: 2, next_ordinal: 3, playable_ms: 60000, reason: 'storage_full',
  },
  immediate: { state: 'running', active: 1, stale: 0, updated_at: '2026-06-01T11:00:00.000Z' },
  playback: {
    state: 'playing', report: 'reported', quality_sessions: 1, stale_quality_sessions: 0,
    activity_sessions: 0, activity_stale_sessions: 0, stale_sessions: 0,
    sources: { shared: 1, live: 0, unknown: 0 }, chapters: [2], reported_at: '2026-06-01T11:00:00.000Z', activity_at: null,
  },
});

const staleBook = task({
  id: 'book/2', title: '旧站台',
  analysis: { state: 'stale', stale: true },
  cast: { state: 'outdated', reason: 'content_changed', revision_id: 'cast-old', updated_at: '2026-05-01T00:00:00.000Z' },
  synthesis: { state: 'stale', job_id: 'job-old', stale: true },
  replenishment: { state: 'paused', paused: true, target: 1, allocated: 0, continuous_ready: 0, priority: 0 },
  immediate: { state: 'stale', active: 0, stale: 1 },
  playback: {
    state: 'stale', report: 'stale', quality_sessions: 0, stale_quality_sessions: 1,
    activity_sessions: 0, activity_stale_sessions: 0, stale_sessions: 1,
    sources: { shared: 0, live: 0, unknown: 0 }, chapters: [], reported_at: '2026-06-01T10:00:00.000Z', activity_at: null,
  },
});

const unreportedBook = task({
  id: 'book/3', title: '远航日',
  cast: { state: 'ready', revision_id: 'cast-ready' },
  replenishment: { state: 'satisfied', paused: false, target: 1, allocated: 1, continuous_ready: 1, priority: 0 },
  playback: {
    state: 'playing', report: 'unreported', quality_sessions: 0, stale_quality_sessions: 0,
    activity_sessions: 1, activity_stale_sessions: 0, stale_sessions: 0,
    sources: { shared: 0, live: 0, unknown: 0 }, chapters: [3], reported_at: null, activity_at: '2026-06-01T11:00:00.000Z',
  },
});

afterEach(cleanup);

test('shows per-book real states, distinguishes stale from unreported playback, and paginates', async () => {
  const load = vi.fn(async ({ offset }: AdminBookTaskQuery): Promise<AdminBookTaskPage> => ({
    books: offset === 0 ? [activeBook, staleBook, unreportedBook] : [],
    next_offset: offset === 0 ? 30 : null,
    checked_at: '2026-06-01T12:00:00.000Z',
  }));
  render(<AdminBookTaskBoard load={load} />);
  const region = await screen.findByRole('region', { name: '按书统一任务' });
  const table = within(region);

  const active = await table.findByRole('row', { name: /雾港来信/ });
  const activeCells = within(active);
  expect(activeCells.getByText('分析中')).toBeTruthy();
  expect(activeCells.getByText('分析进度 1 / 3 章')).toBeTruthy();
  expect(activeCells.getByText('朗读补分析：分析已暂停 2 / 4 章')).toBeTruthy();
  expect(activeCells.getByText('等待配音')).toBeTruthy();
  expect(activeCells.getByText('后台合成中')).toBeTruthy();
  expect(activeCells.getByText('自动补货')).toBeTruthy();
  expect(activeCells.getByText('章节 1 / 2 · 片段 3 / 4')).toBeTruthy();
  expect(activeCells.getByText('当前目录第 2 项')).toBeTruthy();
  expect(activeCells.getByText('等待补货')).toBeTruthy();
  expect(activeCells.getByText('共享音频存储空间不足。')).toBeTruthy();
  expect(activeCells.getByText('即时合成中')).toBeTruthy();
  expect(activeCells.getByText('活跃 1 路')).toBeTruthy();
  expect(activeCells.getByText('正在播放')).toBeTruthy();
  expect(activeCells.getByText('库存命中 1')).toBeTruthy();
  expect(activeCells.getByRole('link', { name: '查看后台任务' }).getAttribute('href'))
    .toBe('#audio-jobs/book%2F1/job%2F1');

  const stale = table.getByRole('row', { name: /旧站台/ });
  const staleCells = within(stale);
  expect(staleCells.getByText('配音已过期')).toBeTruthy();
  expect(staleCells.getByText('正文版本已变化，需要重新发布配音')).toBeTruthy();
  expect(staleCells.getByText('补货已暂停')).toBeTruthy();
  expect(staleCells.getByText('1 路合成租约或尝试已过期，等待恢复')).toBeTruthy();
  expect(staleCells.getByText('最近播放上报已过期或断开')).toBeTruthy();
  expect(staleCells.getAllByText('过期/断开').length).toBeGreaterThanOrEqual(3);

  const unreported = table.getByRole('row', { name: /远航日/ });
  const unreportedCells = within(unreported);
  expect(unreportedCells.getByText('等待分析')).toBeTruthy();
  expect(unreportedCells.getByText('配音已发布')).toBeTruthy();
  expect(unreportedCells.getByText('正在播放 · 未上报')).toBeTruthy();
  expect(unreportedCells.getByText('仅收到播放活动，质量明细未上报')).toBeTruthy();
  expect(unreportedCells.getByText('库存充足')).toBeTruthy();

  expect(load).toHaveBeenCalledWith({ book_id: undefined, limit: 30, offset: 0 });
  fireEvent.click(table.getByRole('button', { name: '下一页' }));
  await waitFor(() => expect(load).toHaveBeenLastCalledWith({ book_id: undefined, limit: 30, offset: 30 }));
  expect(await table.findByText('暂无书籍任务状态。')).toBeTruthy();
});

test('passes the selected book filter to the server query', async () => {
  const load = vi.fn(async (): Promise<AdminBookTaskPage> => ({
    books: [], next_offset: null, checked_at: '2026-06-01T12:00:00.000Z',
  }));
  render(<AdminBookTaskBoard load={load} bookId='book/2' />);
  expect(await screen.findByText('暂无书籍任务状态。')).toBeTruthy();
  expect(load).toHaveBeenCalledWith({ book_id: 'book/2', limit: 30, offset: 0 });
});
