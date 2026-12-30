import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import AdminPage from '@/pages/admin.moke';
import { saveHostConfig, saveSession } from '@/services/privateBookshelf';

const books = [
  { id: 'book-1', title: '海边小镇', author: '作者甲', enabled: true },
  { id: 'book-2', title: '雾桥', author: '作者乙', enabled: false },
];
const users = [
  { id: 'u-admin', username: 'admin', display_name: '管理员', role: 'admin', disabled: false, allowed_book_ids: [], allowed_group_ids: [], include_unknown: false, age_limit: null },
  { id: 'u-pending', username: 'newbie', display_name: '待审成员', role: 'member', disabled: false, allowed_book_ids: [], allowed_group_ids: [], include_unknown: false, age_limit: null },
];

type Overrides = Partial<Record<string, (url: URL) => Response>>;

function setupFetch(overrides: Overrides = {}) {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    const custom = overrides[url.pathname];
    if (custom) return custom(url);
    switch (url.pathname) {
      case '/api/capabilities': return Response.json({ source_url: null });
      case '/api/account/security': return Response.json({ admin_verification: 'password', passkey_available: true });
      case '/api/admin/books': return Response.json({ books, page: 1, per_page: 20, total: books.length });
      case '/api/admin/users': return Response.json({ users });
      case '/api/admin/book-groups': return Response.json({ groups: [] });
      case '/api/admin/access-preview': return Response.json({ books: [] });
      case '/api/admin/tasks': {
        if (url.searchParams.get('view') === 'active') {
          return Response.json({
            tasks: [{ id: 'task-confirm', book_id: 'book-1', book_title: '海边小镇', category: 'audio', operation: 'audio', status: 'awaiting_confirmation', updated_at: '2026-12-25T05:00:00Z' }],
            next_offset: null,
            reading_file_queue: null,
            summary: { workers_used: 1, workers_limit: 2, running_count: 1, queued_count: 1, immediate_active_count: 0 },
          });
        }
        return Response.json({
          tasks: [{ id: 'task-fail', book_id: 'book-2', book_title: '雾桥', category: 'audio', operation: 'audio', status: 'failed', updated_at: '2026-12-25T04:00:00Z' }],
          next_offset: null,
          reading_file_queue: null,
        });
      }
      case '/api/admin/auth/settings': return Response.json({
        methods: ['password', 'oidc'],
        target: null,
        auto_approve: false,
        oidc_auto_redirect: false,
        members: [
          { id: 'u-admin', username: 'admin', status: 'active', methods: ['password'] },
          { id: 'u-pending', username: 'newbie', status: 'pending', methods: ['oidc'] },
        ],
      });
      case '/api/admin/tts/accounts': return Response.json({ managed: true, accounts: [] });
      case '/api/admin/ai/accounts': return Response.json({
        accounts: [{
          id: 'ai-1', label: '主力模型', local: false, enabled: true, models: [],
          last_test: { status: 'failed', checked_at: '2026-12-25T03:00:00Z', reason: 'timeout' },
          usage: { quota: 'unknown', balance: 'unknown' },
        }],
      });
      case '/api/admin/tts/usage': {
        const from = Date.parse(url.searchParams.get('from') ?? '');
        const to = Date.parse(url.searchParams.get('to') ?? '');
        if (to - from !== 86400000) return Response.json({ error: 'invalid_query' }, { status: 400 });
        return Response.json({
          accounts: [],
          attempts: [],
          summary: { requests: 42, chars: 12800, by_status: {} },
        });
      }
      case '/api/admin/audit': return Response.json({
        entries: [{
          id: 'audit-1', at: '2026-12-25T05:10:00Z', actor_id: 'u-admin', actor_username: 'admin',
          action: 'admin.book.create', target: '雾桥', outcome: 'success', detail: null,
        }],
        next_cursor: null,
      });
      default: throw new Error(`Unexpected request ${url.pathname}`);
    }
  }));
}

beforeEach(() => {
  saveHostConfig('https://test.invalid');
  saveSession({ accessToken: 'test-access', refreshToken: 'test-refresh' });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
});

test('defaults to overview with 5-tab navigation, actionable todos, and recent audit', async () => {
  setupFetch();
  window.history.replaceState(null, '', '/readest/admin.html');
  render(<AdminPage />);

  await screen.findByRole('heading', { name: '概览' });
  const nav = screen.getAllByRole('navigation', { name: '后台导航' })[0]!;
  expect(within(nav).getAllByRole('link').map((link) => link.textContent)).toEqual(['概览', '书库', '任务', '成员', '服务']);

  expect(await screen.findByRole('link', { name: /1 个任务失败/ })).toHaveProperty('hash', '#tasks?view=history&status=failed');
  expect(within(nav).getByRole('link', { name: '任务' }).getAttribute('aria-description')).toEqual('1 个失败任务');
  expect(screen.getByRole('link', { name: /1个.*活动任务/ })).toHaveProperty('hash', '#tasks?view=active');
  expect(screen.getByRole('link', { name: /1 个任务待确认/ })).toHaveProperty('hash', '#tasks?view=active');
  expect(screen.getByRole('link', { name: /1 位成员等待审批/ })).toHaveProperty('hash', '#users?pending=1');
  expect(screen.getByRole('link', { name: /尚未配置语音合成供应商/ })).toHaveProperty('hash', '#speech');
  expect(screen.getByRole('link', { name: /1 个 AI 账号最近连接测试失败/ })).toHaveProperty('hash', '#ai-providers');
  expect(screen.getByText(/创建书籍 · 雾桥/)).toBeTruthy();
  expect(screen.getByRole('link', { name: /42次.*今日合成/ })).toHaveProperty('hash', '#tts-usage');
});

test('service hub groups voice library, providers, and maintenance; pending query pre-filters members', async () => {
  setupFetch();
  window.history.replaceState(null, '', '#service');
  render(<AdminPage />);

  await screen.findByRole('heading', { name: '服务' });
  expect(screen.getByRole('heading', { name: '音色与标签' })).toBeTruthy();
  expect(screen.getByRole('heading', { name: '模型与用量' })).toBeTruthy();
  expect(screen.getByRole('heading', { name: '系统维护' })).toBeTruthy();
  expect(screen.getByRole('link', { name: '音色库' }).getAttribute('href')).toBe('#voice-groups');

  window.history.replaceState(null, '', '#users?pending=1');
  fireEvent(window, new Event('hashchange'));
  await screen.findByRole('heading', { name: '成员与权限' });
  await waitFor(() => expect(screen.getByRole('checkbox', { name: /仅显示待审批/ }).getAttribute('aria-checked')).toBe('true'));
  expect(screen.getByText(/待审成员/)).toBeTruthy();
  expect(screen.queryByText('管理员')).toBeNull();
});

test('degrades gracefully when one overview endpoint fails', async () => {
  setupFetch({
    '/api/admin/tts/usage': () => Response.json({ error: 'unavailable' }, { status: 503 }),
  });
  window.history.replaceState(null, '', '#overview');
  render(<AdminPage />);

  await screen.findByRole('heading', { name: '概览' });
  expect(await screen.findByText(/部分统计数据暂时无法读取/)).toBeTruthy();
  expect(screen.getByRole('link', { name: /1 位成员等待审批/ })).toBeTruthy();
});

test('unavailable task and audit data do not report an all-clear or an empty log', async () => {
  const unavailable = () => Response.json({ error: 'unavailable' }, { status: 503 });
  setupFetch({ '/api/admin/tasks': unavailable, '/api/admin/audit': unavailable,
    '/api/admin/tts/accounts': () => Response.json({ accounts: [{ enabled: true }] }),
    '/api/admin/ai/accounts': () => Response.json({ accounts: [{ enabled: true }] }),
    '/api/admin/auth/settings': () => Response.json({ members: [] }),
  });
  render(<AdminPage />);
  expect(await screen.findByText('暂时无法读取最近活动。', {}, { timeout: 4000 })).toBeTruthy();
  expect(screen.queryByText(/全部正常|当前没有待处理事项|暂无最近审计记录/)).toBeNull();
  expect(screen.getByText('待处理事项未能全部核实。')).toBeTruthy();
});

test('failed chapter_reprocess detail supports both retry and cancel', async () => {
  const posts: Record<string, unknown>[] = [];
  let status = 'failed';
  setupFetch({
    '/api/admin/tasks': () => Response.json({
      tasks: [{
        id: 'reprocess:rep-1', book_id: 'book-1', book_title: '海边小镇', category: 'audio',
        operation: 'chapter_reprocess', status, reason: 'storage_disabled',
        progress: { completed: 0, total: 1 }, updated_at: '2026-12-25T05:00:00Z',
      }],
      next_offset: null, reading_file_queue: null,
    }),
    '/api/admin/books/book-1/reprocess': () => Response.json({
      id: 'rep-1', status, start: 2, end: 2, mode: 'update', force: false, completed: 0, error: status === 'failed' ? 'storage_disabled' : null,
    }),
  });
  const baseFetch = globalThis.fetch;
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === '/api/admin/books/book-1/reprocess' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body));
      posts.push(body);
      if (body.action === 'cancel') status = 'canceled';
      if (body.confirm === true) status = 'running';
      return Response.json({ id: 'rep-1', status, start: 2, end: 2, mode: 'update', force: false, completed: 0, error: null });
    }
    return baseFetch(input, init);
  }));

  window.history.replaceState(null, '', '#tasks/detail/reprocess%3Arep-1');
  render(<AdminPage />);

  await screen.findByRole('heading', { name: '分析并更新音频' });
  expect(await screen.findByRole('button', { name: '重试任务' })).toBeTruthy();
  expect(screen.getByRole('button', { name: '取消任务' })).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: '取消任务' }));
  fireEvent.click(await screen.findByRole('button', { name: '确认取消任务' }));
  await waitFor(() => expect(posts).toContainEqual({ action: 'cancel', job_id: 'rep-1' }));
});
