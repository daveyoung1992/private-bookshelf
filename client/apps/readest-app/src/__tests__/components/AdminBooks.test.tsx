import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { AdminBooks, BookDetail, ManualBook } from '@/components/privateBookshelf/AdminBooks';
import type { AdminBook } from '@/services/privateBookshelf';
import { bookViewport } from './adminBookViewport';

type BookDetailProps = ComponentProps<typeof BookDetail>;
const book: AdminBook = {
  id: '书/1 #+', title: '雾港来信', author: '林舟', summary: '港口的故事', language: 'zh-CN',
  tags: ['冒险'], age_min: 12, has_cover: false, category_id: 'fiction', format: 'TXT',
  created_at: '', updated_at: '', enabled: true, content_version: 2, content_hash: 'version-hash',
};
const base = `#books/${encodeURIComponent(book.id)}`;
const books = Array.from({ length: 150 }, (_, i) => ({ ...book, id: String(i), title: '书目' + i }));
const filters = { query: '', status: '', category: '', age: '', format: '' };
const mobileRowHeight = 96;
function props(overrides: Partial<BookDetailProps> = {}): BookDetailProps {
  return {
    book, busy: false, categories: [{ id: 'fiction', name: '小说' }],
    groups: [{ id: 'group-1', name: '家庭共读', book_ids: [book.id] }],
    mutate: async (work) => {
      try { await work(); return true; }
      catch { return false; }
    },
    update: vi.fn(async () => undefined), onDelete: vi.fn(async () => true),
    covers: {
      load: vi.fn(async () => new Blob()), upload: vi.fn(async () => undefined), remove: vi.fn(async () => undefined),
    },
    access: <label>选择成员<select><option value='reader'>示例成员</option></select></label>,
    ...overrides,
  };
}

const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name });
const link = (name: string) => screen.getByRole('link', { name }).getAttribute('href');
const fill = (name: string, value: string) => fireEvent.change(screen.getByLabelText(name), { target: { value } });

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  window.history.replaceState(null, '', '#books');
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test('opens chapters from the card and offers direct info and content actions without nesting links', async () => {
  render(<AdminBooks books={[book]} categories={[]} />);
  expect(link('添加书籍')).toBe('#upload');
  expect(link('分类与分组')).toBe('#collections');
  expect(link(book.title)).toBe(`${base}/chapters`);
  const more = button('《雾港来信》更多操作');
  expect(more.closest('a')).toBeNull();
  fireEvent.click(more);
  const menu = within(await screen.findByRole('dialog', { name: book.title }));
  for (const [name, action] of Object.entries({ 编辑资料: 'edit', 下架: 'listing', 读者权限: 'access', 永久删除: 'delete' })) {
    expect(menu.getByRole('link', { name }).getAttribute('href')).toBe(`${base}/info/${action}`);
  }
  expect(link('下载当前 EPUB')).toBe(`${base}/versions/download`);
  expect(menu.getByRole('link', { name: '更新正文' }).getAttribute('href')).toBe(`${base}/versions`);
  fireEvent.click(menu.getByRole('link', { name: '读者权限' }));
  expect(window.location.hash).toBe(`${base}/info/access`);
  expect(screen.queryByRole('dialog')).toBeNull();
  render(<BookDetail {...props()} />);
  expect(screen.getByRole('combobox', { name: '选择成员' })).toBeTruthy();
});

test('mobile exposes a separate more action and system back closes it without opening a book', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  render(<AdminBooks books={[{ ...book, enabled: false, chapter_count: 48 }]} categories={[]} />);
  expect(link(book.title)).toBe(`${base}/chapters`);
  expect(screen.getByRole('link', { name: book.title }).textContent).toContain('48 章');
  const more = button('《雾港来信》更多操作');
  expect(more.closest('a')).toBeNull();
  expect(more.textContent).toBe('更多');
  fireEvent.click(more);
  expect(link('上架')).toBe(`${base}/info/listing`);
  window.history.back();
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(window.location.hash).toBe('#books');
});

test('deletion drills into the same dialog, clears confirmation on cancel and reloads the filtered page once', async () => {
  const loadPage = vi.fn<PageLoader>().mockResolvedValueOnce(remotePage(1, [book])).mockResolvedValueOnce(remotePage(1, []));
  const onDelete = vi.fn(async () => true);
  render(<AdminBooks categories={[]} loadPage={loadPage} initialFilters={{ ...filters, query: '雾港' }} onDelete={onDelete} />);
  fireEvent.click(await screen.findByRole('button', { name: '《雾港来信》更多操作' }));
  const sheet = screen.getByRole('dialog');
  fireEvent.click(screen.getByRole('link', { name: '永久删除' }));
  expect(screen.getByRole('dialog', { name: '永久删除' })).toBe(sheet);
  expect(window.location.hash).toBe('#books');
  fill('输入完整书名以确认', book.title);
  fireEvent.click(button('取消'));
  expect(onDelete).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('link', { name: '永久删除' }));
  expect(button('确认永久删除').disabled).toBe(true);
  fill('输入完整书名以确认', book.title);
  fireEvent.click(button('确认永久删除'));
  await screen.findByText('没有符合条件的书籍。');
  expect(onDelete).toHaveBeenCalledWith(book, { title: book.title, expected_current_version: 2, expected_content_hash: book.content_hash });
  expect(loadPage.mock.calls.map(([query]) => query['q'])).toEqual(['雾港', '雾港']);
});

test('bounds desktop rows, restores the page, and resets pagination on a new filter', async () => {
  const initialFilters = { ...filters };
  const onFiltersChange = vi.fn();
  const view = () => render(<AdminBooks books={books} categories={[]} initialFilters={initialFilters} onFiltersChange={onFiltersChange} />);
  const first = view();
  expect(screen.getAllByRole('listitem').length).toBeLessThan(20);
  fireEvent.click(button('下一页'));
  expect(link('书目32')).toBe('#books/32/chapters');
  first.unmount();
  view();
  expect(link('书目32')).toBe('#books/32/chapters');
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: '书目149' } });
  expect(await screen.findByRole('link', { name: '书目149' })).toBeTruthy();
  expect(onFiltersChange).toHaveBeenCalledWith({ ...filters, query: '书目149' });
  expect(screen.queryByText('下一页')).toBeNull();
  fireEvent.click(button('筛选'));
  fill('上架状态', 'unlisted');
  expect(await screen.findByText('没有符合条件的书籍。')).toBeTruthy();
  fireEvent.click(button('重置筛选'));
  expect(await screen.findByRole('link', { name: '书目149' })).toBeTruthy();
});

test('mobile scrolling grows the virtual list in batches, restores position and searches all books', async () => {
  const initialFilters = { ...filters };
  const { main, scroll } = bookViewport();
  const view = () => render(<AdminBooks books={books} categories={[]} initialFilters={initialFilters} />, { baseElement: main });
  const first = view();
  expect(screen.queryByText('下一页')).toBeNull();
  const inner = screen.getByRole('list').firstElementChild as HTMLElement;
  expect(inner.style.height).toBe(`${32 * mobileRowHeight}px`);
  for (const i of [28, 60, 92]) scroll(i * mobileRowHeight + 17);
  expect(inner.style.height).toBe(`${128 * mobileRowHeight}px`);
  expect(screen.getAllByRole('listitem').length).toBeLessThan(20);
  expect(screen.queryByRole('link', { name: '书目0' })).toBeNull();
  expect(link('书目92')).toBe('#books/92/chapters');
  first.unmount();
  main.scrollTop = 0;
  view();
  expect(main.scrollTop).toBe(180 + 92 * mobileRowHeight + 17);
  fireEvent.scroll(main);
  expect(link('书目92')).toBe('#books/92/chapters');
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: '书目149' } });
  expect(await screen.findByRole('link', { name: '书目149' })).toBeTruthy();
  expect(screen.queryByRole('link', { name: '书目92' })).toBeNull();
  expect(main.scrollTop).toBe(0);
});

type PageLoader = NonNullable<ComponentProps<typeof AdminBooks>['loadPage']>;
function remotePage(page: number, source = books, perPage = 32) {
  return { page, per_page: perPage, total: source.length, books: source.slice((page - 1) * perPage, page * perPage) };
}

test('the paged library ignores the supplied shelf, uses server totals and opens actions for fetched rows', async () => {
  const loadPage = vi.fn<PageLoader>(async ({ page }) => remotePage(Number(page)));
  const initialFilters = { ...filters };
  const view = () => render(<AdminBooks books={[book]} categories={[]} initialFilters={initialFilters} loadPage={loadPage} />);
  const first = view();
  await screen.findByRole('link', { name: '书目0' });
  expect(screen.getByText('150 本书')).toBeTruthy();
  expect(screen.queryByRole('link', { name: book.title })).toBeNull();
  expect(loadPage.mock.calls.map(([query]) => query)).toEqual([{ page: '1', per_page: '32' }]);
  fireEvent.click(button('下一页'));
  await screen.findByRole('link', { name: '书目32' });
  expect(screen.queryByRole('link', { name: '书目0' })).toBeNull();
  first.unmount();
  view();
  await screen.findByRole('link', { name: '书目32' });
  expect(loadPage.mock.calls.map(([{ page }]) => page)).toEqual(['1', '2', '2']);
  fireEvent.click(button('《书目32》更多操作'));
  expect(link('更新正文')).toBe('#books/32/versions');
});

test('forwards all filters, resets to page one, and ignores a late response after the request was aborted', async () => {
  let finish!: (value: ReturnType<typeof remotePage>) => void;
  const loadPage = vi.fn<PageLoader>(async ({ page, q }) => {
    if (q === '旧') return new Promise((resolve) => { finish = resolve; });
    return q ? remotePage(1, [books[149]!]) : remotePage(Number(page));
  });
  const onFiltersChange = vi.fn();
  render(<AdminBooks categories={[{ id: 'fiction', name: '小说' }]} loadPage={loadPage} onFiltersChange={onFiltersChange} />);
  fireEvent.click(await screen.findByRole('button', { name: '下一页' }));
  await screen.findByRole('link', { name: '书目32' });
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: '旧' } });
  expect(screen.queryByRole('link', { name: '书目32' })).toBeNull();
  const signal = loadPage.mock.calls.at(-1)![1];
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: ' 林舟 ' } });
  expect(signal.aborted).toBe(true);
  await screen.findByRole('link', { name: '书目149' });
  fireEvent.click(button('筛选'));
  fill('上架状态', 'unlisted');
  fill('筛选分类', 'fiction');
  fill('筛选适龄', 'unknown');
  fill('筛选格式', 'EPUB');
  expect(loadPage.mock.calls.at(-1)![0]).toEqual({
    q: '林舟', status: 'unlisted', category: 'fiction', age: 'unknown', format: 'EPUB', page: '1', per_page: '32',
  });
  expect(onFiltersChange).toHaveBeenLastCalledWith({
    query: ' 林舟 ', status: 'unlisted', category: 'fiction', age: 'unknown', format: 'EPUB',
  });
  await act(async () => { finish(remotePage(1)); });
  expect(screen.getByText('1 本书')).toBeTruthy();
  expect(link('书目149')).toBe('#books/149/chapters');
  expect(screen.queryByRole('link', { name: '书目0' })).toBeNull();
});

test('mobile loads only nearby pages, retries a failed append in place and restores the visible page first', async () => {
  const initialFilters = { ...filters, status: 'listed' };
  const source = Array.from({ length: 2000 }, (_, index) => ({ ...book, id: String(index), title: `书目${index}` }));
  let fail = true;
  const loadPage = vi.fn<PageLoader>(async ({ page }) => {
    if (page === '2' && fail) { fail = false; throw new Error('private upstream detail'); }
    return remotePage(Number(page), source);
  });
  const { main, scroll: move } = bookViewport();
  const view = () => render(<AdminBooks categories={[]} initialFilters={initialFilters} loadPage={loadPage} />, { baseElement: main });
  const first = view();
  await screen.findByRole('link', { name: '书目0' });
  expect(screen.queryByText('下一页')).toBeNull();
  const inner = screen.getByRole('list').firstElementChild as HTMLElement;
  expect(inner.closest('[data-managed-scroll="true"]')).toBeTruthy();
  const scroll = (i: number) => move(i * mobileRowHeight);
  scroll(26);
  expect((await screen.findByRole('alert')).textContent).not.toContain('private');
  expect(link('书目26')).toBe('#books/26/chapters');
  expect(loadPage).toHaveBeenCalledTimes(2);
  fireEvent.click(button('重试'));
  await waitFor(() => expect(inner.style.height).toBe(`${64 * mobileRowHeight}px`));
  for (const page of [3, 4, 5, 6, 7]) {
    scroll((page - 1) * 32 - 6);
    await waitFor(() => expect(inner.style.height).toBe(`${page * 32 * mobileRowHeight}px`));
  }
  scroll(203);
  expect(link('书目203')).toBe('#books/203/chapters');
  expect(screen.getAllByRole('listitem').length).toBeLessThan(20);
  first.unmount();
  main.scrollTop = 0;
  view();
  await waitFor(() => expect(main.scrollTop).toBe(180 + 203 * mobileRowHeight));
  fireEvent.scroll(main);
  await screen.findByRole('link', { name: '书目203' });
  expect(loadPage.mock.calls.map(([{ page }]) => page)).toEqual(['1', '2', '2', '3', '4', '5', '6', '7', '7']);
  expect(loadPage.mock.calls.at(-1)![0]['status']).toBe('listed');
  scroll(170);
  await screen.findByRole('link', { name: '书目170' });
  expect(loadPage.mock.calls.at(-1)![0]['page']).toBe('6');
});

test('restores a mobile book by ID when the visible batch has changed order', async () => {
  const { main, scroll } = bookViewport();
  const source = [...books];
  const initialFilters = { ...filters };
  const loadPage = vi.fn<PageLoader>(async ({ page }) => remotePage(Number(page), source));
  const view = () => render(<AdminBooks categories={[]} initialFilters={initialFilters} loadPage={loadPage} />, { baseElement: main });
  const first = view();
  await screen.findByRole('link', { name: '书目0' });
  scroll(12 * mobileRowHeight + 7);
  first.unmount();
  main.scrollTop = 0;
  source.unshift(book);
  view();
  await waitFor(() => expect(main.scrollTop).toBe(180 + 13 * mobileRowHeight + 7));
  fireEvent.scroll(main);
  expect(link('书目12')).toBe('#books/12/chapters');
  expect(loadPage).toHaveBeenCalledTimes(2);
});

test('reports initial read errors separately from empty results and recovers a removed last page', async () => {
  const initialFilters = { ...filters };
  const loadPage = vi.fn<PageLoader>().mockRejectedValueOnce(new Error('private detail'))
    .mockResolvedValueOnce(remotePage(1)).mockResolvedValueOnce(remotePage(2))
    .mockResolvedValueOnce(remotePage(2, [book])).mockResolvedValueOnce(remotePage(1, [book]))
    .mockResolvedValueOnce(remotePage(1, []));
  const view = () => render(<AdminBooks categories={[]} loadPage={loadPage} initialFilters={initialFilters} />);
  const first = view();
  expect((await screen.findByRole('alert')).textContent).not.toContain('private');
  expect(screen.queryByText(/书库暂无/)).toBeNull();
  fireEvent.click(button('重试'));
  fireEvent.click(await screen.findByRole('button', { name: '下一页' }));
  await screen.findByRole('link', { name: '书目32' });
  first.unmount();
  view();
  await screen.findByRole('link', { name: book.title });
  expect(loadPage.mock.calls.map(([{ page }]) => page)).toEqual(['1', '1', '2', '2', '1']);
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: '不存在' } });
  expect(await screen.findByText('没有符合条件的书籍。')).toBeTruthy();
});

test.each([
  ['书名', book.title, '新名'], ['作者', book.author, '新作者'], ['分类', 'fiction', ''],
  ['最低适龄', '12', ''], ['标签', '冒险', '成长'], ['语言', book.language, 'en'], ['简介', book.summary, '长简介'.repeat(1500)],
])('12 guards only outstanding edits to %s across navigation', async (name, original, draft) => {
  window.history.replaceState(null, '', `${base}/info/edit`);
  const initial = props();
  render(<BookDetail {...initial} />);
  fireEvent.click(button('封面与其他资料'));
  fill(name, draft);
  fireEvent.click(screen.getByRole('link', { name: '返回书库' }));
  fireEvent.click(await screen.findByRole('button', { name: '继续编辑' }));
  expect(screen.getByLabelText(name)).toHaveProperty('value', draft);
  expect(location.hash).toBe(`${base}/info/edit`);
  fill(name, original);
  expect(screen.queryByRole('button', { name: '放弃草稿' })).toBeNull();
  fill(name, draft);
  fireEvent.click(screen.getByRole('link', { name: '返回书库' }));
  fireEvent.click(button('放弃修改'));
  await waitFor(() => expect(location.hash).toBe('#books'));
  expect(initial.update).not.toHaveBeenCalled();
});

test('12 preserves the editor on system back, then discards without writing', async () => {
  window.history.pushState(null, '', `${base}/info/edit`);
  const initial = props();
  render(<BookDetail {...initial} />);
  fill('书名', '草稿');
  history.back();
  fireEvent.click(await screen.findByRole('button', { name: '继续编辑' }));
  expect(location.hash).toBe(`${base}/info/edit`);
  expect(screen.getByLabelText('书名')).toHaveProperty('value', '草稿');
  history.back();
  fireEvent.click(await screen.findByRole('button', { name: '放弃修改' }));
  await waitFor(() => expect(location.hash).toBe('#books'));
  expect(initial.update).not.toHaveBeenCalled();
});

test('info directly edits metadata, retains collapsed fields and keeps a failed save for retry', async () => {
  const update = vi.fn<BookDetailProps['update']>().mockRejectedValueOnce(new Error('save failed'));
  render(<BookDetail {...props({ update })} />);
  expect(screen.queryByRole('navigation', { name: '书籍管理' })).toBeNull();
  expect(screen.queryByText(/正文 v|版本|人物分析结果/)).toBeNull();
  const title = screen.getByRole<HTMLInputElement>('textbox', { name: '书名' });
  fireEvent.change(title, { target: { value: ' 雾港新信 ' } });
  fireEvent.click(button('封面与其他资料'));
  fill('标签', '冒险，海港,冒险');
  fireEvent.click(button('封面与其他资料'));
  fireEvent.click(button('保存资料'));
  expect(await screen.findByRole('alert')).toHaveProperty('textContent', '资料未确认保存，修改已保留。请先核对书库再重试。');
  expect(title.value).toBe(' 雾港新信 ');
  expect(update).toHaveBeenLastCalledWith(book.id, {
    title: '雾港新信', author: book.author, category_id: 'fiction', age_min: 12,
    language: 'zh-CN', summary: '港口的故事', tags: ['冒险', '海港'],
  });
  fireEvent.click(button('保存资料'));
  await screen.findByText('资料保存成功。');
  expect(button('保存资料').disabled).toBe(true);
  expect(update).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole('alert')).toBeNull();
});

test('checks the cover, stages it until save, explains partial failure and releases the preview', async () => {
  const initial = props();
  window.history.replaceState(null, '', `${base}/info/edit`);
  let finish!: () => void;
  initial.covers.upload = vi.fn().mockRejectedValueOnce(new Error('upload failed'))
    .mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
  const release = vi.fn();
  vi.stubGlobal('URL', class extends URL { static override createObjectURL = () => 'blob:cover'; static override revokeObjectURL = release; });
  render(<BookDetail {...initial} />);
  fireEvent.click(button('封面与其他资料'));
  const choose = (file: File) => fireEvent.change(screen.getByLabelText('选择封面图片'), { target: { files: [file] } });
  choose(new File(['bad'], 'bad.png', { type: 'image/svg+xml' }));
  expect(screen.getByRole('alert').textContent).toContain('2 MiB');
  const file = new File(['image'], 'cover.png', { type: 'image/png' });
  choose(file);
  expect(await screen.findByAltText('待上传封面')).toHaveProperty('src', 'blob:cover');
  expect(release).not.toHaveBeenCalled();
  expect(initial.covers.upload).not.toHaveBeenCalled();
  fill('书名', '已保存的书名');
  fireEvent.click(button('保存资料'));
  expect(await screen.findByRole('alert')).toHaveProperty('textContent', '资料已保存，封面未确认保存，请先核对。');
  expect(initial.covers.upload).toHaveBeenCalledWith(book.id, file);
  expect(button('保存资料').disabled).toBe(true);
  expect(release).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('link', { name: '返回书库' }));
  expect(screen.getByRole('dialog').textContent).toContain('只放弃《已保存的书名》的封面草稿');
  fireEvent.click(button('继续编辑'));
  fireEvent.click(button('核对当前封面'));
  await screen.findByText(/当前封面与草稿不同/);
  expect(initial.covers.upload).toHaveBeenCalledTimes(1);
  expect(release).not.toHaveBeenCalled();
  fireEvent.click(button('保存资料'));
  expect(initial.covers.upload).toHaveBeenCalledTimes(2);
  expect(screen.getByAltText('待上传封面')).toHaveProperty('src', 'blob:cover');
  expect(release).not.toHaveBeenCalled();
  finish();
  await screen.findByText('封面修改已完成。');
  expect(initial.covers.upload).toHaveBeenCalledTimes(2);
  expect(initial.update).toHaveBeenCalledTimes(1);
  // The success message commits before React runs the preview effect cleanup.
  await waitFor(() => {
    expect(release.mock.calls).toEqual([['blob:cover']]);
    expect(screen.queryByAltText('待上传封面')).toBeNull();
    expect(screen.queryByAltText('当前封面')).toBeNull();
  });
});

test('keeps an in-flight save scoped to the book and guards duplicate submission', async () => {
  let finish!: () => void;
  const update = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
  const initial = props({ update });
  const view = render(<BookDetail {...initial} />);
  fill('书名', '第一本草稿');
  fireEvent.click(button('保存资料'));
  fireEvent.submit(screen.getByRole('form'));
  expect(update).toHaveBeenCalledTimes(1);
  expect(update).toHaveBeenCalledWith(book.id, expect.objectContaining({ title: '第一本草稿' }));
  view.rerender(<BookDetail {...initial} book={{ ...book, id: 'book-2', title: '山路小记' }} />);
  const title = screen.getByRole<HTMLInputElement>('textbox', { name: '书名' });
  expect(title.value).toBe('山路小记');
  await act(async () => { finish(); });
  expect(screen.getByRole('textbox', { name: '书名' })).toBe(title);
  expect(title.value).toBe('山路小记');
});

test('protects access, listing and permanent deletion with explicit confirmation and stale checks', async () => {
  const initial = props();
  window.history.replaceState(null, '', `${base}/info/access`);
  const view = render(<BookDetail {...initial} />);
  expect(screen.queryByRole('form', { name: '编辑书籍资料' })).toBeNull();
  expect(link('家庭共读')).toBe('#collections/groups/group-1');
  expect(screen.getByRole('combobox', { name: '选择成员' })).toBeTruthy();
  window.history.replaceState(null, '', `${base}/info/listing`);
  view.rerender(<BookDetail {...initial} />);
  expect(screen.queryByRole('combobox', { name: '选择成员' })).toBeNull();
  fireEvent.click(button('下架书籍'));
  expect(initial.update).not.toHaveBeenCalled();
  fireEvent.click(button('确认下架'));
  await waitFor(() => expect(initial.update).toHaveBeenCalledWith(book.id, { enabled: false }));
  window.history.replaceState(null, '', `${base}/info/delete`);
  view.rerender(<BookDetail {...initial} />);
  expect(screen.queryByRole('button', { name: '下架书籍' })).toBeNull();
  fill('输入完整书名以确认', ` ${book.title}`);
  expect(button('确认永久删除').disabled).toBe(true);
  fill('输入完整书名以确认', book.title);
  view.rerender(<BookDetail {...initial} book={{ ...book, content_version: 3 }} />);
  expect(button('确认永久删除').disabled).toBe(true);
  expect(initial.onDelete).not.toHaveBeenCalled();
  fireEvent.click(button('取消'));
  expect(window.location.hash).toBe('#books');
  view.unmount();
  window.history.replaceState(null, '', `${base}/info/delete`);
  render(<BookDetail {...initial} book={{ ...book, content_version: 3 }} />);
  fill('输入完整书名以确认', book.title);
  fireEvent.click(button('确认永久删除'));
  await waitFor(() => expect(initial.onDelete).toHaveBeenCalledWith({ title: book.title, expected_current_version: 3, expected_content_hash: book.content_hash }));
});

test('manual paste splits headings and confirms only the selected chapters and listing state', () => {
  const create = vi.fn();
  render(<ManualBook busy={false} create={create} />);
  expect(link('返回添加书籍')).toBe('#upload');
  fill('章节正文', '第一章 晨雾\n雾起\n第二章 暮色\n归来');
  fireEvent.click(button('预览章节'));
  expect(screen.getByText('预计入库 · 2 章')).toBeTruthy();
  fireEvent.click(button('入库范围'));
  fill('从哪一章开始入库', '1');
  fireEvent.change(screen.getByRole('textbox', { name: '章节标题' }), { target: { value: '返航' } });
  fill('书名', '小船');
  fireEvent.click(screen.getByRole('checkbox', { name: '入库后上架' }));
  fireEvent.click(button('创建书籍'));
  expect(create).toHaveBeenCalledWith({ title: '小船', author: '', age_min: null, enabled: false, chapters: [{ title: '返航', text: '归来' }] });
});

test('manual entry previews multiple chapters and preserves edits until confirmation', () => {
  const create = vi.fn();
  render(<ManualBook busy={false} create={create} />);
  fireEvent.click(button('单章录入'));
  fill('章节标题', '初晴');
  fill('章节正文', '山间清晨');
  fireEvent.click(button('添加章节'));
  fireEvent.change(screen.getAllByLabelText('章节正文')[1]!, { target: { value: '海边黄昏' } });
  fireEvent.click(button('预览章节'));
  expect(create).not.toHaveBeenCalled();
  fill('书名', '山路');
  fireEvent.click(button('返回修改'));
  expect(screen.getByDisplayValue('海边黄昏')).toBeTruthy();
  fireEvent.click(button('预览章节'));
  fireEvent.click(button('创建书籍'));
  expect(create).toHaveBeenCalledWith({ title: '山路', author: '', age_min: null, chapters: [
    { title: '初晴', text: '山间清晨' }, { title: '第 2 章', text: '海边黄昏' },
  ] });
});
