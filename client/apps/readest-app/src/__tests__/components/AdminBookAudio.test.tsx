import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { AdminBookAudio } from '@/components/privateBookshelf/AdminAudioBook';
import type { CastRegenerationQueueInput } from '@/components/privateBookshelf/AdminCastRegeneration';
import {
  ApiError,
  type AdminBook,
  type BookAudioPage,
  type BookCastAdmin,
  type PrivateBookshelfApi,
} from '@/services/privateBookshelf';

type BookAudioQuery = NonNullable<Parameters<PrivateBookshelfApi['adminBookAudio']>[1]>;

const book = {
  id: 'book/1',
  title: '雾港来信',
  author: '林舟',
  language: 'zh',
  enabled: true,
} as AdminBook;

const cast = {
  book_id: book.id,
  content_version: 2,
  analysis_revision_id: 'analysis-2',
  cast_revision_id: 'cast-rev-2',
  ready: true,
  reason: null,
  voice_options: [],
  characters: [
    { id: 'hero', name: '林舟', aliases: [], gender: 'male', age: null, personality: [] },
    { id: 'qiu', name: '小秋', aliases: [], gender: 'female', age: null, personality: [] },
  ],
} as BookCastAdmin;

const pageOne: BookAudioPage = {
  total_chapters: 12,
  chapters: [
    {
      chapter_ordinal: 1,
      title: '起雾的码头',
      status: 'complete',
      segments: 10,
      expected_segments: 10,
      bytes: 2048,
    },
    {
      chapter_ordinal: 2,
      title: '第341章 远航日',
      status: 'partial',
      segments: 3,
      expected_segments: 8,
      bytes: 1024,
    },
    {
      chapter_ordinal: 3,
      title: '灯塔来客',
      status: 'empty',
      segments: 0,
      expected_segments: null,
      bytes: 0,
    },
  ],
  page: 1,
  per_page: 3,
  filtered_total: 12,
  content_version: 2,
  cast_revision_id: 'cast-rev-2',
};

const pageTwo: BookAudioPage = {
  ...pageOne,
  chapters: [
    {
      chapter_ordinal: 4,
      title: '逆风航行',
      status: 'reclaimed',
      segments: 0,
      expected_segments: 4,
      bytes: 0,
    },
  ],
  page: 2,
};

const failedPage: BookAudioPage = {
  ...pageOne,
  chapters: [
    {
      chapter_ordinal: 9,
      title: '旧船的名字',
      status: 'failed',
      segments: 2,
      expected_segments: 6,
      bytes: 512,
    },
  ],
  filtered_total: 1,
};

function setupApi() {
  const state = { castRevisionId: 'cast-rev-2' };
  const methods = {
    adminBookAudio: vi.fn(
      async (_bookId: string, query?: BookAudioQuery): Promise<BookAudioPage> => {
        if (query?.status === 'failed')
          return { ...failedPage, cast_revision_id: state.castRevisionId };
        if (query?.page === 2) return { ...pageTwo, cast_revision_id: state.castRevisionId };
        return { ...pageOne, cast_revision_id: state.castRevisionId };
      },
    ),
    adminBookCast: vi.fn(async (): Promise<BookCastAdmin> => cast),
    adminQueueBookCastRegeneration: vi.fn(
      async (_bookId: string, _input: CastRegenerationQueueInput) => ({ job_id: 'job/9' }),
    ),
  };
  return { state, methods, api: methods as unknown as PrivateBookshelfApi };
}

beforeEach(() => {
  window.location.hash = '';
});
afterEach(() => {
  cleanup();
  window.location.hash = '';
});

test('loads per-book chapters from the server, filters, paginates, and reveals fragment details on demand', async () => {
  const { methods, api } = setupApi();
  render(<AdminBookAudio api={api} book={book} />);

  expect(await screen.findByText('目录第 1 项')).toBeTruthy();
  expect(screen.getByText('起雾的码头')).toBeTruthy();
  expect(screen.getByText('目录第 2 项')).toBeTruthy();
  expect(screen.getByText('第341章 远航日')).toBeTruthy();
  expect(methods.adminBookAudio).toHaveBeenCalledWith(
    book.id,
    expect.objectContaining({
      page: 1,
      signal: expect.any(AbortSignal),
    }),
  );
  expect(screen.getByTestId('admin-book-audio-summary').textContent).toContain('共 12 章');
  expect(screen.getByRole('cell', { name: '完整可播' })).toBeTruthy();
  expect(screen.getByRole('cell', { name: '部分可播' })).toBeTruthy();
  expect(screen.getByRole('cell', { name: '待生成' })).toBeTruthy();

  fireEvent.click(screen.getAllByText('片段明细')[0]!);
  expect(screen.getByText('10 / 10 可播片段')).toBeTruthy();
  expect(screen.getByText(/2 KiB/)).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: '下一页' }));
  await waitFor(() =>
    expect(methods.adminBookAudio).toHaveBeenLastCalledWith(
      book.id,
      expect.objectContaining({
        page: 2,
      }),
    ),
  );
  expect(await screen.findByText('目录第 4 项')).toBeTruthy();
  expect(screen.getByText('逆风航行')).toBeTruthy();
  expect(screen.getByRole('cell', { name: '已回收' })).toBeTruthy();

  fireEvent.change(screen.getByRole('combobox', { name: '可播状态' }), {
    target: { value: 'failed' },
  });
  await waitFor(() =>
    expect(methods.adminBookAudio).toHaveBeenLastCalledWith(
      book.id,
      expect.objectContaining({
        page: 1,
        status: 'failed',
      }),
    ),
  );
  expect(await screen.findByRole('cell', { name: /生成失败/ })).toBeTruthy();
  expect(screen.getByTestId('admin-book-audio-summary').textContent).toContain('当前筛选 1 章');
  expect(screen.queryByRole('group', { name: '章节音频分页' })).toBeNull();
});

test('opens the shared dialog from the header, fills all chapters, sends a character boundary, and goes to the new job', async () => {
  const { methods, api } = setupApi();
  render(<AdminBookAudio api={api} book={book} />);
  await screen.findByText('目录第 1 项');

  fireEvent.click(screen.getByRole('button', { name: '重新生成' }));
  const dialog = await screen.findByTestId('admin-cast-regeneration-dialog');
  const form = within(dialog);
  await waitFor(() => expect(form.getByRole('option', { name: '林舟' })).toBeTruthy());
  fireEvent.click(form.getByRole('button', { name: '全部章节' }));
  expect((form.getByLabelText('起始章') as HTMLInputElement).value).toBe('1');
  expect((form.getByLabelText('结束章') as HTMLInputElement).value).toBe('12');
  fireEvent.change(form.getByLabelText('发声对象'), { target: { value: 'character:hero' } });
  expect(form.getByTestId('admin-cast-regeneration-summary').textContent).toContain(
    '角色「林舟」的音频',
  );

  fireEvent.click(form.getByRole('button', { name: '确认重生成' }));
  await waitFor(() =>
    expect(methods.adminQueueBookCastRegeneration).toHaveBeenCalledWith(book.id, {
      start: 1,
      end: 12,
      character_id: 'hero',
      expected_cast_revision_id: 'cast-rev-2',
      confirm: true,
    }),
  );
  await waitFor(() => expect(window.location.hash).toBe('#audio-jobs/book%2F1/job%2F9'));
  await waitFor(() => expect(screen.queryByTestId('admin-cast-regeneration-dialog')).toBeNull());
});

test('opens a per-chapter entry with that chapter prefilled and keeps all subjects selectable', async () => {
  const { api } = setupApi();
  render(<AdminBookAudio api={api} book={book} />);
  await screen.findByText('目录第 1 项');

  fireEvent.click(screen.getByRole('button', { name: '重新生成目录第 2 项' }));
  const dialog = await screen.findByTestId('admin-cast-regeneration-dialog');
  const form = within(dialog);
  expect((form.getByLabelText('起始章') as HTMLInputElement).value).toBe('2');
  expect((form.getByLabelText('结束章') as HTMLInputElement).value).toBe('2');
  expect((form.getByLabelText('发声对象') as HTMLSelectElement).disabled).toBe(false);

  fireEvent.click(form.getByRole('button', { name: '取消' }));
  await waitFor(() => expect(screen.queryByTestId('admin-cast-regeneration-dialog')).toBeNull());
});

test('auto-opens a scoped character link, locks the target, and sends the character id', async () => {
  const { methods, api } = setupApi();
  render(<AdminBookAudio api={api} book={book} regenerateCharacter='hero' openRegeneration />);
  const dialog = await screen.findByTestId('admin-cast-regeneration-dialog');
  const form = within(dialog);
  await waitFor(() =>
    expect((form.getByLabelText('发声对象') as HTMLSelectElement).value).toBe('character:hero'),
  );
  expect((form.getByLabelText('发声对象') as HTMLSelectElement).disabled).toBe(true);
  expect(form.getByTestId('admin-cast-regeneration-locked').textContent).toContain(
    '角色「林舟」的音频',
  );

  fireEvent.click(form.getByRole('button', { name: '确认重生成' }));
  await waitFor(() =>
    expect(methods.adminQueueBookCastRegeneration).toHaveBeenCalledWith(
      book.id,
      expect.objectContaining({
        start: 1,
        end: 3,
        character_id: 'hero',
        expected_cast_revision_id: 'cast-rev-2',
      }),
    ),
  );
});

test('auto-opens narration as null and does not open when openRegeneration is explicitly false', async () => {
  const { methods, api } = setupApi();
  const first = render(<AdminBookAudio api={api} book={book} regenerateCharacter={null} />);
  const dialog = await screen.findByTestId('admin-cast-regeneration-dialog');
  const form = within(dialog);
  await waitFor(() =>
    expect((form.getByRole('button', { name: '确认重生成' }) as HTMLButtonElement).disabled).toBe(
      false,
    ),
  );
  expect((form.getByLabelText('发声对象') as HTMLSelectElement).value).toBe('narration');
  fireEvent.click(form.getByRole('button', { name: '确认重生成' }));
  await waitFor(() =>
    expect(methods.adminQueueBookCastRegeneration).toHaveBeenCalledWith(
      book.id,
      expect.objectContaining({
        character_id: null,
      }),
    ),
  );
  first.unmount();

  render(
    <AdminBookAudio api={api} book={book} regenerateCharacter='hero' openRegeneration={false} />,
  );
  await screen.findByText('目录第 1 项');
  expect(screen.queryByTestId('admin-cast-regeneration-dialog')).toBeNull();
});

test('shows a conflict, refreshes the latest cast revision, and retries against it', async () => {
  const { state, methods, api } = setupApi();
  methods.adminQueueBookCastRegeneration
    .mockImplementationOnce(async () => {
      state.castRevisionId = 'cast-rev-3';
      throw new ApiError(409, 'conflict', 'cast_changed');
    })
    .mockResolvedValueOnce({ job_id: 'job/9' });
  render(<AdminBookAudio api={api} book={book} />);
  await screen.findByText('目录第 1 项');

  fireEvent.click(screen.getByRole('button', { name: '重新生成' }));
  const dialog = await screen.findByTestId('admin-cast-regeneration-dialog');
  fireEvent.click(within(dialog).getByRole('button', { name: '全部章节' }));
  fireEvent.click(within(dialog).getByRole('button', { name: '确认重生成' }));

  expect(await within(dialog).findByTestId('admin-cast-regeneration-error')).toBeTruthy();
  expect(within(dialog).getByTestId('admin-cast-regeneration-error').textContent).toContain(
    '配音修订已变化',
  );
  await waitFor(() => expect(methods.adminBookAudio.mock.calls.length).toBeGreaterThanOrEqual(2));
  await waitFor(() =>
    expect(
      (within(dialog).getByRole('button', { name: '确认重生成' }) as HTMLButtonElement).disabled,
    ).toBe(false),
  );

  fireEvent.click(within(dialog).getByRole('button', { name: '确认重生成' }));
  await waitFor(() =>
    expect(methods.adminQueueBookCastRegeneration).toHaveBeenLastCalledWith(
      book.id,
      expect.objectContaining({
        start: 1,
        end: 12,
        expected_cast_revision_id: 'cast-rev-3',
      }),
    ),
  );
  await waitFor(() => expect(window.location.hash).toBe('#audio-jobs/book%2F1/job%2F9'));
});

test('keeps the dialog and inputs open after a failed queue request so the admin can retry', async () => {
  const { methods, api } = setupApi();
  methods.adminQueueBookCastRegeneration
    .mockRejectedValueOnce(new Error('network'))
    .mockResolvedValueOnce({ job_id: 'job/9' });
  render(<AdminBookAudio api={api} book={book} />);
  await screen.findByText('目录第 1 项');

  fireEvent.click(screen.getByRole('button', { name: '重新生成' }));
  const dialog = await screen.findByTestId('admin-cast-regeneration-dialog');
  const form = within(dialog);
  fireEvent.change(form.getByLabelText('起始章'), { target: { value: '5' } });
  fireEvent.change(form.getByLabelText('结束章'), { target: { value: '7' } });
  fireEvent.click(form.getByRole('button', { name: '确认重生成' }));

  expect((await form.findByTestId('admin-cast-regeneration-error')).textContent).toContain(
    '重生成请求未提交',
  );
  expect(screen.getByTestId('admin-cast-regeneration-dialog')).toBeTruthy();
  expect((form.getByLabelText('起始章') as HTMLInputElement).value).toBe('5');
  expect((form.getByLabelText('结束章') as HTMLInputElement).value).toBe('7');

  fireEvent.click(form.getByRole('button', { name: '确认重生成' }));
  await waitFor(() =>
    expect(methods.adminQueueBookCastRegeneration).toHaveBeenLastCalledWith(
      book.id,
      expect.objectContaining({
        start: 5,
        end: 7,
      }),
    ),
  );
});

test('disables regeneration until a cast revision is published', async () => {
  const { methods, api } = setupApi();
  methods.adminBookAudio.mockResolvedValue({ ...pageOne, cast_revision_id: null });
  render(<AdminBookAudio api={api} book={book} />);

  await screen.findByText('目录第 1 项');
  expect((screen.getByRole('button', { name: '重新生成' }) as HTMLButtonElement).disabled).toBe(
    true,
  );
  expect(
    (screen.getByRole('button', { name: '重新生成目录第 1 项' }) as HTMLButtonElement).disabled,
  ).toBe(true);
  expect(screen.getByText(/尚未发布可用的角色配音/)).toBeTruthy();
  expect(screen.getByRole('link', { name: '角色配音页' }).getAttribute('href')).toBe(
    '#books/book%2F1/cast',
  );
});
