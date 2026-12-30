import type { AppProps } from 'next/app';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { Dialog, DialogPanel, DialogTitle, Description } from '@headlessui/react';
import {
  privateReaderBooks, privateReaderUrl, privateShelfUrl,
} from '@/services/privateBookshelf/readerHost';
import {
  focusReading, playbackHost, nowPlaying, notifyPositionSave, PlaybackAway, readingSessionGuard,
  publishPlayback, type FrameHandoff, type FramePlayback, returnToReading, saveCompanion, useNowPlaying, type ReadingReturnOptions,
} from '@/services/privateBookshelf/playbackNavigation';
import { useReaderStore } from '@/store/readerStore';
import { eventDispatcher } from '@/utils/event';
import { unblockAudio } from '@/services/tts/ttsMediaBridge';
import { useBookProgress } from '@/store/readerProgressStore';

type ReadingReturn = ReadingReturnOptions & { bookId: string; path: string };
type NarrationSwitch = { bookId: string; companion: Window; owner: string; isCurrent: () => boolean };

// Preserve the same Reader component and book key across Next page transitions.
// Only an explicitly chosen new narration may take over the playback slot.
export default function BookshelfShell({ Component, pageProps, router }: AppProps) {
  const playing = useNowPlaying();
  const reading = router.pathname === '/reader';
  const routeBook = reading ? new URLSearchParams(router.asPath.split('?')[1]?.split('#')[0]).get('book') : null;
  // A promoted iframe keeps its Foliate document and TTS controller. Only the
  // dock moves into the shelf window while the reader is in the background.
  const [frames, setFrames] = useState<readonly (string | null)[]>([]);
  const [embeddedAway, setEmbeddedAway] = useState(false);
  const activeFrame = useRef<HTMLIFrameElement>(null);
  const owner = playing?.bookId ?? routeBook;
  const otherBook = playing && routeBook && routeBook !== playing.bookId ? routeBook : null;
  // The visible frame must survive a natural stop or loss of access to the
  // *other* book as well as an explicit switch. Only channel ownership changes.
  const promoted = owner && frames.includes(owner) ? owner : null;
  const hosted = promoted !== null;
  if (frames[0] !== promoted || frames[1] !== otherBook) setFrames([promoted, otherBook]);
  const away = embeddedAway || Boolean(playing && routeBook !== owner);
  const frame = useRef<HTMLIFrameElement>(null);
  const returnRequest = useRef<ReadingReturn | null>(null);
  const [readyReturn, setReadyReturn] = useState<ReadingReturn | null>(null);
  // A Play click is a one-shot request, never an autoplay URL or history entry.
  const [playRequest, setPlayRequest] = useState<{ bookId: string; path: string; isCurrent: () => boolean } | null>(null);
  const playKey = useReaderStore(({ viewStates }) => {
    if (!playRequest || !router.isReady || routeBook !== playRequest.bookId || away || playing) return;
    return Object.values(viewStates).find(({ key, isPrimary, inited, view }) =>
      isPrimary && inited && view?.isConnected && privateReaderBooks.get(key.split('-')[0]!)?.bookId === routeBook)?.key;
  });
  // Foliate's first relocation may arrive after the view is marked initialized.
  const playPosition = useBookProgress(playKey ?? null);
  useEffect(() => {
    if (!playRequest || ((!playKey || !playPosition) && !playing)) return;
    setPlayRequest(null);
    if (!playKey || nowPlaying() || !playRequest.isCurrent() || !privateReaderBooks.get(playKey.split('-')[0]!)?.active) return;
    void eventDispatcher.dispatch('tts-speak', { bookKey: playKey });
  }, [playRequest, playKey, playPosition, playing]);
  const readerView = useReaderStore(({ viewStates }) => {
    if (!readyReturn || !router.isReady || routeBook !== readyReturn.bookId || away) return null;
    const activeView = Object.values(viewStates).find(({ key, isPrimary, inited }) =>
      isPrimary && inited && privateReaderBooks.get(key.split('-')[0]!)?.bookId === readyReturn.bookId,
    );
    return activeView?.view ?? null;
  });
  const [switchTo, setSwitchTo] = useState<NarrationSwitch | null>(null);
  const readerPage = useRef<AppProps['Component'] | null>(null);
  if (reading) readerPage.current = Component;
  const Reader = readerPage.current;

  useLayoutEffect(() => {
    const frame = window.frameElement;
    if (playbackHost() === window || !frame) return;
    const syncVisibility = () => setEmbeddedAway(frame.getAttribute('aria-hidden') === 'true');
    const observer = new MutationObserver(syncVisibility);
    observer.observe(frame, { attributes: true, attributeFilter: ['aria-hidden'] });
    syncVisibility();
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const mirror = (event: Event) => {
      const { source, value } = (event as CustomEvent<FramePlayback>).detail;
      if (source !== activeFrame.current?.contentWindow || (value && value.bookId !== promoted)) return;
      publishPlayback(value);
    };
    const forward = (event: Event) => activeFrame.current?.contentWindow?.dispatchEvent(new Event(event.type));
    window.addEventListener('pbs:frame-playback', mirror);
    window.addEventListener('pbs:expand', forward);
    window.addEventListener('pbs:replace', forward);
    return () => {
      window.removeEventListener('pbs:frame-playback', mirror);
      window.removeEventListener('pbs:expand', forward);
      window.removeEventListener('pbs:replace', forward);
    };
  }, [promoted]);

  const go = useCallback(async (url: URL, request?: ReadingReturn) => {
    const path = url.pathname.slice(privateShelfUrl.length);
    const route = path === 'admin.html' ? '/admin' : path === 'reader.html' ? '/reader' : '/';
    const suffix = url.search + url.hash;
    const companion = frame.current?.contentWindow;
    saveCompanion(companion);
    if (companion && frame.current?.contentWindow !== companion) return false;
    if (request && (returnRequest.current !== request || nowPlaying()?.bookId !== request.bookId)) return false;
    return router.push(route + suffix, '/' + path + suffix);
  }, [router]);

  useEffect(() => {
    const cancelStart = (destination: string) => {
      setPlayRequest(previous => previous?.path === destination ? previous : null);
      const request = returnRequest.current;
      if (request && destination !== request.path) {
        returnRequest.current = null;
        setReadyReturn(null);
      }
      setSwitchTo(null);
      saveCompanion(activeFrame.current?.contentWindow);
      for (const entry of privateReaderBooks.values()) notifyPositionSave(() => entry.saveBeforeSwitch());
    };
    // Next normalizes the base path even on browser Back. The exported
    // directory URL also keeps relative assets and the worker in scope.
    const canonicalShelf = () => {
      if (location.pathname + '/' === privateShelfUrl) {
        history.replaceState(history.state, '', privateShelfUrl + location.search + location.hash);
      }
    };
    router.beforePopState(state => {
      // The Pages Router would rewrite the hash, scroll and save the companion
      // for an in-page Back. Let it handle real route transitions as usual.
      const current = privateShelfUrl.slice(0, -1) + router.asPath.split('#')[0];
      if (state?.options && 'pbsLayers' in state.options && current.replace(/\/$/, '') ===
          (location.pathname + location.search).replace(/\/$/, '')) return false;
      saveCompanion(frame.current?.contentWindow);
      return true;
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
      if (playbackHost() !== window) window.parent.dispatchEvent(new Event('pbs:shelf'));
      else if (url.pathname === privateShelfUrl + 'reader.html' && nowPlaying()?.bookId === url.searchParams.get('book')) {
        const tool = url.searchParams.get('tool');
        const chapter = url.searchParams.get('chapter');
        returnToReading(false, tool, chapter && /^[1-9]\d{0,6}$/.test(chapter) ? Number(chapter) : undefined);
      } else if (event.isTrusted && a.hasAttribute('data-shelf-play') && !nowPlaying() && url.searchParams.get('book')) {
        // Create the reusable audio element during the gesture, before the book loads on iOS.
        unblockAudio(false);
        const intent = { bookId: url.searchParams.get('book')!, path: url.pathname + url.search, isCurrent: readingSessionGuard() };
        setPlayRequest(intent);
        const cancel = () => setPlayRequest(current => current === intent ? null : current);
        void go(url).then(arrived => { if (!arrived) cancel(); }, cancel);
      } else void go(url);
    };
    const shelf = () => void go(new URL(privateShelfUrl, location.origin));
    const read = (event: Event) => {
      const active = nowPlaying();
      if (!active) return;
      const tool = (event as CustomEvent<ReadingReturnOptions>).detail?.tool;
      const path = privateReaderUrl(active.bookId) +
        (tool === 'color' || tool === 'font' || tool === 'tts' ? '&tool=' + tool : '');
      const request = {
        path, bookId: active.bookId,
        chapter: (event as CustomEvent<ReadingReturnOptions>).detail?.chapter,
        toc: (event as CustomEvent<ReadingReturnOptions>).detail?.toc === true,
      };
      returnRequest.current = request;
      // The visible Reader and its initialized view are the return signal.
      // Next can commit the page before the navigation promise settles.
      setReadyReturn(request);
      if (location.pathname + location.search === path) return;
      const clearFailedReturn = () => {
        if (returnRequest.current !== request || location.pathname + location.search === path) return;
        returnRequest.current = null;
        setReadyReturn(null);
      };
      void go(new URL(path, location.origin), request).then((arrived) => {
        if (!arrived) clearFailedReturn();
      }, clearFailedReturn);
    };
    const ask = (event: Event) => {
      const companion = frame.current?.contentWindow;
      const active = nowPlaying()?.bookId;
      if (otherBook && active && companion && companion === (event as CustomEvent).detail) {
        setSwitchTo({ bookId: otherBook, companion, owner: active, isCurrent: readingSessionGuard() });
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
    if (!readyReturn) return;
    if (hosted && !away && readyReturn.bookId === promoted) {
      const animation = requestAnimationFrame(() => {
        if (returnRequest.current !== readyReturn || nowPlaying()?.bookId !== promoted) return;
        returnRequest.current = null;
        setReadyReturn(null);
        activeFrame.current?.contentWindow?.dispatchEvent(new CustomEvent('pbs:focus-reading', { detail: readyReturn }));
      });
      return () => cancelAnimationFrame(animation);
    }
    if (!readerView) return;
    // The route has committed and the kept-alive Foliate view is visible again.
    // Let the reader's layout settle before resolving the current audio CFI.
    const animation = requestAnimationFrame(() => {
      if (returnRequest.current !== readyReturn || nowPlaying()?.bookId !== readyReturn.bookId || !readerView.isConnected) return;
      returnRequest.current = null;
      setReadyReturn(null);
      focusReading({ toc: readyReturn.toc, chapter: readyReturn.chapter });
    });
    return () => cancelAnimationFrame(animation);
  }, [readyReturn, readerView, hosted, away, promoted]);

  useEffect(() => { setSwitchTo(null); }, [otherBook]);
  useEffect(() => {
    if (!away) return;
    document.documentElement.dataset['pbsAway'] = 'true';
    return () => { delete document.documentElement.dataset['pbsAway']; };
  }, [away]);

  const switchBook = () => {
    setSwitchTo(null);
    if (!switchTo || switchTo.bookId !== otherBook || frame.current?.contentWindow !== switchTo.companion ||
        nowPlaying()?.bookId !== switchTo.owner || !switchTo.isCurrent()) return;
    const handoff: FrameHandoff = { bookId: switchTo.bookId };
    switchTo.companion.dispatchEvent(new CustomEvent('pbs:prepare-handoff', { detail: handoff }));
    if (!handoff.start || !switchTo.isCurrent()) return;
    // Commit the ownership change inside the user's gesture. Never remove and
    // reinsert this iframe: doing so would navigate it and download the book again.
    flushSync(() => {
      saveCompanion(activeFrame.current?.contentWindow);
      window.dispatchEvent(new Event('pbs:replace'));
      publishPlayback(null);
    });
    if (activeFrame.current?.contentWindow === switchTo.companion && switchTo.isCurrent()) handoff.start();
  };

  return <>
    <div data-pbs-host='' aria-hidden={away || undefined} inert={away || undefined}
      style={away ? { position: 'fixed', inset: 0, visibility: 'hidden', pointerEvents: 'none' } : undefined}>
      <PlaybackAway.Provider value={away}>
        {Reader && !hosted && (reading || playing) && <Reader key={owner} {...pageProps} bookId={owner ?? undefined} />}
      </PlaybackAway.Provider>
    </div>
    {!reading && <Component {...pageProps} />}
    {frames.map(id => {
      if (!id) return null;
      const active = id === promoted;
      return <iframe key={id} ref={active ? activeFrame : frame} data-pbs-reader-frame='true'
        title={active ? '当前阅读' : '正在阅读的另一本书'} data-pbs-companion={active ? undefined : 'true'}
        aria-hidden={active && away || undefined} inert={active && away || undefined}
        style={active ? { position: 'fixed', inset: 0, border: 0, width: '100%', height: '100dvh',
          visibility: away ? 'hidden' : 'visible', pointerEvents: away ? 'none' : 'auto' } : undefined}
        src={privateReaderUrl(id)} />;
    })}
    {hosted && <div key={promoted} data-pbs-controls='' />}
    <Dialog open={!!switchTo && switchTo.bookId === otherBook} onClose={() => setSwitchTo(null)} className='fixed inset-0 z-[1000]'>
      <div className='fixed inset-0 bg-black/40' aria-hidden='true' />
      <div className='fixed inset-0 flex items-end justify-center sm:items-center'>
        <DialogPanel className='bg-base-100 text-base-content w-full max-w-md rounded-t-3xl p-6 pb-[max(24px,env(safe-area-inset-bottom))] shadow-xl sm:rounded-3xl'>
          <DialogTitle className='text-lg font-semibold'>正在听《{playing?.title}》</DialogTitle>
          <Description className='my-4'>切换后将停止原书朗读，开始朗读当前打开的书。</Description>
          <div className='flex justify-end gap-3'>
            <button className='btn' type='button' onClick={() => setSwitchTo(null)}>继续听原书</button>
            <button className='btn bg-[#126454] text-white' type='button' onClick={switchBook}>切换朗读</button>
          </div>
        </DialogPanel>
      </div>
    </Dialog>
    <style jsx global>{`
      html[data-pbs-away] { --pbs-player-height: calc(78px + env(safe-area-inset-bottom)); overflow: auto !important; }
      html[data-pbs-away] body { overflow: visible !important; height: auto !important; }
      html[data-pbs-away] [data-pbs-host] * { visibility: hidden !important; }
    `}</style>
  </>;
}
