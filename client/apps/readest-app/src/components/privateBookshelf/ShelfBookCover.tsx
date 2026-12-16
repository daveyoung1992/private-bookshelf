import { useEffect, useRef, useState } from 'react';
import { BookOpen } from 'lucide-react';
import s from './Shelf.module.css';

const colors = ['#367572', '#665a42', '#405677', '#995338', '#6b5f82'];

export type ShelfCoverLoader = (bookId: string, signal: AbortSignal) => Promise<Blob | null>;

type LoadedCover = { bookId: string; loader: ShelfCoverLoader; url: string };

export function ShelfBookCover({ bookId, title, loadCover }: { bookId: string; title?: string; loadCover?: ShelfCoverLoader }) {
  const placeholder = useRef<HTMLSpanElement>(null);
  const [loaded, setLoaded] = useState<LoadedCover | null>(null);

  useEffect(() => {
    if (!loadCover || !placeholder.current) return;
    const controller = new AbortController();
    const { signal } = controller;
    let url: string | undefined;
    let observer: IntersectionObserver | undefined;

    const load = () => {
      observer?.disconnect();
      if (signal.aborted) return;
      void loadCover(bookId, signal).then((blob) => {
        if (!blob || signal.aborted) return;
        url = URL.createObjectURL(blob);
        setLoaded({ bookId, loader: loadCover, url });
      }).catch(() => {
        // Network and access failures leave the placeholder visible.
      });
    };

    if (typeof IntersectionObserver === 'undefined') {
      load();
    } else {
      observer = new IntersectionObserver((entries) => {
        if (entries.some((entry) => entry.isIntersecting)) load();
      }, { rootMargin: '160px' });
      observer.observe(placeholder.current);
    }

    return () => {
      observer?.disconnect();
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [bookId, loadCover]);

  const image = loaded?.bookId === bookId && loaded.loader === loadCover ? loaded : null;
  const tone = Array.from(bookId).reduce((n, c) => (n * 31 + c.charCodeAt(0)) % colors.length, 0);
  return (
    <span className={s['cover']} ref={placeholder} aria-hidden='true' style={{ backgroundColor: colors[tone] }}>
      {image ? (
        // The authenticated object URL is already local to this browser.
        // eslint-disable-next-line @next/next/no-img-element
        <img src={image.url} alt='' decoding='async' onError={() => {
          URL.revokeObjectURL(image.url);
          setLoaded((current) => current === image ? null : current);
        }} />
      ) : title ? <span>{title}</span> : <BookOpen size={20} />}
    </span>
  );
}
