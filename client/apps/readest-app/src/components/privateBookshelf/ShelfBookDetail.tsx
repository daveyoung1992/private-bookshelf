import { Button, Disclosure, DisclosureButton, DisclosurePanel } from '@headlessui/react';
import { BookOpen, ChevronDown, Headphones, List, RefreshCw, Users } from 'lucide-react';
import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ShelfBookCover, type ShelfCoverLoader } from './ShelfBookCover';
import { ApiError, type PrivateBookshelfApi } from '@/services/privateBookshelf/api';
import type { NowPlaying } from '@/services/privateBookshelf/playbackNavigation';
import type { Session } from '@/services/privateBookshelf/session';
import type { Book, ChapterRef } from '@/services/privateBookshelf/types';
import s from './Shelf.module.css';

type ShelfBookDetailProps = {
  bookId: string;
  api: PrivateBookshelfApi;
  loadCover?: ShelfCoverLoader;
  readerHref: string;
  nowPlaying?: NowPlaying | null;
  isCurrent: () => Session | null;
  onOpen?: () => void;
  onCharacters?: (chapterIndex: number) => void;
  onReadyChange?: (book: Book | undefined) => void;
  onSessionExpired?: () => void;
  onUnavailable?: (id: string) => void;
};

type Resume = Awaited<ReturnType<PrivateBookshelfApi['resumeBook']>>;
type AccessFailure = 'unavailable' | 'expired';
type DetailResult = { status: 'ready'; book: Book } | { status: AccessFailure | 'error' };

function accessFailure(error: unknown) {
  if (!(error instanceof ApiError)) return undefined;
  if (error.status === 401) return 'expired';
  if (error.status === 403 || error.status === 404) return 'unavailable';
  return undefined;
}

export function ShelfBookDetail({
  bookId, api, loadCover, readerHref, nowPlaying, isCurrent,
  onOpen, onSessionExpired, onUnavailable, onCharacters, onReadyChange,
}: ShelfBookDetailProps) {
  const [attempt, setAttempt] = useState(0);
  const request = useMemo(() => ({ api, bookId, isCurrent, attempt }), [api, bookId, isCurrent, attempt]);
  const [resolved, setResolved] = useState<{ request: typeof request; result: DetailResult }>();
  const [resume, setResume] = useState<{ request: typeof request; summary: Resume }>();
  const heading = useRef<HTMLHeadingElement>(null);
  const notifyAccess = useEffectEvent((status: AccessFailure) => {
    if (status === 'expired') onSessionExpired?.();
    else onUnavailable?.(bookId);
  });
  const result = resolved?.request === request ? resolved.result : undefined;
  const summary = resume?.request === request ? resume.summary : undefined;
  const status = result?.status ?? 'loading';
  const book = result?.status === 'ready' ? result.book : undefined;

  // The shelf list can be stale. Only expose tools while this detail request grants access.
  useLayoutEffect(() => {
    if (!book) return;
    onReadyChange?.(book);
    return () => onReadyChange?.(undefined);
  }, [book, onReadyChange]);

  useEffect(() => {
    if (!request.isCurrent()) return;
    const controller = new AbortController();
    const { signal } = controller;
    const { api, bookId } = request;
    const active = () => !signal.aborted && request.isCurrent();
    const fail = (status: AccessFailure | 'error') => {
      if (!active()) return;
      setResolved({ request, result: { status } });
      // A pending resume request can still report a definitive access failure.
      if (status !== 'error') controller.abort();
    };

    void api.book(bookId, signal).then((book) => {
      if (active()) setResolved({ request, result: { status: 'ready', book } });
    }).catch((error: unknown) => fail(accessFailure(error) ?? 'error'));
    void api.resumeBook(bookId, signal).then((summary) => {
      if (active()) setResume({ request, summary });
    }).catch((error: unknown) => {
      const status = accessFailure(error);
      if (status) fail(status);
    });
    return () => controller.abort();
  }, [request]);

  useEffect(() => {
    if (status === 'expired' || status === 'unavailable') notifyAccess(status);
  }, [status, request]);

  useEffect(() => {
    if (status === 'ready' && document.activeElement === document.body) {
      heading.current?.focus({ preventScroll: true });
    }
  }, [status]);

  const savedOrdinal = summary?.chapter;
  const savedTitle = savedOrdinal == null ? '' : summary?.title || `第 ${savedOrdinal} 章`;
  const listeningTitle = nowPlaying?.chapter;
  const currentOrdinal = nowPlaying?.chapterOrdinal ?? savedOrdinal;
  const listenHref = readerHref + '&tool=tts';
  const openLabel = nowPlaying ? '回到原文' : summary?.chapter === null ? '开始阅读'
    : savedTitle ? '继续阅读' : '阅读';

  return (
    <div data-testid='shelf-book-detail' data-state={status}>
      {status === 'loading' && <p role='status'>正在读取书籍详情…</p>}
      {status === 'expired' && <p role='alert'>登录已过期，请重新登录。</p>}
      {status === 'unavailable' && <p role='alert'>此书暂不可用。</p>}
      {status === 'error' && (
        <div className={s['row']}>
          <p role='alert'>无法读取书籍详情，请稍后重试。</p>
          <Button className={s['secondary']} onClick={() => setAttempt((value) => value + 1)}>
            <RefreshCw size={16} />重试
          </Button>
        </div>
      )}
      {book && (
        <article className={s['detail']}>
          <div className={s['intro']}>
            <ShelfBookCover bookId={bookId} title={book.title} loadCover={book.has_cover ? loadCover : undefined} />
            <div>
              <h2 ref={heading} tabIndex={-1}>{book.title}</h2>
              {book.author && <p>{book.author}</p>}
              <div className={s['introStats']}>
                {summary && <div>共 {summary.chapter_count} 章{book.category_name ? ` · ${book.category_name}` : ''}</div>}
                <div data-testid='shelf-book-current-chapter'>
                  {listeningTitle ? `${nowPlaying?.playing ? '正在听' : '已暂停在'} ${listeningTitle}`
                    : savedTitle ? `上次读到 ${savedTitle}` : '尚未开始阅读'}
                </div>
              </div>
            </div>
          </div>
          <div className={`${s['actions']} ${s['detailActions']}`}>
            <a className={s['primary']} data-testid='shelf-book-open' href={readerHref} onClick={onOpen}>
              <BookOpen size={20} />{openLabel}
            </a>
            <a className={s['secondary']} href={listenHref} onClick={onOpen}>
              <Headphones size={20} />{!nowPlaying && savedOrdinal ? '继续听书' : '听书'}
            </a>
          </div>
          <section id='shelf-book-people' data-testid='shelf-book-people'>
            <Button className={s['peopleCard']} onClick={() => onCharacters?.(Math.max(0, (currentOrdinal ?? 1) - 1))}>
              <span className={s['peopleIcon']}><Users size={20} /></span>
              <span className={s['peopleCardText']}>
                <strong>人物</strong>
                <small>查看全本与本章人物关系</small>
              </span>
            </Button>
          </section>
          {book.summary && <section>
            <h3>简介</h3>
            <p className={s['summary']}>{book.summary}</p>
          </section>}
          <Disclosure defaultOpen as='section' id='shelf-book-toc' data-testid='shelf-book-toc'>
            {({ open }) => <ShelfBookToc readerHref={readerHref} onOpen={onOpen} open={open} api={api} bookId={bookId} isCurrent={isCurrent}
              count={summary?.chapter_count} currentOrdinal={currentOrdinal}
              onAccessFailure={status => setResolved({ request, result: { status } })} />}
          </Disclosure>
          {(book.age_min !== null || book.tags.length > 0) && <small>
            {[book.age_min !== null && `适龄 ${book.age_min} 岁及以上`, ...book.tags].filter(Boolean).join(' · ')}
          </small>}
        </article>
      )}
    </div>
  );
}

function ShelfBookToc({ open, api, bookId, isCurrent, count, currentOrdinal, onAccessFailure, readerHref, onOpen }: {
  readerHref: string;
  onOpen?: () => void;
  open: boolean;
  api: PrivateBookshelfApi;
  bookId: string;
  isCurrent: () => Session | null;
  count?: number;
  currentOrdinal?: number | null;
  onAccessFailure: (status: AccessFailure) => void;
}) {
  const [chapters, setChapters] = useState<ChapterRef[]>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const reportAccess = useEffectEvent(onAccessFailure);
  useEffect(() => {
    if (!open || chapters || !isCurrent()) return;
    const controller = new AbortController();
    const { signal } = controller;
    void api.chapters(bookId, signal).then((list) => {
      if (!signal.aborted && isCurrent()) setChapters(list);
    }).catch((error: unknown) => {
      if (signal.aborted || !isCurrent()) return;
      const status = accessFailure(error);
      if (status) reportAccess(status);
      else setFailed(true);
    });
    return () => controller.abort();
  }, [open, api, bookId, isCurrent, chapters, attempt]);

  const list = useRef<HTMLUListElement>(null);
  useEffect(() => {
    const container = list.current;
    const item = container?.querySelector<HTMLElement>('[aria-current]');
    if (!container || !item) return;
    container.scrollTop += item.getBoundingClientRect().top - container.getBoundingClientRect().top - item.offsetHeight;
  }, [open, chapters, currentOrdinal]);
  const total = chapters?.length ?? count;
  return <>
    <div className={s['row']}>
      <h3><List size={19} />目录 {total !== undefined && <small>{total} 章可读</small>}</h3>
      {(total !== 0 || open) && <DisclosureButton className={s['secondary']} onClick={() => setFailed(false)}>
        {open ? '收起目录' : '展开目录'}<ChevronDown size={16} />
      </DisclosureButton>}
    </div>
    <DisclosurePanel>
      {failed ? <div className={s['row']}>
        <p role='alert'>无法读取目录，请稍后重试。</p>
        <Button className={s['secondary']} onClick={() => {
          setFailed(false);
          setAttempt(value => value + 1);
        }}>重试</Button>
      </div> : !chapters ? <p role='status'>正在读取目录…</p> : (
        <ul ref={list} role='list' className={s['chapters']}>
          {chapters.map(chapter => <li key={chapter.id} aria-current={chapter.ordinal === currentOrdinal ? 'location' : undefined}>
            <a href={readerHref + (readerHref.includes('?') ? '&' : '?') + 'chapter=' + chapter.ordinal} onClick={onOpen}>
              {chapter.title || `第 ${chapter.ordinal} 章`}
            </a>
          </li>)}
        </ul>
      )}
    </DisclosurePanel>
  </>;
}
