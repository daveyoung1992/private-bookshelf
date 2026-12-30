import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { AdminBookVersions } from '@/components/privateBookshelf/AdminBookVersions';
import { PrivateBookshelfApi, type AdminBook } from '@/services/privateBookshelf';

const book: AdminBook = {
  id: 'book/1', title: '../雾港:来信', author: '林舟', summary: '', language: 'zh-CN', tags: [],
  age_min: null, has_cover: false, created_at: '', updated_at: '', enabled: true, format: 'TXT', content_version: 3,
};
const path = `/api/admin/books/${encodeURIComponent(book.id)}`;
const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name });
const click = (name: string) => fireEvent.click(button(name));
const change = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const content = { chapter_count: 4, content_version: 3, can_download: true, can_revise_txt: true, can_revise_epub: false };
const preview = (revision: number, txt = true, ordinal = 1) => ({
  id: 'check', filename: txt ? '书.txt' : '书.epub', status: 'ready', book_id: book.id, base_version: 3, revision,
  chapter_count: 2, chapters: [{ ordinal: 1, title: '序曲' }, { ordinal: 2, title: '初晴' }],
  sample: { ordinal, original_text: '清理前的文字', text: `试跑结果 ${revision}`, truncated: false },
  ...(txt ? { encoding: 'auto', chapter_rule: 'auto', start_ordinal: 1 } : {}),
});

function setup(handle: (url: URL, init: RequestInit) => Response | Promise<Response>, current = book, active = true) {
  const fetchImpl = vi.fn<typeof fetch>(async (url, init) => handle(new URL(String(url)), init ?? {}));
  const api = new PrivateBookshelfApi({ host: { baseUrl: 'https://shelf.example' }, session: () => null, fetchImpl });
  const refreshAdmin = vi.fn(async () => true);
  const props = { book: current, api, active, busy: false, refreshAdmin };
  const view = render(<AdminBookVersions {...props} />);
  return { ...view, fetchImpl, refreshAdmin, props };
}

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); window.history.replaceState(null, '', '#books'); });

test('the direct file action only offers a download if the current content allows one', async () => {
  window.history.replaceState(null, '', `#books/${encodeURIComponent(book.id)}/versions/download`);
  const { fetchImpl } = setup(() => Response.json({ ...content, can_download: false }));
  await screen.findByText('当前没有可下载的阅读文件。');
  expect(screen.queryByRole('button', { name: '预览章节' })).toBeNull();
  expect(screen.queryByRole('button', { name: '下载当前 EPUB' })).toBeNull();
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});

test('sends a chapter title edit through a scoped rule and requires the server trial before replacing', async () => {
  const requests: unknown[] = [];
  setup((url, init) => {
    if (url.pathname.endsWith('/content')) return Response.json(content);
    if (url.pathname.endsWith('/preview')) {
      const { cleanup_rules } = JSON.parse(String(init.body));
      requests.push(cleanup_rules);
      const result = preview(2);
      result.chapters[0]!.title = '晨曲';
      return Response.json({ import: { ...result, cleanup_rules } });
    }
    return Response.json({ import: preview(1) });
  });
  fireEvent.click(await screen.findByRole('button', { name: '预览章节' }));
  await screen.findByText('核对新正文');
  change('章节标题', '晨曲');
  expect(button('替换正文').disabled).toBe(true);
  click('加入本章改名规则');
  expect(requests).toEqual([]);
  click('试跑并更新对照');
  await screen.findByText('清理后 · 晨曲');
  expect(requests).toEqual([[expect.objectContaining({ find: '序曲', replacement: '晨曲', target: 'title', chapter_ordinal: 1, regex: false })]]);
  expect(button('替换正文').disabled).toBe(false);
});

test('only reads content on entry, gates the download and sanitizes the filename', async () => {
  const release = vi.fn();
  vi.stubGlobal('URL', class extends URL { static override createObjectURL = () => 'blob:epub'; static override revokeObjectURL = release; });
  const downloads: string[] = [];
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) { downloads.push(this.download); });
  const { props, rerender, fetchImpl } = setup((url) => url.pathname.endsWith('/file') ? new Response('epub') : Response.json(content), book, false);
  expect(fetchImpl).not.toHaveBeenCalled();
  rerender(<AdminBookVersions {...props} active />);
  expect(await screen.findByRole('heading', { name: '更新正文' })).toBeTruthy();
  await screen.findByText('下载当前 EPUB');
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  expect(screen.queryByText(/版本|发布|回滚/)).toBeNull();
  click('下载当前 EPUB');
  await waitFor(() => expect(downloads).toEqual(['_雾港_来信.epub']));
  expect(fetchImpl.mock.calls[1]?.[0]?.toString()).toBe(`https://shelf.example${path}/content/file`);
  expect(fetchImpl.mock.calls[1]?.[1]).toMatchObject({ cache: 'no-store', redirect: 'error' });
});

test('TXT preview requires a fresh trial, compares real titles and confirms only the reviewed range', async () => {
  const writes: [string, unknown][] = [];
  let revision = 1;
  const { refreshAdmin } = setup((url, init) => {
    if (url.pathname.endsWith('/content')) return Response.json(content);
    if (url.searchParams.has('chapter')) return Response.json({ import: preview(revision, true, 2) });
    writes.push([url.pathname, init.body ? JSON.parse(String(init.body)) : null]);
    if (url.pathname.endsWith('/txt-revision')) return Response.json({ import: preview(revision) });
    if (url.pathname.endsWith('/preview')) return Response.json({ import: preview(++revision) });
    return Response.json({ book });
  });
  fireEvent.click(await screen.findByRole('button', { name: '预览章节' }));
  await screen.findByText('核对新正文');
  expect(button('替换正文').disabled).toBe(true);
  expect(screen.queryByText(/版本|发布|回滚/)).toBeNull();
  change('拆章规则', 'paragraphs');
  expect(button('试跑并更新对照').closest('fieldset')?.disabled).toBe(true);
  change('拆章规则', 'auto');
  click('试跑并更新对照');
  await screen.findByText('试跑结果 2');
  expect(button('替换正文').disabled).toBe(false);
  click('追加空行清理示例');
  expect(button('替换正文').disabled).toBe(true);
  click('试跑并更新对照');
  await screen.findByText('试跑结果 3');
  change('目录与正文预览', '2');
  await screen.findByText('清理前 · 初晴');
  click('替换正文');
  change('起始章节', '2');
  expect(screen.queryByRole('button', { name: '确认替换正文' })).toBeNull();
  expect(screen.getByText(/原有 4 章，更新后 1 章/)).toBeTruthy();
  click('替换正文');
  expect(writes).toHaveLength(3);
  expect(screen.getByText(/原录音.*新正文.*重新合成/)).toBeTruthy();
  click('确认替换正文');
  await screen.findByText('正文已更新。');
  expect(writes[0]).toEqual([`${path}/txt-revision`, null]);
  expect(writes[3]).toEqual(['/api/admin/imports/check/confirm', { revision: 3, start_ordinal: 2 }]);
  expect(refreshAdmin).toHaveBeenCalledTimes(1);
});

test('EPUB preview uses the original document, requires a trial, and never replays an uncertain confirmation', async () => {
  const writes: [string, unknown][] = [];
  setup((url, init) => {
    if (url.pathname.endsWith('/content')) return Response.json({ ...content, can_revise_txt: false, can_revise_epub: true });
    writes.push([url.pathname, init.body ? JSON.parse(String(init.body)) : null]);
    if (url.pathname.endsWith('/confirm')) return Response.json({ error: 'sensitive diagnostics' }, { status: 503 });
    return Response.json({ import: preview(writes.length, false) });
  }, { ...book, format: 'EPUB' });
  fireEvent.click(await screen.findByRole('button', { name: '预览章节' }));
  await screen.findByText('核对新正文');
  expect(screen.queryByLabelText('文本编码')).toBeNull();
  expect(button('替换正文').disabled).toBe(true);
  click('试跑并更新对照');
  await screen.findByText('试跑结果 2');
  click('替换正文');
  expect(screen.getByText(/原录音.*新正文.*重新合成/)).toBeTruthy();
  click('确认替换正文');
  expect((await screen.findByRole('alert')).textContent).toContain('尚未确认替换结果');
  expect(screen.queryByText(/sensitive/)).toBeNull();
  expect(button('确认替换正文').disabled).toBe(true);
  expect(writes).toEqual([
    [`${path}/epub-revision`, null], ['/api/admin/epub-imports/check/preview', { cleanup_rules: [], chapter: 1 }],
    ['/api/admin/epub-imports/check/confirm', { revision: 2 }],
  ]);
});

test('never displays a preview belonging to another book and rejects stale trials', async () => {
  let starts = 0;
  setup((url) => {
    if (url.pathname.endsWith('/content')) return Response.json(content);
    if (url.pathname.endsWith('/txt-revision') && ++starts === 1) return Response.json({ import: { ...preview(1), book_id: 'other' } });
    return Response.json({ import: preview(1) });
  });
  fireEvent.click(await screen.findByRole('button', { name: '预览章节' }));
  await screen.findByRole('alert');
  expect(screen.queryByText('清理前的文字')).toBeNull();
  click('预览章节');
  await screen.findByText('核对新正文');
  click('试跑并更新对照');
  await screen.findByRole('alert');
  expect(button('替换正文').disabled).toBe(true);
});

test('manual books preview pasted chapters and update only the confirmed text', async () => {
  const update = vi.fn();
  setup((url, init) => {
    if (url.pathname.endsWith('/content')) return Response.json({ ...content, can_revise_txt: false, can_download: false });
    update(url.pathname, init.method, JSON.parse(String(init.body)));
    return Response.json({ ok: true });
  }, { ...book, format: null });
  await screen.findByLabelText('章节正文');
  expect(screen.queryByText('下载当前 EPUB')).toBeNull();
  change('章节正文', '夜色渐浓');
  click('预览章节');
  expect(update).not.toHaveBeenCalled();
  expect(screen.getByText(/原录音.*同一位置.*重新合成/)).toBeTruthy();
  click('确认替换正文');
  const result = await screen.findByText('正文已更新。');
  await waitFor(() => expect(document.activeElement).toBe(result));
  expect(screen.getByRole('link', { name: '查看新目录' })).toHaveProperty('hash', '#books/book%2F1/chapters');
  expect(update).toHaveBeenCalledWith(path, 'PUT', { chapters: [{ title: '第 1 章', text: '夜色渐浓' }] });
});

test('reads a manual chapter locally, protects entered text and blocks repeated writes after unknown results', async () => {
  const update = vi.fn();
  setup((url) => {
    if (url.pathname.endsWith('/content')) return Response.json({ ...content, can_revise_txt: false, can_download: false });
    update();
    return Response.json({}, { status: 500 });
  }, { ...book, format: null });
  const upload = await screen.findByLabelText(/读取 TXT 为一章/);
  const choose = (text: string) => fireEvent.change(upload, { target: { files: [new File([text], '一章.txt')] } });
  choose('夜色渐浓');
  await screen.findByDisplayValue('夜色渐浓');
  choose('另一段文字');
  expect(screen.getByRole('alert').textContent).toContain('本章已有正文');
  expect(update).not.toHaveBeenCalled();
  click('预览章节');
  click('确认替换正文');
  expect((await screen.findByRole('alert')).textContent).toContain('尚未确认替换结果');
  expect(button('确认替换正文').disabled).toBe(true);
  expect(update).toHaveBeenCalledTimes(1);
});

test('switching books aborts pending preview creation and clears stale download permission', async () => {
  let finish!: (value: Response) => void;
  const { props, rerender, fetchImpl } = setup((url) => {
    if (url.pathname.endsWith('/txt-revision')) return new Promise<Response>((resolve) => { finish = resolve; });
    return Response.json(url.pathname.startsWith(path) ? content : { ...content, can_revise_txt: false, can_download: false });
  });
  fireEvent.click(await screen.findByRole('button', { name: '预览章节' }));
  rerender(<AdminBookVersions {...props} book={{ ...book, id: 'other' }} />);
  expect(fetchImpl.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
  await act(async () => { finish(Response.json({ import: preview(1) })); });
  expect(await screen.findByText('当前没有可用于更新正文的原件。')).toBeTruthy();
  expect(screen.queryByText('下载当前 EPUB')).toBeNull();
  expect(screen.queryByText('核对新正文')).toBeNull();
});
