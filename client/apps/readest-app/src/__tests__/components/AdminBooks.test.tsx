import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { AdminBooks, BookDetail } from '@/components/privateBookshelf/AdminBooks';
import type { AdminBook } from '@/services/privateBookshelf';

type BookDetailProps = ComponentProps<typeof BookDetail>;

const book: AdminBook = {
  id: 'book-1', title: '雾港来信', author: '林舟', summary: '港口的故事', language: 'zh-CN',
  tags: ['冒险'], age_min: 12, has_cover: false, category_id: 'fiction', format: 'TXT',
  created_at: '', updated_at: '', enabled: true, content_version: 2, content_hash: 'version-hash',
};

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
    versions: null, characters: null, cast: null, audio: null,
    ...overrides,
  };
}

const button = (name: string) => screen.getByRole('button', { name });

afterEach(cleanup);

test('bounds the library rows and resets pagination on filter changes', async () => {
  const books = Array.from({ length: 65 }, (_, i) => ({ ...book, id: String(i), title: '书目' + i }));
  render(<AdminBooks books={books} categories={[]} />);
  expect(screen.getAllByRole('row')).toHaveLength(31);
  fireEvent.click(button('下一页'));
  expect(screen.getByRole('link', { name: '书目30' })).toBeTruthy();
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: '书目0' } });
  expect(await screen.findByRole('link', { name: '书目0' })).toBeTruthy();
  expect(screen.queryByText('下一页')).toBeNull();
});

test('shows the summary by default and keeps edited fields through a failed save and retry', async () => {
  const update = vi.fn<BookDetailProps['update']>().mockRejectedValueOnce(new Error('save failed'));
  const initial = props({ update });
  const view = render(<BookDetail {...initial} />);
  expect(screen.getByText('港口的故事')).toBeTruthy();
  expect(screen.getByText('12 岁及以上')).toBeTruthy();
  expect(screen.getByText('林舟 · TXT · 正文 v2')).toBeTruthy();
  expect(screen.queryByRole('textbox', { name: '书名' })).toBeNull();

  fireEvent.click(button('编辑资料'));
  const title = screen.getByRole<HTMLInputElement>('textbox', { name: '书名' });
  expect(document.activeElement).toBe(title);
  fireEvent.change(title, { target: { value: ' 雾港新信 ' } });
  fireEvent.change(screen.getByRole('textbox', { name: '标签' }), { target: { value: '冒险，海港,冒险' } });
  fireEvent.click(button('保存资料'));
  expect(await screen.findByRole('alert')).toHaveProperty('textContent', '资料未保存，修改已保留，可重试。');
  expect(title.value).toBe(' 雾港新信 ');
  expect(update).toHaveBeenLastCalledWith(book.id, {
    title: '雾港新信', author: book.author, category_id: 'fiction', age_min: 12,
    language: 'zh-CN', summary: '港口的故事', tags: ['冒险', '海港'],
  });

  update.mockImplementationOnce(async (id, fields) => {
    view.rerender(<BookDetail {...initial} book={{ ...book, id, ...fields }} />);
  });
  fireEvent.click(button('保存资料'));
  await waitFor(() => expect(screen.queryByRole('textbox', { name: '书名' })).toBeNull());
  expect(screen.getByRole('heading', { name: '雾港新信' })).toBeTruthy();
});

test('keeps an in-flight save and the new editor scoped to their books', async () => {
  let finish!: () => void;
  const update = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
  const initial = props({ update });
  const view = render(<BookDetail {...initial} />);
  fireEvent.click(button('编辑资料'));
  fireEvent.change(screen.getByRole('textbox', { name: '书名' }), { target: { value: '第一本草稿' } });
  fireEvent.click(button('保存资料'));
  expect(update).toHaveBeenCalledWith(book.id, expect.objectContaining({ title: '第一本草稿' }));

  view.rerender(<BookDetail {...initial} book={{ ...book, id: 'book-2', title: '山路小记' }} />);
  expect(screen.queryByRole('textbox', { name: '书名' })).toBeNull();
  fireEvent.click(button('编辑资料'));
  const title = screen.getByRole<HTMLInputElement>('textbox', { name: '书名' });
  expect(title.value).toBe('山路小记');
  await act(async () => { finish(); });
  expect(screen.getByRole('textbox', { name: '书名' })).toBe(title);
  expect(title.value).toBe('山路小记');
});

test('switching tabs removes old analysis panels but keeps the metadata draft', () => {
  const initial = props({
    characters: <form key={book.id} aria-label='人物复核' />,
    cast: <div>配音工作区</div>, audio: <div>章节音频列表</div>, versions: <input aria-label='正文草稿' />,
  });
  const view = render(<BookDetail {...initial} />);
  fireEvent.click(button('编辑资料'));
  const title = screen.getByRole<HTMLInputElement>('textbox', { name: '书名' });
  fireEvent.change(title, { target: { value: '未保存的书名' } });
  for (let cycle = 0; cycle < 4; cycle++) {
    for (const tab of ['characters', 'cast', 'audio', 'versions', undefined] as const) {
      view.rerender(<BookDetail {...initial} tab={tab} />);
      expect(screen.queryAllByLabelText('人物复核')).toHaveLength(tab === 'characters' ? 1 : 0);
      expect(screen.queryAllByText('配音工作区')).toHaveLength(tab === 'cast' ? 1 : 0);
      expect(screen.queryAllByText('章节音频列表')).toHaveLength(tab === 'audio' ? 1 : 0);
    }
    expect(screen.getByRole('textbox', { name: '书名' })).toBe(title);
    expect(title.value).toBe('未保存的书名');
  }
});

test('keeps the cover, permissions, listing and deletion actions discoverable', async () => {
  const initial = props();
  render(<BookDetail {...initial} />);
  expect(screen.queryByLabelText('选择封面图片')).toBeNull();
  expect(screen.queryByRole('combobox', { name: '选择成员' })).toBeNull();
  expect(screen.getByRole('link', { name: '家庭共读' }).getAttribute('href')).toBe('#collections/groups/group-1');

  fireEvent.click(button('编辑封面'));
  expect(screen.getByLabelText('选择封面图片')).toBeTruthy();
  fireEvent.click(button('查看可读成员'));
  expect(screen.getByRole('combobox', { name: '选择成员' })).toBeTruthy();

  fireEvent.click(button('下架书籍'));
  fireEvent.click(button('确认下架'));
  await waitFor(() => expect(initial.update).toHaveBeenCalledWith(book.id, { enabled: false }));
  fireEvent.click(button('永久删除书籍'));
  expect(screen.getByRole('textbox', { name: '输入完整书名以确认' })).toBeTruthy();
});
