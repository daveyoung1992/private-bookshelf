import clsx from 'clsx';
import { createPortal } from 'react-dom';
import { isPrivateReader } from '@/services/privateBookshelf/readerHost';
import { PlaybackAway, playbackPortal } from '@/services/privateBookshelf/playbackNavigation';
import { GlobalPlayback } from '@/components/privateBookshelf/GlobalPlayback';
import { useReaderLayer } from '@/components/privateBookshelf/readerLayers';
import React, { useEffect, useRef, useState } from 'react';
import { useThemeStore } from '@/store/themeStore';
import { useReaderStore } from '@/store/readerStore';
import { useSettingsStore } from '@/store/settingsStore';
import { useTranslation } from '@/hooks/useTranslation';
import { useTTSControl } from '@/app/reader/hooks/useTTSControl';
import { useTTSDownloads } from '@/app/reader/hooks/useTTSDownloads';
import { useBookProgress } from '@/store/readerProgressStore';
import { Insets } from '@/types/misc';
import { eventDispatcher } from '@/utils/event';
import TTSMiniPlayer from './TTSMiniPlayer';
import TTSPlayerSheet from './TTSPlayerSheet';
import { useMiniPlayerAutoHide } from './useMiniPlayerAutoHide';

interface TTSControlProps {
  bookKey: string;
  gridInsets: Insets;
  openRequest?: number;
  mobileToolbarVisible?: boolean;
  readerPanelOpen?: boolean;
}

const TTSControl: React.FC<TTSControlProps> = ({
  bookKey, gridInsets, openRequest, mobileToolbarVisible, readerPanelOpen,
}) => {
  const _ = useTranslation();
  const away = React.useContext(PlaybackAway);
  const portal = (sheet: React.ReactNode) => isPrivateReader ? createPortal(
    <div className='fixed inset-0 z-[200]' data-pbs-sheet=''>{sheet}</div>, playbackPortal(away),
  ) : sheet;
  const { safeAreaInsets } = useThemeStore();
  const { getViewSettings } = useReaderStore();

  const [showPlayerSheet, setShowPlayerSheet] = useState(false);
  useReaderLayer(showPlayerSheet ? 'player' : '', layer => setShowPlayerSheet(!!layer), isPrivateReader);
  useEffect(() => { setShowPlayerSheet(false); }, [away]);
  useEffect(() => {
    if (isPrivateReader && openRequest !== undefined) setShowPlayerSheet(openRequest > 0);
  }, [openRequest]);
  const restorePlayerFocus = useRef(false);
  useEffect(() => {
    if (!isPrivateReader || showPlayerSheet || !restorePlayerFocus.current) return;
    restorePlayerFocus.current = false;
    const portalRoot = playbackPortal(away);
    const control = portalRoot.querySelector<HTMLButtonElement>(
      '.pbs-player:not([inert]) .pbs-track, .pbs-ball',
    );
    if (control && !control.closest('[inert], [hidden]')) {
      control.focus({ preventScroll: true });
    } else if (!away && mobileToolbarVisible === false) {
      const reader = document.getElementById(`gridcell-${bookKey}`)?.querySelector<HTMLElement>('.foliate-viewer');
      if (reader) {
        reader.tabIndex = -1;
        reader.focus({ preventScroll: true });
      }
    }
  }, [away, bookKey, mobileToolbarVisible, showPlayerSheet]);
  const [shouldMountBackButton, setShouldMountBackButton] = useState(false);
  const [isBackButtonVisible, setIsBackButtonVisible] = useState(false);

  const tts = useTTSControl({
    bookKey,
    onRequestHidePanel: () => setShowPlayerSheet(false),
  });

  const controllerReady = tts.ttsClientsInited && tts.isTTSActive;
  const downloads = useTTSDownloads(bookKey, tts.getController, showPlayerSheet && tts.ttsClientsInited);
  const activeSectionIndex = useBookProgress(bookKey)?.index ?? null;

  const viewSettings = getViewSettings(bookKey);
  const isEink = viewSettings?.isEink ?? false;
  const playerStyle = viewSettings?.ttsPlayerStyle ?? 'full';
  const hasTimeline = tts.ttsClientsInited && tts.handleSupportsPlaybackInfo();
  const miniPlayerMounted = tts.showIndicator && !showPlayerSheet;
  const mobileToolbar = away ? undefined : mobileToolbarVisible;
  const mobile = mobileToolbar !== undefined;
  const settingsOpen = useSettingsStore(state => mobile && state.isSettingsDialogOpen);
  const miniPlayerVisible = useMiniPlayerAutoHide(
    bookKey, playerStyle, !mobile && miniPlayerMounted && !away,
  );

  useEffect(() => {
    if (tts.showBackToCurrentTTSLocation) {
      setShouldMountBackButton(true);
      const fadeInTimeout = setTimeout(() => {
        setIsBackButtonVisible(true);
      }, 10);
      return () => clearTimeout(fadeInTimeout);
    } else {
      setIsBackButtonVisible(false);
      const fadeOutTimeout = setTimeout(() => {
        setShouldMountBackButton(false);
      }, 300);
      return () => clearTimeout(fadeOutTimeout);
    }
  }, [tts.showBackToCurrentTTSLocation]);

  const handleExpand = () => {
    // The mini player mounts as soon as the session starts; the full sheet
    // needs initialized clients (voices, timeline), so ignore taps until then.
    if (!tts.ttsClientsInited) return;
    if (isPrivateReader) {
      restorePlayerFocus.current = !!playbackPortal(away).ownerDocument.activeElement?.matches(':focus-visible');
    }
    if (away) document.querySelector<HTMLDialogElement>('dialog[aria-labelledby="settings-heading"][open]')?.close();
    tts.refreshTtsLang();
    setShowPlayerSheet(true);
  };

  const handleStop = () => {
    eventDispatcher.dispatch('tts-stop', { bookKey });
  };

  const handleSheetTogglePlay = () => {
    if (isPrivateReader && !controllerReady && !tts.showIndicator) {
      void eventDispatcher.dispatch('tts-speak', { bookKey });
      return;
    }
    void tts.handleTogglePlay();
  };

  return (
    <>
      {shouldMountBackButton && (
        <div
          data-pbs-mobile-back-to-audio={mobile || undefined}
          inert={mobile && (!isBackButtonVisible || readerPanelOpen || settingsOpen || showPlayerSheet)}
          className={clsx(
            'absolute left-1/2 top-0 z-50 -translate-x-1/2',
            'transition-opacity duration-300',
            isBackButtonVisible ? 'opacity-100' : 'opacity-0',
            safeAreaInsets?.top ? '' : 'py-1',
          )}
          style={{
            top: `${safeAreaInsets?.top || 0}px`,
          }}
        >
          <button
            onClick={tts.handleBackToCurrentTTSLocation}
            className={clsx(
              'not-eink:bg-base-300 eink-bordered whitespace-nowrap rounded-full px-4 py-2 font-sans text-sm shadow-lg',
              safeAreaInsets?.top ? 'h-11' : 'h-9',
            )}
          >
            {_('Back to Read Aloud')}
          </button>
        </div>
      )}
      {/* One surface at a time: the sheet replaces the mini player while open.
          Mounts on showIndicator alone so the card appears the moment the
          session starts, before the TTS clients finish initializing. */}
      {isPrivateReader ? (
        <GlobalPlayback bookKey={bookKey} tts={tts} mounted={miniPlayerMounted}
          visible={away || miniPlayerVisible || !!tts.playbackFailure || !!tts.castPreparationStatus}
          mobileToolbarVisible={mobileToolbar} readerPanelOpen={readerPanelOpen || settingsOpen}
          gridInsets={gridInsets} expand={handleExpand} stop={handleStop} />
      ) : miniPlayerMounted && (
        <TTSMiniPlayer
          bookKey={bookKey}
          isPlaying={tts.isPlaying}
          isWaiting={tts.isWaiting}
          isEink={isEink}
          visible={miniPlayerVisible}
          hasTimeline={hasTimeline}
          timeoutTimestamp={tts.timeoutTimestamp}
          chapterRemainingSec={tts.chapterRemainingSec}
          gridInsets={gridInsets}
          onTogglePlay={tts.handleTogglePlay}
          onBackward={tts.handleBackward}
          onForward={tts.handleForward}
          onStop={handleStop}
          onExpand={handleExpand}
          onGetPlaybackInfo={tts.handleGetPlaybackInfo}
        />
      )}
      {showPlayerSheet && (isPrivateReader || tts.ttsClientsInited) && portal(
        <TTSPlayerSheet
          bookKey={bookKey}
          controllerReady={!isPrivateReader || controllerReady}
          playbackFailure={tts.playbackFailure}
          castPreparationStatus={tts.castPreparationStatus}
          isOpen={showPlayerSheet}
          ttsLang={tts.ttsLang}
          isPlaying={tts.isPlaying}
          isWaiting={tts.isWaiting}
          hasTimeline={hasTimeline}
          timeoutOption={tts.timeoutOption}
          timeoutTimestamp={tts.timeoutTimestamp}
          chapterRemainingSec={tts.chapterRemainingSec}
          onClose={() => setShowPlayerSheet(false)}
          onTogglePlay={handleSheetTogglePlay}
          onBackward={tts.handleBackward}
          onForward={tts.handleForward}
          onSetRate={tts.handleSetRate}
          onGetVoices={tts.handleGetVoices}
          onSetVoice={tts.handleSetVoice}
          onGetVoiceId={tts.handleGetVoiceId}
          onSelectTimeout={tts.handleSelectTimeout}
          onSeek={tts.handleSeekTo}
          onSeekPreview={tts.handleSeekPreview}
          onGetPlaybackInfo={tts.handleGetPlaybackInfo}
          downloads={downloads}
          activeSectionIndex={activeSectionIndex}
        />
      )}
    </>
  );
};

export default TTSControl;
