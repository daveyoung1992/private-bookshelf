import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { AdminAudioJobs } from '@/components/privateBookshelf/AdminAudioJobs';
import { PrivateBookshelfApi, type AdminBook, type AudioInventoryItem, type AudioJob } from '@/services/privateBookshelf';

const book = { id: 'book/1', title: '雾港来信', enabled: true } as AdminBook;

afterEach(cleanup);

test('shows actual inventory with catalog ordinals, original titles, and the focus-relative continuous end', async () => {
  const stock: AudioInventoryItem = {
    book_id: book.id, priority: 4, positions: [12, 348], focus_ordinal: 348,
    continuous_ready: 2, continuous_end: 350,
    target: 3, allocated: 2, playable_ms: 62000, next_ordinal: 351, paused: false, reason: 'storage_full',
    chapter_titles: {
      '12': '第5章 旧站台',
      '348': '第341章 远航日',
      '350': '第343章 古庙',
      '351': '第344章 选择',
    },
  };
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const { pathname } = new URL(String(input));
    if (pathname === '/api/admin/tts/audio-jobs') return Response.json({ jobs: [] });
    if (pathname === '/api/admin/tasks/books') {
      return Response.json({ books: [], next_offset: null, checked_at: '2026-06-01T00:00:00.000Z' });
    }
    if (pathname === '/api/admin/tts/inventory' && !init?.method) {
      return Response.json({ inventory: [stock] });
    }
    if (init?.method === 'POST' && pathname.startsWith('/api/admin/tts/inventory/book%2F1/')) {
      stock.paused = pathname.endsWith('/pause');
      return Response.json({ inventory: [stock] });
    }
    throw new Error(`Unexpected request ${pathname}`);
  });
  const api = new PrivateBookshelfApi({ host: { baseUrl: 'https://books.example' }, session: () => null, fetchImpl });
  render(<AdminAudioJobs api={api} books={[book]} />);
  const row = await within(screen.getByRole('region', { name: '按书库存' })).findByRole('row', { name: /雾港来信/ });
  const cells = within(row);
  expect(cells.getByText('目录第 12 项 · 第5章 旧站台')).toBeTruthy();
  expect(cells.getByText('目录第 348 项 · 第341章 远航日').parentElement?.textContent).toContain('最近实播');
  expect(cells.getByText(/从最近收听位置可连续播放至目录第 350 项 · 第343章 古庙/)).toBeTruthy();
  expect(cells.getByText('62 秒')).toBeTruthy();
  expect(cells.getByText('目标 3 章')).toBeTruthy();
  expect(cells.getByText('已分配 2 章')).toBeTruthy();
  expect(cells.getByText('目录第 351 项 · 第344章 选择')).toBeTruthy();
  expect(cells.getByText('共享音频存储空间不足。')).toBeTruthy();
  expect(screen.queryByRole('progressbar')).toBeNull();
  expect(screen.getByRole('region', { name: '按书统一任务' })).toBeTruthy();

  fireEvent.click(cells.getByRole('button', { name: '暂停补货' }));
  fireEvent.click(await cells.findByRole('button', { name: '恢复补货' }));
  expect(await cells.findByRole('button', { name: '暂停补货' })).toBeTruthy();
  expect(fetchImpl.mock.calls.filter(([, init]) => init?.method === 'POST').map(([url]) => new URL(String(url)).pathname))
    .toEqual(['/api/admin/tts/inventory/book%2F1/pause', '/api/admin/tts/inventory/book%2F1/resume']);
});

test('shows the first-chapter inventory title and explains when no playback data exists yet', async () => {
  const stock: AudioInventoryItem = {
    book_id: book.id, priority: 0, positions: [], focus_ordinal: null,
    continuous_ready: 1, continuous_end: 1, target: 1, allocated: 1,
    playable_ms: null, next_ordinal: null, paused: false, reason: null,
    chapter_titles: { '1': '第一章 远航日' },
  };
  const api = {
    adminAudioJobs: async () => [],
    adminAudioInventory: async () => [stock],
  } as unknown as PrivateBookshelfApi;
  render(<AdminAudioJobs api={api} books={[book]} />);
  const row = await within(screen.getByRole('region', { name: '按书库存' })).findByRole('row', { name: /雾港来信/ });
  const cells = within(row);
  expect(cells.getByText('尚无实播记录')).toBeTruthy();
  expect(cells.getByText(/首次只准备目录第 1 项/)).toBeTruthy();
  expect(cells.getByText(/首章库存连续至 目录第 1 项 · 第一章 远航日/)).toBeTruthy();
});

test('explains why the inventory is empty before the first publication', async () => {
  const api = {
    adminAudioJobs: async () => [],
    adminAudioInventory: async () => [],
  } as unknown as PrivateBookshelfApi;
  render(<AdminAudioJobs api={api} books={[book]} />);
  expect(await screen.findByText(/暂无音频库存记录。发布角色配音后会自动登记首章库存/)).toBeTruthy();
});

test.each([
  ['timeout', /重试前请核对供应商用量，避免重复扣费/],
  ['invalid_input', /合成的输入无效/],
  ['invalid_request', /供应商拒绝了合成请求/],
  ['voice_unavailable', /当前配音音色不可用/],
  ['model_unavailable', /当前合成模型不可用/],
  ['dispatch_limit', /已达到实际派发次数上限/],
])('shows a specific explanation for %s in the task details', async (error, message) => {
  const job = {
    id: 'job-1', book_id: book.id, status: 'failed', error, actions: [],
    progress: { chapters_completed: 0, segments_total: 0 },
  } as unknown as AudioJob;
  const api = {
    adminAudioJob: async () => job,
  } as unknown as PrivateBookshelfApi;
  render(<AdminAudioJobs api={api} books={[book]} jobId={job.id} />);
  expect(await screen.findByText(message)).toBeTruthy();
});
