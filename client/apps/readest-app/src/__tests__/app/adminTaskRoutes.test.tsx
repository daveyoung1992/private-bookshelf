import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import AdminPage from '@/pages/admin.moke';
import { saveHostConfig, saveSession } from '@/services/privateBookshelf';

const book = { id: '书/%2F ?#+&', title: '雾港', enabled: true };
const encoded = encodeURIComponent(book.id);
const queries: Record<string, string>[] = [];
let historyPage2Gate: Promise<void> | undefined;
vi.mock('@/components/privateBookshelf/AdminChapters', () => ({ AdminChapters: () => <h1>章节总览</h1> }));

beforeEach(() => {
  saveHostConfig('https://test.invalid');
  saveSession({ accessToken: 'test-access', refreshToken: 'test-refresh' });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    switch (url.pathname) {
      case '/api/capabilities': return Response.json({ source_url: null });
      case '/api/account/security': return Response.json({ admin_verification: 'password', passkey_available: true });
      case '/api/admin/books': return Response.json({ books: [book], page: 1, per_page: 1, total: 1 });
      case '/api/admin/categories': return Response.json({ categories: [] });
      case '/api/admin/tasks': {
        queries.push(Object.fromEntries(url.searchParams));
        const active = url.searchParams.get('view') === 'active';
        if (historyPage2Gate && !active && url.searchParams.get('offset') === '30') await historyPage2Gate;
        return Response.json({ tasks: [], next_offset: active ? null : 60, reading_file_queue: null,
          ...(active && { summary: { workers_used: 1, workers_limit: 2, running_count: 1, queued_count: 0, immediate_active_count: 0 } }) });
      }
      case '/api/admin/tts/audio-jobs/job%2F1': return Response.json({ job: {
        id: 'job/1', book_id: book.id, status: 'ready', actions: [], selection: { kind: 'range' },
        progress: { chapters_completed: 2, chapters_total: 2 },
      } });
      default: throw new Error(`Unexpected request ${url.pathname}`);
    }
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
  queries.length = 0;
  historyPage2Gate = undefined;
});
function open(hash: string) {
  window.history.replaceState(null, '', hash);
  render(<AdminPage />);
}

test('direct blocker route selects the task section, tab changes and browser history restore the query', async () => {
  open('#tasks?view=active&blocked_by=audio:x');
  await screen.findByText(/阻塞任务已结束或不存在/);
  expect(document.querySelector('a[href="#tasks"][aria-current="page"]')).toBeTruthy();
  expect(queries).toEqual([{ view: 'active', blocked_by: 'audio:x' }]);
  fireEvent.click(screen.getByRole('tab', { name: '历史记录' }));
  await screen.findByLabelText('按类型筛选');
  expect(window.location.hash).toBe('#tasks?view=history');
  window.history.back();
  await screen.findByText(/阻塞任务已结束或不存在/);
  expect(queries.at(-1)).toEqual({ view: 'active', blocked_by: 'audio:x' });
  window.history.forward();
  await screen.findByLabelText('按类型筛选');
  expect(queries.at(-1)).toEqual({ view: 'history', limit: '30', offset: '0' });
});

test('history restores filters and page, then resets the page when filtering', async () => {
  let releasePage2!: () => void;
  historyPage2Gate = new Promise<void>(resolve => { releasePage2 = resolve; });
  try {
    open('#tasks?view=history&category=audio&page=2');
    await screen.findByText('第 2 页');
    expect(screen.getByLabelText('按类型筛选')).toHaveProperty('value', 'audio');
    await waitFor(() => expect(queries).toEqual([{ view: 'history', category: 'audio', limit: '30', offset: '30' }]));
    // The page label follows the route, not API readiness. Hold the response
    // to prove a click before the pagination control is enabled does nothing.
    const next = screen.getByRole('button', { name: '下一页' });
    expect(next).toHaveProperty('disabled', true);
    fireEvent.click(next);
    expect(window.location.hash).toBe('#tasks?view=history&category=audio&page=2');
    expect(queries).toEqual([{ view: 'history', category: 'audio', limit: '30', offset: '30' }]);
  } finally {
    releasePage2();
    historyPage2Gate = undefined;
  }
  await waitFor(() => expect(screen.getByRole('button', { name: '下一页' })).toHaveProperty('disabled', false));
  fireEvent.click(screen.getByRole('button', { name: '下一页' }));
  await screen.findByText('第 3 页');
  expect(window.location.hash).toBe('#tasks?view=history&category=audio&page=3');
  await waitFor(() => expect(queries.at(-1)).toEqual({ view: 'history', category: 'audio', limit: '30', offset: '60' }));
  fireEvent.change(screen.getByLabelText('按书筛选'), { target: { value: book.id } });
  await waitFor(() => expect(queries.at(-1)).toEqual({ view: 'history', category: 'audio', limit: '30', offset: '0', book_id: book.id }));
  expect(window.location.hash).toBe(`#tasks?view=history&book=${encoded}&category=audio`);
});

test.each([
  ['#audio-jobs', '#tasks?view=active', '暂无进行中的任务。'],
  [`#audio-jobs/${encoded}`, `#books/${encoded}/chapters`, '章节总览'],
])('replaces old list route %s without pushing a history entry', async (hash, destination, text) => {
  const length = window.history.length;
  open(hash);
  await screen.findByText(text);
  expect(window.location.hash).toBe(destination);
  expect(window.history.length).toBe(length);
});

test('audio job detail still decodes both identifiers', async () => {
  const hash = `#audio-jobs/${encoded}/job%2F1`;
  open(hash);
  await screen.findByRole('heading', { name: '补齐章节音频' });
  expect(screen.getByText(book.title)).toBeTruthy();
  expect(window.location.hash).toBe(hash);
  expect(queries).toHaveLength(0);
});
