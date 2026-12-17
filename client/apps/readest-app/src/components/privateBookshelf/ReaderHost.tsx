import { useEffect, useState } from 'react';
import { eventDispatcher } from '@/utils/event';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import Reader from '@/app/reader/components/Reader';
import Providers from '@/components/Providers';
import { EnvProvider } from '@/context/EnvContext';
import { useBookDataStore } from '@/store/bookDataStore';
import { useLibraryStore } from '@/store/libraryStore';
import { useReaderStore } from '@/store/readerStore';
import { ApiError, PrivateBookshelfApi } from '@/services/privateBookshelf/api';
import { PrivateBookshelfTTSClient } from '@/services/privateBookshelf/PrivateBookshelfTTSClient';
import {
  registerPrivateBookshelfBookIdResolver, registerPrivateBookshelfTTSClient,
  unregisterPrivateBookshelfBookIdResolver, unregisterPrivateBookshelfTTSClient,
} from '@/services/privateBookshelf/registerTTSClient';
import { loadHostConfig } from '@/services/privateBookshelf/config';
import { loadSession, saveSession } from '@/services/privateBookshelf/session';
import {
  isBookContentVersionConflict, PrivateReaderBook, privateReaderBooks, privateShelfUrl,
} from '@/services/privateBookshelf/readerHost';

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

export default function ReaderHost({ bookId }: { bookId?: string } = {}) {
  const [hash, setHash] = useState('');
  const [error, setError] = useState('');
  const [speechStatus, setSpeechStatus] = useState('');
  const [canReopen, setCanReopen] = useState(false);

  useEffect(() => {
    const id = bookId ?? new URLSearchParams(window.location.search).get('book');
    const host = loadHostConfig();
    let session = loadSession();
    if (!id || !/^[A-Za-z0-9_-]{1,64}$/.test(id) || !host || !session) {
      setError('请从书架登录并打开一本书。');
      return;
    }
    installNetworkPolicy(host.baseUrl);
    const controller = new AbortController();
    const { signal } = controller;
    let entry: PrivateReaderBook | undefined;
    const hasSession = () => {
      if (loadHostConfig()?.baseUrl !== host.baseUrl) return false;
      const current = loadSession();
      if (!current || !session) return false;
      if (current.loginId && current.loginId === session.loginId) {
        session = current;
        return true;
      }
      return current.refreshToken === session.refreshToken;
    };
    const clearBook = () => {
      controller.abort();
      if (!entry) return;
      const { book } = entry;
      const reader = useReaderStore.getState();
      for (const key of reader.bookKeys) {
        eventDispatcher.dispatch('tts-stop', { bookKey: key });
        reader.getView(key)?.close();
        reader.clearViewState(key);
      }
      reader.setBookKeys([]);
      useBookDataStore.getState().clearBookData(book.hash);
      useLibraryStore.getState().setLibrary([]);
      privateReaderBooks.delete(book.hash);
      entry = undefined;
    };
    const report = (message: string, locked = false) => {
      if (locked) {
        clearBook();
        setHash('');
      }
      setError(message);
    };
    const reportContentVersionConflict = () => {
      if (signal.aborted) return;
      report('书籍正文已更新。请重新打开书籍，从更新后的阅读位置继续。', true);
      setCanReopen(true);
    };
    const api = new PrivateBookshelfApi({
      host,
      session: () => session,
      onSessionRefreshed: (updated) => {
        // The old refresh token is already consumed server-side: adopt the
        // rotated session in memory first and never throw, or the consumed
        // token would be presented again and revoke the whole family.
        // Persist only while storage still belongs to this login, so a
        // switched account is never overwritten; a failed save is covered
        // by the in-memory session until a later one lands.
        const stillCurrent = hasSession();
        session = updated;
        if (stillCurrent) {
          try { saveSession(updated); } catch { /* in-memory session stands */ }
        }
      },
      fetchImpl: (input, init) => {
        if (signal.aborted || !hasSession()) return Promise.reject(new ApiError(401, 'session changed'));
        // A final keepalive progress PUT can outlive pagehide. Do not let the
        // host teardown cancel it, or allow any new requests after teardown.
        const requestSignal = init?.keepalive && init.method === 'PUT' && String(input).endsWith('/progress')
          ? AbortSignal.timeout(10000)
          : init?.signal ? AbortSignal.any([signal, init.signal]) : signal;
        return fetch(input, { ...init, signal: requestSignal, redirect: 'error', cache: 'no-store' });
      },
    });

    // Final telemetry can outlive the view, while its authorization still belongs to this login.
    const qualityApi = new PrivateBookshelfApi({ host, session: () => hasSession() ? session : null });
    registerPrivateBookshelfBookIdResolver((bookHash) => privateReaderBooks.get(bookHash)?.bookId);
    registerPrivateBookshelfTTSClient(async ({ bookHash, bookId, bookKey, signal: startup, qualityIntent }) => {
      if (startup?.aborted || signal.aborted || !hasSession() || !entry || bookHash !== entry.book.hash || bookId !== entry.bookId) {
        return null;
      }
      const snapshot = entry;
      const client = new PrivateBookshelfTTSClient(api, {
        bookId,
        contentVersion: snapshot.contentVersion ?? undefined,
        qualityIntent,
        reportQuality: (id, batch, keepalive) => qualityApi.reportPlaybackQuality(id, batch, keepalive),
        sessionSignal: signal,
        onContentVersionConflict: reportContentVersionConflict,
        enableBookCast: true,
        initialVoiceId: snapshot.voiceId,
        onVoiceChanged: (voiceId) => snapshot.saveVoice(voiceId),
        onCastStatus: (message) => { if (!signal.aborted) setSpeechStatus(message); },
        onAudioStarted: () => {
          if (!bookKey || signal.aborted) return;
          const reader = useReaderStore.getState();
          const view = reader.getView(bookKey);
          const cfi = reader.getViewSettings(bookKey)?.ttsLocation;
          if (!view || !cfi) return;
          const { index } = view.resolveCFI(cfi);
          if (Number.isInteger(index) && index >= 0) snapshot.relocate(cfi, index, 'speech');
        },
      });
      return (await client.init(startup)) && !signal.aborted ? client : null;
    });

    const open = async () => {
      // Run authenticated calls in order so an expired token rotates once.
      const detail = await api.book(id);
      const { file, contentVersion } = await api.bookFileWithVersion(id, signal);
      const progress = await api.getProgress(id, signal, contentVersion);
      const savedState = contentVersion ? await api.readerState(id, contentVersion, signal).catch((failure: unknown) => {
        if (signal.aborted || (failure instanceof ApiError && failure.status === 404 && failure.message === 'not found')) return null;
        if (failure instanceof ApiError && failure.status >= 400 && failure.status < 500) throw failure;
        report('暂时无法同步书签、阅读偏好和音色。重新打开书籍后可重试。');
        return null;
      }) : null;
      const content = bytesToHex(sha256(new Uint8Array(await file.arrayBuffer())));
      const readerHash = bytesToHex(sha256(JSON.stringify([host.baseUrl, id, content])));
      if (signal.aborted || !hasSession()) return;
      const now = Date.now();
      const book = {
        hash: readerHash, title: detail.title, author: detail.author, format: 'EPUB' as const,
        createdAt: now, updatedAt: now,
      };
      entry = new PrivateReaderBook(
        book, id, file, contentVersion, api, progress, signal, report, reportContentVersionConflict, detail.has_cover,
      );
      if (savedState) entry.restoreReaderState(savedState);
      privateReaderBooks.set(readerHash, entry);
      // useLibrary loads settings on the first mount only. Later books in
      // this document must populate the hash index before initViewState.
      const library = useLibraryStore.getState();
      if (library.libraryLoaded) library.setLibrary([book]);
      setHash(readerHash);
    };
    void open().catch((error: unknown) => {
      if (signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) {
        report('登录已过期，请返回书架重新登录。', true);
      } else if (isBookContentVersionConflict(error)) {
        reportContentVersionConflict();
      } else {
        report('无法打开这本书，请检查登录状态与书籍权限。', true);
      }
    });

    const verifySession = () => {
      if (!signal.aborted && !hasSession()) report('登录会话已变更，请返回书架重新打开。', true);
    };
    const saveInBackground = () => {
      if (document.visibilityState === 'hidden') void entry?.flush();
    };
    const saveOnLeave = () => void entry?.flush();
    const restorePage = (event: PageTransitionEvent) => {
      if (event.persisted) window.location.reload();
    };
    const failOpen = () => {
      if (!signal.aborted) report('无法渲染这本书。', true);
    };
    const playbackChanged = (event: Event) => {
      const { bookKey, state } = (event as CustomEvent<{ bookKey: string; state: string }>).detail;
      if (entry && bookKey?.startsWith(`${entry.book.hash}-`)) entry.playbackChanged(state === 'playing');
    };
    eventDispatcher.on('tts-playback-state', playbackChanged);
    eventDispatcher.on('private-reader-open-failed', failOpen);
    const savePosition = (event: Event) => {
      if (entry && hasSession()) (event as CustomEvent).detail.saved = entry.saveBeforeSwitch();
    };
    window.addEventListener('pbs:save-position', savePosition);
    window.addEventListener('pbs:session', verifySession);
    window.addEventListener('storage', verifySession);
    window.addEventListener('pagehide', saveOnLeave);
    window.addEventListener('pageshow', restorePage);
    document.addEventListener('visibilitychange', saveInBackground);
    return () => {
      eventDispatcher.off('private-reader-open-failed', failOpen);
      eventDispatcher.off('tts-playback-state', playbackChanged);
      window.removeEventListener('pbs:save-position', savePosition);
      window.removeEventListener('pbs:session', verifySession);
      window.removeEventListener('storage', verifySession);
      window.removeEventListener('pagehide', saveOnLeave);
      window.removeEventListener('pageshow', restorePage);
      document.removeEventListener('visibilitychange', saveInBackground);
      if (entry && hasSession()) void entry.flush();
      clearBook();
      unregisterPrivateBookshelfTTSClient();
      unregisterPrivateBookshelfBookIdResolver();
    };
  }, [bookId]);

  if (!hash) return (
    <main className='mx-auto max-w-md p-8'>
      <p role='status'>{error || '正在打开书籍…'}</p>
      <div className='mt-4 flex gap-2'>
        {canReopen && (
          <button className='btn btn-primary' type='button' onClick={() => window.location.reload()}>
            重新打开书籍
          </button>
        )}
        <a className='btn' href={privateShelfUrl}>返回书架</a>
      </div>
    </main>
  );

  return (
    <EnvProvider>
      <Providers>
        <Reader ids={hash} />
        {(error || speechStatus) && <p className='alert fixed bottom-4 left-4 z-50 w-auto' role='status'>{error || speechStatus}</p>}
      </Providers>
    </EnvProvider>
  );
}
