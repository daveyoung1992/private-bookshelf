import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { AdminBookImports } from '@/components/privateBookshelf/AdminBookImports';
import { PrivateBookshelfApi } from '@/services/privateBookshelf/api';
import { validateUpload } from '@/services/privateBookshelf/bookImports';

const extensions = ['epub', 'mobi', 'azw', 'azw3', 'pdf', 'cbz', 'fb2', 'md', 'markdown', 'html', 'htm', 'xhtml', 'docx'];
const file = (name: string) => new File(['示例'], name);
const button = (name: string) => screen.getByRole('button', { name });
const row = (name: string) => within(screen.getByRole('region', { name }));
const response = (body: unknown, status = 200) => Response.json(body, { status });
const chapter = (ordinal: number) => ({ ordinal, title: `第 ${ordinal} 章`, word_count: 10 });
function preview(filename: string, ordinal = 1) {
  const common = {
    id: filename.toLowerCase().endsWith('.txt') ? 'text' : 'doc', filename, status: 'ready', revision: 7,
    duplicate_book_ids: [], chapter_count: 2, chapters: [chapter(1), chapter(2)], suggested_author: '原作者',
    sample: { ordinal, text: `第 ${ordinal} 章正文`, truncated: false },
  };
  return filename.toLowerCase().endsWith('.txt')
    ? { ...common, encoding: 'auto', chapter_rule: 'auto', detected_encoding: 'utf-8', error: null }
    : { ...common, suggested_title: '原书名', summary: '原简介', language: 'en', warnings: ['部分样式已省略'], has_cover: false };
}

function setup(handle: (url: URL, init: RequestInit) => Response | Promise<Response>) {
  const fetchImpl = vi.fn<typeof fetch>(async (url, init) => handle(new URL(String(url)), init ?? {}));
  const api = new PrivateBookshelfApi({ host: { baseUrl: 'https://shelf.example' }, session: () => null, fetchImpl });
  const confirmed = vi.fn(async () => {});
  render(<AdminBookImports api={api} categories={[{ id: 'story', name: '故事' }]} disabled={false} onConfirmed={confirmed} />);
  const input = screen.getByLabelText<HTMLInputElement>('书籍文件');
  function upload(files: File[]) {
    fireEvent.change(input, { target: { files } });
    fireEvent.click(button('上传并预览'));
  }
  return { confirmed, fetchImpl, input, upload };
}

afterEach(cleanup);

test('checks the exact per-file limits, case-insensitive final extension and empty files', () => {
  for (const extension of ['txt', ...extensions]) {
    const name = `书名.第二版.${extension.toUpperCase()}`;
    const limit = extension === 'txt' ? 20 : 64;
    const size = limit * 1024 * 1024;
    expect(validateUpload({ name, size })).toBeUndefined();
    expect(validateUpload({ name, size: size + 1 })).toContain(`${limit} MiB`);
    expect(validateUpload({ name, size: 0 })).toContain('为空');
  }
  expect(validateUpload(file('a.epub.zip'))).toContain('不支持');
  expect(validateUpload(file('.pdf'))).toContain('不支持');
});

test('uses the TXT preview queue for pasted chapters and keeps the file selection independent', async () => {
  const { input, fetchImpl, confirmed } = setup((url, init) => {
    expect(url.pathname).toBe('/api/admin/imports');
    expect(init.method).toBe('POST');
    expect(init.body).toBeInstanceOf(File);
    return response({ import: preview(url.searchParams.get('filename')!) });
  });
  fireEvent.change(input, { target: { files: [file('单独选择.epub')] } });
  expect(screen.getByRole('link', { name: '手动录入' }).getAttribute('href')).toBe('#manual');
  expect(button('批量导入')).toBeTruthy();
  fireEvent.click(button('读取选项'));
  fireEvent.change(screen.getByLabelText('粘贴多章正文'), { target: { value: '   ' } });
  fireEvent.click(button('预览章节'));
  expect(screen.getByRole('alert').textContent).toBe('请输入正文。');
  expect(fetchImpl).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('粘贴多章正文'), { target: { value: '第一章 初晴\n山间\n第二章 暮色\n海边' } });
  fireEvent.click(button('预览章节'));
  await row('粘贴正文.txt').findByLabelText('文本编码');
  expect(screen.getByText('已选 1 个文件')).toBeTruthy();
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  expect(confirmed).not.toHaveBeenCalled();
});

test('batch checks valid previews by default, isolates warnings and submits only checked files', async () => {
  const writes: string[] = [];
  const { confirmed, upload } = setup((url) => {
    if (url.pathname.endsWith('/confirm')) {
      writes.push(url.pathname);
      return response({ book: { id: 'a', title: 'a', enabled: false } });
    }
    const filename = url.searchParams.get('filename')!;
    return response({ import: { ...preview(filename), id: filename } });
  });
  fireEvent.click(button('批量导入'));
  upload(['a.txt', 'b.txt', 'c.epub'].map(file));
  await row('c.epub').findByText('部分样式已省略');
  expect(button('确认导入 2 本')).toBeTruthy();
  const second = row('b.txt').getByRole<HTMLInputElement>('checkbox');
  expect(second.checked).toBe(true);
  fireEvent.click(second);
  expect(writes).toEqual([]);
  fireEvent.click(button('确认导入 1 本'));
  await row('a.txt').findByRole('link', { name: '已入库 · a' });
  expect(writes).toEqual(['/api/admin/imports/a.txt/confirm']);
  expect(confirmed).toHaveBeenCalledTimes(1);
  expect(second.checked).toBe(false);
});

test('discarding a batch releases server previews, keeps failed removals and does not confirm books', async () => {
  const removed: string[] = [];
  const { confirmed, upload } = setup((url, init) => {
    if (init.method === 'DELETE') {
      removed.push(url.pathname);
      return response({}, url.pathname.includes('epub-imports') ? 409 : 404);
    }
    return response({ import: preview(url.searchParams.get('filename')!) });
  });
  fireEvent.click(button('批量导入'));
  upload(['a.txt', 'b.epub'].map(file));
  await row('b.epub').findByText('部分样式已省略');
  fireEvent.click(button('放弃草稿'));
  await row('b.epub').findByRole('alert');
  expect(removed).toEqual(['/api/admin/imports/text', '/api/admin/epub-imports/doc']);
  expect(screen.queryByRole('region', { name: 'a.txt' })).toBeNull();
  expect(confirmed).not.toHaveBeenCalled();
});

test('a failed follow-up listing still returns the receipt and cannot create the book twice', async () => {
  const { confirmed, upload, fetchImpl } = setup((url) => {
    if (url.pathname.endsWith('/confirm')) return response({ book: { id: 'book', title: '雾', enabled: false } });
    if (url.pathname.endsWith('/books/book')) return response({}, 500);
    return response({ import: preview('雾.txt') });
  });
  upload([file('雾.txt')]);
  const list = await screen.findByRole<HTMLInputElement>('checkbox', { name: '入库后上架' });
  expect(list.checked).toBe(false);
  fireEvent.click(list);
  fireEvent.click(button('确认入库'));
  expect((await screen.findByRole('alert')).textContent).toContain('无需重复导入');
  expect(confirmed).toHaveBeenCalledWith([{ id: 'book', title: '雾', enabled: false }]);
  expect(fetchImpl).toHaveBeenCalledTimes(3);
  expect(screen.queryByRole('button', { name: '确认入库' })).toBeNull();
});

test('sends every document as the original file to epub-imports and isolates each conversion error', async () => {
  const files = extensions.map((ext) => file(`测试 + #.${ext.toUpperCase()}`));
  const errors = ['EPUB_FIXED_LAYOUT', 'DOCUMENT_ENCRYPTED', 'DOCUMENT_LIMIT', 'DOCUMENT_CONVERSION_FAILED'];
  const requests: [URL, RequestInit][] = [];
  const { input, upload, fetchImpl } = setup((url, init) => {
    requests.push([url, init]);
    return response({ code: errors[requests.length - 1] ?? 'DOCUMENT_CONVERSION_FAILED', error: 'private diagnostics' }, 422);
  });
  expect(input.multiple).toBe(true);
  expect(input.accept.split(',')).toEqual(['.txt', ...extensions.map((ext) => `.${ext}`)]);
  upload(files);
  // Uploads are processed serially; wait for each file's own conversion result.
  for (const { name } of files) await row(name).findByRole('alert');
  expect(screen.getAllByRole('alert')).toHaveLength(files.length);
  expect(fetchImpl).toHaveBeenCalledTimes(files.length);
  requests.forEach(([url, init], index) => {
    expect(url.pathname).toBe('/api/admin/epub-imports');
    expect(url.searchParams.get('filename')).toBe(files[index]!.name);
    expect(init.body).toBe(files[index]);
    expect(init.method).toBe('POST');
  });
  for (const [index, reason] of ['固定版式', 'MOBI 含有加密', 'AZW 转换超时', '无法转换 AZW3'].entries()) {
    expect(row(files[index]!.name).getByRole('alert').textContent).toContain(reason);
  }
  expect(screen.queryByText(/private diagnostics/)).toBeNull();
});

test('reviews mixed files independently and confirms only selected edits, keeping a failed draft for retry', async () => {
  const calls: [string, unknown][] = [];
  const { upload, confirmed, fetchImpl } = setup((url, init) => {
    const filename = url.searchParams.get('filename');
    if (filename) {
      if (filename === '损坏.pdf') return response({ code: 'DOCUMENT_CONVERSION_FAILED' }, 422);
      return response({ import: preview(filename) });
    }
    if (url.pathname === '/api/admin/imports/text' && (init.method ?? 'GET') === 'GET') return response({ import: preview('长篇.TXT', 2) });
    if (url.searchParams.has('chapter')) return response({ import: preview('图文.DOCX', 2) });
    const body = JSON.parse(String(init.body));
    calls.push([url.pathname, body]);
    if (calls.length === 1) return response({}, 409);
    return response({ book: { id: `book-${calls.length}`, title: body.title, enabled: false } });
  });
  upload(['长篇.TXT', '无效.zip', '损坏.pdf', '图文.DOCX', '稍后.md'].map(file));
  await waitFor(() => expect(screen.getAllByText('部分样式已省略')).toHaveLength(2));
  expect(fetchImpl).toHaveBeenCalledTimes(4);
  expect(new URL(String(fetchImpl.mock.calls[0]![0])).pathname).toBe('/api/admin/imports');
  expect(row('无效.zip').getByRole('alert').textContent).toContain('不支持');
  expect(row('损坏.pdf').getByRole('alert').textContent).toContain('无法转换 PDF');
  const txt = row('长篇.TXT');
  const doc = row('图文.DOCX');
  expect(txt.getByLabelText<HTMLInputElement>('导入书名').value).toBe('长篇');
  expect(doc.queryByLabelText('文本编码')).toBeNull();
  expect(doc.getByLabelText<HTMLInputElement>('导入书名').value).toBe('原书名');
  const fill = (scope: typeof txt, label: string, value: string) => fireEvent.change(scope.getByLabelText(label), { target: { value } });
  fill(txt, '导入书名', ' 远行 ');
  fireEvent.click(txt.getByRole('button', { name: '入库范围' }));
  fill(txt, '入库起始章节', '2');
  fireEvent.click(txt.getByRole('button', { name: '封面与其他资料' }));
  fireEvent.click(doc.getByRole('button', { name: '封面与其他资料' }));
  fill(txt, '最低适龄', '12');
  fill(txt, '分类', 'story');
  fill(doc, '导入作者', ' 甲 ');
  fill(doc, '简介', '新简介');
  fill(doc, '语言', 'zh');
  fill(doc, '目录与正文预览', '2');
  await doc.findByText('第 2 章正文');
  fireEvent.click(txt.getByRole('button', { name: '加入批量确认' }));
  fireEvent.click(doc.getByRole('button', { name: '加入批量确认' }));
  fireEvent.click(doc.getByRole('button', { name: '继续编辑' }));
  expect(doc.getByLabelText<HTMLInputElement>('导入作者').value).toBe(' 甲 ');
  fireEvent.click(doc.getByRole('button', { name: '加入批量确认' }));
  expect(calls).toEqual([]);
  fireEvent.click(button('确认批量入库（2 本）'));
  expect((await doc.findByRole('link', { name: '已入库 · 原书名' })).getAttribute('href')).toBe('#books/book-2/chapters');
  expect(calls).toEqual([
    ['/api/admin/imports/text/confirm', { title: '远行', author: '原作者', language: 'zh-CN', summary: '', age_min: 12,
      category_id: 'story', revision: 7, start_ordinal: 2, enabled: false }],
    ['/api/admin/epub-imports/doc/confirm', { title: '原书名', author: '甲', language: 'zh', summary: '新简介', use_cover: false, revision: 7 }],
  ]);
  expect(confirmed).toHaveBeenCalledWith([{ id: 'book-2', title: '原书名', enabled: false }]);
  expect(txt.getByRole('alert').textContent).toContain('已更新');
  expect(txt.getByLabelText<HTMLInputElement>('导入书名').value).toBe(' 远行 ');
  expect(row('稍后.md').getByLabelText('导入书名')).toBeTruthy();
  expect(txt.queryByRole('button', { name: '确认入库' })).toBeNull();
  fireEvent.click(txt.getByRole('button', { name: '核对原预览' }));
  await txt.findByText(/已核对原预览/);
  expect(calls).toHaveLength(2);
  fireEvent.click(txt.getByRole('button', { name: '确认入库' }));
  await txt.findByRole('link', { name: '已入库 · 远行' });
  expect(calls[2]).toEqual(calls[0]);
});

test('blocks both confirmation actions for unsaved TXT settings and uses the latest trial revision', async () => {
  let revision = 7;
  let submitted: unknown;
  const { upload } = setup((url, init) => {
    if (url.pathname.endsWith('/cleanup-profiles')) return response({ profiles: [] });
    if (url.pathname.endsWith('/preview')) {
      const settings = JSON.parse(String(init.body));
      return response({ import: { ...preview('a.txt'), ...settings, revision: ++revision, suggested_author: '新识别作者' } });
    }
    if (url.pathname.endsWith('/confirm')) {
      submitted = JSON.parse(String(init.body));
      return response({ book: { id: 'txt-book', title: 'a', enabled: false } });
    }
    return response({ import: preview(url.searchParams.get('filename')!) });
  });
  upload(['a.txt', 'b.epub'].map(file));
  await row('b.epub').findByLabelText('导入作者');
  const txt = row('a.txt');
  const action = (name: string) => txt.getByRole<HTMLButtonElement>('button', { name });
  fireEvent.change(txt.getByLabelText('导入作者'), { target: { value: '手动修改' } });
  fireEvent.change(txt.getByLabelText('文本编码'), { target: { value: 'gb18030' } });
  expect(action('确认入库').disabled).toBe(true);
  expect(action('加入批量确认').disabled).toBe(true);
  fireEvent.click(action('更新拆章'));
  await waitFor(() => expect(action('确认入库').disabled).toBe(false));
  fireEvent.click(action('编辑和排序规则'));
  fireEvent.click(action('追加空行清理示例'));
  expect(action('确认入库').disabled).toBe(true);
  expect(action('加入批量确认').disabled).toBe(true);
  fireEvent.click(action('试跑并更新对照'));
  await txt.findByRole('region', { name: '清理后正文' });
  fireEvent.click(action('加入批量确认'));
  fireEvent.click(button('确认批量入库（1 本）'));
  await txt.findByRole('link', { name: '已入库 · a' });
  expect(submitted).toMatchObject({ revision: 9, author: '手动修改', enabled: false });
});

test('reserves preview slots independently and resumes a waiting document after an expired draft is removed', async () => {
  const paths: string[] = [];
  const { upload } = setup((url, init) => {
    if (init.method === 'DELETE') {
      paths.push(url.pathname);
      return response({}, 404);
    }
    const name = url.searchParams.get('filename')!;
    paths.push(name);
    return response({ import: preview(name) });
  });
  upload(['a.pdf', 'b.epub', 'c.azw', 'd.txt'].map(file));
  await row('d.txt').findByLabelText('文本编码');
  expect(paths).toEqual(['a.pdf', 'b.epub', 'd.txt']);
  expect(row('c.azw').getByText('等待上传')).toBeTruthy();
  fireEvent.click(row('b.epub').getByRole('button', { name: '移除预览' }));
  await row('c.azw').findByLabelText('导入书名');
  fireEvent.click(row('d.txt').getByRole('button', { name: '移除预览' }));
  await waitFor(() => expect(screen.queryByRole('region', { name: 'd.txt' })).toBeNull());
  expect(paths.slice(3)).toEqual(['/api/admin/epub-imports/doc', 'c.azw', '/api/admin/imports/text']);
});
