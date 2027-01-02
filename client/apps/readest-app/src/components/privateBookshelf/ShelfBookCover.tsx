import { useEffect, useMemo, useRef, useState } from 'react';
import { BookOpen } from 'lucide-react';
import s from './Shelf.module.css';

const colors = ['#367572', '#665a42', '#405677', '#995338', '#6b5f82'];

export type ShelfCoverLoader = ((bookId: string, signal: AbortSignal) => Promise<Blob | null>) & {
  requestScope?: string;
};

export function scopeShelfCover<T extends ShelfCoverLoader>(load: T, baseUrl?: string, loginId?: string): T {
  return baseUrl && loginId ? Object.assign(load, { requestScope: JSON.stringify([baseUrl, loginId]) }) : load;
}

type CoverRequest = {
  controller: AbortController;
  result: Promise<Blob | null>;
  subscribers: number;
};

const inFlight = new WeakMap<ShelfCoverLoader, Map<string, CoverRequest>>();
const scopedInFlight = new Map<string, Map<string, CoverRequest>>();

function subscribeCover(loader: ShelfCoverLoader, bookId: string) {
  const scope = loader.requestScope;
  const requests = (scope ? scopedInFlight.get(scope) : inFlight.get(loader)) ?? new Map<string, CoverRequest>();
  if (scope) scopedInFlight.set(scope, requests);
  else inFlight.set(loader, requests);

  const remove = (controller: AbortController) => {
    if (requests.get(bookId)?.controller !== controller) return;
    requests.delete(bookId);
    if (scope && requests.size === 0) scopedInFlight.delete(scope);
  };
  let request = requests.get(bookId);
  if (!request) {
    const controller = new AbortController();
    const result = Promise.resolve().then(() => {
      controller.signal.throwIfAborted();
      return loader(bookId, controller.signal);
    }).finally(() => remove(controller));
    request = { controller, result, subscribers: 0 };
    requests.set(bookId, request);
  }
  const shared = request;
  shared.subscribers++;
  return {
    result: shared.result,
    release() {
      if (--shared.subscribers === 0 && requests.get(bookId) === shared) {
        remove(shared.controller);
        shared.controller.abort();
      }
    },
  };
}

export function ShelfBookCover({ bookId, title, loadCover, naturalRatio }: { bookId: string; title?: string; loadCover?: ShelfCoverLoader; naturalRatio?: boolean }) {
  const placeholder = useRef<HTMLSpanElement>(null);
  const request = useMemo(() => ({ bookId, loadCover }), [bookId, loadCover]);
  const [loaded, setLoaded] = useState<{ request: typeof request; url: string; release: () => void }>();

  useEffect(() => {
    const { bookId, loadCover } = request;
    if (!loadCover || !placeholder.current) return;
    let active = true;
    let url: string | undefined;
    let observer: IntersectionObserver | undefined;
    let subscription: ReturnType<typeof subscribeCover> | undefined;

    const releaseUrl = () => {
      if (url) URL.revokeObjectURL(url);
      url = undefined;
    };
    const load = () => {
      observer?.disconnect();
      if (!active || subscription) return;
      subscription = subscribeCover(loadCover, bookId);
      void subscription.result.then((blob) => {
        if (!blob || !active) return;
        url = URL.createObjectURL(blob);
        setLoaded({ request, url, release: releaseUrl });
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
      active = false;
      subscription?.release();
      releaseUrl();
    };
  }, [request]);

  const image = loaded?.request === request ? loaded : null;
  const tone = Array.from(bookId).reduce((n, c) => (n * 31 + c.charCodeAt(0)) % colors.length, 0);
  return (
    <span className={s['cover']} ref={placeholder} aria-hidden='true' style={{ backgroundColor: colors[tone] }}>
      {image ? (
        // The authenticated object URL is already local to this browser.
        // eslint-disable-next-line @next/next/no-img-element
        <img src={image.url} alt='' decoding='async' onLoad={naturalRatio ? ({ currentTarget }) => {
          placeholder.current?.style.setProperty('--cover-ratio', String(currentTarget.naturalWidth / currentTarget.naturalHeight));
        } : undefined} onError={() => {
          image.release();
          setLoaded((current) => current === image ? undefined : current);
        }} />
      ) : title ? <span>{title}</span> : <BookOpen size={20} />}
    </span>
  );
}
