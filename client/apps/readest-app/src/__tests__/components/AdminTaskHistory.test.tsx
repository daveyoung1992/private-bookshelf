import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { AdminTasks } from '@/components/privateBookshelf/AdminTasks';
import { ApiError, type PrivateBookshelfApi } from '@/services/privateBookshelf';
import type { AdminTask, AdminTaskPage, AdminTaskQuery } from '@/services/privateBookshelf/adminTasks';

const search = 'view=history&category=reclaim&status=failed';
const task = (n: number): AdminTask => ({
  id: `audit:${n}`, book_title: `记录 ${n}`, category: 'reclaim', status: 'failed', operation: 'audio_reclaim',
  format: null, book_id: null, job_id: null, content_version: null, updated_at: '2026-06-01T00:00:00Z',
});
const records = () => Array.from({ length: 97 }, (_, i) => task(i + 1));
function page(tasks: AdminTask[], { offset = 0, limit = 30 }: AdminTaskQuery): AdminTaskPage {
  return { tasks: tasks.slice(offset, offset + limit), next_offset: offset + limit < tasks.length ? offset + limit : null, reading_file_queue: null };
}
const rowHeight = 160;
let height = 640;
beforeEach(() => {
  height = 640;
  vi.spyOn(window, 'matchMedia').mockReturnValue({ matches: true, addEventListener() {}, removeEventListener() {} } as unknown as MediaQueryList);
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.matches('main') ? height : rowHeight;
  });
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) { return this.offsetHeight; });
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return Number.parseFloat(this.querySelector('ul')?.style.height ?? '') || this.querySelectorAll('li').length * rowHeight;
  });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const top = this.matches('main') ? 0 : -(this.closest('main')?.scrollTop ?? 0);
    const index = this.matches('li') ? Number(this.dataset['index'] ?? Array.from(this.parentElement!.children).indexOf(this)) : 0;
    return new DOMRect(0, top + index * rowHeight, 390, this.offsetHeight);
  });
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value(this: HTMLElement, options: ScrollToOptions) {
    if (options.top == null || this.scrollTop === options.top) return;
    this.scrollTop = Math.min(options.top, Math.max(0, this.scrollHeight - this.clientHeight));
    queueMicrotask(() => this.dispatchEvent(new Event('scroll')));
  } });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(HTMLElement.prototype, 'scrollTo');
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});
function mount(load: (query: AdminTaskQuery) => Promise<AdminTaskPage>, initial = `#tasks?${search}`) {
  const api = {} as PrivateBookshelfApi;
  function view(hash: string, client = api) {
    const [route, params] = hash.slice(1).split('?');
    return <main className='pbs-admin-main'><AdminTasks api={client} books={[]} load={load} route={route} search={params} /></main>;
  }
  const { rerender } = render(view(initial));
  const main = screen.getByRole('main');
  function scroll(top: number) {
    fireEvent.touchStart(main);
    main.scrollTop = top;
    fireEvent.scroll(main);
  }
  return { main, scroll, go: (hash: string, client = api) => rerender(view(hash, client)) };
}

test('mobile loads overlapping batches once, deduplicates IDs, retries a failed tail and stops at the last offset', async () => {
  const tasks = records();
  tasks[32] = tasks[30]!;
  const pending = Promise.withResolvers<AdminTaskPage>();
  let failOnce = true;
  const load = vi.fn(async (q: AdminTaskQuery) => {
    if (q.offset === 29 && failOnce) { failOnce = false; return pending.promise; }
    return page(tasks, q);
  });
  const { main, scroll } = mount(load);
  await screen.findByText('记录 1');
  expect(screen.queryByLabelText('任务分页')).toBeNull();
  expect(screen.getByLabelText('任务记录').dataset['managedScroll']).toBe('true');
  scroll(25 * rowHeight);
  scroll(26 * rowHeight);
  expect(load).toHaveBeenCalledTimes(2);
  await act(async () => pending.reject(new ApiError(503, 'unavailable')));
  expect(screen.getByRole('alert')).toBeTruthy();
  expect(screen.getByText('记录 30')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '重新读取' }));
  await screen.findByText('记录 31');
  expect(screen.getAllByText('记录 31')).toHaveLength(1);
  scroll(53 * rowHeight);
  await screen.findByText('记录 61');
  scroll(84 * rowHeight);
  await screen.findByText('记录 91');
  scroll(92 * rowHeight);
  await screen.findByText('记录 97');
  expect(main.querySelectorAll('li').length).toBeLessThan(30);
  expect(load.mock.calls.map(([q]) => [q.offset, q.limit])).toEqual([[0, 30], [29, 31], [29, 31], [59, 31], [89, 31]]);
});

test.each([[30, 1, 0], [31, -1, 30]])('history detail %i follows a boundary change with the same filters', async (n, change, offset) => {
  const tasks = records();
  if (change > 0) tasks.unshift(task(0)); else tasks.shift();
  const load = vi.fn(async (q: AdminTaskQuery) => page(tasks, q));
  mount(load, `#tasks/detail/audit%3A${n}?${search}&book=b&page=${offset / 30 + 1}`);
  await screen.findByText(`记录 ${n}`);
  expect(load.mock.calls.map(([q]) => q.offset)).toEqual([offset, 30 - offset]);
  for (const [query] of load.mock.calls) expect(query).toMatchObject({ view: 'history', category: 'reclaim', status: 'failed', book_id: 'b', limit: 30 });
});

test.each([2, 3])('batch %i has its own deep link and returns to the same list entry and intra-row offset', async batch => {
  const tasks = records();
  const load = vi.fn(async (q: AdminTaskQuery) => page(tasks, q));
  const { main, scroll, go } = mount(load);
  await screen.findByText('记录 1');
  const initialLength = history.length;
  for (let i = 1; i < batch; i++) {
    scroll((30 * i - 5) * rowHeight);
    await screen.findByText(`记录 ${30 * i + 1}`);
  }
  expect(history.length).toBe(initialLength);
  const index = (batch - 1) * 30 + 11;
  const top = index * rowHeight + 39;
  scroll(top);
  const link = screen.getByText(`记录 ${index + 2}`).closest('a')!;
  expect(link.hash).toBe(`#tasks/detail/audit%3A${index + 2}?${search}&page=${batch}&return_page=1`);
  fireEvent.click(link);
  go(link.hash);
  await screen.findByText(`记录 ${index + 2}`);
  expect(load.mock.calls.at(-1)?.[0].offset).toBe((batch - 1) * 30);
  const back = screen.getByRole<HTMLAnchorElement>('link', { name: '返回任务列表' });
  expect(back.hash).toBe(`#tasks?${search}`);
  main.scrollTop = 0;
  go(batch === 2 ? back.hash : `#tasks?${search}`);
  await screen.findByText(`记录 ${index + 1}`);
  expect(main.scrollTop).toBe(top);
  expect(screen.getByLabelText('任务状态')).toHaveProperty('value', 'failed');
  expect(screen.getByLabelText('按类型筛选')).toHaveProperty('value', 'reclaim');
});

test('opening page 3 keeps its first row in place while prepending up to page 1', async () => {
  const tasks = records();
  const load = vi.fn(async (q: AdminTaskQuery) => page(tasks, q));
  const { main, scroll, go } = mount(load, `#tasks?${search}&page=3`);
  await waitFor(() => expect(main.scrollTop).toBe(30 * rowHeight));
  expect(screen.getByText('记录 61')).toBeTruthy();
  scroll(4 * rowHeight + 37);
  await waitFor(() => expect(main.scrollTop).toBe(34 * rowHeight + 37));
  expect(screen.getByText('记录 35')).toBeTruthy();
  scroll(0);
  const link = screen.getByText('记录 1').closest('a')!;
  expect(link.hash).toBe(`#tasks/detail/audit%3A1?${search}&return_page=3`);
  expect(load.mock.calls.map(([q]) => [q.offset, q.limit])).toEqual([[60, 30], [30, 31], [0, 31]]);
  go(link.hash);
  expect(await screen.findByRole('link', { name: '返回任务列表' })).toHaveProperty('hash', `#tasks?${search}&page=3`);
});

test('a shifted boundary pauses loading until refresh and a non-advancing offset stops it', async () => {
  const tasks = records();
  const load = vi.fn(async (q: AdminTaskQuery) => page(tasks, q));
  const { main, scroll } = mount(load);
  await screen.findByText('记录 1');
  tasks.unshift(task(0));
  scroll(25 * rowHeight);
  expect((await screen.findByRole('alert')).textContent).toMatch(/列表已变化/);
  expect(main.scrollTop).toBe(25 * rowHeight);
  expect(screen.getByText('记录 30')).toBeTruthy();
  scroll(26 * rowHeight);
  expect(load).toHaveBeenCalledTimes(2);
  load.mockImplementation(async q => ({ ...page(tasks, q), next_offset: q.offset ?? null }));
  fireEvent.click(screen.getByRole('button', { name: '刷新列表' }));
  await waitFor(() => expect(load).toHaveBeenCalledTimes(3));
  scroll(25 * rowHeight);
  expect(load).toHaveBeenCalledTimes(3);
});

test('changing filters resets scroll and ignores a late response from the previous filter', async () => {
  const pending = Promise.withResolvers<AdminTaskPage>();
  const tasks = records();
  const load = vi.fn(async (q: AdminTaskQuery) => q.offset === 29 ? pending.promise : page(q.status === 'failed' ? tasks : [task(501)], q));
  const { main, scroll, go } = mount(load);
  await screen.findByText('记录 1');
  scroll(25 * rowHeight);
  go('#tasks?view=history&status=ready');
  await screen.findByText('记录 501');
  expect(main.scrollTop).toBe(0);
  await act(async () => pending.resolve(page(tasks, { offset: 29, limit: 31 })));
  expect(screen.getByText('记录 501')).toBeTruthy();
  expect(screen.queryByText('记录 31')).toBeNull();
});

test.each(['insert', 'delete', 'deleteClicked', 'session'])('return rechecks the anchor and handles %s', async change => {
  const tasks = records();
  const load = vi.fn(async (q: AdminTaskQuery) => page(tasks, q));
  const { main, scroll, go } = mount(load);
  await screen.findByText('记录 1');
  scroll(25 * rowHeight);
  await screen.findByText('记录 31');
  scroll(40 * rowHeight + 18);
  const link = screen.getByText('记录 42').closest('a')!;
  fireEvent.click(link);
  go(link.hash);
  await screen.findByText('记录 42');
  if (change === 'insert') tasks.unshift(task(0));
  if (change === 'delete') tasks.splice(40, 1);
  if (change === 'deleteClicked') tasks.splice(41, 1);
  go(`#tasks?${search}`, change === 'session' ? {} as PrivateBookshelfApi : undefined);
  if (change === 'session') {
    await screen.findByText('记录 1');
    expect(main.scrollTop).toBe(0);
    expect(load.mock.calls.at(-1)?.[0].offset).toBe(0);
  } else {
    // Keep the tapped row at its former Y, even if the row just above disappeared.
    await screen.findByText(change === 'deleteClicked' ? '记录 43' : '记录 42');
    const shift = change === 'insert' ? 1 : change === 'delete' ? -1 : 0;
    expect(main.scrollTop).toBe((10 + shift) * rowHeight + 18);
  }
});

test('detail failure retries only on request, then stops after both neighbors and offers refresh', async () => {
  const tasks = records();
  const load = vi.fn(async (q: AdminTaskQuery) => page(tasks, q)).mockRejectedValueOnce(new ApiError(503, 'unavailable'));
  mount(load, `#tasks/detail/audit%3A999?${search}&page=2`);
  fireEvent.click(await screen.findByRole('button', { name: '重新读取' }));
  expect(await screen.findByText(/任务列表已变化/)).toBeTruthy();
  expect(load.mock.calls.map(([q]) => q.offset)).toEqual([30, 30, 0, 60]);
  tasks[42] = task(999);
  fireEvent.click(screen.getByRole('button', { name: '刷新' }));
  await screen.findByText('记录 999');
});

test('an expired deep link offers the newest records and can recover a partial preceding batch', async () => {
  const items = records().slice(0, 40);
  mount(async query => page(items, query), `#tasks?${search}&page=3`);
  const first = await screen.findByRole('link', { name: '返回最新记录' });
  expect(first.getAttribute('href')).toContain('status=failed');
  expect(first.getAttribute('href')).not.toContain('page=3');
  fireEvent.click(screen.getByRole('button', { name: '加载较新记录' }));
  await screen.findByText('记录 31');
  expect(screen.queryByText(/任务列表已变化/)).toBeNull();
});

test('a final batch of 30 uses natural heights and reaches the last link in one scroll', async () => {
  const tasks = records().slice(0, 30);
  const load = vi.fn(async (q: AdminTaskQuery) => page(tasks, q));
  const { scroll, main, go } = mount(load);
  await screen.findByText('记录 1');
  expect(main.querySelector('ul')?.style.height).toBe('');
  expect(main.querySelectorAll('li')).toHaveLength(30);
  scroll(main.scrollHeight - main.clientHeight);
  const link = screen.getByText('记录 30').closest('a')!;
  expect(link.parentElement!.getBoundingClientRect().bottom).toBe(main.clientHeight);
  expect(load).toHaveBeenCalledTimes(1);
  fireEvent.click(link);
  go(link.hash);
  await screen.findByText('记录 30');
  main.scrollTop = 0;
  go(`#tasks?${search}`);
  await screen.findByText('记录 27');
  expect(main.scrollTop).toBe(26 * rowHeight);
});

test('the last virtual batch follows growth when wrapped rows are measured at the bottom', async () => {
  vi.stubGlobal('ResizeObserver', class {
    constructor(private notify: (entries: { target: Element; borderBoxSize: { blockSize: number }[] }[]) => void) {}
    observe(target: HTMLElement) {
      if (Number(target.dataset['index']) >= 50) {
        queueMicrotask(() => this.notify([{ target, borderBoxSize: [{ blockSize: 217 }] }]));
      }
    }
    unobserve() {}
    disconnect() {}
  });
  const tasks = records().slice(0, 60);
  const load = vi.fn(async (q: AdminTaskQuery) => page(tasks, q));
  const { scroll, main } = mount(load);
  await screen.findByText('记录 1');
  scroll(25 * rowHeight);
  await screen.findByText('记录 31');
  expect(main.scrollTop).toBe(25 * rowHeight);
  scroll(main.scrollHeight - main.clientHeight);
  await screen.findByText('记录 60');
  await waitFor(() => expect(main.scrollHeight).toBeGreaterThan(60 * rowHeight));
  await waitFor(() => expect(main.scrollTop + main.clientHeight).toBe(main.scrollHeight));
  expect(load).toHaveBeenCalledTimes(2);
});

test('underfilled first screen continues loading without a scroll event', async () => {
  height = 50 * rowHeight;
  const tasks = records();
  const load = vi.fn(async (q: AdminTaskQuery) => page(tasks, q));
  mount(load);
  await screen.findByText('记录 50');
  expect(load.mock.calls.map(([q]) => q.offset)).toEqual([0, 29]);
});
