import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import type { AdminBook, PrivateBookshelfApi } from '@/services/privateBookshelf';
import type { QualityIncident } from '@/services/privateBookshelf/qualityTypes';
import { AdminAudioForm } from '../AdminAudioForm';
import { AdminAudioStorage } from '../AdminAudioStorage';
import { AdminBookCast } from '../AdminBookCast';
import { AdminCastRegeneration } from '../AdminCastRegeneration';
import { QualityIncidentDetail } from '../AdminPlaybackQualityViews';

const book = { id: '书/一?#%+', title: '雾港', enabled: true } as AdminBook;
const chapters = `#books/${encodeURIComponent(book.id)}/chapters`;
const api = {
  adminAudioStorage: async () => ({ protected: [], candidates: [], reclaimable_bytes: 0, usage: {
    chapters: [], used_bytes: 0, reserved_bytes: 0, playback_30_days: { shared_requests: 0, live_requests: 0 },
  } }),
  adminBookCast: async () => ({ book_id: book.id, characters: [], voice_options: [], ready: false }),
  adminChapterMedia: { list: async () => ({ chapters: [], total_chapters: 0 }) },
  adminAudioInventory: async () => [],
  adminRoleRecordings: { preview: async () => { throw new Error('preview unavailable'); } },
} as unknown as PrivateBookshelfApi;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

test('audio storage links to active tasks', async () => {
  render(<AdminAudioStorage api={api} books={[book]} />);
  expect(await screen.findByText('查看音频库存')).toHaveProperty('hash', '#tasks?view=active');
});

test.each([[book.id, chapters], ['', '#tasks?view=active']])('fill form returns to the appropriate destination for %s', async (initialBookId, href) => {
  render(<AdminAudioForm api={api} books={[book]} initialBookId={initialBookId} mode='fill' onSubmitted={vi.fn()} />);
  expect(await screen.findByRole('link', { name: /^返回/ })).toHaveProperty('hash', href);
});

test('cast stock return opens the book chapter overview', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  render(<AdminBookCast api={api} book={book} returnTo='stock' />);
  expect(await screen.findByRole('link', { name: '返回章节列表' })).toHaveProperty('hash', chapters);
});

test('playback diagnostic stock link opens the book chapter overview', () => {
  const incident = { book_id: book.id, book_title: book.title, kind: 'handover', confidence: 'inferred', mode: 'chapter',
    source: 'live', at: '2026-05-01T00:00:00Z', reason: 'capacity', duration_ms: 100 } as QualityIncident;
  render(<QualityIncidentDetail incident={incident} sessionHref={() => '#playback-quality'} bookAvailable={() => true} />);
  expect(screen.getByText('查看音频库存')).toHaveProperty('hash', chapters);
});

test('regeneration preview error links to the book chapter overview', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  render(<AdminCastRegeneration api={api} bookId={book.id} characterId='a' name='甲' castRevisionId='cast'
    currentLabel='原音色' nextLabel='新音色' onClose={vi.fn()} onQueued={vi.fn()} />);
  expect(await screen.findByRole('link', { name: '查看本书任务' })).toHaveProperty('hash', chapters);
});
