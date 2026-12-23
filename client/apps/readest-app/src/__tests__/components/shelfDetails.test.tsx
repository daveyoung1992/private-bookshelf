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
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('uses one recent-book summary and prefers the actual chapter during playback', async () => {
  const { api, summary, toc } = shelfApi();
  const props = { book, api, isCurrent, onOpen: vi.fn(), onSessionExpired: vi.fn(), onUnavailable: vi.fn(), readerHref: '/reader', listeningHref: '/reader?tool=tts' };
  const { rerender } = render(<ShelfFeatured {...props} nowPlaying={null} />);
  await screen.findByText('出发');
  expect(summary).toHaveBeenCalledExactlyOnceWith(book.id, expect.any(AbortSignal));
  expect(toc).not.toHaveBeenCalled();
  rerender(<ShelfFeatured {...props} nowPlaying={{ bookId: book.id, title: book.title, chapter: '到达', chapterOrdinal: 2, playing: true }} />);
  expect(screen.getByText('到达')).toBeTruthy();
  expect(screen.queryByText('出发')).toBeNull();
  expect(summary).toHaveBeenCalledTimes(1);
});

it('links the cover to details, the card to reading and the play button to the same resume position', async () => {
  const { api } = shelfApi();
  const onOpen = vi.fn();
  const readerHref = '/readest/reader.html?book=book';
  const { container } = render(<ShelfFeatured book={book} api={api} isCurrent={isCurrent}
    nowPlaying={null} readerHref={readerHref} listeningHref={`${readerHref}&tool=tts`} onOpen={onOpen} onSessionExpired={vi.fn()} onUnavailable={vi.fn()} />);
  await screen.findByText('出发');
  const shortcut = screen.getByRole('link', { name: `继续听书《${book.title}》` });
  expect(shortcut.querySelector('svg.lucide-play')).toBeTruthy();
  const cover = screen.getByRole('link', { name: `查看《${book.title}》详情` });
  expect(cover.getAttribute('href')).toBe('#book/book');
  expect(cover.querySelector('[aria-hidden]')).toBeTruthy();
  expect(container.querySelectorAll('a a')).toHaveLength(0);
  expect(screen.queryByText('详情')).toBeNull();
  for (const link of [screen.getByRole('link', { name: book.title }), shortcut]) {
    expect(link.getAttribute('href')).toBe(link === shortcut ? readerHref + '&tool=tts' : readerHref);
    link.addEventListener('click', event => event.preventDefault(), { once: true });
    onOpen.mockClear();
    fireEvent.click(link);
    expect(onOpen).toHaveBeenCalledTimes(1);
  }
});

it.each([true, false])('toggles the featured player and keeps the original reading link (playing=%s)', async playing => {
  const { api } = shelfApi();
  const onOpen = vi.fn();
  const readerHref = '/readest/reader.html?book=book';
  const nowPlaying = { bookId: book.id, title: book.title, chapter: '到达', chapterOrdinal: 2, playing };
  const toggle = vi.fn();
  window.addEventListener('pbs:toggle-playback', toggle);
  try {
    render(<ShelfFeatured book={book} api={api} isCurrent={isCurrent}
      nowPlaying={nowPlaying} readerHref={readerHref} listeningHref={`${readerHref}&tool=tts`}
      onOpen={onOpen} onSessionExpired={vi.fn()} onUnavailable={vi.fn()} />);
    await waitFor(() => expect(screen.getByRole('img', { name: '到达，全书约 50%' })).toBeTruthy());
    expect(screen.getByRole('link', { name: `查看《${book.title}》详情` }).getAttribute('href'))
      .toBe(`#book/${encodeURIComponent(book.id)}`);
    const button = screen.getByRole('button', { name: `${playing ? '暂停' : '继续'}《${book.title}》朗读` });
    expect(button.querySelector(`svg.lucide-${playing ? 'pause' : 'play'}[aria-hidden="true"]`)).toBeTruthy();
    fireEvent.click(button);
    expect(toggle).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ detail: book.id }));
    expect(onOpen).not.toHaveBeenCalled();
    const link = screen.getByRole('link', { name: book.title });
    expect(link.getAttribute('href')).toBe(readerHref);
    link.addEventListener('click', event => event.preventDefault(), { once: true });
    fireEvent.click(link);
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(toggle).toHaveBeenCalledTimes(1);
  } finally {
    window.removeEventListener('pbs:toggle-playback', toggle);
  }
});

it('uses one position for both modes and only follows live playback of this book', () => {
  const { api, summary } = shelfApi();
  const saved = { ...book, progress: {
    chapter_count: 4,
    reading: { chapter: 2, title: '出发', fraction: 0.42, updated_at: '' },
  } };
  const props = { book: saved, api, isCurrent, onOpen: vi.fn(), onSessionExpired: vi.fn(), onUnavailable: vi.fn(),
    readerHref: '/reader', listeningHref: '/reader?tool=tts' };
  const { rerender } = render(<ShelfFeatured {...props} nowPlaying={null} />);
  expect(screen.getByRole('img', { name: '出发，全书 42%' }).firstElementChild?.getAttribute('style')).toContain('42%');
  expect(screen.getAllByRole('img')).toHaveLength(1);
  expect(screen.getByRole('link', { name: `继续听书《${book.title}》` }).getAttribute('href')).toBe(props.listeningHref);
  expect(summary).not.toHaveBeenCalled();
  const live = { bookId: 'other', title: '另一本', chapter: '终章', chapterOrdinal: 4, playing: true };
  rerender(<ShelfFeatured {...props} nowPlaying={live} />);
  expect(screen.getByText('出发')).toBeTruthy();
  rerender(<ShelfFeatured {...props} nowPlaying={{ ...live, bookId: book.id }} />);
  expect(screen.getByText('终章')).toBeTruthy();
  expect(screen.getByRole('img', { name: '终章，全书约 75%' }).firstElementChild?.getAttribute('style')).toContain('75%');
  expect(screen.getAllByRole('img')).toHaveLength(1);
});

it('does not draw progress tracks for missing positions', async () => {
  const { api, summary } = shelfApi();
  summary.mockResolvedValue({ chapter_count: 2, chapter: null, title: null });
  const empty = book;
  render(<ShelfFeatured book={empty} api={api} isCurrent={isCurrent} nowPlaying={null}
    readerHref='/reader' listeningHref='/reader?tool=tts' onOpen={vi.fn()} onSessionExpired={vi.fn()} onUnavailable={vi.fn()} />);
  await waitFor(() => expect(summary).toHaveBeenCalledTimes(1));
  expect(screen.queryByRole('img')).toBeNull();
});

it('opens the detail directory by default and keeps the listening chapter selected', async () => {
  const { api, summary, toc } = shelfApi();
  const nowPlaying = { bookId: book.id, title: book.title, chapter: '到达', chapterOrdinal: 2, playing: false };
  render(<ShelfBookDetail bookId={book.id} api={api} isCurrent={isCurrent} readerHref='/reader' nowPlaying={nowPlaying} />);
  await screen.findByText('2 章可读');
  expect(screen.getByTestId('shelf-book-current-chapter').textContent).toBe('已暂停在 到达');
  expect(screen.getByRole('link', { name: '回到原文' })).toBeTruthy();
  expect(summary).toHaveBeenCalledTimes(1);
  expect(toc).toHaveBeenCalledTimes(1);
  const chapter = await screen.findByText('到达', { exact: true });
  expect(chapter.closest('li')?.getAttribute('aria-current')).toBe('location');
  expect(chapter.getAttribute('href')).toBe('/reader?chapter=2');
  fireEvent.click(screen.getByRole('button', { name: '收起目录' }));
  fireEvent.click(screen.getByRole('button', { name: '展开目录' }));
  await screen.findByText('到达', { exact: true });
  expect(toc).toHaveBeenCalledTimes(1);
});

it('keeps opening available on a transient summary failure and hides details when the directory loses access', async () => {
  const { api, summary, toc } = shelfApi();
  summary.mockRejectedValue(new ApiError(503, 'unavailable'));
  const directory = Promise.withResolvers<ChapterRef[]>();
  toc.mockReturnValue(directory.promise);
  const onUnavailable = vi.fn();
  render(<ShelfBookDetail bookId={book.id} api={api} isCurrent={isCurrent} readerHref='/reader' onUnavailable={onUnavailable} />);
  await screen.findByRole('heading', { name: book.title });
  expect(screen.getByRole('link', { name: '阅读' })).toBeTruthy();
  directory.reject(new ApiError(403, 'forbidden'));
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
