import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { AdminCastRegeneration } from '@/components/privateBookshelf/AdminCastRegeneration';
import { ApiError, type PrivateBookshelfApi } from '@/services/privateBookshelf';
import type { RoleRecordingsRequest, RoleRecordingsPreview } from '@/services/privateBookshelf/adminRoleRecordings';

afterEach(cleanup);
function setup(overrides: Partial<RoleRecordingsPreview> = {}) {
  const preview = vi.fn(async (_book: string, input: RoleRecordingsRequest) => ({
    diff_id: `diff-${input.scope}`, expires_at: Date.now() + 60000,
    chapter_count: input.scope === 'chapter' ? 1 : 2, segment_count: input.scope === 'chapter' ? 2 : 5,
    estimated_chars: 100, estimates: [{ unit: '字', min: 100, max: 100, incomplete: false }], unknown_estimates: 0,
    same_voice_count: 0, ...overrides,
  }));
  const execute = vi.fn(async () => ({ job_id: 'job-1', cast_revision_id: 'cast-2', binding_saved: true }));
  const api = { adminRoleRecordings: { preview, execute } } as unknown as PrivateBookshelfApi;
  const onFuture = vi.fn(async () => {});
  const onQueued = vi.fn();
  const onClose = vi.fn();
  return { api, preview, execute, onFuture, onQueued, onClose };
}
const props = { bookId: 'book-1', characterId: 'hero', name: '林舟', castRevisionId: 'cast-1', currentLabel: '闻舟', nextLabel: '长河', voiceId: 'v2' };

test('previews the open chapter and the sparse all-recordings selection, saves future only without executing', async () => {
  const state = setup();
  render(<AdminCastRegeneration {...state} {...props} chapterOrdinal={100} />);
  await screen.findByText('共 2 章');
  expect(state.preview.mock.calls.map(([, input]) => input)).toEqual([
    { expected_cast_revision_id: 'cast-1', character_id: 'hero', voice_id: 'v2', scope: 'chapter', chapter_ordinal: 100 },
    { expected_cast_revision_id: 'cast-1', character_id: 'hero', voice_id: 'v2', scope: 'all' },
  ]);
  fireEvent.click(screen.getByRole('button', { name: '保存配音，不重录' }));
  await waitFor(() => expect(state.onFuture).toHaveBeenCalledTimes(1));
  expect(state.execute).not.toHaveBeenCalled();
});

test('uses the current listening chapter at the full-book entry and executes only the confirmed diff', async () => {
  const state = setup();
  render(<AdminCastRegeneration {...state} {...props} />);
  await screen.findByText('共 1 章');
  expect(state.preview.mock.calls[0]?.[1]).toEqual({ expected_cast_revision_id: 'cast-1', character_id: 'hero', voice_id: 'v2', scope: 'chapter' });
  fireEvent.click(screen.getByRole('radio', { name: '该角色的全部已有录音' }));
  fireEvent.click(screen.getByRole('button', { name: '确认换声重录 2 章' }));
  await waitFor(() => expect(state.execute).toHaveBeenCalledWith('book-1', { diff_id: 'diff-all', confirm: true }));
  expect(state.onQueued).toHaveBeenCalledWith({ job_id: 'job-1', cast_revision_id: 'cast-2', binding_saved: true });
  expect(state.onFuture).not.toHaveBeenCalled();
});

test('disables zero targets and prevents submitting a repeated voice until explicitly confirmed', async () => {
  const state = setup({ same_voice_count: 2 });
  state.preview.mockImplementationOnce(async () => ({ diff_id: 'none', expires_at: Date.now() + 60000, chapter_count: 0, segment_count: 0,
    same_voice_count: 0, estimated_chars: 0, estimates: [], unknown_estimates: 0 }));
  render(<AdminCastRegeneration {...state} {...props} onFuture={undefined} voiceId={undefined} characterId={null} />);
  await screen.findByText('共 0 章');
  expect(screen.getByRole('radio', { name: '仅重录当前收听章' }).getAttribute('aria-disabled')).toBe('true');
  const button = screen.getByRole('button', { name: '确认换声重录 2 章' }) as HTMLButtonElement;
  expect(button.disabled).toBe(true);
  fireEvent.click(screen.getByRole('checkbox', { name: '我仍要用相同音色重新录制并消耗合成额度' }));
  fireEvent.click(button);
  await waitFor(() => expect(state.execute).toHaveBeenCalledWith('book-1', { diff_id: 'diff-all', confirm: true, confirm_same_voice: true }));
  expect(state.preview.mock.calls[1]?.[1]).toEqual({ expected_cast_revision_id: 'cast-1', character_id: null, scope: 'all' });
});

test('on stale confirmation reads fresh previews and requires another explicit submit', async () => {
  const state = setup();
  state.execute.mockRejectedValueOnce(new ApiError(409, 'conflict', 'diff_stale'));
  render(<AdminCastRegeneration {...state} {...props} onFuture={undefined} />);
  await screen.findByText('共 2 章');
  fireEvent.click(screen.getByRole('button', { name: '确认换声重录 2 章' }));
  expect((await screen.findByRole('alert')).textContent).toContain('重新确认');
  await waitFor(() => expect(state.preview).toHaveBeenCalledTimes(4));
  expect(state.execute).toHaveBeenCalledTimes(1);
  expect(state.onQueued).not.toHaveBeenCalled();
});

test('uncertain execution keeps the same confirmation id and never automatically resubmits', async () => {
  const state = setup();
  state.execute.mockRejectedValueOnce(new Error('connection lost'));
  render(<AdminCastRegeneration {...state} {...props} onFuture={undefined} />);
  const dialog = within(await screen.findByRole('dialog'));
  await dialog.findByText('共 2 章');
  fireEvent.click(dialog.getByRole('button', { name: '确认换声重录 2 章' }));
  const verify = await dialog.findByRole('button', { name: '核实本次提交' });
  expect(state.execute).toHaveBeenCalledTimes(1);
  expect(state.preview).toHaveBeenCalledTimes(2);
  fireEvent.click(verify);
  await waitFor(() => expect(state.execute).toHaveBeenCalledTimes(2));
  expect(state.execute.mock.calls[0]).toEqual(state.execute.mock.calls[1]);
});
