import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { AdminAudit } from '@/components/privateBookshelf/AdminAudit';
import type { AuditEntry, AuditFilters, PrivateBookshelfApi } from '@/services/privateBookshelf';

function entries(count: number): AuditEntry[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `audit-${count - index}`, at: '2026-04-09T12:00:00.000Z', actor_id: 'admin', actor_username: '审计员',
    action: 'admin.book.update', target: `sample-book-${count - index}`, outcome: 'success', detail: null,
  }));
}

function auditApi(rows: AuditEntry[]) {
  const adminAudit = vi.fn(async (filters: AuditFilters = {}) => {
    const filtered = filters.query ? rows.filter((entry) => entry.target?.includes(filters.query!) || entry.action.includes(filters.query!)) : rows;
    const cursor = filters.cursor ? Number(filters.cursor.replace('page-', '')) : 0;
    const page = filtered.slice(cursor, cursor + 25);
    return { entries: page, next_cursor: cursor + 25 < filtered.length ? `page-${cursor + 25}` : null };
  });
  return { adminAudit, api: { adminAudit } as unknown as PrivateBookshelfApi };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test('desktop audit keeps cursor pagination', async () => {
  const { api } = auditApi(entries(28));
  render(<AdminAudit api={api} />);
  expect(await screen.findAllByTestId('audit-row')).toHaveLength(25);
  fireEvent.click(screen.getByRole('button', { name: '下一页' }));
  await waitFor(() => expect(screen.getAllByTestId('audit-row')).toHaveLength(3));
  expect(screen.getByText(/目标 ID：sample-book-1$/)).toBeTruthy();
  expect(screen.getByRole('button', { name: '下一页' })).toHaveProperty('disabled', true);
  fireEvent.click(screen.getByRole('button', { name: '上一页' }));
  await waitFor(() => expect(screen.getAllByTestId('audit-row')).toHaveLength(25));
});

test('searches by displayed action, retains advanced filters and exports the current page metadata', async () => {
  const rows = entries(28);
  const { api, adminAudit } = auditApi(rows);
  const blobs: Blob[] = [];
  vi.stubGlobal('URL', class extends URL {
    static override createObjectURL = (value: Blob) => { blobs.push(value); return 'blob:audit'; };
    static override revokeObjectURL = vi.fn();
  });
  const downloads: string[] = [];
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) { downloads.push(this.download); });
  render(<AdminAudit api={api} />);
  await screen.findAllByTestId('audit-row');
  expect(screen.getByText('高级筛选').closest('details')?.open).toBe(false);
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: '更新书籍' } });
  fireEvent.click(screen.getByText('高级筛选'));
  fireEvent.change(screen.getByLabelText('操作结果'), { target: { value: 'success' } });
  fireEvent.click(screen.getByRole('button', { name: '应用筛选' }));
  await waitFor(() => expect(adminAudit).toHaveBeenLastCalledWith(expect.objectContaining({
    query: 'admin.book.update', outcome: 'success', cursor: undefined,
  }), expect.any(AbortSignal)));
  await screen.findAllByTestId('audit-row');
  fireEvent.click(screen.getByRole('button', { name: '下一页' }));
  await waitFor(() => expect(screen.getAllByTestId('audit-row')).toHaveLength(3));
  fireEvent.click(screen.getByRole('button', { name: '导出当前记录' }));
  expect(downloads).toEqual(['audit.json']);
  expect(screen.getByText('已导出当前读取的 3 条记录。')).toBeTruthy();
  const json = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = reject;
    reader.readAsText(blobs[0]!);
  });
  expect(JSON.parse(json)).toEqual(rows.slice(25));
});

test('mobile audit appends cursor pages into a virtual list and drops them on a new filter', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  const { api, adminAudit } = auditApi(entries(60));
  render(<AdminAudit api={api} />);
  const list = await screen.findByRole('list', { name: '操作记录列表' });
  expect(screen.queryByRole('button', { name: '下一页' })).toBeNull();
  const viewport = list.firstElementChild as HTMLElement;
  const inner = viewport.firstElementChild as HTMLElement;
  Object.defineProperties(viewport, {
    clientHeight: { value: Number.parseFloat(viewport.style.height) },
    scrollHeight: { get: () => Number.parseFloat(inner.style.height) },
  });

  fireEvent.scroll(viewport, { target: { scrollTop: 20 * 130 } });
  expect(await screen.findByText(/目标 ID：sample-book-35$/)).toBeTruthy();
  expect(adminAudit).toHaveBeenCalledWith(expect.objectContaining({ cursor: 'page-25' }), expect.any(AbortSignal));
  fireEvent.scroll(viewport, { target: { scrollTop: 45 * 130 } });
  await waitFor(() => expect(adminAudit).toHaveBeenCalledWith(expect.objectContaining({ cursor: 'page-50' }), expect.any(AbortSignal)));
  fireEvent.scroll(viewport, { target: { scrollTop: 58 * 130 } });
  expect(await screen.findByText(/目标 ID：sample-book-1$/)).toBeTruthy();
  expect(list.querySelectorAll('[role=listitem]').length).toBeLessThan(20);

  fireEvent.change(screen.getByRole('searchbox', { name: '搜索操作或对象' }), { target: { value: '不存在' } });
  fireEvent.click(screen.getByRole('button', { name: '搜索' }));
  expect(await screen.findByText('没有符合条件的操作记录。')).toBeTruthy();
  expect(screen.queryByText(/目标 ID：sample-book-/)).toBeNull();
  expect(adminAudit).toHaveBeenLastCalledWith(expect.objectContaining({ query: '不存在', cursor: undefined }), expect.any(AbortSignal));
});
