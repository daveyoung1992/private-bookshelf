import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { AdminAudioStorage } from '@/components/privateBookshelf/AdminAudioStorage';
import type { AdminBook, AudioStorage, PrivateBookshelfApi } from '@/services/privateBookshelf';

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

function apiWith(data: AudioStorage, reclaimed = [candidate(81)]) {
  const adminAudioStorage = vi.fn(async () => data);
  const adminAudioCleanup = vi.fn(async () => ({
    reclaimed_bytes: 1024, remaining_target_bytes: 0, reclaimed, usage: data.usage,
  }));
  return { api: { adminAudioStorage, adminAudioCleanup } as unknown as PrivateBookshelfApi, adminAudioCleanup, adminAudioStorage };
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
  fireEvent.click(screen.getByRole('button', { name: '确认回收预览中的候选' }));
  expect(await screen.findByText(/已回收 1 章录音/)).toBeTruthy();
  fireEvent.click(screen.getByText('查看已回收章节'));
  expect(await screen.findByRole('link', { name: '真实标题 81' })).toBeTruthy();
  expect(adminAudioCleanup).toHaveBeenCalledTimes(1);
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
  expect(screen.getByRole('button', { name: '确认回收预览中的候选' })).toHaveProperty('disabled', true);
  expect(adminAudioCleanup).not.toHaveBeenCalled();
});

test('mobile virtualizes storage chapters and reveals the next batch near the end', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  const { api } = apiWith(fixture(Array.from({ length: 80 }, (_, index) => candidate(index + 1))));
  window.history.replaceState(null, '', '#storage/reclaim');
  render(<AdminAudioStorage api={api} books={books} />);
  await waitFor(() => expect(screen.queryByRole('button', { name: '下一页' })).toBeNull());
  const list = await screen.findByRole('list', { name: '回收候选章节' });
  await waitFor(() => expect(list.firstElementChild).toHaveProperty('style'));
  await waitFor(() => expect((list.firstElementChild as HTMLElement).style.height).toBe('560px'));
  expect(screen.queryByRole('button', { name: '下一页' })).toBeNull();
  expect(screen.queryByRole('listitem', { name: /真实标题 40$/ })).toBeNull();

  const viewport = list.firstElementChild as HTMLElement;
  const inner = viewport.firstElementChild as HTMLElement;
  Object.defineProperties(viewport, {
    clientHeight: { value: Number.parseFloat(viewport.style.height) },
    scrollHeight: { get: () => Number.parseFloat(inner.style.height) },
  });
  fireEvent.scroll(viewport, { target: { scrollTop: 28 * 110 } });
  expect(await screen.findByRole('listitem', { name: /真实标题 32$/ })).toBeTruthy();
  fireEvent.scroll(viewport, { target: { scrollTop: 38 * 110 } });
  expect(await screen.findByRole('listitem', { name: /真实标题 40$/ })).toBeTruthy();
  expect(within(list).queryByRole('listitem', { name: /真实标题 1$/ })).toBeNull();
  expect(list.querySelectorAll('[role=listitem]').length).toBeLessThan(20);
});
