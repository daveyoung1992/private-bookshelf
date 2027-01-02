import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { AdminAudioJobs } from '@/components/privateBookshelf/AdminAudioJobs';
import { AdminBookTaskBoard } from '@/components/privateBookshelf/AdminBookTaskBoard';
import { PrivateBookshelfApi, type AdminBook, type AudioInventoryItem } from '@/services/privateBookshelf';

const book = { id: 'book/1', title: '雾港来信', enabled: true } as AdminBook;
const stock: AudioInventoryItem = {
  book_id: book.id, priority: 4, positions: [12, 348], focus_ordinal: 348, continuous_ready: 2, continuous_end: 350,
  target: 3, allocated: 2, playable_ms: 62000, next_ordinal: 351, paused: false, reason: 'storage_full',
  chapter_titles: { '12': '旧站台', '348': '远航日', '350': '古庙', '351': '选择', '352': '山顶', '353': '天亮' },
};
const analysis = { current: [348, 420], audio: [349, 350, 351, 421], analysis: [348, 349, 350, 351, 352, 353, 420, 421], ready: [348, 349, 350, 351, 352, 420] };
afterEach(cleanup);

test('one card per book uses original titles and separate audio and analysis windows without showing scheduler details', async () => {
  const adminAudioJobs = vi.fn();
  const adminTaskBooks = vi.fn(async () => ({ books: [{ book_id: book.id, playback: { state: 'playing', activity_sessions: 1 },
    immediate: { state: 'idle' }, cast: { state: 'ready' }, analysis: { job_id: 'a/1' }, synthesis: { state: 'running', job_id: 's/1' } }] }));
  const api = { adminAudioInventory: async () => [stock], getAnalysisInventory: async () => analysis, adminAudioJobs, adminTaskBooks } as unknown as PrivateBookshelfApi;
  render(<AdminAudioJobs api={api} books={[book]} />);
  const card = await screen.findByRole('article', { name: book.title });
  const fields = within(card);
  expect(await fields.findByRole('link', { name: '天亮' })).toHaveProperty('hash', '#books/book%2F1/chapters/353/analysis');
  expect(fields.getByRole('link', { name: '山顶' })).toHaveProperty('hash', '#books/book%2F1/chapters/352/analysis');
  expect(fields.getByRole('link', { name: '远航日' })).toHaveProperty('hash', '#books/book%2F1/chapters/348/audio');
  expect(fields.getByRole('link', { name: '古庙' })).toHaveProperty('hash', '#books/book%2F1/chapters/350/audio');
  expect(fields.getByRole('link', { name: '选择' })).toHaveProperty('hash', '#books/book%2F1/chapters/351/audio');
  expect(fields.getByText(/音频存储空间不足/)).toBeTruthy();
  expect(fields.getByRole('link', { name: '补齐章节音频' })).toHaveProperty('hash', '#tasks/fill/book%2F1');
  expect(fields.getByRole('link', { name: '章节分析' })).toHaveProperty('hash', '#tasks/analysis/book%2F1?start=348&end=348');
  expect(adminTaskBooks).not.toHaveBeenCalled();
  fireEvent.click(fields.getByText('收听与配音'));
  expect(await fields.findByText(/正在播放/)).toBeTruthy();
  expect(adminTaskBooks).toHaveBeenCalledExactlyOnceWith({ book_id: book.id, limit: 1, offset: 0 });
  expect(fields.getByRole('link', { name: '查看人物分析' })).toHaveProperty('hash', '#tasks/detail/ai%3Aa%2F1');
  expect(fields.getByRole('link', { name: '查看语音任务' })).toHaveProperty('hash', '#audio-jobs/book%2F1/s%2F1');
  expect(fields.getByText('62 秒')).toBeTruthy();
  expect(fields.getByRole('link', { name: '旧站台' })).toHaveProperty('hash', '#books/book%2F1/chapters/12/audio');
  expect(fields.getByRole('link', { name: '人物与配音' })).toHaveProperty('hash', '#books/book%2F1/cast/stock');
  expect(card.textContent).not.toMatch(/目录第|348|350|351|优先级|已分配|补货|租约|并发/);
  expect(screen.getByRole('link', { name: '任务记录' })).toHaveProperty('hash', '#tasks');
  expect(screen.queryByText(/历史任务|统一任务总览|AI 任务|范围定向补齐/)).toBeNull();
  expect(adminAudioJobs).not.toHaveBeenCalled();
});

test('pause and resume remain on the book and send exactly one authorized action each', async () => {
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const { pathname } = new URL(String(input));
    if (pathname.endsWith('/analysis-inventory')) return Response.json(analysis);
    if (pathname === '/api/admin/tts/inventory' && !init?.method) return Response.json({ inventory: [stock] });
    if (init?.method === 'POST' && pathname.startsWith('/api/admin/tts/inventory/book%2F1/')) {
      return Response.json({ inventory: [{ ...stock, paused: pathname.endsWith('/pause') }] });
    }
    throw new Error('Unexpected request');
  });
  const api = new PrivateBookshelfApi({ host: { baseUrl: 'https://books.example' }, session: () => null, fetchImpl });
  render(<AdminBookTaskBoard api={api} books={[book]} />);
  const pause = await screen.findByRole('button', { name: '暂停库存' });
  fireEvent.click(pause);
  fireEvent.click(pause);
  expect(await screen.findByText('库存已暂停')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '恢复库存' }));
  expect(await screen.findByRole('button', { name: '暂停库存' })).toBeTruthy();
  expect(fetchImpl.mock.calls.filter(([, init]) => init?.method === 'POST').map(([url]) => new URL(String(url)).pathname))
    .toEqual(['/api/admin/tts/inventory/book%2F1/pause', '/api/admin/tts/inventory/book%2F1/resume']);
});

test('satisfied targets, zero metrics and unavailable books do not add rows, while missing stock still allows analysis', async () => {
  const first = { ...stock, reason: null, positions: [], focus_ordinal: null, continuous_end: 1, continuous_ready: 0,
    playable_ms: 0, next_ordinal: null, chapter_titles: { 1: '序章' } };
  const api = { adminAudioInventory: async () => [first, { ...stock, book_id: 'deleted' }],
    getAnalysisInventory: async () => ({ ready: [1], audio: [1], analysis: [1] }) } as unknown as PrivateBookshelfApi;
  render(<AdminBookTaskBoard api={api} books={[book, { ...book, id: 'b', title: '新书' }]} />);
  await waitFor(() => expect(screen.getAllByRole('article')).toHaveLength(2));
  const card = within(screen.getByRole('article', { name: book.title }));
  expect(await card.findByText('分析已备至')).toBeTruthy();
  expect(card.getByText('尚未收听')).toBeTruthy();
  expect(card.queryByText(/音频目标|分析目标|0 秒|0 章/)).toBeNull();
  const other = within(screen.getByRole('article', { name: '新书' }));
  expect(other.getByRole('button', { name: '暂停库存' })).toHaveProperty('disabled', true);
  expect(other.getByRole('link', { name: '章节分析' })).toHaveProperty('hash', '#tasks/analysis/b?start=1&end=1');
});

test('returning from a cast page restores the desktop inventory page without loading every book', async () => {
  const books = Array.from({ length: 33 }, (_, i) => ({ ...book, id: `b${i}`, title: `书目 ${i + 1}` }));
  const getAnalysisInventory = vi.fn(async () => ({ ready: [], analysis: [], audio: [] }));
  const api = { adminAudioInventory: async () => [], getAnalysisInventory } as unknown as PrivateBookshelfApi;
  const view = render(<AdminBookTaskBoard api={api} books={books} />);
  fireEvent.click(await screen.findByRole('button', { name: '下一页' }));
  expect(await screen.findByRole('article', { name: '书目 33' })).toBeTruthy();
  expect(getAnalysisInventory.mock.calls.length).toBeLessThan(33);
  view.unmount();
  render(<AdminBookTaskBoard api={api} books={books} />);
  expect(await screen.findByRole('article', { name: '书目 33' })).toBeTruthy();
  expect(screen.queryByRole('article', { name: '书目 1' })).toBeNull();
});

test('a scoped inventory reads only the selected book and blocks pause when delisted', async () => {
  const getAnalysisInventory = vi.fn(async () => analysis);
  const api = { adminAudioInventory: async () => [stock], getAnalysisInventory } as unknown as PrivateBookshelfApi;
  render(<AdminAudioJobs api={api} initialBookId={book.id} books={[{ ...book, enabled: false }, { ...book, id: 'other', title: '其他书' }]} />);
  expect(await screen.findByText('已下架')).toBeTruthy();
  expect(screen.getByRole('button', { name: '暂停库存' })).toHaveProperty('disabled', true);
  expect(screen.queryByText('其他书')).toBeNull();
  expect(getAnalysisInventory).toHaveBeenCalledExactlyOnceWith(book.id);
});
