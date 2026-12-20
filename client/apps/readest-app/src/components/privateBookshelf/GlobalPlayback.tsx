import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Menu, MenuButton, MenuItem, MenuItems } from '@headlessui/react';
import { AudioLines, ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight, CircleStop, Ellipsis, Moon, StepForward } from 'lucide-react';
import { getBookHashFromKey } from '@/services/tts/TTSSessionManager';
import { useBookProgress } from '@/store/readerProgressStore';
import { useBookDataStore } from '@/store/bookDataStore';
import { useReaderStore } from '@/store/readerStore';
import { useSidebarStore } from '@/store/sidebarStore';
import { eventDispatcher } from '@/utils/event';
import type { useTTSControl } from '@/app/reader/hooks/useTTSControl';
import { usePlaybackInfo } from '@/app/reader/components/tts/usePlaybackInfo';
import TTSPlayPauseButton from '@/app/reader/components/tts/TTSPlayPauseButton';
import { useMiniPlayerPosition } from '@/app/reader/components/tts/useMiniPlayerPosition';
import { useCountdownLabel } from '@/app/reader/components/tts/useCountdownLabel';
import type { Insets } from '@/types/misc';
import { formatCompactTime } from '@/utils/time';
import { ShelfBookCover, scopeShelfCover } from './ShelfBookCover';
import { loadHostConfig } from '@/services/privateBookshelf/config';
import { loadSession } from '@/services/privateBookshelf/session';
import { privateReaderBooks, type PrivateReaderBook } from '@/services/privateBookshelf/readerHost';
import {
  nowPlaying, notifyPositionSave, PlaybackAway, publishPlayback, readingSessionGuard, playbackHost, playbackPortal, returnToReading, type NowPlaying,
} from '@/services/privateBookshelf/playbackNavigation';
import { bindNarration, cancelPreview } from '@/services/privateBookshelf/previewAudio';

type Transport = ReturnType<typeof useTTSControl>;
type Props = { bookKey: string; tts: Transport; mounted: boolean; visible: boolean; gridInsets: Insets; expand: () => void; stop: () => void };

// Shares the Reader's controller, including its media session, timers, buffered
// audio and the private client's actual-playback progress callbacks.
export function GlobalPlayback({ bookKey, tts, mounted, visible, gridInsets, expand, stop }: Props) {
  const entry = privateReaderBooks.get(getBookHashFromKey(bookKey));
  const progress = useBookProgress(bookKey);
  const { showIndicator, isPlaying, isWaiting } = tts;
  const away = useContext(PlaybackAway);
  useLayoutEffect(() => {
    if (!away || !entry || !showIndicator) return;
    const host = playbackHost();
    const viewport = host.visualViewport;
    if (!viewport) return;
    const style = host.document.documentElement.style;
    const measure = () => {
      if (viewport.height <= 0) return;
      style.setProperty('--pbs-companion-viewport-top', `${viewport.offsetTop}px`);
      style.setProperty('--pbs-companion-viewport-height', `${viewport.height}px`);
    };
    measure();
    viewport.addEventListener('resize', measure);
    viewport.addEventListener('scroll', measure);
    host.addEventListener('resize', measure);
    return () => {
      viewport.removeEventListener('resize', measure);
      viewport.removeEventListener('scroll', measure);
      host.removeEventListener('resize', measure);
      style.removeProperty('--pbs-companion-viewport-top');
      style.removeProperty('--pbs-companion-viewport-height');
    };
  }, [away, entry, showIndicator]);
  const [listeningIndex, setListeningIndex] = useState<number>();
  const sectionIndex = listeningIndex ?? progress?.index;
  const chapterOrdinal = sectionIndex === undefined ? undefined : sectionIndex + 1;
  const matchingTitle = progress?.index === sectionIndex ? progress?.sectionLabel : undefined;
  const chapter = matchingTitle || (chapterOrdinal ? `第 ${chapterOrdinal} 章` : '');
  const published = useRef<NowPlaying | null>(null);
  const controls = useRef({ tts, expand, stop });
  controls.current = { tts, expand, stop };
  useEffect(() => {
    if (!showIndicator) {
      setListeningIndex(undefined);
      return;
    }
    const update = ({ detail }: CustomEvent<{ bookKey: string; sectionIndex: number; kind: string }>) => {
      if (detail.bookKey === bookKey && detail.kind === 'sentence' && detail.sectionIndex >= 0) {
        setListeningIndex(detail.sectionIndex);
      }
    };
    eventDispatcher.on('tts-position', update);
    return () => eventDispatcher.off('tts-position', update);
  }, [bookKey, showIndicator]);
  useEffect(() => {
    if (!entry || !showIndicator) return;
    published.current = { bookId: entry.bookId, title: entry.book.title, chapter, chapterOrdinal, playing: isPlaying || isWaiting };
    publishPlayback(published.current);
  }, [entry, showIndicator, chapter, chapterOrdinal, isPlaying, isWaiting]);
  useEffect(() => {
    if (!entry || !showIndicator) return;
    const onExpand = () => controls.current.expand();
    const onStop = () => { cancelPreview(); controls.current.stop(); };
    const focusReading = (event: Event) => {
      controls.current.tts.handleBackToCurrentTTSLocation();
      if (!(event as CustomEvent).detail?.toc) return;
      const { getConfig, setConfig } = useBookDataStore.getState();
      const config = getConfig(bookKey);
      if (config?.viewSettings) setConfig(bookKey, { viewSettings: { ...config.viewSettings, sideBarTab: 'toc' } });
      useSidebarStore.getState().setSideBarVisible(true);
    };
    const unbind = bindNarration({
      playing: () => ['playing', 'waiting'].includes(controls.current.tts.getController()?.state ?? ''),
      toggle: async () => {
        const controller = controls.current.tts.getController();
        if (!controller || controller.terminated) return;
        if (controller.state === 'playing' || controller.state === 'waiting') await controls.current.tts.handlePause();
        else if (controller.state.includes('paused')) await controller.start(false);
      },
    });
    window.addEventListener('pbs:focus-reading', focusReading);
    window.addEventListener('pbs:expand', onExpand);
    window.addEventListener('pbs:replace', onStop);
    return () => {
      unbind();
      window.removeEventListener('pbs:focus-reading', focusReading);
      window.removeEventListener('pbs:expand', onExpand);
      window.removeEventListener('pbs:replace', onStop);
      const snapshot = published.current;
      notifyPositionSave(() => entry.saveBeforeSwitch());
      if (!snapshot || snapshot !== nowPlaying()) return;
      if (snapshot === nowPlaying()) publishPlayback(null);
    };
  }, [entry, bookKey, showIndicator]);
  if (!mounted || !entry || !showIndicator) return null;
  return createPortal(
    <PlaybackBar bookKey={bookKey} tts={tts} visible={visible} gridInsets={gridInsets}
      expand={expand} stop={stop} entry={entry} chapter={chapter} />,
    playbackPortal(away),
  );
}

type BarProps = Omit<Props, 'mounted'> & { entry: PrivateReaderBook; chapter: string };

function PlaybackBar({ bookKey, tts, entry, chapter, visible, gridInsets, expand, stop }: BarProps) {
  const away = useContext(PlaybackAway);
  const bar = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const dock = bar.current;
    if (!away || !dock) return;
    const style = dock.ownerDocument.documentElement.style;
    const measure = () => {
      style.setProperty('--pbs-companion-dock-height', `${dock.getBoundingClientRect().height}px`);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(dock, { box: 'border-box' });
    return () => {
      observer.disconnect();
      style.removeProperty('--pbs-companion-dock-height');
    };
  }, [away]);
  const { bottomOffset, safeAreaMargin } = useMiniPlayerPosition(bookKey, gridInsets);
  const loadCover = useMemo(() => {
    const isCurrent = readingSessionGuard();
    return scopeShelfCover(async (id, signal) => {
      if (!entry.active || !isCurrent()) return null;
      const blob = await entry.loadCover(id, signal);
      return entry.active && isCurrent() ? blob : null;
    }, loadHostConfig()?.baseUrl, loadSession()?.loginId);
  }, [entry]);
  const { isPlaying, isWaiting } = tts;
  const [focused, setFocused] = useState(false);
  const timer = useCountdownLabel(tts.timeoutTimestamp);
  const config = useReaderStore(state => state.getViewSettings(bookKey));
  const { ready, position, total, measuredFraction } = usePlaybackInfo({
    bookKey, isEink: !!config?.isEink, onGetPlaybackInfo: tts.handleGetPlaybackInfo,
  });
  const hasTime = ready && total > 0 && tts.ttsClientsInited && tts.handleSupportsPlaybackInfo();
  const fraction = hasTime ? Math.min(1, Math.max(0, position / total)) : 0;
  const remaining = hasTime ? Math.max(0, total - position) : tts.chapterRemainingSec;
  const state = isWaiting ? '缓冲中' : !isPlaying ? '已暂停' : '';
  const caption = tts.playbackFailure || tts.castPreparationStatus || [state, chapter].filter(Boolean).join(' · ');
  const title = entry.book.title;
  const command = (action: () => void) => { cancelPreview(); action(); };
  const icon = 'btn btn-circle btn-ghost pbs-icon';
  const toggle = tts.castPreparationStatus ? '取消准备' : isPlaying || isWaiting ? '暂停朗读' : '继续朗读';
  return <Menu as='div'>
    {({ open }) => (
      <section ref={bar} aria-label='正在收听' data-testid='global-player' className='pbs-player'
        data-reading={!away || undefined}
        inert={!(visible || focused || open)}
        onFocusCapture={() => setFocused(true)}
        onBlurCapture={event => {
          if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
        }}
        style={away ? undefined : { bottom: bottomOffset + safeAreaMargin }}>
        <button type='button' className='pbs-art' aria-label='回到正在朗读的位置' onClick={() => returnToReading()}>
          <ShelfBookCover bookId={entry.bookId} title={title} loadCover={loadCover} />
        </button>
        <button type='button' className='pbs-track' aria-label={'展开播放器 · ' + title} onClick={expand}>
          <strong className='truncate'>{title}</strong>
          {tts.playbackFailure || tts.castPreparationStatus ? <span role='status' className='break-words font-medium'>{caption}</span>
            : <span className='truncate'>{caption}</span>}
        </button>
        <button type='button' className={icon + ' pbs-wide'} aria-label='上一段' onClick={() => command(() => tts.handleBackward(false))}><ChevronsLeft /></button>
        <button type='button' className={icon + ' pbs-wide'} aria-label='上一句' onClick={() => command(() => tts.handleBackward(true))}><ChevronLeft /></button>
        <TTSPlayPauseButton bookshelf iconSize={21} className={icon + ' pbs-toggle'} label={toggle}
          isPlaying={isPlaying} isWaiting={isWaiting} onTogglePlay={() => command(tts.handleTogglePlay)} />
        <button type='button' className={icon} aria-label='下一句' onClick={() => command(() => tts.handleForward(true))}>
          <StepForward className='pbs-narrow' size={20} /><ChevronRight className='pbs-wide' />
        </button>
        <button type='button' className={icon + ' pbs-wide'} aria-label='下一段' onClick={() => command(() => tts.handleForward(false))}><ChevronsRight /></button>
        <div className='pbs-wide pbs-clock'>
          {hasTime && <progress aria-label='本章进度' value={position} max={total} />}
          <span>{hasTime ? '整章播放' : '逐段播放'}</span>
          {remaining !== null && <span>{hasTime ? '剩余 ' : '约剩 '}{formatCompactTime(remaining)}</span>}
        </div>
        {timer && <span className='pbs-timer' aria-label={'定时剩余 ' + timer}><Moon size={14} />{timer}</span>}
        <button type='button' className='btn btn-ghost pbs-wide' onClick={expand}><AudioLines size={18} />播放设置</button>
        <button type='button' className='btn btn-ghost pbs-wide' onClick={() => returnToReading()}>回到原文</button>
        <MenuButton aria-label='更多播放操作' className={icon}><Ellipsis /></MenuButton>
        <MenuItems anchor='top end' className='pbs-play-menu z-[300] mb-2 grid w-56 rounded-2xl border p-2 shadow-xl'>
          <div className='px-3 py-2 text-xs tabular-nums' role='presentation'>
            {hasTime ? '整章播放' : '逐段播放'}
            {remaining !== null && (hasTime ? ' · 剩余 ' : ' · 预计剩余 ') + formatCompactTime(remaining)}
          </div>
          <MenuItem><button type='button' className='btn btn-ghost justify-start' onClick={() => returnToReading()}>回到正在朗读的位置</button></MenuItem>
          <MenuItem><button type='button' className='btn btn-ghost justify-start' onClick={() => returnToReading(true)}>打开原书目录</button></MenuItem>
          <MenuItem><button type='button' className='btn btn-ghost justify-start' onClick={() => command(() => tts.handleBackward(true))}>上一句</button></MenuItem>
          <MenuItem><button type='button' className='btn btn-ghost justify-start' onClick={expand}>音色、语速与定时</button></MenuItem>
          <MenuItem><button type='button' className='btn btn-ghost text-error justify-start' onClick={() => command(stop)}><CircleStop size={18} />停止朗读</button></MenuItem>
        </MenuItems>
        {hasTime && <span className='pbs-narrow pbs-timeline' aria-hidden='true'>
          <span style={{ width: Math.max(fraction, Math.min(measuredFraction, 1)) * 100 + '%' }} />
          <span style={{ width: fraction * 100 + '%' }} />
        </span>}
      </section>
    )}
  </Menu>;
}
