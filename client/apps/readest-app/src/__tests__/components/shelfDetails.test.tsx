import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ShelfBookCover, scopeShelfCover } from '@/components/privateBookshelf/ShelfBookCover';
import { ShelfBookDetail } from '@/components/privateBookshelf/ShelfBookDetail';
import { ShelfFeatured } from '@/components/privateBookshelf/ShelfFeatured';
import { ApiError, PrivateBookshelfApi } from '@/services/privateBookshelf/api';
import type { Book, ChapterRef } from '@/services/privateBookshelf/types';

const session = { loginId: 'fixture', accessToken: 'access-fixture', refreshToken: 'refresh-fixture' };
const isCurrent = () => session;
const book: Book = {
  id: 'book', title: '湖边来信', author: '青禾', summary: '', language: 'zh-CN', tags: [], age_min: null,
  has_cover: false, created_at: '', updated_at: '',
};
const chapters: ChapterRef[] = [
  { id: 'first', ordinal: 1, title: '出发', word_count: 8 },
  { id: 'second', ordinal: 2, title: '到达', word_count: 12 },
];

function shelfApi() {
  const api = new PrivateBookshelfApi({ host: { baseUrl: 'https://test.invalid' }, session: isCurrent });
  return {
    api,
    detail: vi.spyOn(api, 'book').mockResolvedValue(book),
    summary: vi.spyOn(api, 'resumeBook').mockResolvedValue({ chapter_count: 2, chapter: 1, title: '出发' }),
    toc: vi.spyOn(api, 'chapters').mockResolvedValue(chapters),
    progress: vi.spyOn(api, 'getProgress'),
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('uses one recent-book summary and prefers the actual chapter during playback', async () => {
  const { api, summary, toc, progress } = shelfApi();
  const props = { book, api, isCurrent, onOpen: vi.fn(), onSessionExpired: vi.fn(), onUnavailable: vi.fn(), readerHref: '/reader' };
  const { rerender } = render(<ShelfFeatured {...props} nowPlaying={null} />);
  await screen.findByText('出发');
  expect(summary).toHaveBeenCalledExactlyOnceWith(book.id, expect.any(AbortSignal));
  expect(toc).not.toHaveBeenCalled();
  expect(progress).not.toHaveBeenCalled();
  rerender(<ShelfFeatured {...props} nowPlaying={{ bookId: book.id, title: book.title, chapter: '到达', chapterOrdinal: 2, playing: true }} />);
  expect(screen.getByText('到达')).toBeTruthy();
  expect(screen.queryByText('出发')).toBeNull();
  expect(summary).toHaveBeenCalledTimes(1);
});

it('loads the detail directory only when expanded and keeps the listening chapter selected', async () => {
  const { api, summary, toc, progress } = shelfApi();
  const nowPlaying = { bookId: book.id, title: book.title, chapter: '到达', chapterOrdinal: 2, playing: false };
  render(<ShelfBookDetail bookId={book.id} api={api} isCurrent={isCurrent} readerHref='/reader' nowPlaying={nowPlaying} />);
  await screen.findByText('2 章可读');
  expect(screen.getByTestId('shelf-book-current-chapter').textContent).toBe('已暂停在 到达');
  expect(screen.getByRole('link', { name: '回到原文' })).toBeTruthy();
  expect(summary).toHaveBeenCalledTimes(1);
  expect(progress).not.toHaveBeenCalled();
  expect(toc).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '展开目录' }));
  const chapter = await screen.findByText('到达', { exact: true });
  expect(chapter.getAttribute('aria-current')).toBe('location');
  fireEvent.click(screen.getByRole('button', { name: '收起目录' }));
  fireEvent.click(screen.getByRole('button', { name: '展开目录' }));
  await screen.findByText('到达', { exact: true });
  expect(toc).toHaveBeenCalledTimes(1);
});

it('keeps opening available on a transient summary failure and hides details when the directory loses access', async () => {
  const { api, summary, toc } = shelfApi();
  summary.mockRejectedValue(new ApiError(503, 'unavailable'));
  toc.mockRejectedValue(new ApiError(403, 'forbidden'));
  const onUnavailable = vi.fn();
  render(<ShelfBookDetail bookId={book.id} api={api} isCurrent={isCurrent} readerHref='/reader' onUnavailable={onUnavailable} />);
  await screen.findByRole('heading', { name: book.title });
  expect(screen.getByRole('link', { name: '阅读' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '展开目录' }));
  await screen.findByRole('alert');
  expect(screen.queryByRole('heading', { name: book.title })).toBeNull();
  expect(onUnavailable).toHaveBeenCalledExactlyOnceWith(book.id);
});

it('shares in-flight cover requests and gives each subscriber its own object URL', async () => {
  const response = Promise.withResolvers<Blob>();
  const load = vi.fn((_id: string, _signal: AbortSignal) => response.promise);
  const dockCover = vi.fn(async () => new Blob(['dock cover']));
  const shelfLoader = scopeShelfCover(load, 'https://test.invalid', 'fixture');
  const dockLoader = scopeShelfCover(dockCover, 'https://test.invalid', 'fixture');
  const createObjectURL = vi.fn().mockReturnValueOnce('blob:first').mockReturnValueOnce('blob:second').mockReturnValue('blob:third');
  const revokeObjectURL = vi.fn();
  vi.stubGlobal('IntersectionObserver', undefined);
  vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL, revokeObjectURL }));
  const cover = () => <ShelfBookCover bookId={book.id} loadCover={shelfLoader} />;
  const first = render(cover());
  const second = render(<ShelfBookCover bookId={book.id} loadCover={dockLoader} />);
  await waitFor(() => expect(load).toHaveBeenCalledTimes(1));
  expect(dockCover).not.toHaveBeenCalled();
  await act(async () => response.resolve(new Blob(['cover'])));
  expect(first.container.querySelector('img')?.src).toBe('blob:first');
  expect(second.container.querySelector('img')?.src).toBe('blob:second');
  first.unmount();
  expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:first');
  render(cover());
  await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
  second.unmount();
  expect(revokeObjectURL).toHaveBeenCalledWith('blob:second');
});

it('aborts only the last cover subscriber and discards results from the previous loader', async () => {
  const previous = Promise.withResolvers<Blob>();
  const firstLoader = scopeShelfCover(vi.fn((_id: string, _signal: AbortSignal) => previous.promise), 'https://test.invalid', 'first');
  const nextLoader = scopeShelfCover(vi.fn(async () => new Blob(['new cover'])), 'https://test.invalid', 'second');
  const createObjectURL = vi.fn(() => 'blob:next');
  vi.stubGlobal('IntersectionObserver', undefined);
  vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL, revokeObjectURL: vi.fn() }));
  const oldCover = <ShelfBookCover bookId={book.id} loadCover={firstLoader} />;
  const first = render(oldCover);
  const remaining = render(oldCover);
  await waitFor(() => expect(firstLoader).toHaveBeenCalledTimes(1));
  const signal = firstLoader.mock.calls[0]![1];
  first.unmount();
  expect(signal.aborted).toBe(false);
  remaining.rerender(<ShelfBookCover bookId={book.id} loadCover={nextLoader} />);
  expect(signal.aborted).toBe(true);
  await act(async () => previous.resolve(new Blob(['old cover'])));
  expect(createObjectURL).toHaveBeenCalledTimes(1);
  expect(remaining.container.querySelector('img')?.src).toBe('blob:next');
});
