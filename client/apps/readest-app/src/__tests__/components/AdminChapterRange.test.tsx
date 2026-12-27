import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { AdminChapterRange, type ChapterRange } from '@/components/privateBookshelf/AdminChapterRange';
import type { BookAudioChapter, BookAudioPage, PrivateBookshelfApi } from '@/services/privateBookshelf';
import type { ChapterQuery } from '@/services/privateBookshelf/adminChapterMedia';

const bookId = 'book/one';
const total = 2168;
const chapters: BookAudioChapter[] = Array.from({ length: total }, (_, index) => ({
  chapter_ordinal: index + 1,
  title: index === 0 ? '序言' : index === 149 ? '第 １４７ 章　远处的灯' : index === 800 || index === 1600 ? '回声' :
    index === total - 1 ? '尾声' : `航行日记 ${index + 1}`,
  status: 'complete', segments: 1, expected_segments: 1, bytes: 100,
}));
const normalize = (title: string) => title.normalize('NFKC').replace(/\s+/g, '').toLowerCase();
function pageOf({ page = 1, per_page = 32, q = '' }: ChapterQuery = {}): BookAudioPage {
  const filtered = chapters.filter(({ title }) => normalize(title).includes(normalize(q)));
  return { total_chapters: total, filtered_total: filtered.length, page, per_page, content_version: 1,
    cast_revision_id: 'cast', chapters: filtered.slice((page - 1) * per_page, page * per_page) };
}
function setup() {
  const list = vi.fn<PrivateBookshelfApi['adminChapterMedia']['list']>(async (_id, query) => pageOf(query));
  const api = { adminChapterMedia: { list } } as unknown as PrivateBookshelfApi;
  const onChange = vi.fn<(range: ChapterRange) => void>();
  return { api, list, onChange };
}
function Harness({ api, onChange, initialOrdinal = 150 }: {
  api: PrivateBookshelfApi; onChange: (range: ChapterRange) => void; initialOrdinal?: number;
}) {
  const [value, setValue] = useState({ start: initialOrdinal, end: initialOrdinal });
  return <AdminChapterRange api={api} bookId={bookId} total={total} value={value} initialOrdinal={initialOrdinal}
    onChange={(range) => { setValue(range); onChange(range); }} />;
}
const button = (name: string | RegExp) => screen.getByRole('button', { name });
async function picker(field: '起始' | '结束') {
  fireEvent.click(button(new RegExp(`选择${field}章节：`)));
  return screen.findByRole('dialog', { name: `选择${field}章节` });
}
function search(dialog: HTMLElement, value: string) {
  fireEvent.change(within(dialog).getByRole('searchbox', { name: '搜索章节标题' }), { target: { value } });
}
async function choose(dialog: HTMLElement, title: string) {
  fireEvent.click(await within(dialog).findByRole('button', { name: title }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  await new Promise((resolve) => setTimeout(resolve, 20));
}

afterEach(async () => {
  cleanup();
  vi.unstubAllGlobals();
  await new Promise((resolve) => setTimeout(resolve, 20));
});

test('defaults to current title, searches the entire paged directory with normalized titles, and maintains a valid inclusive range', async () => {
  const { api, list, onChange } = setup();
  render(<Harness api={api} onChange={onChange} />);
  expect(await screen.findByText(/１４７.*远处的灯/)).toBeTruthy();
  expect(button('本章').getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(button('连续章节'));
  const start = await picker('起始');
  search(start, ' 第147 章 ');
  expect(await within(start).findByRole('button', { name: /１４７.*远处的灯/ })).toBeTruthy();
  expect(list).toHaveBeenCalledWith(bookId, expect.objectContaining({ q: '第147章', page: 1, per_page: 32 }));
  search(start, '尾声');
  await choose(start, '尾声');
  expect(onChange).toHaveBeenLastCalledWith({ start: total, end: total });
  expect(await screen.findByRole('button', { name: '选择结束章节：尾声' })).toBeTruthy();
  const end = await picker('结束');
  search(end, '序言');
  expect(await within(end).findByRole('button', { name: '序言' })).toHaveProperty('disabled', true);
  fireEvent.click(within(end).getByRole('button', { name: '返回范围' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(onChange).toHaveBeenCalledTimes(1);
  fireEvent.click(button('本章'));
  expect(onChange).toHaveBeenLastCalledWith({ start: 150, end: 150 });
  fireEvent.click(button('全书'));
  expect(onChange).toHaveBeenLastCalledWith({ start: 1, end: total });
  expect(await screen.findByText('至 尾声')).toBeTruthy();
  expect(screen.getByText(`全书 · 共 ${total} 章`)).toBeTruthy();
  expect(screen.queryByRole('spinbutton')).toBeNull();
});

test('uses adjacent chapter titles to distinguish duplicate search matches and never exposes the internal numbers', async () => {
  const { api, onChange } = setup();
  render(<Harness api={api} onChange={onChange} />);
  await screen.findByText(/１４７.*远处的灯/);
  fireEvent.click(button('连续章节'));
  const dialog = await picker('起始');
  search(dialog, '回声');
  const first = await within(dialog).findByRole('button', { name: /回声.*前：航行日记 800.*后：航行日记 802/ });
  const second = await within(dialog).findByRole('button', { name: /回声.*前：航行日记 1600.*后：航行日记 1602/ });
  expect(first).not.toBe(second);
  fireEvent.click(second);
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(onChange).toHaveBeenLastCalledWith({ start: 1601, end: 1601 });
  expect(screen.queryByText(/第 1601 章|目录第/)).toBeNull();
});

test('desktop pages the search results, search changes abort stale reads, and cancellation does not select', async () => {
  vi.stubGlobal('innerWidth', 1366);
  const { api, list, onChange } = setup();
  const pending = Promise.withResolvers<BookAudioPage>();
  list.mockImplementation(async (_id, query) => query?.q === '滞后' ? pending.promise : pageOf(query));
  render(<Harness api={api} onChange={onChange} initialOrdinal={1} />);
  await screen.findByText('序言');
  fireEvent.click(button('连续章节'));
  const dialog = await picker('起始');
  expect(await within(dialog).findByRole('button', { name: /^序言/ })).toBeTruthy();
  fireEvent.click(within(dialog).getByRole('button', { name: '下一页' }));
  expect(await within(dialog).findByText('航行日记 33')).toBeTruthy();
  expect(list).toHaveBeenCalledWith(bookId, expect.objectContaining({ page: 2 }));
  search(dialog, '滞后');
  await waitFor(() => expect(list).toHaveBeenCalledWith(bookId, expect.objectContaining({ q: '滞后' })));
  const staleSignal = list.mock.calls.find(([, query]) => query?.q === '滞后')?.[1]?.signal;
  search(dialog, '尾声');
  expect(await within(dialog).findByRole('button', { name: '尾声' })).toBeTruthy();
  expect(staleSignal?.aborted).toBe(true);
  await act(async () => pending.resolve(pageOf({ q: '航行日记' })));
  expect(within(dialog).queryByText('航行日记 33')).toBeNull();
  fireEvent.click(within(dialog).getByRole('button', { name: '返回范围' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(onChange).not.toHaveBeenCalled();
});

test('mobile opens deep in the directory, preloads near the visible page boundary and keeps the mounted list bounded', async () => {
  vi.stubGlobal('innerWidth', 390);
  const media = window.matchMedia;
  vi.spyOn(window, 'matchMedia').mockImplementation(query => ({ ...media(query), matches: query.includes('max-width: 800px') }));
  const { api, list, onChange } = setup();
  render(<Harness api={api} onChange={onChange} initialOrdinal={1600} />);
  await screen.findByText('航行日记 1600');
  fireEvent.click(button('连续章节'));
  const dialog = await picker('起始');
  await waitFor(() => expect(list).toHaveBeenCalledWith(bookId, expect.objectContaining({ page: 50, per_page: 32 })));
  const row = await within(dialog).findByRole('button', { name: /^航行日记 1600/, pressed: true });
  expect(row).toBeTruthy();
  expect(within(dialog).queryByRole('button', { name: '下一页' })).toBeNull();
  // The selected chapter ends page 50. The mobile viewport crosses into page 51 automatically.
  await waitFor(() => expect(list).toHaveBeenCalledWith(bookId, expect.objectContaining({ page: 51, per_page: 32 })));
  expect(within(dialog).getAllByRole('listitem').length).toBeLessThan(24);
  expect(list.mock.calls.some(([, query]) => query?.page === 1)).toBe(false);
});

test('quick sizes are inclusive and cannot run past the last chapter', async () => {
  const { api, onChange } = setup();
  render(<Harness api={api} onChange={onChange} initialOrdinal={2160} />);
  await screen.findByText('航行日记 2160');
  fireEvent.click(button('连续章节'));
  expect(button('10 章')).toHaveProperty('disabled', true);
  fireEvent.click(button('5 章'));
  expect(onChange).toHaveBeenLastCalledWith({ start: 2160, end: 2164 });
  expect(await screen.findByText('至 航行日记 2164')).toBeTruthy();
});

test('moving the start earlier keeps the end and the end picker opens at eligible chapters', async () => {
  const { api, onChange } = setup();
  render(<Harness api={api} onChange={onChange} initialOrdinal={35} />);
  await screen.findByText('航行日记 35');
  fireEvent.click(button('连续章节'));
  const start = await picker('起始');
  expect(within(start).getByRole('searchbox')).toHaveProperty('placeholder', '输入章号或标题');
  search(start, '航行日记 33');
  fireEvent.click(await within(start).findByRole('button', { name: /^航行日记 33\b.*前/ }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  await waitFor(() => expect(window.history.state?.pbsChapterDialog).toBeFalsy());
  expect(onChange).toHaveBeenLastCalledWith({ start: 33, end: 35 });
  const end = await picker('结束');
  expect(await within(end).findByRole('button', { name: '航行日记 35', pressed: true })).toBeTruthy();
  expect(within(end).queryByRole('button', { name: '航行日记 32' })).toBeNull();
});
