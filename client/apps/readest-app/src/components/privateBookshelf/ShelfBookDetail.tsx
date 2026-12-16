import { Button, Disclosure, DisclosureButton, DisclosurePanel } from '@headlessui/react';
import { BookOpen, ChevronDown, List, RefreshCw } from 'lucide-react';
import { useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import { ShelfBookCover, type ShelfCoverLoader } from './ShelfBookCover';
import { ApiError, type PrivateBookshelfApi, type ReadingProgress } from '@/services/privateBookshelf/api';
import type { Book, ChapterRef } from '@/services/privateBookshelf/types';
import s from './Shelf.module.css';

type ShelfBookDetailProps = {
  bookId: string;
  api: PrivateBookshelfApi;
  loadCover?: ShelfCoverLoader;
  readerHref: string;
  resumeAvailable?: boolean;
  onOpen?: () => void;
  onSessionExpired?: () => void;
};

type DetailResult =
  | { status: 'ready'; book: Book; chapters: ChapterRef[]; progress: ReadingProgress | null }
  | { status: 'unavailable' | 'expired' | 'error' };

function accessFailure(error: unknown) {
  if (!(error instanceof ApiError)) return undefined;
  if (error.status === 401) return 'expired';
  if (error.status === 403 || error.status === 404) return 'unavailable';
  return undefined;
}

export function ShelfBookDetail({
  bookId, api, loadCover, readerHref, resumeAvailable = true, onOpen, onSessionExpired,
}: ShelfBookDetailProps) {
  const [attempt, setAttempt] = useState(0);
  const request = useMemo(() => ({ api, bookId, attempt }), [api, bookId, attempt]);
  const [resolved, setResolved] = useState<{ request: typeof request; result: DetailResult }>();
  const heading = useRef<HTMLHeadingElement>(null);
  const notifySessionExpired = useEffectEvent(() => onSessionExpired?.());
  const result = resolved?.request === request ? resolved.result : undefined;
  const status = result?.status ?? 'loading';

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const { api, bookId } = request;

    async function loadDetail() {
      try {
        const book = await api.book(bookId, signal);
        if (signal.aborted) return;
        const [chapters, progress] = await Promise.all([
          api.chapters(bookId, signal),
          api.getProgress(bookId, signal),
        ]);
        if (!signal.aborted) {
          setResolved({ request, result: { status: 'ready', book, chapters, progress } });
        }
      } catch (error) {
        if (signal.aborted) return;
        setResolved({ request, result: { status: accessFailure(error) ?? 'error' } });
        controller.abort();
      }
    }

    void loadDetail();
    return () => controller.abort();
  }, [request]);

  useEffect(() => {
    if (status === 'expired') notifySessionExpired();
  }, [status]);

  useEffect(() => {
    if (status === 'ready' && document.activeElement === document.body) {
      heading.current?.focus({ preventScroll: true });
    }
  }, [status]);

  const ready = result?.status === 'ready' ? result : undefined;
  const savedOrdinal = ready?.progress?.chapter;
  const currentChapter = ready?.chapters.find((chapter) => chapter.ordinal === savedOrdinal);
  const book = ready?.book;

  return (
    <div data-testid='shelf-book-detail' data-state={status}>
      {status === 'loading' && <p role='status'>正在读取书籍详情…</p>}
      {status === 'expired' && <p role='alert'>登录已过期，请重新登录。</p>}
      {(status === 'error' || status === 'unavailable') && (
        <div className={s['row']}>
          <p role='alert'>{status === 'unavailable' ? '此书暂不可用。' : '无法读取书籍详情，请稍后重试。'}</p>
          <Button className={s['secondary']} onClick={() => setAttempt((value) => value + 1)}>
            <RefreshCw size={16} />重试
          </Button>
        </div>
      )}
      {book && ready && (
        <article className={s['detail']}>
          <div className={s['intro']}>
            <ShelfBookCover bookId={bookId} title={book.title} loadCover={book.has_cover ? loadCover : undefined} />
            <div>
              <h2 ref={heading} tabIndex={-1}>{book.title}</h2>
              {book.author && <p>{book.author}</p>}
              {book.category_name && <small>分类 {book.category_name}</small>}
              {book.age_min !== null && <small>适龄 {book.age_min} 岁及以上</small>}
              {book.tags.length > 0 && <small>标签 {book.tags.join('、')}</small>}
            </div>
          </div>
          {savedOrdinal !== undefined && <p data-testid='shelf-book-current-chapter'>
            上次读到 {currentChapter?.title || `第 ${savedOrdinal} 章`}
          </p>}
          <a className={s['primary']} data-testid='shelf-book-open' href={readerHref} onClick={onOpen}>
            <BookOpen size={19} />{resumeAvailable && ready.progress ? '继续阅读' : '开始阅读'}
          </a>
          {book.summary && <section>
            <h3>简介</h3>
            <p className={s['summary']}>{book.summary}</p>
          </section>}
          <Disclosure as='section' data-testid='shelf-book-toc'>
            {({ open }) => <>
              <div className={s['row']}>
                <h3><List size={19} />目录 <small>{ready.chapters.length} 章可读</small></h3>
                {ready.chapters.length > 0 && <DisclosureButton className={s['secondary']}>
                  {open ? '收起目录' : '展开目录'}<ChevronDown size={16} />
                </DisclosureButton>}
              </div>
              <DisclosurePanel as='ul' role='list' className={s['chapters']}>
                {ready.chapters.map((chapter) => (
                  <li key={chapter.id} aria-current={chapter === currentChapter ? 'location' : undefined}>
                    {chapter.title || `第 ${chapter.ordinal} 章`}
                  </li>
                ))}
              </DisclosurePanel>
            </>}
          </Disclosure>
        </article>
      )}
    </div>
  );
}
