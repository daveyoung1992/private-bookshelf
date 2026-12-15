import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { AdminAudioJobs } from '@/components/privateBookshelf/AdminAudioJobs';
import { PrivateBookshelfApi, type AdminBook, type AudioInventoryItem, type AudioJob } from '@/services/privateBookshelf';

const book = { id: 'book/1', title: '雾港来信', enabled: true } as AdminBook;

afterEach(cleanup);

test('shows actual inventory separately from its target and controls replenishment by book', async () => {
  const stock: AudioInventoryItem = {
    book_id: book.id, priority: 4, positions: [5, 10], continuous_ready: 1,
    target: 3, allocated: 2, playable_ms: 62000, next_ordinal: 7, paused: false, reason: 'storage_full',
  };
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const { pathname } = new URL(String(input));
    if (pathname === '/api/admin/tts/audio-jobs') return Response.json({ jobs: [] });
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
  expect(cells.getByText('第 5 章、第 10 章')).toBeTruthy();
  expect(cells.getByText('62 秒')).toBeTruthy();
  expect(cells.getByText('目标 3 章')).toBeTruthy();
  expect(cells.getByText('已分配 2 章')).toBeTruthy();
  expect(cells.getByText('第 7 章')).toBeTruthy();
  expect(cells.getByText('共享音频存储空间不足。')).toBeTruthy();
  expect(screen.queryByRole('progressbar')).toBeNull();

  fireEvent.click(cells.getByRole('button', { name: '暂停补货' }));
  fireEvent.click(await cells.findByRole('button', { name: '恢复补货' }));
  expect(await cells.findByRole('button', { name: '暂停补货' })).toBeTruthy();
  expect(fetchImpl.mock.calls.filter(([, init]) => init?.method === 'POST').map(([url]) => new URL(String(url)).pathname))
    .toEqual(['/api/admin/tts/inventory/book%2F1/pause', '/api/admin/tts/inventory/book%2F1/resume']);
});

test.each([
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
