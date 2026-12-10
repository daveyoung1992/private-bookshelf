/**
 * Foliate rendering of server-provided chapter text — NEW CODE, not upstream.
 *
 * The server returns plain chapter text (there is no EPUB file endpoint). To
 * reuse the vendored foliate-js renderer without touching upstream's
 * ReaderContent / readerStore / AppService chain, this component:
 *
 *   1. joins chapter titles + text into one TXT string;
 *   2. converts it to an in-memory EPUB via upstream's TxtToEpubConverter;
 *   3. opens that EPUB via upstream's DocumentLoader -> BookDoc;
 *   4. mounts the `foliate-view` custom element and calls open(bookDoc).
 *
 * All heavy imports are dynamic inside useEffect: `foliate-js/view.js` calls
 * customElements.define at module scope and would break Next.js static
 * prerendering (no HTMLElement on the server). Failures are reported to the
 * parent, which falls back to plain-text rendering.
 */
import React, { useEffect, useRef, useState } from 'react';

export type FoliateChapter = {
  title: string;
  text: string;
};

export type ChapterFoliateViewProps = {
  chapters: FoliateChapter[];
  bookTitle: string;
  author?: string;
  language?: string;
  onReady?: () => void;
  onError?: (message: string) => void;
};

type FoliateViewElement = HTMLElement & {
  open: (book: unknown) => Promise<void>;
  init: (options: { lastLocation?: string; showTextStart?: boolean }) => Promise<void>;
  close: () => void;
  goTo: (target: number | string) => Promise<void> | void;
  next: () => Promise<void> | void;
  prev: () => Promise<void> | void;
};

/** Build a TXT whose chapter headings are recognized by TxtToEpubConverter. */
export function buildFoliateTxt(chapters: FoliateChapter[], bookTitle: string): string {
  const header = `《${bookTitle.replace(/[《》]/g, '')}》\n\n`;
  const body = chapters
    .map((chapter, index) => {
      const title = chapter.title.trim() || `第${index + 1}章`;
      return `${title}\n\n${chapter.text.trim()}\n`;
    })
    .join('\n\n');
  return `${header}${body}`;
}

export function ChapterFoliateView({
  chapters, bookTitle, author, language = 'zh', onReady, onError,
}: ChapterFoliateViewProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<FoliateViewElement | null>(null);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [message, setMessage] = useState('');

  useEffect(() => {
    let cancelled = false;
    let mountedView: FoliateViewElement | null = null;

    const fail = (reason: string) => {
      if (cancelled) return;
      setStatus('error');
      setMessage(reason);
      onError?.(reason);
    };

    const render = async () => {
      if (!hostRef.current || chapters.length === 0) {
        fail('没有可渲染的章节');
        return;
      }
      try {
        // Dynamic imports: never evaluated during static export prerender.
        const [{ TxtToEpubConverter }, { DocumentLoader }, viewModule] = await Promise.all([
          import('@/utils/txt'),
          import('@/libs/document'),
          import('foliate-js/view.js'),
        ]);
        if (cancelled) return;
        void viewModule; // registers the <foliate-view> custom element

        const txt = buildFoliateTxt(chapters, bookTitle);
        const txtFile = new File([txt], `${bookTitle}.txt`, { type: 'text/plain;charset=utf-8' });
        const conversion = await new TxtToEpubConverter().convert({
          file: txtFile,
          author,
          language,
        });
        if (cancelled) return;

        const { book } = await new DocumentLoader(conversion.file).open();
        if (cancelled || !book) {
          fail('无法解析内存 EPUB');
          return;
        }

        const view = document.createElement('foliate-view') as FoliateViewElement;
        view.style.width = '100%';
        view.style.height = '100%';
        view.style.display = 'block';
        hostRef.current.replaceChildren(view);
        mountedView = view;
        viewRef.current = view;
        await view.open(book);
        await view.init({ lastLocation: undefined, showTextStart: true });
        if (cancelled) return;
        setStatus('ready');
        onReady?.();
      } catch (error) {
        fail(error instanceof Error ? error.message : '分页阅读初始化失败');
      }
    };

    void render();
    return () => {
      cancelled = true;
      try {
        mountedView?.close();
      } catch {
        // best-effort cleanup
      }
      if (viewRef.current === mountedView) viewRef.current = null;
      if (hostRef.current) hostRef.current.replaceChildren();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookTitle, author, language, chapters]);

  return (
    <div style={styles.wrapper}>
      {status !== 'ready' && (
        <div style={styles.overlay}>
          {status === 'loading' ? '正在生成分页阅读视图…' : `分页阅读不可用：${message}（可切回纯文本）`}
        </div>
      )}
      <div ref={hostRef} data-testid='foliate-view-host' style={styles.host} />
    </div>
  );
}

const styles = {
  wrapper: { position: 'relative', minHeight: 420, border: '1px solid #e5e7eb', borderRadius: 8, overflow: 'hidden' },
  host: { width: '100%', height: '70vh', minHeight: 420 },
  overlay: {
    position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center',
    background: '#f9fafb', color: '#6b7280', fontSize: 14, zIndex: 1, pointerEvents: 'none', padding: 16,
    textAlign: 'center',
  },
} satisfies Record<string, React.CSSProperties>;
