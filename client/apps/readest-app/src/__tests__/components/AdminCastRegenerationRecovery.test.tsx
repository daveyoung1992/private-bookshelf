import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { AdminCastRegeneration } from '@/components/privateBookshelf/AdminCastRegeneration';
import { ApiError, type PrivateBookshelfApi } from '@/services/privateBookshelf';
import type { RoleRecordingsRequest } from '@/services/privateBookshelf/adminRoleRecordings';

afterEach(cleanup);
const action = (name: string) => screen.getByRole('button', { name });
const submit = '确认换声重录 1 章';
const result = { job_id: 'original-job', cast_revision_id: 'cast-2', binding_saved: true };

async function open() {
  let revision = 0;
  const preview = vi.fn(async (_book: string, request: RoleRecordingsRequest) => ({
    diff_id: `${request.scope}-${++revision}`, expires_at: Date.now() + 60000,
    chapter_count: 1, segment_count: 3, estimated_chars: 90, estimates: [], unknown_estimates: 0, same_voice_count: 0,
  }));
  const execute = vi.fn(async () => result);
  const read = vi.fn(async () => ({ draft: { assignments: [{ character_id: 'hero', voice_id: 'B' }], stale_reason: null } }));
  const api = { adminBookCast: read, adminRoleRecordings: { preview, execute } } as unknown as PrivateBookshelfApi;
  const onQueued = vi.fn();
  const onFuture = vi.fn(async () => {});
  render(<AdminCastRegeneration api={api} bookId='book' characterId='hero' name='主角' castRevisionId='cast'
    chapterOrdinal={5} currentLabel='甲' nextLabel='乙' voiceId='B' onFuture={onFuture} onClose={vi.fn()} onQueued={onQueued} />);
  await screen.findAllByText('共 1 章');
  fireEvent.click(screen.getByRole('radio', { name: '仅重录本章' }));
  return { execute, preview, onQueued, onFuture, read };
}

test('409 focuses the confirmation footer and requires reviewing the new diff before another write', async () => {
  const { execute } = await open();
  execute.mockRejectedValueOnce(new ApiError(409, 'changed', 'diff_stale'));
  fireEvent.click(action(submit));
  const alert = await screen.findByRole('alert');
  expect(alert.closest('footer')).toBeTruthy();
  await waitFor(() => expect(document.activeElement).toBe(alert));
  expect(screen.queryByRole('button', { name: submit })).toBeNull();
  fireEvent.click(action('重新核对录音范围'));
  expect(execute).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('radio', { name: '仅重录本章' }).getAttribute('aria-checked')).toBe('true');
  fireEvent.click(await screen.findByRole('button', { name: submit }));
  await waitFor(() => expect(execute).toHaveBeenCalledTimes(2));
  expect(execute.mock.calls[0]).not.toEqual(execute.mock.calls[1]);
});

test('an unknown write locks scope and only explicit verification can use the original consent, even after expiry', async () => {
  const { execute, preview, onQueued, onFuture } = await open();
  execute.mockRejectedValueOnce(new ApiError(503, 'unavailable'));
  fireEvent.click(action(submit));
  expect((await screen.findByRole('alert')).textContent).toContain('可能实际发起重录');
  fireEvent.click(screen.getByRole('radio', { name: '仅今后生效' }));
  expect(screen.getByRole('radio', { name: '仅重录本章' }).getAttribute('aria-checked')).toBe('true');
  expect(execute).toHaveBeenCalledTimes(1);
  const time = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 120000);
  try {
    fireEvent.click(action('核实本次提交'));
    await waitFor(() => expect(onQueued).toHaveBeenCalledWith(result));
  } finally { time.mockRestore(); }
  expect(preview).toHaveBeenCalledTimes(2);
  expect(execute.mock.calls[0]).toEqual(execute.mock.calls[1]);
  expect(onFuture).not.toHaveBeenCalled();
});


test('future binding verification re-reads the cast without another save or recording request', async () => {
  const { read, onFuture, execute } = await open();
  onFuture.mockRejectedValueOnce(new Error('response lost'));
  fireEvent.click(screen.getByRole('radio', { name: '仅今后生效' }));
  fireEvent.click(action('保存配音，不重录'));
  fireEvent.click(await screen.findByRole('button', { name: '重新读取配音' }));
  await waitFor(() => expect(read).toHaveBeenCalledWith('book'));
  expect(onFuture).toHaveBeenCalledTimes(1);
  expect(execute).not.toHaveBeenCalled();
});
