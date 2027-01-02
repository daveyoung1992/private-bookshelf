import clsx from 'clsx';
import React, { useCallback, useMemo, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { useMediaQuery } from 'react-responsive';
import { useEnv } from '@/context/EnvContext';
import { useSpatialNavigation } from '@/app/reader/hooks/useSpatialNavigation';
import { useReaderStore } from '@/store/readerStore';
import { useSidebarStore } from '@/store/sidebarStore';
import { useBookDataStore } from '@/store/bookDataStore';
import { FIXED_LAYOUT_FORMATS } from '@/types/book';
import { useTranslation } from '@/hooks/useTranslation';
import { useDeviceControlStore } from '@/store/deviceStore';
import { eventDispatcher } from '@/utils/event';
import type { FooterBarProps, NavigationHandlers, FooterBarChildProps } from './types';
import { debounce } from '@/utils/debounce';
import { isForcedMobileLayout } from '../../utils/mobileLayout';
import { RSVPControl } from '../rsvp';
import MobileFooterBar from './MobileFooterBar';
import DesktopFooterBar from './DesktopFooterBar';
import { getFooterBarPosition } from './position';
import { useReaderToolHistory } from './useReaderToolHistory';
import { useReaderLayer } from '@/components/privateBookshelf/readerLayers';
import { PlaybackAway, playbackHost, useNowPlaying } from '@/services/privateBookshelf/playbackNavigation';
import { cancelPreview } from '@/services/privateBookshelf/previewAudio';
import { isPrivateReader, privateReaderBooks } from '@/services/privateBookshelf/readerHost';
import { useSettingsStore } from '@/store/settingsStore';
import { getBookHashFromKey } from '@/services/tts/TTSSessionManager';
import TTSControl from '../tts/TTSControl';

const FooterBar: React.FC<FooterBarProps> = ({
  bookKey,
  bookFormat,
  section,
  pageinfo,
  isHoveredAnim,
  gridInsets,
}) => {
  const _ = useTranslation();
  const { appService } = useEnv();
  const { getConfig, setConfig, getBookData } = useBookDataStore();
  const { hoveredBookKey, setHoveredBookKey, bottomBarTab, setBottomBarTab } = useReaderStore();
  const { getView, getViewState, getProgress, getViewSettings } = useReaderStore();
  const { isSideBarVisible, isSideBarPinned, setSideBarVisible } = useSidebarStore();
  const { acquireBackKeyInterception, releaseBackKeyInterception } = useDeviceControlStore();

  const view = getView(bookKey);
  const config = getConfig(bookKey);
  const bookData = getBookData(bookKey);
  const viewState = getViewState(bookKey);
  const progress = getProgress(bookKey);
  const viewSettings = getViewSettings(bookKey);

  const entry = isPrivateReader ? privateReaderBooks.get(getBookHashFromKey(bookKey)) : undefined;
  const moreSettings = useSettingsStore(state => isPrivateReader && bottomBarTab === 'font' &&
    state.isSettingsDialogOpen && state.settingsDialogBookKey === bookKey);
  const actionTab = hoveredBookKey === bookKey || moreSettings === true ? bottomBarTab : '';
  const isVisible = hoveredBookKey === bookKey;

  const docs = view?.renderer.getContents() ?? [];
  const pointerInDoc = docs.some(({ doc }) => doc?.body?.style.cursor === 'pointer');

  const progressInfo = useMemo(
    () => (FIXED_LAYOUT_FORMATS.has(bookFormat) ? section : pageinfo),
    [bookFormat, section, pageinfo],
  );

  const progressValid = !!progressInfo && progressInfo.total > 0 && progressInfo.current >= 0;
  const progressFraction = useMemo(() => {
    if (progressValid && progressInfo.total > 0 && progressInfo.current >= 0) {
      return (progressInfo.current + 1) / progressInfo.total;
    }
    return 0;
  }, [progressValid, progressInfo]);

  const handleProgressChange = useMemo(
    () =>
      debounce((value: number) => {
        view?.goToFraction(value / 100.0);
      }, 100),
    [view],
  );

  useEffect(() => () => handleProgressChange.cancel(), [handleProgressChange, actionTab]);

  const handleGoPrevPage = useCallback(() => {
    view?.renderer.prev();
  }, [view]);

  const handleGoNextPage = useCallback(() => {
    view?.renderer.next();
  }, [view]);

  const handleGoPrevSection = useCallback(() => {
    view?.renderer.prevSection?.();
  }, [view]);

  const handleGoNextSection = useCallback(() => {
    view?.renderer.nextSection?.();
  }, [view]);

  const handleGoBack = useCallback(() => {
    view?.history.back();
  }, [view]);

  const handleGoForward = useCallback(() => {
    view?.history.forward();
  }, [view]);

  const [ttsFromHere, setTtsFromHere] = useState(false);
  const currentPlayback = useNowPlaying();
  const ttsPlaying = !!entry && currentPlayback?.bookId === entry.bookId && currentPlayback.playing;
  useEffect(() => {
    if (!isPrivateReader) return;
    const update = (event: CustomEvent<{ bookKey: string; away: boolean }>) => {
      if (event.detail.bookKey === bookKey) setTtsFromHere(event.detail.away);
    };
    eventDispatcher.on('tts-reader-away-change', update);
    return () => eventDispatcher.off('tts-reader-away-change', update);
  }, [bookKey]);

  const handleSpeakText = useCallback(() => {
    if (!view || !viewState) return;
    if (isPrivateReader) {
      setBottomBarTab('');
      cancelPreview();
      void eventDispatcher.dispatch('tts-reader-toggle-play', { bookKey });
      return;
    }
    if (!progress) return;
    const eventType = viewState.ttsEnabled ? 'tts-stop' : 'tts-speak';
    void eventDispatcher.dispatch(eventType, { bookKey });
  }, [view, progress, viewState, bookKey, setBottomBarTab]);

  const handleSetActionTab = useCallback(
    (tab: string) => {
      if (isPrivateReader && tab === 'tts') {
        handleSpeakText();
        return;
      }
      setBottomBarTab(bottomBarTab === tab ? '' : tab);

      if (tab === 'tts') {
        if (viewState?.ttsEnabled) {
          setHoveredBookKey('');
        }
        handleSpeakText();
      } else if (tab === 'toc' && !isPrivateReader) {
        setHoveredBookKey('');
        if (config?.viewSettings) {
          setConfig(bookKey, { viewSettings: { ...config.viewSettings, sideBarTab: 'toc' } });
        }
        setSideBarVisible(true);
      } else if (tab === 'note') {
        setHoveredBookKey('');
        setSideBarVisible(true);
        if (config?.viewSettings) {
          setConfig(bookKey, {
            viewSettings: { ...config.viewSettings, sideBarTab: 'annotations' },
          });
        }
      }
    },
    [
      config,
      bookKey,
      bottomBarTab,
      viewState?.ttsEnabled,
      setConfig,
      setBottomBarTab,
      setSideBarVisible,
      setHoveredBookKey,
      handleSpeakText,
    ],
  );

  const navigationHandlers: NavigationHandlers = useMemo(
    () => ({
      onPrevPage: handleGoPrevPage,
      onNextPage: handleGoNextPage,
      onPrevSection: handleGoPrevSection,
      onNextSection: handleGoNextSection,
      onGoBack: handleGoBack,
      onGoForward: handleGoForward,
      onProgressChange: handleProgressChange,
    }),
    [
      handleGoPrevPage,
      handleGoNextPage,
      handleGoPrevSection,
      handleGoNextSection,
      handleGoBack,
      handleGoForward,
      handleProgressChange,
    ],
  );

  const handleKeyDown = useCallback(
    (event: KeyboardEvent | CustomEvent) => {
      if (event instanceof CustomEvent) {
        if (event.detail.keyName === 'Back') {
          setHoveredBookKey('');
          (document.activeElement as HTMLElement)?.blur();
          return true;
        }
      } else {
        if (event.key === 'Escape') {
          setHoveredBookKey('');
          (document.activeElement as HTMLElement)?.blur();
        }
        event.stopPropagation();
      }
      return false;
    },
    [setHoveredBookKey],
  );

  useEffect(() => {
    if (!appService?.isAndroidApp) return;

    if (hoveredBookKey) {
      acquireBackKeyInterception();
      eventDispatcher.onSync('native-key-down', handleKeyDown);
    }
    return () => {
      if (hoveredBookKey) {
        releaseBackKeyInterception();
        eventDispatcher.offSync('native-key-down', handleKeyDown);
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hoveredBookKey]);

  const footerBarRef = useRef<HTMLDivElement>(null);
  useSpatialNavigation(footerBarRef, isVisible);

  const phoneViewport = useMediaQuery({
    query: '(max-width: 639px), (pointer: coarse) and (hover: none) and (max-height: 500px) and (orientation: landscape)',
  });
  const forceMobileLayout = isForcedMobileLayout(appService?.isMobile) ||
    (isPrivateReader && phoneViewport && window.innerWidth >= 640);
  const privateMobileTools = isPrivateReader && (forceMobileLayout || window.innerWidth < 640);
  // A pinned desktop sidebar otherwise becomes a full-screen layer on rotation.
  // Suspend it without changing the saved desktop preference.
  const suspendedSidebar = useRef(false);
  useEffect(() => {
    if (privateMobileTools && isSideBarPinned && isSideBarVisible) {
      suspendedSidebar.current = true;
      setSideBarVisible(false);
    } else if (!privateMobileTools && suspendedSidebar.current) {
      suspendedSidebar.current = false;
      if (isSideBarPinned) setSideBarVisible(true);
    }
  }, [privateMobileTools, isSideBarPinned, isSideBarVisible, setSideBarVisible]);
  const searchParams = useSearchParams();
  const away = React.useContext(PlaybackAway);
  useReaderToolHistory(footerBarRef, isPrivateReader && !away && !!viewState?.isPrimary,
    actionTab, setBottomBarTab, () => setHoveredBookKey(bookKey));
  useReaderLayer(moreSettings === true ? 'settings' : '', layer => {
    const settings = useSettingsStore.getState();
    if (layer) settings.setRequestedPanel('Font');
    settings.setSettingsDialogOpen(!!layer);
  }, isPrivateReader && !away && actionTab === 'font');
  React.useLayoutEffect(() => {
    if (moreSettings === true && !away && !isVisible) setHoveredBookKey(bookKey);
    else if (isPrivateReader && bottomBarTab && (!hoveredBookKey || (away && isVisible))) setBottomBarTab('');
  }, [away, bottomBarTab, hoveredBookKey, isVisible, moreSettings, bookKey, setBottomBarTab, setHoveredBookKey]);
  // Companion readers have their own URL. The visible shelf route carries the tool request.
  const host = isPrivateReader ? playbackHost() : null;
  const route = host && host !== window ? new URLSearchParams(host.location.search) : searchParams;
  const tool = entry && route?.get('book') === entry.bookId ? route.get('tool') : null;
  const toolViewReady = entry?.active && viewState?.isPrimary && viewState.inited && view?.isConnected;
  const openedTool = useRef<string | null>(null);
  const [playerOpenRequest, setPlayerOpenRequest] = useState(0);
  useEffect(() => {
    const previousTool = openedTool.current;
    if (previousTool && (away || previousTool !== tool)) {
      openedTool.current = null;
      if (previousTool === 'tts') {
        setPlayerOpenRequest(0);
      } else {
        if (hoveredBookKey === bookKey && bottomBarTab === previousTool) {
          setBottomBarTab('');
          setHoveredBookKey('');
        }
        const settings = useSettingsStore.getState();
        if (settings.isSettingsDialogOpen && settings.settingsDialogBookKey === bookKey) {
          settings.setSettingsDialogOpen(false);
        }
      }
    }
    if (away || (tool !== 'color' && tool !== 'font' && tool !== 'tts')) return;
    if (openedTool.current === tool || !toolViewReady) return;
    openedTool.current = tool;
    if (tool === 'tts') {
      setHoveredBookKey('');
      setPlayerOpenRequest(request => request + 1);
    } else if (forceMobileLayout || window.innerWidth < 640) {
      setBottomBarTab(tool);
      setHoveredBookKey(bookKey);
    } else {
      const settings = useSettingsStore.getState();
      setHoveredBookKey('');
      settings.setSettingsDialogBookKey(bookKey);
      settings.setRequestedPanel(tool === 'color' ? 'Theme' : 'Font');
      settings.setSettingsDialogOpen(true);
    }
  }, [away, tool, toolViewReady, forceMobileLayout, bookKey, hoveredBookKey, bottomBarTab,
    setBottomBarTab, setHoveredBookKey]);

  const commonProps: FooterBarChildProps = {
    bookKey,
    bookId: entry?.active ? entry.bookId : undefined,
    gridInsets,
    actionTab,
    progressValid,
    progressFraction,
    navigationHandlers,
    forceMobileLayout,
    ttsFromHere,
    ttsPlaying,
    onSetActionTab: handleSetActionTab,
    onSpeakText: handleSpeakText,
  };

  const needHorizontalScroll =
    (viewSettings?.vertical && viewSettings?.scrolled) ||
    (bookData?.isFixedLayout && viewSettings?.zoomLevel && viewSettings.zoomLevel > 100);

  const containerClasses = clsx(
    'footer-bar shadow-xs bottom-0 left-0 z-10 flex w-full flex-col',
    !forceMobileLayout && 'sm:h-[52px] sm:bg-base-100 sm:border-none',
    !(isPrivateReader && (forceMobileLayout || window.innerWidth < 640)) &&
      'not-eink:border-base-300/50 eink:border-base-content border-t',
    'transition-[opacity,transform] duration-300',
    getFooterBarPosition(forceMobileLayout || window.innerWidth < 640, isSideBarPinned),
    appService?.hasRoundedWindow && 'rounded-window-bottom-right',
    !isSideBarVisible && appService?.hasRoundedWindow && 'rounded-window-bottom-left',
    isHoveredAnim && 'hover-bar-anim',
    !forceMobileLayout &&
      (needHorizontalScroll ? 'sm:!bottom-3 sm:!h-10 sm:justify-end' : 'sm:justify-center'),
    isVisible
      ? 'pointer-events-auto translate-y-0 opacity-100'
      : forceMobileLayout
        ? 'pointer-events-none translate-y-full opacity-0'
        : 'pointer-events-none translate-y-full opacity-0 sm:translate-y-0',
  );

  const isMobile = appService?.isMobile || window.innerWidth < 640 || privateMobileTools;

  return (
    <>
      {/* Hover trigger area */}
      <div
        role='none'
        tabIndex={-1}
        className={clsx(
          'absolute bottom-0 left-0 z-10 flex h-[52px] w-full',
          needHorizontalScroll && 'sm:!bottom-3 sm:!h-7',
          isMobile || pointerInDoc ? 'pointer-events-none' : '',
        )}
        onMouseEnter={() => !isMobile && setHoveredBookKey(bookKey)}
        onTouchStart={() => !isMobile && setHoveredBookKey(bookKey)}
      />

      {/* Main footer container */}
      <div
        ref={footerBarRef}
        role='contentinfo'
        aria-label={_('Footer Bar')}
        className={containerClasses}
        data-pbs-mobile-toolbar={privateMobileTools || undefined}
        inert={privateMobileTools && !isVisible}
        dir={viewSettings?.rtl ? 'rtl' : 'ltr'}
        onFocus={() => !appService?.isMobile && setHoveredBookKey(bookKey)}
        onMouseLeave={() => {
          if (isPrivateReader && (actionTab === 'color' || actionTab === 'people')) return;
          if (!forceMobileLayout && window.innerWidth >= 640) setHoveredBookKey('');
        }}
      >
        <MobileFooterBar {...commonProps} />
        <DesktopFooterBar {...commonProps} />
      </div>
      {isVisible && needHorizontalScroll && (
        <div className='bg-base-100 pointer-events-none absolute bottom-0 left-0 hidden h-3 w-full sm:block' />
      )}

      <TTSControl bookKey={bookKey} gridInsets={gridInsets} openRequest={playerOpenRequest}
        mobileToolbarVisible={privateMobileTools ? isVisible : undefined}
        readerPanelOpen={privateMobileTools && (!!actionTab || (isSideBarVisible && !isSideBarPinned))} />
      {!isPrivateReader && <RSVPControl bookKey={bookKey} gridInsets={gridInsets} />}
    </>
  );
};

export default FooterBar;
