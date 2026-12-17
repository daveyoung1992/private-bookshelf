import { Button } from '@headlessui/react';
import { AudioLines, BookOpen, BookText, Headphones, History } from 'lucide-react';
import { useEffect, useEffectEvent, useMemo, useState } from 'react';
import { ApiError, type Book, type PrivateBookshelfApi, type Session } from '@/services/privateBookshelf';
import { expandNowPlaying, type NowPlaying } from '@/services/privateBookshelf/playbackNavigation';
import { ShelfBookCover, type ShelfCoverLoader } from './ShelfBookCover';
import s from './Shelf.module.css';

type Props = {
  book: Book;
  api: PrivateBookshelfApi;
  loadCover?: ShelfCoverLoader;
  nowPlaying: NowPlaying | null;
  isCurrent: () => Session | null;
  readerHref: string;
  onOpen: () => void;
  onSessionExpired: () => void;
  onUnavailable: (id: string) => void;
};

type Resume = Awaited<ReturnType<PrivateBookshelfApi['resumeBook']>>;

export function ShelfFeatured({ book, api, loadCover, nowPlaying, readerHref, isCurrent, onOpen, onSessionExpired, onUnavailable }: Props) {
  const request = useMemo(() => ({ api, id: book.id, isCurrent }), [api, book.id, isCurrent]);
  const [result, setResult] = useState<{ request: typeof request; summary: Resume | null }>();
  const reportAccess = useEffectEvent((status: number, id: string) => {
    if (status === 401) onSessionExpired();
    else onUnavailable(id);
  });
  useEffect(() => {
    if (!request.isCurrent()) return;
    const controller = new AbortController();
    const { signal } = controller;
    void request.api.resumeBook(request.id, signal).then((summary) => {
      if (!signal.aborted && request.isCurrent()) setResult({ request, summary });
    }).catch((error: unknown) => {
      if (signal.aborted || !request.isCurrent() || !(error instanceof ApiError) ||
          ![401, 403, 404].includes(error.status)) return;
      setResult({ request, summary: null });
      reportAccess(error.status, request.id);
    });
    return () => controller.abort();
  }, [request]);

  const summary = result?.request === request ? result.summary : undefined;
  if (summary === null) return null;
  const chapter = summary?.chapter == null ? '' : summary.title || `第 ${summary.chapter} 章`;
  const resume = chapter ? '继续阅读' : summary ? '开始阅读' : '阅读';
  const details = <a className={nowPlaying ? s['icon'] : s['secondary']} aria-label={`查看《${book.title}》详情`}
    title='详情' href={`#book/${encodeURIComponent(book.id)}`}>
    <BookText size={19} />{!nowPlaying && '详情'}
  </a>;
  return <section className={s['featured']} aria-labelledby='continue-heading'>
    <div className={s['row']}>
      <h2 id='continue-heading'>
        {nowPlaying ? <><AudioLines size={18} />{nowPlaying.playing ? '正在听' : '已暂停'}</>
          : chapter ? '继续阅读' : '最近阅读'}
      </h2>
      {nowPlaying ? details : <History size={18} aria-hidden='true' />}
    </div>
    <a className='book-link' href={readerHref} aria-label={book.title} aria-describedby='recent-position' onClick={onOpen}>
      <ShelfBookCover bookId={book.id} title={book.title} loadCover={book.has_cover ? loadCover : undefined} />
      <span className={s['label']}>
        <strong>{book.title}</strong>
        <span id='recent-position'>{nowPlaying?.chapter || chapter || book.author}</span>
        {summary && <small>共 {summary.chapter_count} 章</small>}
      </span>
    </a>
    <div className={s['actions']}>
      <a className={s['primary']} href={readerHref} onClick={onOpen}><BookOpen size={19} />{nowPlaying ? '回到原文' : resume}</a>
      {nowPlaying ? <Button className={s['secondary']} onClick={expandNowPlaying}><Headphones size={19} />播放器</Button> : details}
    </div>
  </section>;
}
