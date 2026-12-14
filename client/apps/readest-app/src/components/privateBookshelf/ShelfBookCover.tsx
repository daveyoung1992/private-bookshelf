import { useEffect, useRef, useState } from 'react';
import { LuBookOpen } from 'react-icons/lu';

export type ShelfCoverLoader = (bookId: string, signal: AbortSignal) => Promise<Blob | null>;

type LoadedCover = { bookId: string; loader: ShelfCoverLoader; url: string };

export function ShelfBookCover({ bookId, loadCover }: { bookId: string; loadCover?: ShelfCoverLoader }) {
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
  return (
    <span className='cover' ref={placeholder} aria-hidden='true'>
      {image ? (
        // The authenticated object URL is already local to this browser.
        // eslint-disable-next-line @next/next/no-img-element
        <img src={image.url} alt='' decoding='async' onError={() => {
          URL.revokeObjectURL(image.url);
          setLoaded((current) => current === image ? null : current);
        }} />
      ) : <LuBookOpen size={20} />}
      <style jsx>{`
        .cover {
          position: relative;
          display: grid;
          place-items: center;
          width: 3.5rem;
          aspect-ratio: 2 / 3;
          overflow: hidden;
          border-radius: 5px;
          color: #476856;
          background: linear-gradient(90deg, #bdc9b9 0 4px, #e1e8dc 4px);
        }
        img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain; }
      `}</style>
    </span>
  );
}
