import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import {
  AdminCastRegeneration,
  type CastRegenerationQueueInput,
} from '@/components/privateBookshelf/AdminCastRegeneration';
import {
  ApiError,
  type BookCastAdmin,
  type PrivateBookshelfApi,
} from '@/services/privateBookshelf';

const characters: BookCastAdmin['characters'] = [
  { id: 'hero', name: '林舟', aliases: [], gender: 'male', age: null, personality: [] },
  { id: 'qiu', name: '小秋', aliases: [], gender: 'female', age: null, personality: [] },
];

function setupApi(
  queue = vi.fn(async (_bookId: string, _input: CastRegenerationQueueInput) => ({
    job_id: 'job-1',
  })),
) {
  return {
    queue,
    api: { adminQueueBookCastRegeneration: queue } as unknown as PrivateBookshelfApi,
  };
}

afterEach(cleanup);

test('fills 1–1000 from 全部章节, keeps a character boundary, and reports the queued job', async () => {
  const { queue, api } = setupApi();
  const onClose = vi.fn();
  const onQueued = vi.fn();
  render(
    <AdminCastRegeneration
      api={api}
      bookId='book-1'
      open
      onClose={onClose}
      totalChapters={1000}
      castRevisionId='cast-1'
      characters={characters}
      onQueued={onQueued}
    />,
  );

  const dialog = await screen.findByTestId('admin-cast-regeneration-dialog');
  expect(screen.getByRole('dialog', { name: '重新生成音频' })).toBeTruthy();
  const form = within(dialog);
  fireEvent.click(form.getByRole('button', { name: '全部章节' }));
  expect((form.getByLabelText('起始章') as HTMLInputElement).value).toBe('1');
  expect((form.getByLabelText('结束章') as HTMLInputElement).value).toBe('1000');
  fireEvent.change(form.getByLabelText('发声对象'), { target: { value: 'character:qiu' } });
  expect(form.getByTestId('admin-cast-regeneration-summary').textContent).toContain(
    '角色「小秋」的音频',
  );

  fireEvent.click(form.getByRole('button', { name: '确认重生成' }));
  await waitFor(() =>
    expect(queue).toHaveBeenCalledWith('book-1', {
      start: 1,
      end: 1000,
      character_id: 'qiu',
      expected_cast_revision_id: 'cast-1',
      confirm: true,
    }),
  );
  expect(onQueued).toHaveBeenCalledWith('job-1');
  expect(onClose).toHaveBeenCalled();
});

test('locks a narration-scoped dialog and sends null for the character boundary', async () => {
  const { queue, api } = setupApi();
  render(
    <AdminCastRegeneration
      api={api}
      bookId='book-1'
      open
      onClose={() => {}}
      totalChapters={12}
      castRevisionId='cast-1'
      characters={characters}
      initialTarget={null}
    />,
  );

  const dialog = await screen.findByTestId('admin-cast-regeneration-dialog');
  const form = within(dialog);
  expect((form.getByLabelText('发声对象') as HTMLSelectElement).value).toBe('narration');
  expect((form.getByLabelText('发声对象') as HTMLSelectElement).disabled).toBe(true);
  expect(form.getByTestId('admin-cast-regeneration-locked').textContent).toContain('旁白音频');
  fireEvent.click(form.getByRole('button', { name: '确认重生成' }));
  await waitFor(() =>
    expect(queue).toHaveBeenCalledWith(
      'book-1',
      expect.objectContaining({
        character_id: null,
        expected_cast_revision_id: 'cast-1',
      }),
    ),
  );
});

test('shows conflict guidance and asks the page to refresh the latest revision', async () => {
  const queue = vi.fn(async () => {
    throw new ApiError(409, 'conflict', 'cast_changed');
  });
  const { api } = setupApi(queue);
  const onConflict = vi.fn();
  render(
    <AdminCastRegeneration
      api={api}
      bookId='book-1'
      open
      onClose={() => {}}
      totalChapters={12}
      castRevisionId='cast-1'
      characters={characters}
      onConflict={onConflict}
    />,
  );

  const dialog = await screen.findByTestId('admin-cast-regeneration-dialog');
  const form = within(dialog);
  fireEvent.click(form.getByRole('button', { name: '确认重生成' }));
  expect((await form.findByTestId('admin-cast-regeneration-error')).textContent).toContain(
    '配音修订已变化',
  );
  expect(onConflict).toHaveBeenCalledTimes(1);
  expect(screen.getByTestId('admin-cast-regeneration-dialog')).toBeTruthy();
  expect((form.getByRole('button', { name: '确认重生成' }) as HTMLButtonElement).disabled).toBe(
    false,
  );
});
