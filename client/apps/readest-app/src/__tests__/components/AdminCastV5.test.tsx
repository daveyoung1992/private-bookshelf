import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { AdminCastRegeneration } from '@/components/privateBookshelf/AdminCastRegeneration';
import { CastVoicePicker } from '@/components/privateBookshelf/AdminCastVoice';
import type { PrivateBookshelfApi } from '@/services/privateBookshelf';
import type { RoleRecordingsPreview, RoleRecordingsRequest } from '@/services/privateBookshelf/adminRoleRecordings';

const voices = [
  { id: 'voice-1', label: '青川', language: 'zh-CN', gender: 'male', provider: 'azure', kind: 'voice' },
  { id: 'voice-2', label: '小禾', language: 'zh-CN', gender: 'female', provider: 'azure', kind: 'voice' },
  { id: 'group-1', label: '沉稳叙述', language: 'zh-CN', gender: 'male', provider: 'group', kind: 'group' },
] as const;

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test('switches single voices and bound groups first, auditions in place, and hides the picker under confirmation', async () => {
  const requests: { voiceId: string; signal: AbortSignal }[] = [];
  const api = {
    adminBookCastPreviewSample: vi.fn(async () => ({ text: '这句只用于试听。', source: 'dialogue' })),
    adminPreviewBookCast: vi.fn((_book: string, input: { voice_id: string }, signal: AbortSignal) => {
      requests.push({ voiceId: input.voice_id, signal });
      return new Promise<Blob>(() => {});
    }),
  } as unknown as PrivateBookshelfApi;
  const onSelect = vi.fn();
  const view = render(<CastVoicePicker api={api} bookId='book-1' target={{ characterId: 'role-1', name: '林秋' }}
    options={[...voices]} recent={['group-1']} current='voice-2' narration='voice-1'
    onSelect={onSelect} onClose={vi.fn()} />);

  expect(screen.getByRole('button', { name: '单个音色' }).getAttribute('aria-pressed')).toBe('true');
  expect(screen.getByRole('option', { name: /青川/ })).toBeTruthy();
  expect(screen.queryByRole('option', { name: /沉稳叙述/ })).toBeNull();
  await waitFor(() => expect((screen.getByRole('button', { name: '试听候选 · 青川' }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole('button', { name: '试听候选 · 青川' }));
  await waitFor(() => expect(requests.map(({ voiceId }) => voiceId)).toEqual(['voice-1']));
  expect(screen.getByRole('option', { name: /青川/ })).toBeTruthy();
  expect(onSelect).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole('button', { name: '绑定音色组' }));
  expect(requests[0]?.signal.aborted).toBe(true);
  expect(screen.queryByRole('option', { name: /青川/ })).toBeNull();
  expect(screen.getByRole('option', { name: /沉稳叙述/ })).toBeTruthy();
  expect(screen.getByText(/实际发声成员/)).toBeTruthy();
  expect(screen.getAllByRole('button', { name: '绑定音色组' })).toHaveLength(1);
  expect(screen.getByRole('group', { name: '配音资源类型' }).querySelectorAll('button')).toHaveLength(2);
  expect(screen.queryByRole('button', { name: '音色组', hidden: true })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '试听候选 · 沉稳叙述' }));
  await waitFor(() => expect(requests.map(({ voiceId }) => voiceId)).toEqual(['voice-1', 'group-1']));
  expect(onSelect).not.toHaveBeenCalled();
  fireEvent.mouseDown(screen.getByRole('option', { name: /沉稳叙述/ }));
  await waitFor(() => expect(onSelect).toHaveBeenCalledWith('group-1'));

  view.rerender(<CastVoicePicker api={api} bookId='book-1' target={{ characterId: 'role-1', name: '林秋' }}
    options={[...voices]} recent={['group-1']} current='voice-2' narration='voice-1'
    onSelect={onSelect} onClose={vi.fn()} paused />);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(requests[1]?.signal.aborted).toBe(true);
});

function regeneration(overrides: Partial<RoleRecordingsPreview> = {}) {
  const preview = vi.fn(async (_book: string, input: RoleRecordingsRequest): Promise<RoleRecordingsPreview> => ({
    diff_id: `diff-${input.scope}`, expires_at: Date.now() + 60_000,
    chapter_count: input.scope === 'chapter' ? 1 : 2,
    segment_count: input.scope === 'chapter' ? 2 : 5,
    estimated_chars: 100, estimates: [{ unit: '字', min: 100, max: 100, incomplete: false }],
    unknown_estimates: 0, same_voice_count: 0, ...overrides,
  }));
  const execute = vi.fn(async () => ({ job_id: 'job-1', cast_revision_id: 'cast-2', binding_saved: true }));
  const api = { adminRoleRecordings: { preview, execute } } as unknown as PrivateBookshelfApi;
  return { api, preview, execute, onFuture: vi.fn(async () => {}), onQueued: vi.fn(), onClose: vi.fn() };
}

const regenerationProps = {
  bookId: 'book-1', characterId: 'role-1', name: '林秋', castRevisionId: 'cast-1',
  currentLabel: '小禾', nextLabel: '青川', voiceId: 'voice-1', chapterOrdinal: 147,
};

test('keeps scope rows chapter-only, centralizes fee details, and executes the unchanged confirmed diff', async () => {
  const state = regeneration();
  render(<AdminCastRegeneration {...state} {...regenerationProps} />);
  await screen.findByText('共 2 章');
  expect(screen.getByText('共 1 章')).toBeTruthy();
  expect(screen.queryByText(/预计 100 个字/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '保存配音，不重录' }));
  await waitFor(() => expect(state.onFuture).toHaveBeenCalledTimes(1));
  expect(state.execute).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole('radio', { name: '该角色的全部已有录音' }));
  expect(screen.getByText(/可能消耗合成额度/)).toBeTruthy();
  expect(screen.queryByText(/预计 100 个字/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '查看用量估算' }));
  expect(await screen.findByText(/预计 100 个字/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '确认换声重录 2 章' }));
  await waitFor(() => expect(state.execute).toHaveBeenCalledWith('book-1', { diff_id: 'diff-all', confirm: true }));
  expect(state.onFuture).toHaveBeenCalledTimes(1);
});

test('requires explicit same-voice confirmation without mislabelling segment counts as chapters', async () => {
  const state = regeneration({ same_voice_count: 3 });
  render(<AdminCastRegeneration {...state} {...regenerationProps} currentLabel='小禾' nextLabel='小禾'
    voiceId={undefined} onFuture={undefined} onBack={undefined} />);
  const submit = await screen.findByRole('button', { name: '确认同音色重录 2 章' }) as HTMLButtonElement;
  expect(submit.disabled).toBe(true);
  expect(screen.queryByText(/3 个片段/)).toBeNull();
  fireEvent.click(screen.getByRole('checkbox', { name: '我仍要用相同音色重新录制并消耗合成额度' }));
  expect(submit.disabled).toBe(false);
  fireEvent.click(submit);
  await waitFor(() => expect(state.execute).toHaveBeenCalledWith('book-1', {
    diff_id: 'diff-all', confirm: true, confirm_same_voice: true,
  }));
});

test('keeps CastDialog actions outside the independently scrolling body with narrow-screen rules', async () => {
  const state = regeneration();
  render(<AdminCastRegeneration {...state} {...regenerationProps} onFuture={undefined} />);
  await screen.findByRole('button', { name: '确认换声重录 2 章' });
  const panel = document.querySelector('.pbs-cast-dialog-panel')!;
  const body = panel.querySelector(':scope > .pbs-cast-dialog-body')!;
  const actions = panel.querySelector(':scope > .pbs-cast-dialog-actions')!;
  expect(body.contains(actions)).toBe(false);
  expect(actions.contains(screen.getByRole('button', { name: '确认换声重录 2 章' }))).toBe(true);
  const css = [...document.querySelectorAll('style')].map((style) => style.textContent).join('\n');
  expect(css).toContain('.pbs-cast-dialog-body');
  expect(css).toContain('overflow-y: auto');
  expect(css).toContain('@media (max-width: 380px)');
  expect(css).toContain('.pbs-cast-dialog-actions > .primary { order: -1; }');
});
