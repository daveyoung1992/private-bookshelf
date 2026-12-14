import { useEffect, useEffectEvent, useId, useMemo, useRef, useState } from 'react';
import { ShelfBookCover, type ShelfCoverLoader } from './ShelfBookCover';
import { ApiError, type PrivateBookshelfApi, type ReadingProgress } from '@/services/privateBookshelf/api';
import type { Book, ChapterRef } from '@/services/privateBookshelf/types';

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
  const [expandedRequest, setExpandedRequest] = useState<typeof request>();
  const chapterListId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const notifySessionExpired = useEffectEvent(() => onSessionExpired?.());
  const result = resolved?.request === request ? resolved.result : undefined;
  const status = result?.status ?? 'loading';
  const expanded = expandedRequest === request;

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
  const currentChapter = savedOrdinal === undefined
    ? undefined
    : ready?.chapters.find((chapter) => chapter.ordinal === savedOrdinal);

  return (
    <div className='detail' data-testid='shelf-book-detail' data-state={status}>
      <a className='back' href='#books'>返回书架</a>
      {status === 'loading' && <p role='status'>正在读取书籍详情…</p>}
      {status === 'expired' && <p role='alert'>登录已过期，请重新登录。</p>}
      {(status === 'error' || status === 'unavailable') && (
        <div className='notice'>
          <p role='alert'>{status === 'unavailable' ? '此书暂不可用。' : '无法读取书籍详情，请稍后重试。'}</p>
          <button className='detail-button' type='button' onClick={() => setAttempt((value) => value + 1)}>
            重试
          </button>
        </div>
      )}
      {result?.status === 'ready' && (
        <article className='book'>
          <div className='book-heading'>
            <ShelfBookCover bookId={bookId} loadCover={result.book.has_cover ? loadCover : undefined} />
            <div className='book-info'>
              <h2 ref={heading} tabIndex={-1}>{result.book.title}</h2>
              {result.book.author && <p>{result.book.author}</p>}
              <div className='metadata'>
                {result.book.category_name && <span>分类 {result.book.category_name}</span>}
                {result.book.age_min !== null && <span>适龄 {result.book.age_min} 岁及以上</span>}
              </div>
              {result.book.tags.length > 0 && <p className='tags'>标签 {result.book.tags.join('、')}</p>}
            </div>
          </div>
          <a className='read' data-testid='shelf-book-open' href={readerHref} onClick={() => onOpen?.()}>
            {resumeAvailable && result.progress ? '继续阅读' : '开始阅读'}
          </a>
          {result.book.summary && (
            <section className='book-section'>
              <h3>简介</h3>
              <p className='summary'>{result.book.summary}</p>
            </section>
          )}
          <section className='book-section' data-testid='shelf-book-toc'>
            <div className='toc-heading'>
              <div>
                <h3>目录</h3>
                <p className='chapter-count'>{result.chapters.length} 章可读</p>
              </div>
              {result.chapters.length > 0 && (
                <button className='detail-button' type='button' aria-expanded={expanded} aria-controls={chapterListId}
                  onClick={() => setExpandedRequest(expanded ? undefined : request)}>
                  {expanded ? '收起目录' : '展开目录'}
                </button>
              )}
            </div>
            {savedOrdinal !== undefined && (
              <p data-testid='shelf-book-current-chapter'>
                上次读到 {currentChapter?.title || `第 ${savedOrdinal} 章`}
              </p>
            )}
            <div id={chapterListId} hidden={!expanded}>
              {expanded && (
                <ul className='chapter-list' role='list'>
                  {result.chapters.map((chapter) => (
                    <li key={chapter.id} aria-current={chapter === currentChapter ? 'location' : undefined}>
                      {chapter.title || `第 ${chapter.ordinal} 章`}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </section>
        </article>
      )}
      <style jsx>{`
        .detail { display: grid; gap: 12px; min-width: 0; color: var(--ink); overflow-wrap: anywhere; }
        .detail h2, .detail h3, .detail p { margin: 0; }
        .back, .read, .detail-button {
          box-sizing: border-box;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          min-height: 44px;
          border-radius: 9px;
          font: inherit;
        }
        .back { justify-self: start; color: var(--accent); text-underline-offset: .2em; }
        .book, .notice {
          display: grid;
          gap: clamp(16px, 4vw, 24px);
          padding: clamp(16px, 4vw, 28px);
          border: 1px solid var(--line);
          border-radius: 16px;
          background: var(--paper);
        }
        .notice { justify-items: start; }
        .book-heading {
          display: grid;
          grid-template-columns: auto minmax(0, 1fr);
          align-items: start;
          gap: clamp(12px, 4vw, 24px);
        }
        .book-heading :global(.cover) { width: clamp(4.5rem, 20vw, 9rem); }
        .book-info { display: grid; gap: 6px; }
        .book-info h2 { font-size: clamp(1.35rem, 4vw, 2rem); line-height: 1.25; }
        .metadata { display: flex; flex-wrap: wrap; gap: 3px 12px; }
        .metadata:empty { display: none; }
        .metadata, .tags, .chapter-count { color: var(--muted); font-size: .875rem; }
        .read {
          justify-self: start;
          padding: 8px 16px;
          background: var(--accent);
          color: #fff;
          font-weight: 600;
          text-decoration: none;
        }
        .read:hover { text-decoration: underline; text-underline-offset: .2em; }
        .book-section { display: grid; gap: 8px; border-top: 1px solid var(--line); padding-top: 16px; }
        .book-section h3 { font-size: 1rem; }
        .summary { white-space: pre-wrap; }
        .toc-heading { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
        .detail-button {
          padding: 8px 12px;
          border: 1px solid var(--line);
          background: var(--paper);
          color: var(--accent);
          cursor: pointer;
        }
        .detail-button:hover { background: var(--wash); }
        .back:focus-visible, .read:focus-visible, .detail-button:focus-visible {
          outline: 2px solid var(--accent);
          outline-offset: 2px;
        }
        .chapter-list { list-style: none; padding: 0; margin: 0; border-top: 1px solid var(--line); }
        .chapter-list li { padding: 8px 12px; border-bottom: 1px solid var(--line); }
        .chapter-list li[aria-current] { background: var(--wash); color: var(--accent); font-weight: 600; }
      `}</style>
    </div>
  );
}
