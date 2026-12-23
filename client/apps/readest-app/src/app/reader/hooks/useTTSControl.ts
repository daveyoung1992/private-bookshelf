import { useState, useRef, useEffect, useCallback, useMemo, useContext } from 'react';
import { useEnv } from '@/context/EnvContext';
import { useThemeStore } from '@/store/themeStore';
import { useBookDataStore } from '@/store/bookDataStore';
import { useReaderStore } from '@/store/readerStore';
import { useSettingsStore } from '@/store/settingsStore';
import { useBookProgress } from '@/store/readerProgressStore';
import { useProofreadStore } from '@/store/proofreadStore';
import { TransformContext } from '@/services/transformers/types';
import { proofreadTransformer } from '@/services/transformers/proofread';
import { useTranslation } from '@/hooks/useTranslation';
import {
  ensureSharedAudioContext,
  TTSController,
  TTSHighlightOptions,
  TTSVoicesGroup,
} from '@/services/tts';
import { DEFAULT_PARAGRAPH_GAP_SEC, DEFAULT_SENTENCE_GAP_SEC } from '@/services/tts/defaults';
import { scaleGapForRate } from '@/services/tts/gap';
import {
  getPrivateBookshelfTTSClient,
  hasPrivateBookshelfTTSClient,
} from '@/services/privateBookshelf/registerTTSClient';
import { privateReaderBooks, privateShelfUrl } from '@/services/privateBookshelf/readerHost';
import { PlaybackAway, playbackHost, requestBookSwitch } from '@/services/privateBookshelf/playbackNavigation';
import { fetchImageAsBase64 } from '@/utils/image';
import type { Book } from '@/types/book';
import { eventDispatcher } from '@/utils/event';
import { genSSMLRaw, parseSSMLLang } from '@/utils/ssml';
import { throttle } from '@/utils/throttle';
import { isCfiInLocation } from '@/utils/cfi';
import { getLocale } from '@/utils/misc';
import { estimateTTSTime } from '@/utils/ttsTime';
import { pageBreakFraction } from '@/utils/ttsPageFollow';
import { getTextSubRange, rangeTextExcludingInert } from '@/services/tts/wordHighlight';
import { releaseUnblockAudio, ttsMediaBridge, unblockAudio } from '@/services/tts/ttsMediaBridge';
import {
  asTTSController,
  getBookHashFromKey,
  ttsSessionManager,
  TTS_STOP_AT_CHAPTER_END,
} from '@/services/tts/TTSSessionManager';
import { getAnnotationOverlayColor } from '../utils/annotatorUtil';

interface UseTTSControlProps {
  bookKey: string;
  onRequestHidePanel?: () => void;
}

// How often to re-check whether the voice has read past the visible page while
// one sentence is sounding. Fine enough that the turn is not noticeably late,
// coarse enough to cost nothing next to the audio clock it reads.
const PAGE_FOLLOW_INTERVAL_MS = 200;

function mediaBook(bookKey: string, book: Book) {
  const entry = privateReaderBooks.get(getBookHashFromKey(bookKey));
  const { title, author } = entry?.book ?? book;
  const loadArtwork = entry?.loadArtwork ?? (() => fetchImageAsBase64(book.coverImageUrl || '/icon.png'));
  return { bookKey, title, author, loadArtwork };
}

export const useTTSControl = ({ bookKey, onRequestHidePanel }: UseTTSControlProps) => {
  const _ = useTranslation();
  const away = useContext(PlaybackAway);
  const { appService, envConfig } = useEnv();
  const { isDarkMode } = useThemeStore();
  const getBookData = useBookDataStore((s) => s.getBookData);
  const getView = useReaderStore((s) => s.getView);
  const getProgress = useReaderStore((s) => s.getProgress);
  const getViewSettings = useReaderStore((s) => s.getViewSettings);
  const setViewSettings = useReaderStore((s) => s.setViewSettings);
  const setTTSEnabled = useReaderStore((s) => s.setTTSEnabled);
  const { getMergedRules } = useProofreadStore();

  const [ttsLang, setTtsLang] = useState<string>('en');
  const [isPlaying, setIsPlaying] = useState(false);
  const [isPaused, setIsPaused] = useState(false);
  const [isWaiting, setIsWaiting] = useState(false);
  const [showIndicator, setShowIndicator] = useState(false);
  const [showBackToCurrentTTSLocation, setShowBackToCurrentTTSLocation] = useState(false);

  const [timeoutOption, setTimeoutOption] = useState(0);
  const [timeoutTimestamp, setTimeoutTimestamp] = useState(0);

  const followingTTSLocationRef = useRef(true);
  const readerAwayRef = useRef(false);
  const manualLocationRef = useRef<string | null>(null);
  const playbackNavigationRef = useRef(0);
  const sectionChangingTimestampRef = useRef(0);
  const pageFollowTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const previousSectionLabelRef = useRef<string | undefined>(undefined);
  const ttsControllerRef = useRef<TTSController | null>(null);
  const isAdoptingTTSRef = useRef(false);
  const startingTTSRef = useRef<AbortController | null>(null);
  const pendingTeardownRef = useRef<Promise<void> | null>(null);
  const teardownController = useCallback((controller: TTSController) => {
    const teardown = ttsSessionManager.stopController(getBookHashFromKey(bookKey), controller, 'user');
    const pending = Promise.all([pendingTeardownRef.current, teardown]).then(() => undefined);
    pendingTeardownRef.current = pending;
    void pending.finally(() => {
      if (pendingTeardownRef.current === pending) pendingTeardownRef.current = null;
    });
    return pending;
  }, [bookKey]);
  // Last broadcast playback state, so a follower engaging mid-session can be
  // replayed the current state on demand (see handleTTSSyncRequest).
  const playbackStateRef = useRef<'playing' | 'paused' | 'stopped'>('stopped');
  const [ttsController, setTtsController] = useState<TTSController | null>(null);
  const [playbackFailure, setPlaybackFailure] = useState<string>();
  const [castPreparationStatus, setCastPreparationStatus] = useState('');
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const update = () => {
      clearTimeout(timer);
      if (ttsController !== ttsControllerRef.current) return;
      const failure = ttsController?.playbackFailure;
      if (!failure) return setPlaybackFailure(undefined);
      const left = Math.ceil((failure.retryAt - Date.now()) / 1000);
      if (left > 0) {
        setPlaybackFailure(left + ' 秒后可重试 · ' + failure.message.split('。')[0]);
        timer = setTimeout(update, 1000);
      } else {
        setPlaybackFailure(failure.retryAt ? '现在可点播放重试 · ' + failure.message.split('。')[0] : failure.message);
      }
    };
    update();
    ttsController?.addEventListener('tts-playback-failure', update);
    document.addEventListener('visibilitychange', update);
    return () => {
      clearTimeout(timer);
      ttsController?.removeEventListener('tts-playback-failure', update);
      document.removeEventListener('visibilitychange', update);
    };
  }, [ttsController]);
  const [ttsClientsInited, setTtsClientsInitialized] = useState(false);
  const [, setSupportsPlaybackInfo] = useState(false);
  const followPlayback = useCallback(async (navigate: () => unknown, virtual = false) => {
    const entry = privateReaderBooks.get(getBookHashFromKey(bookKey));
    playbackNavigationRef.current++;
    try {
      if (entry) await entry.followPlayback(navigate, virtual);
      else await navigate();
    } finally {
      playbackNavigationRef.current--;
    }
  }, [bookKey]);
  // Private reader page navigation is independent of the currently audible
  // cursor. Share this state with both footer layouts without changing the
  // global player's transport commands.
  const setReaderAway = useCallback((away: boolean) => {
    followingTTSLocationRef.current = !away;
    if (!away) manualLocationRef.current = null;
    setShowBackToCurrentTTSLocation(away);
    if (readerAwayRef.current === away) return;
    readerAwayRef.current = away;
    void eventDispatcher.dispatch('tts-reader-away-change', { bookKey, away });
  }, [bookKey]);

  // Broadcast playback transitions on the app-wide bus so consumers that
  // can't read the hook-local isPlaying flag (RSVP, paragraph mode) can react.
  const emitPlaybackState = (state: 'playing' | 'paused' | 'stopped') => {
    playbackStateRef.current = state;
    eventDispatcher.dispatch('tts-playback-state', { bookKey, state });
  };

  // A follower (paragraph / RSVP mode) that engages mid-session asks the
  // controller to re-broadcast its current playback state and position, so it
  // can sync immediately instead of waiting for the next word/sentence boundary
  // (or forcing the user to stop and restart TTS inside the mode). Replays only
  // when a session actually exists (playing or paused).
  const handleTTSSyncRequest = (event: CustomEvent) => {
    const detail = event.detail as { bookKey?: string } | undefined;
    if (detail?.bookKey !== bookKey) return;
    const state = playbackStateRef.current;
    if (state !== 'playing' && state !== 'paused') return;
    if (!ttsControllerRef.current) return;
    // Position first, then state: RSVP's 'paused' handler drops following, which
    // would discard a position arriving after it. Position-first lets the
    // follower sync the current word/paragraph before a (possibly paused) state
    // lands. Only the entering mode listens to these events, so the order is
    // deterministic. The live flow (separate emits) is unaffected.
    ttsControllerRef.current.redispatchPosition();
    emitPlaybackState(state);
  };

  const handleTTSForward = async (event: CustomEvent) => {
    const detail = event.detail as { bookKey: string; byMark?: boolean } | undefined;
    if (detail?.bookKey !== bookKey || startingTTSRef.current) return;
    const ttsController = ttsControllerRef.current;
    if (ttsController) {
      await ttsController.forward(detail?.byMark ?? false);
    }
  };

  const handleTTSBackward = async (event: CustomEvent) => {
    const detail = event.detail as { bookKey: string; byMark?: boolean } | undefined;
    if (detail?.bookKey !== bookKey || startingTTSRef.current) return;
    const ttsController = ttsControllerRef.current;
    if (ttsController) {
      await ttsController.backward(detail?.byMark ?? false);
    }
  };

  const handleTTSHighlightSentence = (event: CustomEvent) => {
    const detail = event.detail as { bookKey: string } | undefined;
    if (detail?.bookKey !== bookKey) return;
    const sentence = ttsControllerRef.current?.getSpokenSentence();
    if (!sentence) return;
    eventDispatcher.dispatch('create-tts-highlight', { bookKey, ...sentence });
  };

  // Set the TTS rate from the app bus. The RSVP overlay is full-screen, so its
  // rate picker can't reach the TTS panel; it dispatches `tts-set-rate` and we
  // reuse the same controller rate-change path the panel uses (handleSetRate,
  // defined below — stop→setRate→start while playing, throttled). Also persists
  // the value to viewSettings so it survives like a panel change.
  const handleTTSSetRate = (event: CustomEvent) => {
    const detail = event.detail as { bookKey: string; rate?: number } | undefined;
    if (detail?.bookKey !== bookKey || typeof detail.rate !== 'number') return;
    const viewSettings = getViewSettings(bookKey);
    if (viewSettings) {
      viewSettings.ttsRate = detail.rate;
      setViewSettings(bookKey, viewSettings);
    }
    handleSetRate(detail.rate);
  };

  const handleTTSTogglePlay = async (event: CustomEvent) => {
    const detail = event.detail as { bookKey: string } | undefined;
    if (detail?.bookKey !== bookKey) return;
    if (startingTTSRef.current) {
      await handleStop(bookKey);
      return;
    }
    const ttsController = ttsControllerRef.current;
    if (!ttsController) return;
    if (ttsController.state === 'playing' || ttsController.state === 'waiting') {
      setIsPlaying(false);
      setIsPaused(true);
      emitPlaybackState('paused');
      await ttsController.pause();
    } else {
      if (hasPrivateBookshelfTTSClient()) {
        await ttsController.start();
        return;
      }
      setIsPlaying(true);
      setIsPaused(false);
      emitPlaybackState('playing');
      if (ttsController.state === 'paused') {
        await ttsController.resume();
      } else {
        await ttsController.start();
      }
    }
  };

  const handleReaderTogglePlay = async (event: CustomEvent) => {
    if (event.detail?.bookKey !== bookKey || startingTTSRef.current || isAdoptingTTSRef.current) return;
    const controller = ttsControllerRef.current;
    if (controller && !controller.terminated && !readerAwayRef.current) {
      await handleTTSTogglePlay(event);
    } else {
      await handleTTSSpeak(new CustomEvent('tts-speak', {
        detail: { bookKey, fromVisiblePage: !!controller && readerAwayRef.current },
      }));
    }
  };

  useEffect(() => {
    eventDispatcher.on('tts-speak', handleTTSSpeak);
    eventDispatcher.on('tts-reader-toggle-play', handleReaderTogglePlay);
    eventDispatcher.on('tts-stop', handleTTSStop);
    eventDispatcher.on('tts-close-book', handleTTSCloseBook);
    eventDispatcher.on('tts-forward', handleTTSForward);
    eventDispatcher.on('tts-backward', handleTTSBackward);
    eventDispatcher.on('tts-toggle-play', handleTTSTogglePlay);
    eventDispatcher.on('tts-set-rate', handleTTSSetRate);
    eventDispatcher.on('tts-highlight-sentence', handleTTSHighlightSentence);
    eventDispatcher.on('tts-sync-request', handleTTSSyncRequest);
    return () => {
      eventDispatcher.off('tts-speak', handleTTSSpeak);
      eventDispatcher.off('tts-reader-toggle-play', handleReaderTogglePlay);
      eventDispatcher.off('tts-stop', handleTTSStop);
      eventDispatcher.off('tts-close-book', handleTTSCloseBook);
      eventDispatcher.off('tts-forward', handleTTSForward);
      eventDispatcher.off('tts-backward', handleTTSBackward);
      eventDispatcher.off('tts-toggle-play', handleTTSTogglePlay);
      eventDispatcher.off('tts-set-rate', handleTTSSetRate);
      eventDispatcher.off('tts-highlight-sentence', handleTTSHighlightSentence);
      eventDispatcher.off('tts-sync-request', handleTTSSyncRequest);
      const startup = startingTTSRef.current;
      startup?.abort();
      startingTTSRef.current = null;
      if (ttsControllerRef.current) {
        const controller = ttsControllerRef.current;
        const bookHash = getBookHashFromKey(bookKey);
        const session = ttsSessionManager.getSessionByHash(bookHash);
        if (!startup && session?.controller === controller && !controller.terminated) {
          // Ownership transfers to the manager: the session keeps playing
          // headless (route unmount, deep-link book switch, split-view pane
          // close all funnel through this cleanup).
          ttsSessionManager.detach(bookHash);
        } else {
          void teardownController(controller);
        }
        ttsControllerRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Manager-driven stops (sleep timer, end of book, headless error, replaced
  // by another book) must reconcile this reader's UI when it is mounted.
  useEffect(() => {
    const onSessionChanged = (e: Event) => {
      const { reason, session } = (
        e as CustomEvent<{
          reason: string;
          session: { controller: TTSController } | null;
        }>
      ).detail;
      if (
        reason !== 'stopped' ||
        !ttsControllerRef.current ||
        session?.controller !== ttsControllerRef.current
      ) {
        return;
      }
      startingTTSRef.current?.abort();
      startingTTSRef.current = null;
      ttsControllerRef.current = null;
      setTtsController(null);
      setIsPlaying(false);
      setIsPaused(false);
      setIsWaiting(false);
      setShowIndicator(false);
      setReaderAway(false);
      void teardownController(session.controller);
      setTTSEnabled(bookKey, false);
      setTimeoutOption(0);
      setTimeoutTimestamp(0);
      onRequestHidePanel?.();
    };
    ttsSessionManager.addEventListener('session-changed', onSessionChanged);
    return () => ttsSessionManager.removeEventListener('session-changed', onSessionChanged);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookKey]);

  // Opening a book whose hash doesn't match the active session stops it —
  // unless that session's book is still mounted elsewhere (split view).
  useEffect(() => {
    const active = ttsSessionManager.getActiveSession();
    if (!active) return;
    const mountedHashes = useReaderStore.getState().bookKeys.map(getBookHashFromKey);
    if (!mountedHashes.includes(active.bookHash)) {
      void ttsSessionManager.stopActive('replaced');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookKey]);

  // Seamless reattach: adopt a live background session for this book (same
  // hash, fresh bookKey) once its view is ready. Audio never stops; the view
  // catches up. Adoption runs only in the primary pane for the hash.
  useEffect(() => {
    const bookHash = getBookHashFromKey(bookKey);
    const session = ttsSessionManager.getSessionByHash(bookHash);
    // TTS only: the reader adopts a live session by attaching its own view to
    // the controller, which no other playback source has.
    const sessionController = asTTSController(session?.controller);
    if (!sessionController || sessionController.terminated) return;
    if (ttsControllerRef.current === sessionController) return;
    const primaryKey = useReaderStore
      .getState()
      .bookKeys.find((k) => getBookHashFromKey(k) === bookHash);
    if (primaryKey !== bookKey) return;

    let cancelled = false;
    const tryAdopt = async (): Promise<boolean> => {
      if (cancelled || startingTTSRef.current || isAdoptingTTSRef.current) return false;
      const view = getView(bookKey);
      if (!view) return false;
      isAdoptingTTSRef.current = true;
      try {
        const controller = sessionController;
        ttsControllerRef.current = controller;
        setTtsController(controller);
        // Indicator on at adoption START so it never flickers in after the
        // async attach resolves.
        setShowIndicator(true);
        setTtsClientsInitialized(true);
        setTTSEnabled(bookKey, true);
        const waiting = controller.state === 'waiting';
        const paused = controller.state.includes('paused');
        setIsPlaying(!paused && !waiting);
        setIsPaused(paused);
        setIsWaiting(waiting);
        emitPlaybackState(paused || waiting ? 'paused' : 'playing');
        if (ttsSessionManager.getStopAtChapterEnd()) {
          setTimeoutOption(TTS_STOP_AT_CHAPTER_END);
          setTimeoutTimestamp(0);
        } else {
          const timer = ttsSessionManager.getSleepTimer();
          setTimeoutOption(timer?.timeoutSec ?? 0);
          setTimeoutTimestamp(timer?.firesAt ?? 0);
        }
        const bookData = getBookData(bookKey);
        if (bookData?.book) {
          ttsSessionManager.adopt(bookKey, {
            ...mediaBook(bookKey, bookData.book),
            metadataMode: getViewSettings(bookKey)?.ttsMediaMetadata ?? 'sentence',
            getSectionLabel: () => getProgress(bookKey)?.sectionLabel,
            privateWebPlayback: hasPrivateBookshelfTTSClient(),
            stopPlayback: hasPrivateBookshelfTTSClient()
              ? () => ttsSessionManager.stopController(getBookHashFromKey(bookKey), controller, 'user')
              : undefined,
          });
        }
        await controller.attachView(view, {
          bookKey,
          preprocessCallback: preprocessSSMLForTTS,
          onSectionChange: async (sectionIndex, virtual) => {
            if (ttsControllerRef.current === controller) await handleSectionChange(sectionIndex, virtual);
          },
        });
        if (ttsControllerRef.current === controller) {
          const speakingLang = controller.getSpeakingLang();
          if (speakingLang) setTtsLang(speakingLang);
        }
      } catch (err) {
        console.warn('TTS session adoption failed:', err);
      } finally {
        isAdoptingTTSRef.current = false;
      }
      return true;
    };

    const interval = setInterval(() => {
      void tryAdopt().then((done) => {
        if (done) clearInterval(interval);
      });
    }, 300);
    void tryAdopt().then((done) => {
      if (done) clearInterval(interval);
    });
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookKey]);

  // Controller event listeners (re-registered when ttsController changes)
  useEffect(() => {
    if (!ttsController || !bookKey) return;
    const isCurrent = () => ttsControllerRef.current === ttsController;
    const privatePlayback = hasPrivateBookshelfTTSClient();
    const handleNeedAuth = () => {
      if (!isCurrent()) return;
      eventDispatcher.dispatch('toast', {
        message: _('Please log in to use advanced TTS features'),
        type: 'error',
        timeout: 5000,
      });
    };

    const stopPageFollow = () => {
      if (pageFollowTimerRef.current === null) return;
      clearInterval(pageFollowTimerRef.current);
      pageFollowTimerRef.current = null;
    };

    // A sentence can be laid out across a page break, and its mark fires only
    // once, at the start. Word-reporting engines follow each word onto the next
    // page; a recorded narration is timed per phrase, so between two marks there
    // was nothing to follow and the reader sat on the first page while the voice
    // read the rest.
    //
    // Where the page stops showing the sentence is measured from the live layout
    // for this screen, font size and column width, then expressed as a fraction
    // of the sentence's text and compared against how far through its audio we
    // are. Nothing invents a word position, so the highlight still follows the
    // recording exactly.
    const followSentenceAcrossPages = (sentenceRange: Range) => {
      stopPageFollow();
      if (!isCurrent() || ttsController.getSentenceProgress() === null) return;

      const view = getView(bookKey);
      if (!view || view.renderer.scrolled) return;

      const axis = view.renderer.sideProp === 'height' ? 'y' : 'x';
      const text = rangeTextExcludingInert(sentenceRange);

      // Is the character at `offset` laid out past the trailing edge of the
      // page now showing? An offset that cannot be mapped or measured counts as
      // still on the page, so an unreadable probe can never turn the page early.
      const isBeyondPage = (offset: number) => {
        const charRange = getTextSubRange(sentenceRange, offset, offset + 1);
        const rect = charRange?.getBoundingClientRect();
        if (!rect || (rect.width === 0 && rect.height === 0)) return false;
        return rect[axis] >= view.renderer.end;
      };

      const breakAt = () => pageBreakFraction(text.length, isBeyondPage);
      // Nothing of this sentence is off the page: no follow needed.
      if (breakAt() === null) return;

      pageFollowTimerRef.current = setInterval(() => {
        const controller = ttsControllerRef.current;
        const currentView = getView(bookKey);
        if (!isCurrent() || !controller || !currentView || controller.state !== 'playing') {
          stopPageFollow();
          return;
        }
        // The user paging away or selecting text owns the view, exactly as in
        // the mark and word handlers.
        if (!followingTTSLocationRef.current) {
          stopPageFollow();
          return;
        }
        const contents = currentView.renderer.getContents();
        if (contents.some(({ doc }) => (doc.getSelection()?.toString().length ?? 0) > 0)) return;

        const progress = controller.getSentenceProgress();
        if (progress === null) {
          stopPageFollow();
          return;
        }
        // Re-measured rather than cached: a page turn moves the break, and so
        // does anything that reflows the section mid-sentence.
        const breakFraction = breakAt();
        if (breakFraction === null) {
          // The rest of the sentence is on this page now.
          stopPageFollow();
          return;
        }
        if (progress >= breakFraction) {
          void followPlayback(() => currentView.renderer.next(), !!controller.getPlaybackInfo()?.sessionId);
        }
      }, PAGE_FOLLOW_INTERVAL_MS);
    };

    const handleHighlightMark = (e: Event) => {
      if (!isCurrent()) return;
      const { cfi, sentenceCfi, preview, virtual } = (
        e as CustomEvent<{ cfi: string; sentenceCfi?: string; preview?: boolean; virtual?: boolean }>
      ).detail;
      const view = getView(bookKey);
      const progress = getProgress(bookKey);
      const viewSettings = getViewSettings(bookKey);
      const { location } = progress || {};
      if (!cfi || !view || !location || !viewSettings) return;
      // This mark supersedes any follow still running for the previous sentence.
      stopPageFollow();

      // A scrubber-drag preview navigates the view but must not move the
      // session's saved location — only a committed seek (which fires a
      // non-preview mark) does that.
      if (!preview) {
        viewSettings.ttsLocation = cfi;
        setViewSettings(bookKey, viewSettings);
      }

      const hlContents = view.renderer.getContents();
      const hlPrimaryIdx = view.renderer.primaryIndex;
      // getContents() is empty when the mark fires mid-relocate (the section is
      // still loading, or the view was torn down). Bail instead of destructuring
      // `doc` off undefined (READEST-19).
      const hlContent = hlContents.find((x) => x.index === hlPrimaryIdx) ?? hlContents[0];
      if (!hlContent) return;
      const { doc, index: viewSectionIndex } = hlContent as {
        doc: Document;
        index?: number;
      };

      const { anchor, index: ttsSectionIndex } = view.resolveCFI(cfi);
      if (viewSectionIndex !== ttsSectionIndex) {
        if (!preview && !followingTTSLocationRef.current) return;
        // TTS crossed into a new section before the view caught up. The
        // `await onSectionChange` path in TTSController fires renderer.goTo
        // via handleSectionChange, but the new paginator's #goTo can resolve
        // before the visible page actually flips when the target section is
        // already preloaded as an adjacent view — leaving the user stuck on
        // the last page of the previous chapter while audio continues. Drive
        // navigation from the highlight cfi directly, stamping the timestamp
        // so the "back-to-TTS" button stays suppressed while progress.location
        // catches up. Skip only when the user is actively selecting text.
        if (hlContents.some(({ doc }) => (doc.getSelection()?.toString().length ?? 0) > 0)) {
          return;
        }
        sectionChangingTimestampRef.current = Date.now();
        if (!privatePlayback || !preview) followingTTSLocationRef.current = true;
        void followPlayback(() => view.goTo?.(cfi), virtual);
        return;
      }

      // A drag preview is an explicit "show me there" gesture: it navigates
      // even when auto-follow was suppressed by the user paging away.
      if (!preview && !followingTTSLocationRef.current) return;

      if (hlContents.some(({ doc }) => (doc.getSelection()?.toString().length ?? 0) > 0)) {
        return;
      }

      const range = anchor(doc);
      // The cfi may not resolve to a range in this doc (stale/cross-realm doc,
      // detached node). A null range would crash scrollToAnchor (foliate reads
      // range.startContainer) or getBoundingClientRect below (READEST-21).
      if (!range) return;
      if (!view.renderer.scrolled) {
        void followPlayback(() => view.renderer.scrollToAnchor?.(range), virtual);
        // Page-follow measures where the page cuts the whole sounding sentence.
        // A chapter-only pairing highlights a one-character reading dot, so
        // follow its separate full-sentence range when the mark carries one.
        const followRange =
          sentenceCfi && sentenceCfi !== cfi
            ? (view.resolveCFI(sentenceCfi).anchor(doc) ?? range)
            : range;
        followSentenceAcrossPages(followRange);
      } else {
        const rect = range.getBoundingClientRect();
        const { start, end, sideProp } = view.renderer;
        const rangeTop = rect[sideProp === 'height' ? 'y' : 'x'];
        const rangeBottom = rangeTop + rect[sideProp === 'height' ? 'height' : 'width'];

        const showHeader = viewSettings.showHeader;
        const showFooter = viewSettings.showFooter;
        const headerScrollOverlap = showHeader ? viewSettings.marginTopPx : 0;
        const footerScrollOverlap = showFooter ? viewSettings.marginBottomPx : 0;
        const scrollingOverlap = viewSettings.scrollingOverlap;
        const outOfView =
          rangeBottom > end - footerScrollOverlap - scrollingOverlap ||
          rangeTop < start + headerScrollOverlap + scrollingOverlap;
        if (outOfView) {
          void followPlayback(() => view.renderer.scrollToAnchor?.(range), virtual);
        }
      }
    };

    // Word-level page following: turn the page as soon as the spoken word
    // moves off the visible page, instead of waiting for the next sentence's
    // mark. Only navigates when the word is outside the visible range, so
    // on-page words don't trigger relocations.
    const handleHighlightWord = (e: Event) => {
      if (!isCurrent()) return;
      const { cfi } = (e as CustomEvent<{ cfi: string }>).detail;
      const view = getView(bookKey);
      if (!cfi || !view || !followingTTSLocationRef.current) return;

      const hlContents = view.renderer.getContents();
      const hlPrimaryIdx = view.renderer.primaryIndex;
      const hlContent = hlContents.find((x) => x.index === hlPrimaryIdx) ?? hlContents[0];
      if (!hlContent) return;
      const { doc, index: viewSectionIndex } = hlContent as {
        doc: Document;
        index?: number;
      };

      const { anchor, index: ttsSectionIndex } = view.resolveCFI(cfi);
      // Cross-section navigation is driven by the sentence-level mark handler.
      if (viewSectionIndex !== ttsSectionIndex) return;
      if (hlContents.some(({ doc }) => (doc.getSelection()?.toString().length ?? 0) > 0)) return;

      const wordRange = anchor(doc);
      const visibleRange = getProgress(bookKey)?.range as Range | undefined;
      if (!wordRange || !visibleRange) return;

      try {
        const ahead = wordRange.compareBoundaryPoints(Range.END_TO_START, visibleRange) > 0;
        const behind = wordRange.compareBoundaryPoints(Range.START_TO_END, visibleRange) < 0;
        if (ahead || behind) {
          void followPlayback(() => view.renderer.scrollToAnchor?.(wordRange));
        }
      } catch {
        // Ranges may briefly belong to different documents during a section
        // change; the mark handler takes over in that case.
      }
    };

    // Republish the controller's canonical position signal onto the app-wide
    // bus so paragraph mode + RSVP can follow TTS without touching the
    // controller. This MUST be its own listener: handleHighlightMark /
    // handleHighlightWord early-return on following-suppression and text
    // selection, which would silently stop the modes from following. The
    // forward fires on every controller 'tts-position', gated only by the
    // listener's lifecycle (it exists only while the controller does).
    const handlePosition = (e: Event) => {
      if (!isCurrent()) return;
      const detail = (e as CustomEvent<{ cfi: string; sectionIndex: number; kind: string }>).detail;
      if (detail.kind === 'sentence' && ttsController.state === 'playing' &&
          ttsController.getPlaybackInfo()?.sessionId) {
        privateReaderBooks.get(getBookHashFromKey(bookKey))?.relocate(detail.cfi, detail.sectionIndex, 'speech');
      }
      if (privatePlayback && readerAwayRef.current &&
          isCfiInLocation(detail.cfi, getView(bookKey)?.lastLocation?.cfi)) {
        setReaderAway(false);
      }
      void eventDispatcher.dispatch('tts-position', { bookKey, ...detail });
    };

    const handlePlaybackInfoChange = () => {
      if (!isCurrent()) return;
      setCastPreparationStatus(ttsController.castPreparationStatus);
      setSupportsPlaybackInfo(ttsController.supportsPlaybackInfo());
      void eventDispatcher.dispatch('tts-playback-info-change', { bookKey });
    };
    handlePlaybackInfoChange();

    // Lock-screen play/pause acts on the controller through the media
    // bridge; the panel derives its state from the controller, not from
    // local optimistic taps. Transit 'stopped' (every paragraph advance) is
    // ignored; terminal stops arrive via explicit stop paths.
    const handleStateChange = (e: Event) => {
      if (!isCurrent()) return;
      const { state } = (e as CustomEvent<{ state: string }>).detail;
      setIsWaiting(state === 'waiting');
      if (state === 'waiting') {
        setIsPlaying(false);
        setIsPaused(false);
        playbackStateRef.current = 'paused';
        stopPageFollow();
      } else if (state === 'playing') {
        setIsPlaying(true);
        setIsPaused(false);
        playbackStateRef.current = 'playing';
      } else if (state.includes('paused')) {
        setIsPlaying(false);
        setIsPaused(true);
        playbackStateRef.current = 'paused';
      }
    };

    const view = getView(bookKey);
    let lastVisibleCfi = view?.lastLocation?.cfi;
    const handleReaderRelocate = (event: Event) => {
      if (!isCurrent()) return;
      const cfi = view?.lastLocation?.cfi;
      const { reason } = (event as CustomEvent<{ reason: string }>).detail;
      const changed = !!cfi && cfi !== lastVisibleCfi;
      lastVisibleCfi = cfi;
      if (!changed || playbackNavigationRef.current || isAdoptingTTSRef.current ||
          !['page', 'scroll', 'snap', 'navigation'].includes(reason)) return;
      const playbackCfi = ttsController.getCurrentPlaybackCfi() ?? getViewSettings(bookKey)?.ttsLocation;
      setReaderAway(!playbackCfi || !isCfiInLocation(playbackCfi, cfi));
      if (readerAwayRef.current) {
        manualLocationRef.current = cfi;
        stopPageFollow();
      }
    };
    if (privatePlayback) view?.renderer.addEventListener('relocate', handleReaderRelocate);

    ttsController.addEventListener('tts-need-auth', handleNeedAuth);
    ttsController.addEventListener('tts-highlight-mark', handleHighlightMark);
    ttsController.addEventListener('tts-highlight-word', handleHighlightWord);
    ttsController.addEventListener('tts-position', handlePosition);
    ttsController.addEventListener('tts-state-change', handleStateChange);
    ttsController.addEventListener('tts-playback-info-change', handlePlaybackInfoChange);
    return () => {
      stopPageFollow();
      if (privatePlayback) view?.renderer.removeEventListener('relocate', handleReaderRelocate);
      ttsController.removeEventListener('tts-need-auth', handleNeedAuth);
      ttsController.removeEventListener('tts-highlight-mark', handleHighlightMark);
      ttsController.removeEventListener('tts-highlight-word', handleHighlightWord);
      ttsController.removeEventListener('tts-position', handlePosition);
      ttsController.removeEventListener('tts-state-change', handleStateChange);
      ttsController.removeEventListener('tts-playback-info-change', handlePlaybackInfoChange);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ttsController, bookKey]);

  // Location tracking — re-highlight when progress changes.
  // Reactive subscription via readerProgressStore so the effect below
  // re-runs on page turns without dragging in the whole readerStore.
  const progress = useBookProgress(bookKey);
  useEffect(() => {
    const ttsController = ttsControllerRef.current;
    if (!ttsController || startingTTSRef.current) return;

    const viewSettings = getViewSettings(bookKey);
    const ttsLocation = viewSettings?.ttsLocation;
    const { location } = progress || {};
    if (!location || !ttsLocation) return;

    // Check the actual highlighted position against the view. During
    // word-by-word playback the word can sit on a different page than the
    // sentence's ttsLocation (a sentence spanning a page break), so the word
    // position is the correct reference — otherwise the back-to-TTS button
    // wrongly appears after the view follows the word onto the next page.
    const highlightCfi =
      ttsController.getCurrentPlaybackCfi() ??
      ttsController.getCurrentHighlightCfi() ??
      ttsLocation;
    if (highlightCfi !== ttsLocation) {
      viewSettings.ttsLocation = highlightCfi;
      setViewSettings(bookKey, viewSettings);
    }
    // ...and a sentence that straddles a page break keeps its start cfi on the
    // page behind once the view follows the voice, so a recording — which has no
    // word cfi to fall back on — needs the layout asked directly.
    if (isCfiInLocation(highlightCfi, location) || ttsController.isSoundingSentenceOnScreen()) {
      if (!hasPrivateBookshelfTTSClient()) setShowBackToCurrentTTSLocation(false);
      // Word-aware re-apply: re-draws the current word during word-by-word
      // playback instead of redrawing the whole sentence over it.
      ttsController.reapplyCurrentHighlight();
    } else if (!hasPrivateBookshelfTTSClient()) {
      const msSinceSectionChange = Date.now() - sectionChangingTimestampRef.current;
      if (msSinceSectionChange < 2000) return;
      setShowBackToCurrentTTSLocation(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [progress]);

  // Location tracking — keep followingTTSLocationRef in sync with showBackToCurrentTTSLocation
  useEffect(() => {
    if (hasPrivateBookshelfTTSClient()) return;
    if (showBackToCurrentTTSLocation) {
      followingTTSLocationRef.current = false;
    } else {
      followingTTSLocationRef.current = true;
    }
  }, [showBackToCurrentTTSLocation]);

  // Location tracking — handleBackToCurrentTTSLocation
  const handleBackToCurrentTTSLocation = () => {
    const view = getView(bookKey);
    const viewSettings = getViewSettings(bookKey);
    const ttsLocation =
      ttsControllerRef.current?.getCurrentPlaybackCfi() ?? viewSettings?.ttsLocation;
    if (!view || !ttsLocation) return;

    const resolved = view.resolveNavigation(ttsLocation);
    if (hasPrivateBookshelfTTSClient()) setReaderAway(false);
    // Returning to an audible sentence must not turn a paused sentence CFI
    // into the CFI of the entire displayed page.
    void followPlayback(() => view.renderer.goTo?.(resolved), true);
  };

  const viewSettings = getViewSettings(bookKey);
  const bookData = getBookData(bookKey);
  const ttsTime = useMemo(() => {
    const rate = viewSettings?.ttsRate ?? 1;
    return estimateTTSTime(progress, rate);
  }, [progress, viewSettings?.ttsRate]);

  const getTTSTargetLang = useCallback((): string | null => {
    const vs = getViewSettings(bookKey);
    const ttsReadAloudText = vs?.ttsReadAloudText;
    if (vs?.translationEnabled && ttsReadAloudText === 'translated') {
      return vs?.translateTargetLang || getLocale();
    } else if (vs?.translationEnabled && ttsReadAloudText === 'source') {
      return bookData?.book?.primaryLanguage || '';
    }
    return null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    bookKey,
    getBookData,
    getViewSettings,
    viewSettings?.translationEnabled,
    viewSettings?.ttsReadAloudText,
    viewSettings?.translateTargetLang,
  ]);

  useEffect(() => {
    ttsControllerRef.current?.setTargetLang(getTTSTargetLang() || '');
  }, [getTTSTargetLang]);

  // SSML preprocessing
  const transformCtx: TransformContext = useMemo(
    () => ({
      bookKey,
      viewSettings: getViewSettings(bookKey)!,
      userLocale: getLocale(),
      isFixedLayout: bookData?.isFixedLayout || false,
      content: '',
      transformers: [],
      reversePunctuationTransform: true,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const preprocessSSMLForTTS = useCallback(
    async (ssml: string) => {
      const rules = getMergedRules(bookKey);
      const viewSettings = getViewSettings(bookKey)!;
      const ttsOnlyRules = rules.filter(
        (rule) =>
          rule.enabled && rule.onlyForTTS && (rule.scope === 'book' || rule.scope === 'library'),
      );
      if (ttsOnlyRules.length === 0) return ssml;

      transformCtx['content'] = ssml;
      transformCtx['viewSettings'] = viewSettings;
      ssml = await proofreadTransformer.transform(transformCtx, {
        docType: 'text/xml',
        onlyForTTS: true,
      });
      return ssml;
    },
    [bookKey, getMergedRules, getViewSettings, transformCtx],
  );

  // Section change callback
  const handleSectionChange = useCallback(
    async (sectionIndex: number, virtual = false) => {
      if (!followingTTSLocationRef.current) return;
      const view = getView(bookKey);
      const sections = view?.book.sections;
      if (!sections || sectionIndex < 0 || sectionIndex >= sections.length) return;
      sectionChangingTimestampRef.current = Date.now();
      const resolved = view.resolveNavigation(sectionIndex);
      // Await so TTSController's `await onSectionChange` doesn't proceed to
      // speak the new section before the view has finished navigating to it.
      await followPlayback(() => view.renderer.goTo?.(resolved), virtual);
    },
    [bookKey, getView, followPlayback],
  );

  // TTS highlight options
  const getTTSHighlightOptions = useCallback(
    (ttsHighlightOptions: TTSHighlightOptions, isBwEink: boolean) => ({
      ...ttsHighlightOptions,
      color: getAnnotationOverlayColor(ttsHighlightOptions.style, ttsHighlightOptions.color, {
        isBwEink,
        isDarkMode,
      }),
    }),
    [isDarkMode],
  );

  useEffect(() => {
    const ttsHighlightOptions = viewSettings?.ttsHighlightOptions;
    if (ttsControllerRef.current && ttsHighlightOptions) {
      ttsControllerRef.current.updateHighlightOptions(
        getTTSHighlightOptions(
          ttsHighlightOptions,
          viewSettings!.isEink && !viewSettings!.isColorEink,
        ),
      );
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    viewSettings?.ttsHighlightOptions,
    viewSettings?.isEink,
    viewSettings?.isColorEink,
    getTTSHighlightOptions,
  ]);

  useEffect(() => {
    if (ttsControllerRef.current && viewSettings?.ttsHighlightGranularity) {
      ttsControllerRef.current.setHighlightGranularity(viewSettings.ttsHighlightGranularity);
    }
  }, [viewSettings?.ttsHighlightGranularity]);

  // handleStop (defined before handleTTSSpeak/handleTTSStop which reference it)
  const handleStop = useCallback(
    async (bookKey: string) => {
      const ttsController = ttsControllerRef.current;
      startingTTSRef.current?.abort();
      startingTTSRef.current = null;
      // Reset all UI/session state up front — including the TTS toggle
      // (ttsEnabled) and indicator that color the TTS icon — so disabling TTS
      // always takes effect immediately. The teardown below is best-effort and
      // must never block or skip these resets if it hangs or throws, which was
      // observed with iOS system TTS (Edge TTS was unaffected). See #4676.
      ttsControllerRef.current = null;
      setTtsController(null);
      setIsPlaying(false);
      setIsPaused(false);
      setIsWaiting(false);
      emitPlaybackState('stopped');
      onRequestHidePanel?.();
      setShowIndicator(false);
      setReaderAway(false);
      previousSectionLabelRef.current = undefined;
      setTTSEnabled(bookKey, false);
      getView(bookKey)?.deselect();
      releaseUnblockAudio();

      // Unbind immediately: controller shutdown can stall on iOS system TTS,
      // but lock-screen Now Playing must still disappear at once (#4676).
      // The manager owns the joinable teardown so deletion cannot race its
      // still-open cache database.
      ttsMediaBridge.unbind();
      if (ttsController) {
        await teardownController(ttsController);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [appService],
  );

  // On leaving for the shelf, a manually moved reading position supersedes a
  // paused listening cursor. Keep the session available while the reader is
  // visible, or while another book is open for a possible confirmed switch.
  useEffect(() => {
    if (!away || !hasPrivateBookshelfTTSClient()) return;
    const path = playbackHost().location.pathname;
    if (path !== privateShelfUrl && path !== `${privateShelfUrl}index.html` &&
        path !== privateShelfUrl.slice(0, -1)) return;
    const controller = ttsControllerRef.current;
    const cfi = manualLocationRef.current;
    const view = getView(bookKey);
    const entry = privateReaderBooks.get(getBookHashFromKey(bookKey));
    if (!controller?.state.includes('paused') || !cfi || !view || !entry?.active) return;
    const { index } = view.resolveCFI(cfi);
    const settings = getViewSettings(bookKey);
    if (settings) setViewSettings(bookKey, { ...settings, ttsLocation: cfi });
    void handleStop(bookKey);
    // Also covers moving while playing, then pausing before leaving. Manual
    // relocations during active speech are deliberately ignored by progress
    // persistence, so commit the visible reading cursor now that audio stopped.
    entry.playbackChanged(false);
    entry.relocateView(view, index, 'navigation', cfi);
    entry.saveBeforeSwitch();
  }, [away, bookKey, getView, getViewSettings, setViewSettings, handleStop]);

  // handleTTSSpeak / handleTTSStop (plain functions, registered once at mount via closure)
  const handleTTSSpeak = async (event: CustomEvent) => {
    const { bookKey: ttsBookKey, range, index, oneTime = false, fromVisiblePage = false } = event.detail;
    if (bookKey !== ttsBookKey) return;
    if (requestBookSwitch()) return;
    // Guard against concurrent starts (e.g. rapid double-clicks on the TTS
    // icon). Without this, both invocations race past the `await`s below and
    // end up creating two TTSController instances that speak simultaneously.
    if (startingTTSRef.current || isAdoptingTTSRef.current) return;
    const qualityStartedAt = performance.now();
    const startup = startingTTSRef.current = new AbortController();

    try {
      const view = getView(bookKey);
      const progress = getProgress(bookKey);
      const viewSettings = getViewSettings(bookKey);
      const bookData = getBookData(bookKey);
      if (!view || !progress || !viewSettings || !bookData || !bookData.book) return;
      const location = view.lastLocation?.cfi ?? progress.location;
      const ttsSpeakRange = range as Range | null;
      let ttsFromRange = ttsSpeakRange;
      let ttsFromIndex = typeof index === 'number' ? index : null;
      if (fromVisiblePage) {
        // Foliate's last relocate is synchronous. The progress store can still
        // contain the previous page until its next animation-frame commit.
        ttsFromIndex = view.lastLocation?.cfi ? view.resolveCFI(view.lastLocation.cfi).index : progress.index;
        ttsFromRange = view.lastLocation?.range ?? (view.lastLocation?.cfi ? null : progress.range);
      } else if (!ttsFromRange && viewSettings.ttsLocation) {
        const ttsCfi = viewSettings.ttsLocation;
        if (isCfiInLocation(ttsCfi, location)) {
          const { index, anchor } = view.resolveCFI(ttsCfi);
          const { doc } = view.renderer.getContents().find((x) => x.index === index) || {};
          if (doc) {
            ttsFromRange = anchor(doc);
            ttsFromIndex = index;
          }
        }
      }

      if (ttsFromIndex === null) {
        ttsFromIndex = progress.index;
      }

      if (!fromVisiblePage && !ttsFromRange && !bookData.isFixedLayout) {
        ttsFromRange = progress.range;
      }

      const currentSection = view.renderer.getContents().find((x) => x.index === ttsFromIndex);
      const startCfi = fromVisiblePage ? location : ttsFromRange && currentSection
        ? view.getCFI(currentSection.index ?? 0, ttsFromRange) : undefined;
      const primaryLang = bookData.book.primaryLanguage;
      const previousController = ttsControllerRef.current;

      try {
        const privateWebPlayback = hasPrivateBookshelfTTSClient();
        // No use_background_audio here: on iOS the native-tts media session
        // claims the audio session itself on activation (non-mixable
        // .playback/.spokenAudio). The old call set .mixWithOthers, which
        // disqualifies the app from Now Playing and fought the claim.
        setTtsClientsInitialized(false);

        // Show the mini player immediately, in the "playing" state: client
        // init below can take a while and the session is conceptually already
        // starting. The catch handler rolls both back if the start fails.
        setShowIndicator(true);
        setIsPlaying(true);
        setIsPaused(false);
        setIsWaiting(false);
        const ttsController: TTSController = new TTSController(
          appService,
          view,
          // Moke embedded reader: auth is disabled, so `user` is always null.
          false,
          preprocessSSMLForTTS,
          async (sectionIndex, virtual) => {
            if (ttsControllerRef.current === ttsController) await handleSectionChange(sectionIndex, virtual);
          },
        );
        // The constructor takes the view directly (attachView, which also binds
        // this, only runs on the background-session reattach path), so set the
        // book key here or the per-book audio cache never gets a hash to open.
        ttsController.bookKey = bookKey;
        ttsController.pairedAudiobook = bookData.config?.audiobook;
        ttsControllerRef.current = ttsController;
        setTtsController(ttsController);
        if (privateWebPlayback) {
          setReaderAway(false);
        } else if (startCfi && isCfiInLocation(startCfi, location)) {
          setShowBackToCurrentTTSLocation(false);
        }
        ttsSessionManager.claim(bookKey, ttsController, {
          ...mediaBook(bookKey, bookData.book),
          metadataMode: viewSettings.ttsMediaMetadata ?? 'sentence',
          getSectionLabel: () => getProgress(bookKey)?.sectionLabel,
          privateWebPlayback,
          stopPlayback: privateWebPlayback
            ? () => ttsSessionManager.stopController(getBookHashFromKey(bookKey), ttsController, 'user')
            : undefined,
        });
        // Unlock in the original gesture, after replacing any prior session.
        // The private player can reuse this element for actual media.
        unblockAudio(!privateWebPlayback);
        void ensureSharedAudioContext();
        // Reflect a standing "End of Chapter" preference (or an already-armed
        // numeric timer) on the button immediately, rather than waiting for
        // the next stop/reattach cycle to notice it.
        if (ttsSessionManager.getStopAtChapterEnd()) {
          setTimeoutOption(TTS_STOP_AT_CHAPTER_END);
          setTimeoutTimestamp(0);
        } else {
          const timer = ttsSessionManager.getSleepTimer();
          if (timer) {
            setTimeoutOption(timer.timeoutSec);
            setTimeoutTimestamp(timer.firesAt);
          }
        }

        // Must precede init(): it decides whether this session plays the book's
        // own narration or a synthesized voice.
        ttsController.useNarration = viewSettings.ttsUseNarration ?? true;
        const isCurrentStart = () => !startup.signal.aborted && ttsControllerRef.current === ttsController;
        // Claim first to retain the global session and its sleep timer. Join the
        // manager's old-controller teardown before touching the shared view.tts
        // or starting new synthesis (shutdown clears the shared text source).
        if (previousController) await teardownController(previousController);
        else if (pendingTeardownRef.current) await pendingTeardownRef.current;
        if (!isCurrentStart()) return;
        if (startCfi) {
          const currentSettings = getViewSettings(bookKey);
          if (currentSettings) setViewSettings(bookKey, { ...currentSettings, ttsLocation: startCfi });
        }
        await ttsController.init({ at: qualityStartedAt, chapter: Math.max(1, ttsFromIndex + 1) });
        if (!isCurrentStart()) return;
        await ttsController.initViewTTS(ttsFromIndex);
        if (!isCurrentStart()) return;
        if (fromVisiblePage && startCfi && ttsFromRange && view.tts) {
          // Pagination may have replaced the rendered document during startup.
          // Re-anchor the captured visible range on the new TTS text source.
          ttsFromRange = view.resolveCFI(startCfi).anchor(view.tts.doc);
          if (!ttsFromRange) throw new Error('Cannot resolve the visible reading position');
        }
        ttsController.updateHighlightOptions(
          getTTSHighlightOptions(
            viewSettings.ttsHighlightOptions,
            viewSettings.isEink && !viewSettings.isColorEink,
          ),
        );
        ttsController.setHighlightGranularity(viewSettings.ttsHighlightGranularity ?? 'word');
        // A recording has no audio for arbitrary text: it only exists as the
        // clips the publisher timed. Reading a selection aloud from one
        // therefore means starting the narration where that passage is
        // narrated, rather than handing it text it cannot synthesize — which
        // ended the utterance immediately and killed the session.
        const speakSelection = oneTime && !!ttsSpeakRange;
        const narrateSelection = speakSelection && ttsController.narrationActive;
        const ssml =
          speakSelection && !narrateSelection
            ? genSSMLRaw(ttsSpeakRange!.toString().trim())
            : narrateSelection
              ? ttsController.startFromRange(ttsSpeakRange!)
              : ttsFromRange
                ? ttsController.startFromRange(ttsFromRange)
                : view.tts?.start();
        if (ssml) {
          const lang = parseSSMLLang(ssml, primaryLang) || 'en';
          if (!privateWebPlayback) {
            setIsPlaying(true);
            emitPlaybackState('playing');
          }
          setTtsLang(lang);

          ttsController.setLang(lang);
          ttsController.setRate(viewSettings.ttsRate);
          ttsController.setSentenceGap(viewSettings.ttsSentenceGap ?? DEFAULT_SENTENCE_GAP_SEC);
          ttsController.setParagraphGap(viewSettings.ttsParagraphGap ?? DEFAULT_PARAGRAPH_GAP_SEC);
          // Narrating a selection is an ordinary session started at that point,
          // so it must not be treated as a one-shot utterance that stops the
          // session the moment the first clip ends.
          void ttsController.speak(ssml, oneTime && !narrateSelection, () => {
            if (isCurrentStart()) void handleStop(bookKey);
          });
          ttsController.setTargetLang(getTTSTargetLang() || '');
        } else {
          // Nothing to speak: roll back the optimistic playing state.
          ttsController.finishPrivatePlaybackQuality('canceled');
          await handleStop(bookKey);
          return;
        }
        setSupportsPlaybackInfo(ttsController.supportsPlaybackInfo());
        setTtsClientsInitialized(true);
        setTTSEnabled(bookKey, true);
      } catch (error) {
        if (startup.signal.aborted) return;
        ttsControllerRef.current?.finishPrivatePlaybackQuality('error', error);
        void handleStop(bookKey);
        eventDispatcher.dispatch('toast', {
          message: _('TTS not supported for this document'),
          type: 'error',
        });
        console.error(error);
      }
    } finally {
      if (startingTTSRef.current === startup) startingTTSRef.current = null;
    }
  };

  const handleTTSStop = async (event: CustomEvent) => {
    const { bookKey: ttsBookKey } = event.detail;
    if (bookKey !== ttsBookKey) return;
    if (ttsControllerRef.current) {
      await handleStop(bookKey);
    } else {
      await ttsSessionManager.stopBook(getBookHashFromKey(bookKey), 'user');
    }
  };

  // Book close (back to library): a live session goes headless instead of
  // dying. Gate on `terminated`, NOT the state value — chapter transitions
  // sit in transit 'stopped' for seconds and closing during one must detach.
  const handleTTSCloseBook = async (event: CustomEvent) => {
    const { bookKey: closingKey } = event.detail;
    if (bookKey !== closingKey) return;
    const controller = ttsControllerRef.current;
    if (!controller) return;
    if (!controller.terminated) {
      ttsSessionManager.detach(getBookHashFromKey(bookKey));
    } else {
      await handleStop(bookKey);
    }
  };

  // Sentence-snapped seek used by the lock-screen scrubber and the panel.
  const handleSeekTo = useCallback(async (seconds: number) => {
    if (startingTTSRef.current) return;
    const ttsController = ttsControllerRef.current;
    if (!ttsController) return;
    await ttsController.seekToTime(seconds);
  }, []);

  // Throttled by the scrubber: preview the location under an in-flight drag
  // (navigate + highlight) without moving the session.
  const handleSeekPreview = useCallback((seconds: number) => {
    if (!startingTTSRef.current) ttsControllerRef.current?.previewSeekTime(seconds);
  }, []);

  const handleGetPlaybackInfo = useCallback(() => {
    const ttsController = ttsControllerRef.current;
    if (!ttsController) return null;
    // Kick the lazy timeline build (off the playback critical path); the
    // first polls return null until it lands and the UI shows a
    // disabled/reserved row for that state.
    void ttsController.ensureTimeline();
    return ttsController.getPlaybackInfo();
  }, []);

  const handleSupportsPlaybackInfo = useCallback(() => {
    return ttsControllerRef.current?.supportsPlaybackInfo() ?? false;
  }, []);

  // Stable handle for the download/chapters surface (reads the cache and
  // drives headless pre-synthesis off the playback path). MUST be memoized:
  // an inline arrow here changes identity every render, which would cascade
  // through useTTSDownloads' refresh callback into its effect and spin an
  // infinite render loop the moment the sheet opens.
  const getController = useCallback(() => ttsControllerRef.current, []);

  // Playback callbacks
  const handleTogglePlay = useCallback(async () => {
    if (startingTTSRef.current) {
      await handleStop(bookKey);
      return;
    }
    const ttsController = ttsControllerRef.current;
    if (!ttsController) return;

    if (ttsController.state === 'playing' || ttsController.state === 'waiting') {
      setIsPlaying(false);
      setIsPaused(true);
      emitPlaybackState('paused');
      await ttsController.pause();
    } else if (isPaused) {
      if (hasPrivateBookshelfTTSClient()) {
        await ttsController.start();
        return;
      }
      setIsPlaying(true);
      setIsPaused(false);
      emitPlaybackState('playing');
      // start for forward/backward/setvoice-paused
      // set rate don't pause the tts
      if (ttsController.state === 'paused') {
        await ttsController.resume();
      } else {
        await ttsController.start();
      }
    }
  }, [bookKey, handleStop, isPaused]);

  const handleBackward = useCallback(async (byMark = false) => {
    if (startingTTSRef.current) return;
    const ttsController = ttsControllerRef.current;
    if (ttsController) {
      await ttsController.backward(byMark);
    }
  }, []);

  const handleForward = useCallback(async (byMark = false) => {
    if (startingTTSRef.current) return;
    const ttsController = ttsControllerRef.current;
    if (ttsController) {
      await ttsController.forward(byMark);
    }
  }, []);

  const handlePause = useCallback(async () => {
    if (startingTTSRef.current) {
      await handleStop(bookKey);
      return;
    }
    const ttsController = ttsControllerRef.current;
    if (ttsController) {
      setIsPlaying(false);
      setIsPaused(true);
      emitPlaybackState('paused');
      await ttsController.pause();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookKey, handleStop]);

  // The pauses between sentences and between paragraphs are derived from the
  // playback rate, so every entry point that changes the rate has to re-derive
  // them or they stay scaled for the previous one. They all funnel through
  // handleSetRate, which makes this the single owner: scaling the gap here AND
  // again at schedule time gave base/rate^1.6 (#5750).
  const applyRateScaledGaps = useCallback(
    (rate: number) => {
      const sentenceGap = scaleGapForRate(DEFAULT_SENTENCE_GAP_SEC, rate);
      const paragraphGap = scaleGapForRate(DEFAULT_PARAGRAPH_GAP_SEC, rate);
      // Live: both are read at schedule time, so neither needs a restart.
      ttsControllerRef.current?.setSentenceGap(sentenceGap);
      ttsControllerRef.current?.setParagraphGap(paragraphGap);
      const viewSettings = getViewSettings(bookKey);
      if (viewSettings) {
        viewSettings.ttsSentenceGap = sentenceGap;
        viewSettings.ttsParagraphGap = paragraphGap;
        setViewSettings(bookKey, viewSettings);
      }
      // Read the store fresh at call time: a `settings` captured at render goes
      // stale if anything else persisted settings since this hook mounted.
      const { settings, setSettings, saveSettings } = useSettingsStore.getState();
      settings.globalViewSettings.ttsSentenceGap = sentenceGap;
      settings.globalViewSettings.ttsParagraphGap = paragraphGap;
      setSettings(settings);
      saveSettings(envConfig, settings);
    },
    [bookKey, envConfig, getViewSettings, setViewSettings],
  );

  // Rate/voice/timeout/bar controls
  // rate range: 0.5 - 3, 1.0 is normal speed.
  // Short throttle: live AVPlayer rate changes are cheap; the old 3s window
  // dropped trailing slider commits so the UI showed a new speed while audio
  // kept the previous one.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const handleSetRate = useCallback(
    throttle(async (rate: number) => {
      // Before the controller check: the rate is persisted whether or not a
      // session is running (the RSVP overlay can set it with Read Aloud
      // stopped), so the pauses have to follow it either way or the next
      // session starts with pauses scaled for the old rate.
      applyRateScaledGaps(rate);
      const ttsController = ttsControllerRef.current;
      if (!ttsController) return;
      if (hasPrivateBookshelfTTSClient()) {
        await ttsController.setRate(rate);
        return;
      }
      // Native MO / Edge AVPlayer can change rate without tearing down the
      // session. stop→start on continuous narration was racing the rate
      // invoke and often left playback at the old speed.
      if (
        ttsController.state === 'playing' &&
        (ttsController.getPlaybackInfo()?.sessionId ||
          ttsController.ttsClient.getCapabilities().liveRateChange)
      ) {
        await ttsController.setRate(rate);
        return;
      }
      if (ttsController.state === 'playing') {
        await ttsController.stop();
        if (ttsControllerRef.current !== ttsController) return;
        await ttsController.setRate(rate);
        if (ttsControllerRef.current === ttsController) await ttsController.start();
      } else {
        await ttsController.setRate(rate);
      }
    }, 200),
    [],
  );

  const handleSetVoice = useMemo(() => {
    const isCurrent = (controller: TTSController) =>
      ttsControllerRef.current === controller && !controller.terminated;
    const selectVoice = async (controller: TTSController, voice: string, lang: string, resumePreview = false) => {
      if (!isCurrent(controller)) return;
      const privateClient = getPrivateBookshelfTTSClient(controller.ttsClient);
      const wasPlaying = controller.state === 'playing' || controller.state === 'waiting';
      if (!privateClient) {
        if (wasPlaying) await controller.stop();
        if (!isCurrent(controller)) return;
        await controller.setVoice(voice, lang);
        if (wasPlaying && isCurrent(controller)) await controller.start();
        return;
      }

      // The picker has revoked the sample's automatic resume. Restart only
      // this controller, after the chosen voice is active.
      const resume = resumePreview && controller.state.includes('paused');
      const previous = privateClient.getVoiceId();
      if (previous === voice) {
        // Confirm the current default without resetting playback or its cast binding.
        await privateClient.setVoice(voice);
        if (resume && isCurrent(controller)) await controller.start(false);
        return;
      }
      try {
        await controller.setVoice(voice, lang);
        // A stale or unavailable id can be ignored without rejecting setVoice.
        if (!isCurrent(controller) || controller.getVoiceId() !== voice) {
          throw new Error('Voice unavailable');
        }
        if (wasPlaying || resume) await controller.start();
      } catch (error) {
        // Restore the selection if startup failed after the engine committed it.
        // Never restart synthesis automatically on failure.
        if (isCurrent(controller) && controller.getVoiceId() === voice) {
          await controller.setVoice(previous, lang);
        }
        throw error;
      }
    };
    const selectThrottled = throttle(selectVoice, 3000);
    let pendingPrivateSelection = Promise.resolve();
    return (voice: string, lang: string, resumePreview = false): void | Promise<void> => {
      const controller = ttsControllerRef.current;
      if (!controller) return;
      if (getPrivateBookshelfTTSClient(controller.ttsClient)) {
        // Keep later selections usable after failure, but let the picker observe this result.
        const selection = pendingPrivateSelection.then(() => selectVoice(controller, voice, lang, resumePreview));
        pendingPrivateSelection = selection.catch(() => undefined);
        return selection;
      } else {
        selectThrottled(controller, voice, lang);
      }
    };
  }, []);

  const handleGetVoices = async (lang: string): Promise<TTSVoicesGroup[]> => {
    const ttsController = ttsControllerRef.current;
    if (!ttsController) return [];
    if (!lang && hasPrivateBookshelfTTSClient()) {
      // The private picker needs the catalog's provider groups for search.
      const client = getPrivateBookshelfTTSClient(ttsController.ttsClient);
      if (client) return client.getVoices(lang);
    }
    return ttsController.getVoices(lang);
  };

  const handleGetVoiceId = () => {
    const ttsController = ttsControllerRef.current;
    if (ttsController) {
      return ttsController.getVoiceId();
    }
    return '';
  };

  // The timer lives in the session manager so it survives reader unmount and
  // stops a background session (a hook-local timer would fire into a dead
  // closure and orphan the audio). TTS_STOP_AT_CHAPTER_END is a sentinel
  // sharing this same picker/option list - "stop when the current chapter
  // ends" instead of a fixed duration - so it's routed to the manager's
  // chapter-end mode instead of the numeric setSleepTimer.
  const handleSelectTimeout = (_bookKey: string, value: number) => {
    setTimeoutOption(value);
    if (value === TTS_STOP_AT_CHAPTER_END) {
      ttsSessionManager.setStopAtChapterEnd(true);
      setTimeoutTimestamp(0);
    } else {
      ttsSessionManager.setStopAtChapterEnd(false);
      ttsSessionManager.setSleepTimer(value);
      setTimeoutTimestamp(value > 0 ? Date.now() + value * 1000 : 0);
    }
  };

  const refreshTtsLang = useCallback(() => {
    const speakingLang = ttsControllerRef.current?.getSpeakingLang();
    if (speakingLang) {
      setTtsLang(speakingLang);
    }
  }, []);

  return {
    isPlaying,
    isPaused,
    playbackFailure,
    castPreparationStatus: ttsController ? castPreparationStatus : '',
    isWaiting: isWaiting && ttsController !== null,
    ttsLang,
    ttsClientsInited,
    isTTSActive: ttsController !== null,
    showIndicator,
    showBackToCurrentTTSLocation,
    timeoutOption,
    timeoutTimestamp,
    chapterRemainingSec: ttsTime.chapterRemainingSec,
    bookRemainingSec: ttsTime.bookRemainingSec,
    finishAtTimestamp: ttsTime.finishAtTimestamp,
    handleTogglePlay,
    handleBackward,
    handleForward,
    handlePause,
    handleSetRate,
    handleSetVoice,
    handleGetVoices,
    handleGetVoiceId,
    handleSelectTimeout,
    handleBackToCurrentTTSLocation,
    handleSeekTo,
    handleSeekPreview,
    handleGetPlaybackInfo,
    handleSupportsPlaybackInfo,
    refreshTtsLang,
    getController,
  };
};
