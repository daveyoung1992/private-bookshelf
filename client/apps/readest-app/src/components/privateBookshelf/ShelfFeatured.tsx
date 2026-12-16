import { Button } from '@headlessui/react';
import { AudioLines, BookOpen, BookText, Headphones, History } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { Book, PrivateBookshelfApi } from '@/services/privateBookshelf';
import { expandNowPlaying, type useNowPlaying } from '@/services/privateBookshelf/playbackNavigation';
import { ShelfBookCover, type ShelfCoverLoader } from './ShelfBookCover';
import s from './Shelf.module.css';

type Props = {
  book: Book;
  api: PrivateBookshelfApi;
  loadCover?: ShelfCoverLoader;
  nowPlaying: ReturnType<typeof useNowPlaying>;
  readerHref: string;
  onOpen: () => void;
};

export function ShelfFeatured({ book, api, loadCover, nowPlaying, readerHref, onOpen }: Props) {
  const [count, setCount] = useState<number>();
  const [chapter, setChapter] = useState<string | null>();
  const listening = !!nowPlaying;
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const chapters = api.chapters(book.id, signal).catch(() => null);
    const progress = listening ? null : api.getProgress(book.id, signal).catch(() => undefined);
    void Promise.all([chapters, progress]).then(([list, saved]) => {
      if (signal.aborted) return;
      setCount(list?.length);
      setChapter(saved ? list?.find((item) => item.ordinal === saved.chapter)?.title || `第 ${saved.chapter} 章` : saved);
    });
    return () => controller.abort();
  }, [api, book.id, listening]);

  const resume = chapter === null ? '开始阅读' : chapter ? '继续阅读' : '阅读';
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
        {count !== undefined && <small>共 {count} 章</small>}
      </span>
    </a>
    <div className={s['actions']}>
      <a className={s['primary']} href={readerHref} onClick={onOpen}><BookOpen size={19} />{nowPlaying ? '回到原文' : resume}</a>
      {nowPlaying ? <Button className={s['secondary']} onClick={expandNowPlaying}><Headphones size={19} />播放器</Button> : details}
    </div>
  </section>;
}
