import { Button } from '@headlessui/react';
import { Pause, Play } from 'lucide-react';
import { useEffect, useEffectEvent, useMemo, useState } from 'react';
import { ApiError, type Book, type PrivateBookshelfApi, type Session } from '@/services/privateBookshelf';
import { type NowPlaying } from '@/services/privateBookshelf/playbackNavigation';
import { ShelfBookCover, type ShelfCoverLoader } from './ShelfBookCover';
import s from './Shelf.module.css';
import styles from './ShelfFeatured.module.css';

type Props = {
  book: Book;
  api: PrivateBookshelfApi;
  loadCover?: ShelfCoverLoader;
  nowPlaying: NowPlaying | null;
  isCurrent: () => Session | null;
  readerHref: string;
  listeningHref: string;
  onOpen: () => void;
  onSessionExpired: () => void;
  onUnavailable: (id: string) => void;
};

type Resume = Awaited<ReturnType<PrivateBookshelfApi['resumeBook']>>;

// Chapter ordinals locate the beginning of a chapter. Only a saved book
// fraction can describe exact reading progress within it.
function chapterFraction(chapter: number | null | undefined, count: number) {
  return chapter != null && chapter >= 1 && chapter <= count ? (chapter - 1) / count : null;
}

export function ShelfFeatured({ book, api, loadCover, nowPlaying, readerHref, listeningHref, isCurrent, onOpen, onSessionExpired, onUnavailable }: Props) {
  const hasProgress = book.progress !== undefined;
  const request = useMemo(() => ({ api, id: book.id, isCurrent, hasProgress }), [api, book.id, isCurrent, hasProgress]);
  const [result, setResult] = useState<{ request: typeof request; summary: Resume | null }>();
  const reportAccess = useEffectEvent((status: number, id: string) => {
    if (status === 401) onSessionExpired();
    else onUnavailable(id);
  });
  useEffect(() => {
    if (request.hasProgress || !request.isCurrent()) return;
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
  const live = nowPlaying?.bookId === book.id ? nowPlaying : null;
  const reading = hasProgress ? book.progress?.reading : summary;
  const count = book.progress?.chapter_count ?? summary?.chapter_count ?? 0;
  const ordinal = live?.chapterOrdinal ?? reading?.chapter;
  const chapter = live?.chapter || (ordinal === reading?.chapter ? reading?.title : null)
    || (ordinal ? `第 ${ordinal} 章` : book.author);
  const tag = live ? (live.playing ? '正在听' : '已暂停') : ordinal ? '继续阅读' : '最近阅读';
  const saved = book.progress?.reading;
  const exact = saved?.chapter === ordinal ? saved?.fraction : null;
  const start = chapterFraction(ordinal, count);
  const within = live?.chapterFraction;
  const fraction = start != null && within != null && Number.isFinite(within)
    ? start + Math.min(1, Math.max(0, within)) / count
    : exact != null && Number.isFinite(exact) && exact >= 0 && exact <= 1 ? exact : start;
  return <section className={`${s['featured']} ${styles['card']}`} aria-labelledby='continue-heading'>
    <a className={s['coverLink']} href={`#book/${encodeURIComponent(book.id)}`} aria-label={`查看《${book.title}》详情`}>
      <ShelfBookCover bookId={book.id} title={book.title} loadCover={book.has_cover ? loadCover : undefined} />
    </a>
    <a className='book-link' href={readerHref} aria-label={book.title} aria-describedby='recent-position' onClick={onOpen}>
      <span className={s['label']}>
        <span className={s['featuredTag']} id='continue-heading'>{tag}</span>
        <strong>{book.title}</strong>
        <span className={s['featuredChapter']} id='recent-position'>{chapter}</span>
        {fraction != null && <span className={s['progressTrack']} role='img'
          aria-label={`${chapter}，${within == null && fraction === exact ? '全书' : '全书约'} ${Math.round(fraction * 100)}%`}>
          <span className={s['progressFill']} style={{ width: `${fraction * 100}%` }} />
        </span>}
      </span>
    </a>
      {live
        ? <Button className={s['featuredPlay']} data-playing={live.playing || undefined}
            aria-label={`${live.playing ? '暂停' : '继续'}《${book.title}》朗读`} onClick={() => {
              if (isCurrent()) window.dispatchEvent(new CustomEvent('pbs:toggle-playback', { detail: book.id }));
            }}>
            {live.playing ? <Pause size={20} fill='currentColor' aria-hidden='true' /> : <Play size={20} fill='currentColor' aria-hidden='true' />}
          </Button>
        : <a className={s['featuredPlay']} href={listeningHref} data-shelf-play=''
            aria-label={`继续听书《${book.title}》`} onClick={onOpen}>
            <Play size={22} fill='currentColor' aria-hidden='true' />
          </a>}
  </section>;
}
