import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { AdminBookImports } from '@/components/privateBookshelf/AdminBookImports';
import { ApiError, type PrivateBookshelfApi } from '@/services/privateBookshelf';

const file = (name: string) => new File(['示例'], name);
const button = (name: string) => screen.getByRole('button', { name });
const receipt = { book: { id: 'receipt-book', title: '回执书名', enabled: false } };
function setup() {
  let sequence = 0;
  const upload = vi.fn(async ({ name }: File) => {
    const common = { id: `attempt-${++sequence}`, filename: name, status: 'ready', revision: 4, duplicate_book_ids: [],
      chapter_count: 1, chapters: [{ ordinal: 1, title: '序', word_count: 2 }], sample: { ordinal: 1, text: '示例', truncated: false } };
    return name.endsWith('.txt') ? { ...common, encoding: 'auto', chapter_rule: 'auto' }
      : { ...common, suggested_title: '图文', language: 'zh-CN', has_cover: false };
  });
  const confirm = vi.fn(async (_id: string, _input: unknown) => receipt);
  const read = vi.fn(async (id: string) => ({ id, revision: 5, status: 'ready' }));
  const api = { adminTxtPreview: read, adminEpubPreview: read, adminUploadTxt: upload, adminUploadEpub: upload, adminConfirmTxt: confirm, adminConfirmEpub: confirm } as unknown as PrivateBookshelfApi;
  const confirmed = vi.fn(async () => {});
  render(<AdminBookImports api={api} categories={[]} disabled={false} onConfirmed={confirmed} />);
  function select(...files: File[]) {
    fireEvent.change(screen.getByLabelText('书籍文件'), { target: { files } });
    fireEvent.click(button('上传并预览'));
  }
  return { select, upload, confirm, confirmed, read };
}

afterEach(cleanup);

test.each(['txt', 'epub'])('freezes the %s form and only verifies the exact submission on demand', async (format) => {
  const { select, confirm, confirmed } = setup();
  confirm.mockRejectedValueOnce(new ApiError(503, 'lost'));
  select(file(`样本.${format}`));
  const title = await screen.findByLabelText<HTMLInputElement>('导入书名');
  fireEvent.change(title, { target: { value: '保留修改' } });
  fireEvent.click(button('确认入库'));
  const alert = await screen.findByRole('alert');
  await waitFor(() => expect(document.activeElement).toBe(alert));
  expect(alert.textContent).toContain('可能实际入库');
  expect(title.value).toBe('保留修改');
  expect(title.matches(':disabled')).toBe(true);
  expect(screen.queryByRole('button', { name: '确认入库' })).toBeNull();
  expect(confirmed).not.toHaveBeenCalled();
  expect(confirm).toHaveBeenCalledTimes(1);
  fireEvent.click(button('核实本次提交'));
  expect((await screen.findByRole('link', { name: '已入库 · 回执书名' })).getAttribute('href')).toBe('#books/receipt-book/chapters');
  expect(confirm.mock.calls[1]).toEqual(confirm.mock.calls[0]);
  expect(confirm.mock.calls[0]).toEqual(['attempt-1', expect.objectContaining({ title: '保留修改', revision: 4 })]);
  expect(confirmed).toHaveBeenCalledExactlyOnceWith([receipt.book]);
});

test.each([404, 409])('stops after %i, retains the submission and provides a library check', async (status) => {
  const { select, confirm } = setup();
  confirm.mockRejectedValueOnce(new ApiError(status, 'gone'));
  select(file('旧版.txt'));
  fireEvent.click(await screen.findByRole('button', { name: '确认入库' }));
  expect((await screen.findByRole('alert')).textContent).toContain('修订 4');
  expect(screen.queryByRole('button', { name: '确认入库' })).toBeNull();
  expect(screen.queryByRole('button', { name: '核实本次提交' })).toBeNull();
  expect(screen.getByRole('link', { name: '核对书库' }).getAttribute('href')).toBe('#books');
  expect(confirm).toHaveBeenCalledTimes(1);
});

test('replaces an empty same-name attempt in place, without creating a batch', async () => {
  const { select, upload } = setup();
  select(new File([], '重名.txt'));
  const replacement = await screen.findByLabelText('替换失败文件');
  fireEvent.change(replacement, { target: { files: [file('重名.txt')] } });
  await screen.findByLabelText('导入书名');
  expect(screen.getAllByRole('region', { name: '重名.txt' })).toHaveLength(1);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.queryByRole('button', { name: '加入批量确认' })).toBeNull();
  expect(upload).toHaveBeenCalledTimes(1);
});

test('isolates same-name attempts, excludes an unknown item from subsequent batch submissions and keeps the unchecked draft', async () => {
  const { select, confirm } = setup();
  confirm.mockRejectedValueOnce(new Error('lost'));
  fireEvent.click(button('批量导入'));
  select(file('同名.txt'), new File(['第二份'], '同名.txt'), file('保留.txt'));
  const rows = await screen.findAllByRole('region', { name: '同名.txt' });
  await screen.findByRole('button', { name: '确认导入 3 本' });
  fireEvent.click(screen.getByRole('region', { name: '保留.txt' }).querySelector('input[type=checkbox]')!);
  fireEvent.click(button('确认导入 2 本'));
  await within(rows[1]!).findByRole('link', { name: '已入库 · 回执书名' });
  expect(rows[0]!.textContent).toContain('6 B');
  expect(rows[1]!.textContent).toContain('9 B');
  expect(confirm.mock.calls.map(([id]) => id)).toEqual(['attempt-1', 'attempt-2']);
  expect(button('确认导入 0 本')).toHaveProperty('disabled', true);
  fireEvent.click(within(rows[0]!).getByRole('button', { name: '核实本次提交' }));
  await waitFor(() => expect(confirm.mock.calls.map(([id]) => id)).toEqual(['attempt-1', 'attempt-2', 'attempt-1']));
});


test('checks a conflict using GET only and stops on a newer revision or expired preview', async () => {
  const { select, confirm, read } = setup();
  confirm.mockRejectedValueOnce(new ApiError(409, 'changed'));
  select(file('校订.txt'));
  fireEvent.click(await screen.findByRole('button', { name: '确认入库' }));
  fireEvent.click(await screen.findByRole('button', { name: '核对原预览' }));
  await screen.findByText(/原修订已变化/);
  expect(read).toHaveBeenCalledWith('attempt-1', 1);
  expect(screen.queryByRole('button', { name: '确认入库' })).toBeNull();
  read.mockRejectedValueOnce(new ApiError(404, 'expired'));
  fireEvent.click(button('核对原预览'));
  await screen.findByText(/原预览已失效/);
  expect(screen.queryByRole('button', { name: '核对原预览' })).toBeNull();
  expect(confirm).toHaveBeenCalledTimes(1);
});

test('the main input replaces a single failed attempt by default', async () => {
  const { select, upload } = setup();
  select(new File([], '重名.txt'));
  await screen.findByRole('alert');
  select(file('重名.txt'));
  await screen.findByLabelText('导入书名');
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.queryByRole('button', { name: '加入批量确认' })).toBeNull();
  expect(upload).toHaveBeenCalledTimes(1);
});

test('explicit additional same-name file preserves the invalid row and its independent size and state', async () => {
  const { select } = setup();
  select(new File([], '重名.txt'));
  fireEvent.change(screen.getByLabelText('书籍文件'), { target: { files: [file('重名.txt')] } });
  fireEvent.click(screen.getByRole('checkbox', { name: /保留失败记录/ }));
  fireEvent.click(button('上传并预览'));
  await screen.findByLabelText('导入书名');
  const attempts = screen.getAllByRole('region', { name: '重名.txt' });
  expect(attempts[0]!.textContent).toContain('0 B');
  expect(attempts[1]!.textContent).toContain('6 B');
  expect(screen.queryByRole('button', { name: '加入批量确认' })).toBeNull();
});
