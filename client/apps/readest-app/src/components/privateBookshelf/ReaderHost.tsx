import { useContext, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Info, TriangleAlert } from 'lucide-react';
import { eventDispatcher } from '@/utils/event';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import Reader from '@/app/reader/components/Reader';
import Providers from '@/components/Providers';
import { EnvProvider } from '@/context/EnvContext';
import { useBookDataStore } from '@/store/bookDataStore';
import { useLibraryStore } from '@/store/libraryStore';
import { useReaderStore } from '@/store/readerStore';
import { ReaderCharacters } from './ReaderCharacters';
import { ApiError, PrivateBookshelfApi } from '@/services/privateBookshelf/api';
import { BOOK_CAST_VOICE, PrivateBookshelfTTSClient } from '@/services/privateBookshelf/PrivateBookshelfTTSClient';
import {
  registerPrivateBookshelfBookIdResolver, registerPrivateBookshelfTTSClient,
  unregisterPrivateBookshelfBookIdResolver, unregisterPrivateBookshelfTTSClient,
} from '@/services/privateBookshelf/registerTTSClient';
import { loadHostConfig } from '@/services/privateBookshelf/config';
import { loadCurrentUser, loadSession } from '@/services/privateBookshelf/session';
import {
  isReaderAccessDenied, PrivateReaderBook, privateReaderBooks, privateShelfUrl,
} from '@/services/privateBookshelf/readerHost';
import { PlaybackAway, playbackHost, type FrameHandoff } from '@/services/privateBookshelf/playbackNavigation';
import { forgetRecentFile, keepRecentFile, recentFileKey, takeRecentFile } from '@/services/privateBookshelf/recentFile';
import styles from './ReaderHost.module.css';

function installNetworkPolicy(apiOrigin: string) {
  if (document.getElementById('private-reader-policy')) return;
  const policy = document.createElement('meta');
  policy.id = 'private-reader-policy';
  policy.httpEquiv = 'Content-Security-Policy';
  policy.content = [
    "default-src 'none'",
    `connect-src 'self' data: ${apiOrigin}/api/`,
    "script-src 'self' 'wasm-unsafe-eval'",
    "style-src 'self' 'unsafe-inline' blob:",
    "img-src 'self' blob: data:",
    "font-src 'self' blob: data:",
    "media-src 'self' blob: data:",
    `frame-src blob: ${window.location.origin}${privateShelfUrl}reader.html`,
    "worker-src 'self' blob:",
    "manifest-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');
  document.head.prepend(policy);
}

const stateUnavailable = '暂时无法读取已保存的书签、阅读偏好和音色。';
const reopenForAnchors = '书籍正文已更新。可以继续阅读，重新打开后可重新定位书签并继续朗读。';
const sessionChanged = '登录会话已变更，请返回书架重新打开。';
const accessLost = '登录已失效或书籍已不可读。';

function ReaderStatus({ message, action, actionLabel }: { message: string; action?: () => void; actionLabel?: string }) {
  return <main className='mx-auto max-w-md p-8' data-pbs-history-status=''>
    <p role='status'>{message}</p>
    <div className='mt-4 flex gap-2'>
      {action && <button className='btn btn-primary' type='button' onClick={action}>{actionLabel}</button>}
      <a className='btn' href={privateShelfUrl}>返回书架</a>
    </div>
  </main>;
}

export default function ReaderHost({ bookId }: { bookId?: string } = {}) {
  const away = useContext(PlaybackAway);
  const [reader, setReader] = useState<{
    hash: string; bookId: string; title: string; api: PrivateBookshelfApi; plugins: ReturnType<PrivateBookshelfApi['readerPlugins']>;
  }>();
  const [error, setError] = useState('');
  const [stage, setStage] = useState('正在打开书籍…');
  const [speechStatus, setSpeechStatus] = useState('');
  const [anchorStatus, setAnchorStatus] = useState('');
  const [canReopen, setCanReopen] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [historyStatus, setHistoryStatus] = useState<{ message: string; retry?: () => void } | null>(null);
  const reopen = () => setAttempt(value => value + 1);
  const [peopleChapter, setPeopleChapter] = useState<number>();
  useEffect(() => {
    setPeopleChapter(undefined);
    if (!reader) return;
    const open = (event: Event) => {
      const data = (event as CustomEvent).detail;
      if (data?.bookId === reader.bookId && Number.isInteger(data.chapterIndex) && data.chapterIndex >= 0) {
        setPeopleChapter(data.chapterIndex);
      }
    };
    const dismiss = (event: Event) => {
      if (event instanceof KeyboardEvent && (event.key !== 'Escape' || event.defaultPrevented || document.querySelector('[role="dialog"],dialog[open]'))) return;
      if (event.type === 'click' && !(event.target instanceof Element && event.target.closest('.pbs-reading-tools'))) return;
      setPeopleChapter(undefined);
    };
    window.addEventListener('pbs:characters', open);
    window.addEventListener('keydown', dismiss);
    window.addEventListener('click', dismiss, true);
    return () => {
      window.removeEventListener('pbs:characters', open);
      window.removeEventListener('keydown', dismiss);
      window.removeEventListener('click', dismiss, true);
    };
  }, [reader]);

  useEffect(() => {
    setReader(undefined);
    setError('');
    setStage('正在打开书籍…');
    setSpeechStatus('');
    setAnchorStatus('');
    setCanReopen(false);
    setHistoryStatus(null);
    const id = bookId ?? new URLSearchParams(window.location.search).get('book');
    const host = loadHostConfig();
    const loginId = loadSession()?.loginId;
    if (!id || !/^[A-Za-z0-9_-]{1,64}$/.test(id) || !host || !loginId) {
      setError('请从书架登录并打开一本书。');
      return;
    }
    installNetworkPolicy(host.baseUrl);
    const accountId = loadCurrentUser()?.id ?? null;
    const controller = new AbortController();
    const { signal } = controller;
    const opening = new AbortController();
    const openSignal = AbortSignal.any([opening.signal, signal]);
    let entry: PrivateReaderBook | undefined;
    let speech = new AbortController();
    // A stopped or replaced playback client may still finish a pending callback.
    let speechNoticeGeneration = 0;
    let historyCheck: AbortController | undefined;
    let historyHidden = false;
    const inertElements = new Set<HTMLElement>();
    const getSession = () => {
      if (loadHostConfig()?.baseUrl !== host.baseUrl || (loadCurrentUser()?.id ?? null) !== accountId) return null;
      const current = loadSession();
      return current?.loginId === loginId ? current : null;
    };
    const hasSession = () => !!getSession();
    const entryKeys = () => useReaderStore.getState().bookKeys.filter(key => key.startsWith(`${entry?.book.hash}-`));
    const stopSpeech = () => {
      if (speech.signal.aborted) return;
      speech.abort();
      for (const bookKey of entryKeys()) void eventDispatcher.dispatch('tts-stop', { bookKey });
      setSpeechStatus('');
    };
    const clearBook = () => {
      controller.abort();
      stopSpeech();
      if (!entry) return;
      const { book } = entry;
      const reader = useReaderStore.getState();
      const keys = entryKeys();
      for (const key of keys) {
        reader.getView(key)?.close();
        reader.clearViewState(key);
      }
      reader.setBookKeys(reader.bookKeys.filter(key => !keys.includes(key)));
      useBookDataStore.getState().clearBookData(book.hash);
      useLibraryStore.getState().setLibrary([]);
      privateReaderBooks.delete(book.hash);
      entry = undefined;
    };
    const report = (message: string, locked = false) => {
      if (locked) {
        forgetRecentFile();
        clearBook();
        setReader(undefined);
        if (historyHidden) setHistoryStatus({ message });
      }
      setError(message);
    };
    const reportContentVersionConflict = () => {
      if (signal.aborted) return;
      forgetRecentFile();
      stopSpeech();
      setAnchorStatus(reopenForAnchors);
    };
    const api = new PrivateBookshelfApi({
      host,
      session: getSession,
      fetchImpl: async (input, init) => {
        const path = new URL(String(input)).pathname;
        const progressWrite = init?.keepalive && init.method === 'PUT' && path === `/api/me/books/${encodeURIComponent(id)}/progress`;
        if ((signal.aborted && !progressWrite) || !hasSession()) throw new ApiError(401, 'session changed');
        const requestSignal = progressWrite
          ? AbortSignal.timeout(10_000)
          : init?.signal ? AbortSignal.any([signal, init.signal]) : signal;
        const response = await fetch(input, { ...init, signal: requestSignal, redirect: 'error', cache: 'no-store' });
        requestSignal.throwIfAborted();
        if (entry && ((response.status === 401 && path === '/api/auth/refresh') || response.status === 404)) {
          const denied = response.status === 401 || (await response.clone().json().catch(() => null))?.error === 'book not found';
          if (denied && !signal.aborted && !requestSignal.aborted) report(accessLost, true);
        }
        return response;
      },
    });

    const qualityApi = new PrivateBookshelfApi({ host, session: getSession });
    registerPrivateBookshelfBookIdResolver((bookHash) => privateReaderBooks.get(bookHash)?.bookId);
    registerPrivateBookshelfTTSClient(async ({ bookHash, bookId, bookKey, signal: startup, qualityIntent }) => {
      if (startup?.aborted || signal.aborted || historyHidden || !hasSession() ||
          !entry?.contentFeaturesAvailable || speech.signal.aborted || bookHash !== entry.book.hash || bookId !== entry.bookId) {
        return null;
      }
      const snapshot = entry;
      const sessionSignal = speech.signal;
      const noticeGeneration = ++speechNoticeGeneration;
      setSpeechStatus('');
      const client = new PrivateBookshelfTTSClient(api, {
        bookId,
        contentVersion: snapshot.contentVersion ?? undefined,
        qualityIntent,
        reportQuality: (id, batch, keepalive) => qualityApi.reportPlaybackQuality(id, batch, keepalive),
        sessionSignal,
        onContentVersionConflict: () => snapshot.markContentChanged(),
        enableBookCast: true,
        initialVoiceId: snapshot.voiceId,
        onVoiceChanged: (voiceId) => { if (!sessionSignal.aborted) void snapshot.saveVoice(voiceId); },
        onCastStatus: (message) => {
          if (!sessionSignal.aborted && !startup?.aborted && noticeGeneration === speechNoticeGeneration) {
            setSpeechStatus(message);
          }
        },
        onAudioStarted: () => {
          if (!bookKey || sessionSignal.aborted) return;
          const reader = useReaderStore.getState();
          const view = reader.getView(bookKey);
          const cfi = reader.getViewSettings(bookKey)?.ttsLocation;
          if (!view || !cfi) return;
          const target = view.resolveNavigation(cfi);
          if (target) snapshot.relocateView(view, target.index, 'speech', cfi);
        },
      });
      return (await client.init(startup)) && !sessionSignal.aborted ? client : null;
    });

    const open = async () => {
      const snapshot = await api.openBook(id, openSignal);
      openSignal.throwIfAborted();
      if (!hasSession()) return report(sessionChanged, true);
      const key = recentFileKey(snapshot.book, snapshot.content_version);
      const prior = takeRecentFile(key);
      if (!prior) setStage('正在下载书籍…');
      const download = prior ?? await api.bookFileWithVersion(id, openSignal);
      const { file, contentVersion, fileHash } = download;
      openSignal.throwIfAborted();
      setStage('正在排版…');
      let digest = fileHash;
      if (!digest) {
        const bytes = await file.arrayBuffer();
        openSignal.throwIfAborted();
        const sha = globalThis.crypto?.subtle;
        digest = bytesToHex(sha ? new Uint8Array(await sha.digest('SHA-256', bytes)) : sha256(new Uint8Array(bytes)));
      }
      openSignal.throwIfAborted();
      const readerHash = bytesToHex(sha256(JSON.stringify([host.baseUrl, id, digest])));
      if (!hasSession()) {
        report(sessionChanged, true);
        return;
      }
      const matched = Boolean(contentVersion && contentVersion === snapshot.content_version);
      if (matched) keepRecentFile(key, download);
      const contentMismatch = Boolean(contentVersion && !matched);
      const progress = snapshot.progress;
      const now = Date.now();
      const book = {
        hash: readerHash, title: snapshot.book.title, author: snapshot.book.author, format: 'EPUB' as const,
        createdAt: now, updatedAt: now,
      };
      const opened = entry = new PrivateReaderBook(
        book, id, file, contentVersion, api, contentMismatch && progress ? { ...progress, cfi: null, chapter_title: null } : progress,
        signal, report, reportContentVersionConflict, snapshot.book.has_cover, matched,
      );
      opened.restoreReaderState(snapshot.state_available ? snapshot.state : null);
      // The companion keeps a stable iframe URL when promoted. Read the initiating shelf link once.
      const route = new URLSearchParams(playbackHost().location.search);
      if (matched && route.get('book') === id && route.has('listenChapter')) {
        opened.requestListeningChapter(route.get('listenChapter'), BOOK_CAST_VOICE);
      } else if (matched && route.get('book') === id && route.has('chapter')) {
        opened.requestChapter(route.get('chapter'));
      }
      if (!snapshot.state_available) report(stateUnavailable);
      privateReaderBooks.set(readerHash, opened);
      const library = useLibraryStore.getState();
      if (library.libraryLoaded) library.setLibrary([book]);
      setReader({ hash: readerHash, bookId: id, title: book.title, api, plugins: api.readerPlugins(id) });

      if (matched) return;
      setAnchorStatus('正在核对书签和朗读所用的正文。');
      try {
        const current = await api.openBook(id, signal);
        if (signal.aborted || !hasSession()) return;
        if (contentVersion && current.content_version === contentVersion) {
          opened.matchContent(current.state_available ? current.state : null);
          setAnchorStatus('');
          if (!current.state_available) report(stateUnavailable);
        } else {
          opened.markContentChanged();
        }
      } catch (failure) {
        if (signal.aborted) return;
        if (isReaderAccessDenied(failure)) report(accessLost, true);
        else opened.markContentChanged();
      }
    };
    void open().catch((failure: unknown) => {
      if (openSignal.aborted) return;
      if (failure instanceof ApiError && (failure.status === 401 || failure.status === 403 || failure.message === 'book not found')) {
        report(accessLost, true);
        return;
      }
      setCanReopen(true);
      if (failure instanceof ApiError && [404, 409, 422].includes(failure.status)) {
        report('书籍文件暂时无法读取，请重试。', true);
      } else {
        report('打开书籍时连接失败，请重试。', true);
      }
    });

    const verifySession = () => {
      if (!signal.aborted && !hasSession()) report(sessionChanged, true);
    };
    const saveInBackground = () => {
      if (document.visibilityState === 'hidden' && hasSession()) entry?.saveBeforeSwitch();
    };
    const reveal = () => {
      historyHidden = false;
      delete document.documentElement.dataset['pbsHistoryHidden'];
      for (const element of inertElements) element.inert = false;
      inertElements.clear();
    };
    const conceal = () => {
      // Apply before the browser can snapshot the document, including portals
      // and the companion iframe. Keep the Foliate layout and scroll position.
      historyHidden = true;
      document.documentElement.dataset['pbsHistoryHidden'] = '';
      for (const element of document.body.children) {
        if (!(element instanceof HTMLElement) || element.inert || element.hasAttribute('data-pbs-history-status')) continue;
        element.inert = true;
        inertElements.add(element);
      }
    };
    const saveOnLeave = (event: PageTransitionEvent) => {
      historyCheck?.abort();
      if (!event.persisted) {
        opening.abort();
        if (hasSession()) entry?.suspend();
        stopSpeech();
        return;
      }
      conceal();
      setHistoryStatus({ message: '正在重新确认书籍访问权限…' });
      if (!hasSession()) {
        report(sessionChanged, true);
        return;
      }
      if (entry) entry.suspend();
      else opening.abort();
      stopSpeech();
    };
    const verifyHistory = async () => {
      if (signal.aborted) return;
      if (!hasSession()) {
        report(sessionChanged, true);
        return;
      }
      historyCheck?.abort();
      const check = historyCheck = new AbortController();
      setHistoryStatus({ message: '正在重新确认书籍访问权限…' });
      try {
        const currentVersion = await api.bookContentVersion(id, check.signal);
        if (signal.aborted || check.signal.aborted || check !== historyCheck) return;
        if (!hasSession()) {
          report(sessionChanged, true);
          return;
        }
        const reader = useReaderStore.getState();
        const usable = entryKeys().some(key => reader.getViewState(key)?.inited && reader.getView(key)?.isConnected);
        if (!entry?.contentVersion || !currentVersion || !usable) {
          clearBook();
          setReader(undefined);
          setAttempt(value => value + 1);
          return;
        }
        if (entry.contentVersion !== currentVersion) entry.markContentChanged();
        if (entry.contentFeaturesAvailable) speech = new AbortController();
        entry.resume();
        reveal();
        setHistoryStatus(null);
      } catch (failure) {
        if (signal.aborted || check.signal.aborted || check !== historyCheck) return;
        if (!hasSession()) report(sessionChanged, true);
        else if (isReaderAccessDenied(failure)) report(accessLost, true);
        else setHistoryStatus({ message: '暂时无法确认书籍访问权限。', retry: () => void verifyHistory() });
      }
    };
    const restorePage = (event: PageTransitionEvent) => {
      if (!event.persisted || signal.aborted) return;
      if (historyHidden) {
        void verifyHistory();
        return;
      }
      conceal();
      clearBook();
      setReader(undefined);
      setAttempt(value => value + 1);
    };
    const failOpen = (event: Event) => {
      if (signal.aborted) return;
      const empty = (event as CustomEvent<{ empty?: boolean }>).detail?.empty;
      setCanReopen(!empty);
      report(empty ? '这本书没有可读正文。' : '无法渲染这本书，请重试。', true);
    };
    const playbackChanged = (event: Event) => {
      const { bookKey, state } = (event as CustomEvent<{ bookKey: string; state: string }>).detail;
      if (entry && bookKey?.startsWith(`${entry.book.hash}-`)) {
        entry.playbackChanged(state === 'playing' || state === 'waiting');
        if (state === 'stopped') {
          speechNoticeGeneration++;
          setSpeechStatus('');
        }
      }
    };
    const savePosition = () => { if (hasSession()) entry?.saveBeforeSwitch(); };
    const prepareHandoff = (event: Event) => {
      const detail = (event as CustomEvent<FrameHandoff>).detail;
      if (!entry?.active || !hasSession() || detail?.bookId !== entry.bookId || !entry.contentFeaturesAvailable) return;
      const reader = useReaderStore.getState();
      const key = entryKeys().find(key => reader.getViewState(key)?.isPrimary && reader.getViewState(key)?.inited);
      const view = key ? reader.getView(key) : null;
      if (!key || !view?.isConnected) return;
      detail.start = () => {
        if (!entry?.active || !hasSession() || !view.isConnected || !entry.contentFeaturesAvailable) return;
        const current = view.lastLocation;
        void eventDispatcher.dispatch('tts-speak', { bookKey: key, index: view.renderer.primaryIndex, range: current?.range });
      };
    };
    const unsubscribeReader = useReaderStore.subscribe((reader) => {
      if (!signal.aborted && entryKeys().some(key => reader.getViewState(key)?.error)) failOpen(new Event('private-reader-open-failed'));
    });
    eventDispatcher.on('tts-playback-state', playbackChanged);
    eventDispatcher.on('private-reader-open-failed', failOpen);
    window.addEventListener('pbs:save-position', savePosition);
    window.addEventListener('pbs:prepare-handoff', prepareHandoff);
    window.addEventListener('pbs:session', verifySession);
    window.addEventListener('storage', verifySession);
    window.addEventListener('pagehide', saveOnLeave);
    window.addEventListener('pageshow', restorePage);
    document.addEventListener('visibilitychange', saveInBackground);
    return () => {
      historyCheck?.abort();
      unsubscribeReader();
      eventDispatcher.off('private-reader-open-failed', failOpen);
      eventDispatcher.off('tts-playback-state', playbackChanged);
      window.removeEventListener('pbs:save-position', savePosition);
      window.removeEventListener('pbs:prepare-handoff', prepareHandoff);
      window.removeEventListener('pbs:session', verifySession);
      window.removeEventListener('storage', verifySession);
      window.removeEventListener('pagehide', saveOnLeave);
      window.removeEventListener('pageshow', restorePage);
      document.removeEventListener('visibilitychange', saveInBackground);
      if (hasSession()) entry?.saveBeforeSwitch();
      clearBook();
      reveal();
      unregisterPrivateBookshelfTTSClient();
      unregisterPrivateBookshelfBookIdResolver();
    };
  }, [bookId, attempt]);

  return <>
    <style>{`html[data-pbs-history-hidden] body > :not([data-pbs-history-status]) { opacity: 0 !important; pointer-events: none !important; }`}</style>
    {reader && (!bookId || reader.bookId === bookId) ? <EnvProvider>
      <Providers>
        <Reader ids={reader.hash} plugins={historyStatus ? undefined : reader.plugins} />
        {peopleChapter !== undefined && !historyStatus && <div className='pbs-people-page'>
          <ReaderCharacters client={reader.api} bookId={reader.bookId} bookTitle={reader.title}
            chapterIndex={peopleChapter} initialView='chapter' onBack={() => setPeopleChapter(undefined)} />
        </div>}
        {!away && !historyStatus && (error || speechStatus || anchorStatus) && (
          <div className={`toast toast-center toast-middle pointer-events-none z-[130] ${styles['notice']}`}
            data-capture-invalidating-overlay='true'>
            <div className='alert flex items-start gap-3 rounded-2xl border-base-300 px-5 py-4 text-start shadow-2xl'>
              {error || anchorStatus === reopenForAnchors
                ? <TriangleAlert className='mt-0.5 h-5 w-5 shrink-0' aria-hidden='true' />
                : <Info className='mt-0.5 h-5 w-5 shrink-0' aria-hidden='true' />}
              <div className='min-w-0 space-y-2 whitespace-pre-wrap font-sans text-sm font-medium leading-snug [overflow-wrap:anywhere]'>
                {error && <p role='status'>{error}</p>}
                {(anchorStatus || speechStatus) && <p role='status'>{anchorStatus || speechStatus}</p>}
                {anchorStatus === reopenForAnchors && (
                  <button className='btn btn-sm pointer-events-auto' type='button' onClick={reopen}>重新打开书籍</button>
                )}
              </div>
            </div>
          </div>
        )}
      </Providers>
    </EnvProvider> : <ReaderStatus message={error || stage} action={canReopen ? reopen : undefined} actionLabel='重新打开书籍' />}
    {historyStatus && createPortal(<ReaderStatus message={historyStatus.message} action={historyStatus.retry} actionLabel='重试' />, document.body)}
  </>;
}
