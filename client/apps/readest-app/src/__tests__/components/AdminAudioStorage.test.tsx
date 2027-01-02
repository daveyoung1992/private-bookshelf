import { mockListHeight } from './mobileListHeight';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { AdminAudioStorage } from '@/components/privateBookshelf/AdminAudioStorage';
import { ApiError, type AdminBook, type AudioStorage, type PrivateBookshelfApi } from '@/services/privateBookshelf';
import type { AudioSelectionPreview } from '@/services/privateBookshelf/audioStorageAdmin';

type Candidate = AudioStorage['candidates'][number];
const books = [{ id: 'book/one', title: '书架上的书' } as AdminBook];

function candidate(index: number): Candidate {
  return {
    book_id: 'book/one', content_version: index + 10, cast_revision_id: `cast-${index}`,
    chapter_ordinal: index, chapter_title: `真实标题 ${index}`, reason: 'cold_book', bytes: 2048, reclaimable_bytes: 1024,
  };
}

function fixture(candidates: Candidate[]): AudioStorage {
  return {
    usage: {
      storage_available: true, capacity_bytes: 100_000, high_watermark_bytes: 80_000, low_watermark_bytes: 60_000,
      host_free_bytes: 50_000, minimum_free_bytes: 10_000, reserved_bytes: 0, used_bytes: 20_000,
      orphan_bytes: 0, objects: candidates.length, needs_cleanup: candidates.length > 0,
      playback_30_days: { shared_requests: 2, live_requests: 1 }, chapters: [],
    },
    target_bytes: 1024, reclaimable_bytes: 1024, candidates,
    protected: candidates.slice(0, 1).map((chapter) => ({ ...chapter, reason: 'pinned' as const })),
  };
}

const selectedPreview = 'edb1b35f-79a1-40a9-b28b-18d542176305';

function apiWith(data: AudioStorage, reclaimed = [candidate(81)]) {
  const adminAudioStorage = vi.fn(async () => ({ ...data, selection_limit: 100,
    candidates: data.candidates.map(row => ({ ...row, recording_id: `recording-${row.chapter_ordinal}` })),
  }));
  const adminPreviewAudioCleanup = vi.fn<PrivateBookshelfApi['adminPreviewAudioCleanup']>(async () => preview(selectedPreview));
  const adminAudioCleanup = vi.fn<PrivateBookshelfApi['adminAudioCleanup']>(async () => ({
    reclaimed_bytes: 1024, remaining_target_bytes: 0, reclaimed, usage: data.usage,
  }));
  const api = { adminAudioStorage, adminAudioCleanup, adminPreviewAudioCleanup } as unknown as PrivateBookshelfApi;
  return { api, adminAudioCleanup, adminAudioStorage, adminPreviewAudioCleanup };
}

function preview(id: string, bytes = 648128, lifetime = 300000) {
  return { preview_id: id, reclaimable_bytes: bytes, expires_at: Date.now() + lifetime };
}
const button = (name: string | RegExp) => screen.getByRole<HTMLButtonElement>('button', { name });
const confirmSelected = () => button(/确认回收所选/);
const select = (index: number) => fireEvent.click(screen.getByRole('checkbox', { name: new RegExp(`真实标题 ${index}$`) }));
async function openSelection(count = 2) {
  const data = fixture(Array.from({ length: count }, (_, i) => candidate(i + 1)));
  data.reclaimable_bytes = 1195377;
  const mocks = apiWith(data, [candidate(1)]);
  window.history.replaceState(null, '', '#storage/reclaim');
  const view = render(<AdminAudioStorage api={mocks.api} books={books} />);
  await screen.findByRole('list', { name: '回收候选章节' });
  return { ...mocks, ...view };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

function navigate(name: string | RegExp) {
  const link = screen.getByRole('link', { name });
  window.location.hash = link.getAttribute('href')!;
  fireEvent(window, new Event('hashchange'));
}

test('shows real chapter titles without internal ordinals or revisions, including cleanup results', async () => {
  const { api, adminAudioCleanup, adminAudioStorage } = apiWith(fixture([candidate(2)]));
  render(<AdminAudioStorage api={api} books={books} />);
  expect(await screen.findByRole('heading', { name: '存储空间' })).toBeTruthy();
  await screen.findByRole('link', { name: '预览回收' });
  expect(screen.queryByRole('link', { name: '真实标题 2' })).toBeNull();
  navigate(/章节保护/);
  expect(await screen.findByRole('link', { name: '真实标题 2' })).toBeTruthy();
  expect(screen.getByText(/当前保留期内/)).toBeTruthy();
  navigate('返回存储空间');
  await screen.findByRole('link', { name: '预览回收' });
  navigate('预览回收');
  expect((await screen.findByRole('link', { name: '真实标题 2' })).getAttribute('href')).toBe('#books/book%2Fone/chapters/2/audio');
  expect(adminAudioCleanup).not.toHaveBeenCalled();
  fireEvent.click(button('按策略回收'));
  expect(screen.getByText(/按执行时.*重新计算/)).toBeTruthy();
  expect(adminAudioCleanup).not.toHaveBeenCalled();
  fireEvent.click(button('确认按策略回收'));
  expect(await screen.findByText(/已回收 1 章录音/)).toBeTruthy();
  fireEvent.click(screen.getByText('查看已回收章节'));
  expect(await screen.findByRole('link', { name: '真实标题 81' })).toBeTruthy();
  expect(adminAudioCleanup).toHaveBeenCalledExactlyOnceWith();
  await waitFor(() => expect(adminAudioStorage).toHaveBeenCalledTimes(5));
  expect(screen.queryByText(/版本|第\s*\d+\s*[章项]/)).toBeNull();
});

test('policy displays real watermarks and reclaim is unavailable without candidates or orphan files', async () => {
  const storage = fixture([]);
  storage.target_bytes = 0;
  storage.reclaimable_bytes = 0;
  storage.usage.reserved_bytes = 65_000;
  const { api, adminAudioCleanup } = apiWith(storage);
  window.history.replaceState(null, '', '#storage/policy');
  render(<AdminAudioStorage api={api} books={books} />);
  expect(await screen.findByText('已达高水位')).toBeTruthy();
  expect(screen.getByText(/80% ·/)).toBeTruthy();
  expect(screen.getByText(/60% ·/)).toBeTruthy();
  navigate('返回存储空间');
  await screen.findByRole('link', { name: '预览回收' });
  navigate('预览回收');
  expect(await screen.findByText('当前没有回收候选。')).toBeTruthy();
  expect(button('按策略回收').disabled).toBe(true);
  expect(confirmSelected().disabled).toBe(true);
  expect(adminAudioCleanup).not.toHaveBeenCalled();
});

test('binds the estimate and the single write to the selected recording and focuses the actual receipt', async () => {
  const { adminAudioCleanup, adminPreviewAudioCleanup, adminAudioStorage } = await openSelection();
  expect(confirmSelected().disabled).toBe(true);
  fireEvent.click(confirmSelected());
  expect(adminPreviewAudioCleanup).not.toHaveBeenCalled();
  expect(adminAudioCleanup).not.toHaveBeenCalled();
  select(1);
  expect(confirmSelected().disabled).toBe(true);
  expect(screen.queryByText(/1.14 MiB/)).toBeNull();
  await screen.findByText(/预计释放 632.94 KiB/);
  expect(adminPreviewAudioCleanup).toHaveBeenCalledExactlyOnceWith(['recording-1']);
  expect(screen.getByText(/无法直接撤销.*重新合成/)).toBeTruthy();
  const confirm = confirmSelected();
  fireEvent.click(confirm);
  fireEvent.click(confirm);
  const result = await screen.findByRole('region', { name: '回收结果' });
  await waitFor(() => expect(document.activeElement).toBe(result));
  expect(result.textContent).toMatch(/实际释放 1 KiB.*已回收 1 章录音.*还差 0 B/);
  expect(result.textContent).toContain('真实标题 1');
  expect(result.textContent).not.toContain('真实标题 2');
  expect(screen.queryByRole('button', { name: /确认回收所选/ })).toBeNull();
  expect(adminAudioCleanup).toHaveBeenCalledExactlyOnceWith(selectedPreview);
  expect(adminAudioStorage).toHaveBeenCalledTimes(2);
  fireEvent.click(button('查看最新库存'));
  expect(confirmSelected().disabled).toBe(true);
});

test('clearing, late previews and switched administrators cannot restore an earlier confirmation', async () => {
  const { adminPreviewAudioCleanup, adminAudioCleanup, rerender } = await openSelection();
  const stale = Promise.withResolvers<AudioSelectionPreview>();
  adminPreviewAudioCleanup.mockReturnValueOnce(stale.promise).mockResolvedValueOnce(preview(selectedPreview, 0));
  select(1);
  await waitFor(() => expect(adminPreviewAudioCleanup).toHaveBeenCalledOnce());
  select(2);
  await screen.findByText(/预计释放 0 B/);
  await act(async () => stale.resolve(preview('11111111-2222-4333-8444-555555555555')));
  expect(screen.queryByText(/632.94 KiB/)).toBeNull();
  expect(confirmSelected().disabled).toBe(false);
  fireEvent.click(button('清空选择'));
  expect(confirmSelected().disabled).toBe(true);
  expect(adminPreviewAudioCleanup).toHaveBeenCalledTimes(2);
  select(2);
  await screen.findByText(/预计释放 632.94 KiB/);
  const other = apiWith(fixture([candidate(2)]));
  rerender(<AdminAudioStorage api={other.api} books={books} />);
  await waitFor(() => expect(other.adminAudioStorage).toHaveBeenCalledOnce());
  expect(confirmSelected().disabled).toBe(true);
  expect(other.adminPreviewAudioCleanup).not.toHaveBeenCalled();
  expect(adminAudioCleanup).not.toHaveBeenCalled();
});

test('expired, invalid and failed previews require an explicit new preview and never run policy cleanup', async () => {
  const { adminAudioCleanup, adminPreviewAudioCleanup } = await openSelection();
  adminPreviewAudioCleanup.mockRejectedValueOnce(new ApiError(409, 'stale')).mockResolvedValueOnce(preview(''))
    .mockImplementationOnce(async () => preview(selectedPreview, 1024, 350));
  select(1);
  await screen.findByText(/预览失败/);
  expect(confirmSelected().disabled).toBe(true);
  fireEvent.click(button('重新预览'));
  await screen.findByText(/预览无效/);
  expect(confirmSelected().disabled).toBe(true);
  fireEvent.click(button('重新预览'));
  await screen.findByText(/预计释放 1 KiB/);
  await screen.findByText(/预览已过期/);
  expect(confirmSelected().disabled).toBe(true);
  fireEvent.click(confirmSelected());
  expect(adminAudioCleanup).not.toHaveBeenCalled();
});

test.each([409, 503])('cleanup %i discards the token, reloads inventory and never retries the write', async (status) => {
  const { adminAudioCleanup, adminAudioStorage } = await openSelection();
  adminAudioCleanup.mockRejectedValueOnce(new ApiError(status, 'failed'));
  select(1);
  await screen.findByText(/预计释放 632.94 KiB/);
  fireEvent.click(confirmSelected());
  await screen.findByText(status === 409 ? /预览已失效/ : /回收结果未知/);
  expect(adminAudioCleanup).toHaveBeenCalledExactlyOnceWith(selectedPreview);
  expect(adminAudioStorage).toHaveBeenCalledTimes(2);
  fireEvent.click(button('查看最新库存'));
  expect(confirmSelected().disabled).toBe(true);
});

test('refresh invalidates an in-flight preview, and a lost receipt triggers only an inventory read', async () => {
  const { adminAudioCleanup, adminAudioStorage, adminPreviewAudioCleanup } = await openSelection();
  const pending = Promise.withResolvers<AudioSelectionPreview>();
  adminPreviewAudioCleanup.mockReturnValueOnce(pending.promise);
  select(1);
  await waitFor(() => expect(adminPreviewAudioCleanup).toHaveBeenCalledOnce());
  fireEvent.click(button('刷新'));
  await act(async () => pending.resolve(preview(selectedPreview)));
  expect(confirmSelected().disabled).toBe(true);
  expect(screen.queryByText(/预计释放 632.94 KiB/)).toBeNull();
  select(2);
  await screen.findByText(/预计释放 632.94 KiB/);
  adminAudioCleanup.mockRejectedValueOnce(new TypeError('offline'));
  fireEvent.click(confirmSelected());
  await screen.findByText(/回收结果未知/);
  expect(adminAudioStorage).toHaveBeenCalledTimes(3);
  expect(adminAudioCleanup).toHaveBeenCalledExactlyOnceWith(selectedPreview);
});

test.each([100, 101])('honors the selection limit without splitting %i candidates', async (count) => {
  const { adminAudioCleanup, adminPreviewAudioCleanup } = await openSelection(count);
  expect(button('全选').disabled).toBe(count > 100);
  fireEvent.click(button('全选'));
  if (count === 100) {
    await screen.findByText(/预计释放 632.94 KiB/);
    expect(adminPreviewAudioCleanup).toHaveBeenCalledExactlyOnceWith(Array.from({ length: 100 }, (_, i) => `recording-${i + 1}`));
  } else {
    expect(screen.getByText(/手动选择.*100/)).toBeTruthy();
    expect(adminPreviewAudioCleanup).not.toHaveBeenCalled();
  }
  expect(adminAudioCleanup).not.toHaveBeenCalled();
});

test('mobile virtualizes storage chapters and reveals the next batch near the end', async () => {
  mockListHeight(110);
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  const { api } = apiWith(fixture(Array.from({ length: 80 }, (_, index) => candidate(index + 1))));
  window.history.replaceState(null, '', '#storage/reclaim');
  render(<main className='pbs-admin-main'><AdminAudioStorage api={api} books={books} /></main>);
  await waitFor(() => expect(screen.queryByRole('button', { name: '下一页' })).toBeNull());
  const list = await screen.findByRole('list', { name: '回收候选章节' });
  await waitFor(() => expect(list.firstElementChild).toHaveProperty('style'));
  expect(list.closest('main')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '下一页' })).toBeNull();
  expect(screen.queryByRole('listitem', { name: /真实标题 40$/ })).toBeNull();

  const viewport = list.closest('main')!;
  fireEvent.scroll(viewport, { target: { scrollTop: 28 * 110 } });
  expect(await screen.findByRole('listitem', { name: /真实标题 32$/ })).toBeTruthy();
  fireEvent.scroll(viewport, { target: { scrollTop: 38 * 110 } });
  expect(await screen.findByRole('listitem', { name: /真实标题 40$/ })).toBeTruthy();
  expect(within(list).queryByRole('listitem', { name: /真实标题 1$/ })).toBeNull();
  expect(list.querySelectorAll('[role=listitem]').length).toBeLessThan(20);
});
