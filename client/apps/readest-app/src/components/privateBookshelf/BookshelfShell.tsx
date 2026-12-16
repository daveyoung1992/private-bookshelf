import type { AppProps } from 'next/app';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Dialog, DialogPanel, DialogTitle, Description } from '@headlessui/react';
import { privateReaderBooks, privateReaderUrl, privateShelfUrl } from '@/services/privateBookshelf/readerHost';
import {
  focusReading, isCompanion, nowPlaying, PlaybackAway, requestNarration, returnToReading,
  saveCompanion, useNowPlaying, type ReadingReturnOptions,
} from '@/services/privateBookshelf/playbackNavigation';
import { useReaderStore } from '@/store/readerStore';

type ReadingReturn = ReadingReturnOptions & { bookId: string };

// Preserve the same Reader component and book key across Next page transitions.
// Only an explicitly chosen new narration may take over the playback slot.
export default function BookshelfShell({ Component, pageProps, router }: AppProps) {
  const playing = useNowPlaying();
  const reading = router.pathname === '/reader';
  const routeBook = reading ? new URLSearchParams(router.asPath.split('?')[1]?.split('#')[0]).get('book') : null;
  const owner = playing?.bookId ?? routeBook;
  const otherBook = playing && routeBook && routeBook !== playing.bookId ? routeBook : null;
  const away = Boolean(playing && routeBook !== owner);
  const frame = useRef<HTMLIFrameElement>(null);
  const returnRequest = useRef<ReadingReturn | null>(null);
  const [readyReturn, setReadyReturn] = useState<ReadingReturn | null>(null);
  const readerView = useReaderStore(({ viewStates }) => {
    if (!readyReturn || !router.isReady || routeBook !== readyReturn.bookId || away) return null;
    const activeView = Object.values(viewStates).find(({ key, isPrimary, inited }) =>
      isPrimary && inited && privateReaderBooks.get(key.split('-')[0]!)?.bookId === readyReturn.bookId,
    );
    return activeView?.view ?? null;
  });
  const [switchTo, setSwitchTo] = useState('');
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const readerPage = useRef<AppProps['Component'] | null>(null);
  if (reading) readerPage.current = Component;
  const Reader = readerPage.current;

  const go = useCallback(async (url: URL, request?: ReadingReturn) => {
    const path = url.pathname.slice(privateShelfUrl.length);
    const route = path === 'admin.html' ? '/admin' : path === 'reader.html' ? '/reader' : '/';
    const suffix = url.search + url.hash;
    const companion = frame.current?.contentWindow;
    if (companion) {
      const saved = await saveCompanion(companion);
      if (frame.current?.contentWindow !== companion || (request && !saved)) return false;
    }
    if (request && (returnRequest.current !== request || nowPlaying()?.bookId !== request.bookId)) return false;
    return router.push(route + suffix, '/' + path + suffix);
  }, [router]);

  useEffect(() => {
    const cancelStart = (destination: string) => {
      const request = returnRequest.current;
      if (request && destination !== privateReaderUrl(request.bookId)) {
        returnRequest.current = null;
        setReadyReturn(null);
      }
      requestNarration(null);
      for (const entry of privateReaderBooks.values()) void entry.flush();
    };
    // Next normalizes the base path even on browser Back. The exported
    // directory URL also keeps relative assets and the worker in scope.
    const canonicalShelf = () => {
      if (location.pathname + '/' === privateShelfUrl) {
        history.replaceState(history.state, '', privateShelfUrl + location.search + location.hash);
      }
    };
    // Browser history has moved by the time beforePopState is called.
    // Finish the independent reader's pending write before unmounting its
    // document, then render that history entry without pushing another one.
    router.beforePopState(({ url, as, options }) => {
      const companion = frame.current?.contentWindow;
      if (!companion) return true;
      const destination = location.href;
      void saveCompanion(companion).finally(() => {
        if (location.href !== destination) return;
        const prefix = privateShelfUrl.slice(0, -1);
        const local = (path: string) => path === prefix ? '/' : path.startsWith(privateShelfUrl) ? path.slice(prefix.length) : path;
        void router.replace(local(url), local(as), options);
      });
      return false;
    });
    router.events.on('routeChangeStart', cancelStart);
    router.events.on('routeChangeComplete', canonicalShelf);
    const link = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      const a = event.target instanceof Element ? event.target.closest('a') : null;
      if (!a || a.target || a.hasAttribute('download') || a.getAttribute('href')?.startsWith('#')) return;
      const url = new URL(a.href);
      if (url.origin !== location.origin || !url.pathname.startsWith(privateShelfUrl) ||
          !['', 'index.html', 'admin.html', 'reader.html'].includes(url.pathname.slice(privateShelfUrl.length))) return;
      event.preventDefault();
      if (isCompanion()) window.parent.dispatchEvent(new Event('pbs:shelf'));
      else if (url.pathname === privateShelfUrl + 'reader.html' && nowPlaying()?.bookId === url.searchParams.get('book')) {
        returnToReading();
      } else void go(url);
    };
    const shelf = () => void go(new URL(privateShelfUrl, location.origin));
    const read = async (event: Event) => {
      const active = nowPlaying();
      if (!active) return;
      const request = {
        bookId: active.bookId,
        toc: (event as CustomEvent<ReadingReturnOptions>).detail?.toc === true,
      };
      returnRequest.current = request;
      const arrived = active.bookId === routeBook ||
        await go(new URL(privateReaderUrl(active.bookId), location.origin), request).catch(() => false);
      if (returnRequest.current !== request) return;
      if (arrived) setReadyReturn(request);
      else returnRequest.current = null;
    };
    const ask = (event: Event) => {
      if (otherBook && frame.current?.contentWindow === (event as CustomEvent).detail) {
        setFailed(false);
        setSwitchTo(otherBook);
      }
    };
    document.addEventListener('click', link);
    window.addEventListener('pbs:read', read);
    window.addEventListener('pbs:shelf', shelf);
    window.addEventListener('pbs:request-switch', ask);
    return () => {
      router.beforePopState(() => true);
      router.events.off('routeChangeStart', cancelStart);
      router.events.off('routeChangeComplete', canonicalShelf);
      document.removeEventListener('click', link);
      window.removeEventListener('pbs:read', read);
      window.removeEventListener('pbs:shelf', shelf);
      window.removeEventListener('pbs:request-switch', ask);
    };
  }, [go, otherBook, routeBook, router]);

  useEffect(() => {
    if (!readyReturn || !readerView) return;
    // The route has committed and the kept-alive Foliate view is visible again.
    // Let the reader's layout settle before resolving the current audio CFI.
    const animation = requestAnimationFrame(() => {
      if (returnRequest.current !== readyReturn || nowPlaying()?.bookId !== readyReturn.bookId || !readerView.isConnected) return;
      returnRequest.current = null;
      setReadyReturn(null);
      focusReading({ toc: readyReturn.toc });
    });
    return () => cancelAnimationFrame(animation);
  }, [readyReturn, readerView]);

  useEffect(() => { setSwitchTo(''); }, [otherBook]);
  useEffect(() => {
    if (!away) return;
    document.documentElement.dataset['pbsAway'] = 'true';
    return () => { delete document.documentElement.dataset['pbsAway']; };
  }, [away]);

  const switchBook = async () => {
    const companion = frame.current?.contentWindow;
    if (!companion || !otherBook || pending) return;
    setPending(true);
    try {
      const active = Array.from(privateReaderBooks.values()).find(book => book.bookId === owner);
      if (!active || !await saveCompanion(companion) || !await active.saveBeforeSwitch()) {
        setFailed(true);
        return;
      }
      if (frame.current?.contentWindow !== companion || nowPlaying()?.bookId !== owner) return;
      // The main document opens the target at its saved CFI. No auto-start on
      // reload, history navigation or an ordinary book link.
      requestNarration(otherBook);
      window.dispatchEvent(new Event('pbs:replace'));
      setSwitchTo('');
    } catch {
      setFailed(true);
    } finally { setPending(false); }
  };

  return <>
    <div data-pbs-host='' aria-hidden={away || undefined} inert={away || undefined}
      style={away ? { position: 'fixed', inset: 0, visibility: 'hidden', pointerEvents: 'none' } : undefined}>
      <PlaybackAway.Provider value={away}>
        {Reader && (reading || playing) && <Reader key={owner} {...pageProps} bookId={owner ?? undefined} />}
      </PlaybackAway.Provider>
    </div>
    {!reading && <Component {...pageProps} />}
    {otherBook && <iframe key={otherBook} ref={frame} title='正在阅读的另一本书' data-pbs-companion='true'
      src={privateReaderUrl(otherBook)} style={{ position: 'fixed', top: 0, left: 0, border: 0, width: '100%', height: 'calc(100dvh - var(--pbs-player-height, 0px))' }} />}
    <Dialog open={!!switchTo && switchTo === otherBook} onClose={() => { if (!pending) setSwitchTo(''); }} className='fixed inset-0 z-[1000]'>
      <div className='fixed inset-0 bg-black/40' aria-hidden='true' />
      <div className='fixed inset-0 flex items-end justify-center sm:items-center'>
        <DialogPanel className='bg-base-100 text-base-content w-full max-w-md rounded-t-3xl p-6 pb-[max(24px,env(safe-area-inset-bottom))] shadow-xl sm:rounded-3xl'>
          <DialogTitle className='text-lg font-semibold'>正在听《{playing?.title}》</DialogTitle>
          <Description className='my-4'>要改为朗读当前打开的书吗？将保留原书的收听位置。</Description>
          {failed && <p role='alert'>暂时无法保存阅读位置，请稍后重试。</p>}
          <div className='flex justify-end gap-3'>
            <button className='btn' type='button' disabled={pending} onClick={() => setSwitchTo('')}>继续听原书</button>
            <button className='btn bg-[#126454] text-white' type='button' disabled={pending} onClick={switchBook}>切换朗读</button>
          </div>
        </DialogPanel>
      </div>
    </Dialog>
    <style jsx global>{`
      html[data-pbs-away] { --pbs-player-height: calc(90px + env(safe-area-inset-bottom)); overflow: auto !important; }
      html[data-pbs-away] body { overflow: visible !important; height: auto !important; }
      html[data-pbs-away] [data-pbs-host] * { visibility: hidden !important; }
    `}</style>
  </>;
}
