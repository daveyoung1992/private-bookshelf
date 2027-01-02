import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Button, Menu, MenuButton, MenuItem, MenuItems } from '@headlessui/react';
import { ChevronLeft, ChevronsLeft, ChevronsRight, CircleStop, Ellipsis, Moon, Pause, Play, StepForward } from 'lucide-react';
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
import type { CSSProperties } from 'react';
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
import styles from './Playback.module.css';

type Transport = ReturnType<typeof useTTSControl>;
type Props = {
  bookKey: string; tts: Transport; mounted: boolean; visible: boolean; gridInsets: Insets;
  mobileToolbarVisible?: boolean; readerPanelOpen?: boolean; expand: () => void; stop: () => void;
};

// Shares the Reader's controller, including its media session, timers, buffered
// audio and the private client's actual-playback progress callbacks.
export function GlobalPlayback({
  bookKey, tts, mounted, visible, gridInsets, mobileToolbarVisible, readerPanelOpen, expand, stop,
}: Props) {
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
  const [listening, setListening] = useState<{ bookKey: string; index: number; fraction?: number }>();
  const [audioSource, setAudioSource] = useState<'shared' | 'live' | 'unknown'>();
  const listeningIndex = listening?.bookKey === bookKey ? listening.index : undefined;
  const sectionIndex = listeningIndex ?? progress?.index;
  const chapterOrdinal = sectionIndex === undefined ? undefined : sectionIndex + 1;
  const matchingTitle = progress?.index === sectionIndex ? progress?.sectionLabel : undefined;
  const chapter = matchingTitle || (chapterOrdinal ? `第 ${chapterOrdinal} 章` : '');
  const published = useRef<NowPlaying | null>(null);
  const controls = useRef({ tts, expand, stop });
  controls.current = { tts, expand, stop };
  useEffect(() => {
    if (!entry || !showIndicator) {
      setListening(undefined);
      setAudioSource(undefined);
      return;
    }
    const updateSource = ({ detail }: CustomEvent<{ bookId: string; source: 'shared' | 'live' | 'unknown' }>) => {
      if (detail.bookId === entry.bookId) setAudioSource(detail.source);
    };
    eventDispatcher.on('tts-source', updateSource);
    return () => eventDispatcher.off('tts-source', updateSource);
  }, [entry, showIndicator]);
  useEffect(() => {
    if (!showIndicator) {
      setListening(undefined);
      return;
    }
    const update = ({ detail }: CustomEvent<{ bookKey: string; sectionIndex: number; kind: string; chapterFraction?: number }>) => {
      if (detail.bookKey === bookKey && detail.kind === 'sentence' && detail.sectionIndex >= 0) {
        const fraction = detail.chapterFraction;
        setListening(previous => previous?.bookKey === bookKey && previous.index === detail.sectionIndex && previous.fraction === fraction
          ? previous : { bookKey, index: detail.sectionIndex, fraction });
      }
    };
    eventDispatcher.on('tts-position', update);
    return () => eventDispatcher.off('tts-position', update);
  }, [bookKey, showIndicator]);
  useEffect(() => {
    if (!entry || !showIndicator) return;
    published.current = {
      bookId: entry.bookId, title: entry.book.title,
      chapter: listeningIndex == null ? '' : chapter,
      chapterOrdinal: listeningIndex == null ? undefined : listeningIndex + 1,
      chapterFraction: listeningIndex == null ? undefined : listening?.fraction,
      playing: isPlaying || isWaiting,
    };
    publishPlayback(published.current);
  }, [entry, showIndicator, chapter, listeningIndex, listening?.fraction, isPlaying, isWaiting]);
  useEffect(() => {
    if (!entry || !showIndicator) return;
    const onExpand = () => controls.current.expand();
    const onStop = () => { cancelPreview(); controls.current.stop(); };
    const host = playbackHost();
    const onToggle = (event: Event) => {
      if ((event as CustomEvent<string>).detail !== entry.bookId || !entry.active || nowPlaying()?.bookId !== entry.bookId) return;
      cancelPreview();
      void controls.current.tts.handleTogglePlay();
    };
    const focusReading = (event: Event) => {
      const ordinal = (event as CustomEvent).detail?.chapter;
      if (Number.isSafeInteger(ordinal) && ordinal > 0 && entry.active) {
        const view = useReaderStore.getState().getView(bookKey);
        if (view?.book.sections[ordinal - 1]) {
          void view.goTo(ordinal - 1);
          return;
        }
      }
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
    host.addEventListener('pbs:toggle-playback', onToggle);
    return () => {
      unbind();
      window.removeEventListener('pbs:focus-reading', focusReading);
      window.removeEventListener('pbs:expand', onExpand);
      window.removeEventListener('pbs:replace', onStop);
      host.removeEventListener('pbs:toggle-playback', onToggle);
      const snapshot = published.current;
      notifyPositionSave(() => entry.saveBeforeSwitch());
      if (!snapshot || snapshot !== nowPlaying()) return;
      if (snapshot === nowPlaying()) publishPlayback(null);
    };
  }, [entry, bookKey, showIndicator]);
  if (!entry) return null;
  return createPortal(<>
    {showIndicator && (mounted || mobileToolbarVisible !== undefined) && <PlaybackBar
      bookKey={bookKey} tts={tts} mounted={mounted} visible={visible} gridInsets={gridInsets}
      mobileToolbarVisible={mobileToolbarVisible} readerPanelOpen={readerPanelOpen}
      expand={expand} stop={stop} entry={entry} chapter={chapter} audioSource={audioSource}
      spokenFraction={listening?.bookKey === bookKey ? listening.fraction : undefined} />}
  </>, playbackPortal(away));
}

type BarProps = Props & { entry: PrivateReaderBook; chapter: string; spokenFraction?: number;
  audioSource?: 'shared' | 'live' | 'unknown' };
type DockOrigin = { x: number; y: number; width: number; height: number; color: string };

// The host owns the characters page and the toolbar owns the overflow popover.
const readerOverlay = '.pbs-people-page, [data-pbs-more-tools]';

function PlaybackBar({
  bookKey, tts, entry, chapter, spokenFraction, audioSource, mounted, visible, gridInsets,
  mobileToolbarVisible, readerPanelOpen, expand, stop,
}: BarProps) {
  const away = useContext(PlaybackAway);
  const mobile = mobileToolbarVisible !== undefined && !away;
  const [overlayOpen, setOverlayOpen] = useState(false);
  useLayoutEffect(() => {
    if (!mobile) return;
    const update = () => setOverlayOpen(!!document.querySelector(readerOverlay));
    update();
    const observer = new MutationObserver(records => {
      const changed = records.some(record => [...record.addedNodes, ...record.removedNodes].some(node =>
        node instanceof Element && (node.matches(readerOverlay) || !!node.querySelector(readerOverlay)),
      ));
      if (changed) update();
    });
    observer.observe(document.getElementById('__next') ?? document.body, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [mobile]);
  const [collapsed, setCollapsed] = useState(false);
  const [dockOrigin, setDockOrigin] = useState<DockOrigin>();
  const bar = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const player = bar.current;
    const host = player?.ownerDocument.defaultView;
    if (collapsed || !dockOrigin || !player?.animate || !host || host.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    const rect = player.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const style = host.getComputedStyle(player);
    // Preserve the companion's resting translateY(-100%) while expanding
    // from the released ball into the actual layout of the transport.
    const resting = style.transform === 'none' ? '' : style.transform;
    const { x, y, width, height, color } = dockOrigin;
    const animation = player.animate([
      { transform: `translate(${x - rect.left}px, ${y - rect.top}px) ${resting} scale(${width / rect.width}, ${height / rect.height})`,
        borderRadius: '50%', backgroundColor: color },
      { transform: style.transform, borderRadius: style.borderRadius, backgroundColor: style.backgroundColor },
    ], { duration: 360, easing: 'cubic-bezier(.22,.9,.3,1)' });
    return () => animation.cancel();
  }, [collapsed, dockOrigin]);
  const { bottomOffset, safeAreaMargin } = useMiniPlayerPosition(bookKey, gridInsets, mobile);
  const readerBottom = away ? 0 : bottomOffset + safeAreaMargin;
  useLayoutEffect(() => {
    const dock = bar.current;
    if (!dock || mobile) return;
    const style = dock.ownerDocument.documentElement.style;
    const properties = away
      ? ['--pbs-companion-dock-height', '--pbs-player-height']
      : ['--pbs-reader-player-inset'];
    const measure = () => {
      const inset = `${dock.offsetHeight + readerBottom}px`;
      for (const property of properties) style.setProperty(property, inset);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(dock, { box: 'border-box' });
    return () => {
      observer.disconnect();
      for (const property of properties) style.removeProperty(property);
    };
  }, [away, collapsed, mobile, readerBottom]);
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
  const [restoreCollapseFocus, setRestoreCollapseFocus] = useState(false);
  const blocked = mobile && (!mounted || readerPanelOpen || overlayOpen);
  const keepBarVisible = !!(isPlaying || isWaiting || tts.playbackFailure || tts.castPreparationStatus);
  const showBar = !mobile || (!blocked && (mobileToolbarVisible || keepBarVisible));
  useLayoutEffect(() => {
    if (showBar) return;
    setRestoreCollapseFocus(false);
    setFocused(false);
    setDockOrigin(undefined);
  }, [showBar]);
  const timer = useCountdownLabel(tts.timeoutTimestamp);
  const config = useReaderStore(state => state.getViewSettings(bookKey));
  const { ready, stale, position, total, measuredFraction, sessionId } = usePlaybackInfo({
    bookKey, isEink: !!config?.isEink, onGetPlaybackInfo: tts.handleGetPlaybackInfo,
  });
  const hasTime = ready && !stale && total > 0 && tts.ttsClientsInited && tts.handleSupportsPlaybackInfo();
  const fraction = hasTime ? Math.min(1, Math.max(0, position / total)) : 0;
  const remaining = hasTime ? Math.max(0, total - position) : tts.chapterRemainingSec;
  const state = isWaiting ? '缓冲中' : !isPlaying ? '已暂停' : '';
  // Progress and remaining time live only in this subtitle — no duplicate
  // status row elsewhere.
  const remainingLabel = remaining !== null && !tts.playbackFailure && !tts.castPreparationStatus
    ? `${hasTime && sessionId !== undefined ? '还剩 ' : '约剩 '}${formatCompactTime(remaining)}` : '';
  const progressLabel = hasTime ? `本章 ${sessionId === undefined ? '约 ' : ''}${Math.round(fraction * 100)}%` : '';
  const sourceLabel = audioSource === 'shared' ? '库存' : audioSource === 'live' ? '即时合成' : '';
  const caption = tts.playbackFailure || tts.castPreparationStatus
    || [state, sourceLabel, progressLabel || chapter, remainingLabel].filter(Boolean).join(' · ');
  const title = entry.book.title;
  const command = (action: () => void) => { cancelPreview(); action(); };
  const icon = 'btn btn-circle btn-ghost pbs-icon';
  const toggle = tts.castPreparationStatus ? '取消准备' : isPlaying || isWaiting ? '暂停朗读' : '继续朗读';
  if (collapsed) {
    const restore = (origin?: DockOrigin) => {
      if (mobile && !mobileToolbarVisible && !keepBarVisible) useReaderStore.getState().setHoveredBookKey(bookKey);
      setDockOrigin(origin);
      setRestoreCollapseFocus(true);
      setFocused(true);
      setCollapsed(false);
    };
    return <div hidden={blocked} inert={blocked}>
      <FloatingBall fraction={hasTime ? fraction : spokenFraction} exact={hasTime && sessionId !== undefined}
        host={playbackPortal(away).ownerDocument.defaultView ?? window} readerBottom={away ? undefined : readerBottom}
        mobileToolbarVisible={mobile && mobileToolbarVisible} hidden={blocked}
        isPlaying={isPlaying} isWaiting={isWaiting} label={toggle} onToggle={() => command(tts.handleTogglePlay)} onDock={restore} />
      <Button type='button' className='sr-only focus:not-sr-only pbs-restore-player'
        onClick={() => restore()} onKeyDown={event => {
          if (event.key === 'Escape') { event.stopPropagation(); restore(); }
        }}>
        恢复播放器
      </Button>
    </div>;
  }
  if (!showBar) return null;
  const bottom = mobile
    ? mobileToolbarVisible ? undefined : `calc(${bottomOffset}px + env(safe-area-inset-bottom))`
    : readerBottom;
  return <Menu as='div'>
    {({ open }) => (
      <section ref={bar} aria-label='正在收听' data-testid='global-player' className={`pbs-player ${styles['player']}`}
        data-reading={!away || undefined} data-docking={!!dockOrigin || undefined}
        data-reading-mobile={mobile ? (mobileToolbarVisible ? 'docked' : 'floating') : undefined}
        inert={!mobile && !(visible || focused || open)}
        onFocusCapture={() => setFocused(true)}
        onBlurCapture={event => {
          if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
        }}
        style={away ? undefined : { bottom }}>
        <button type='button' className='pbs-art' aria-label='回到正在朗读的位置' onClick={() => returnToReading()}>
          <ShelfBookCover bookId={entry.bookId} title={title} loadCover={loadCover} />
        </button>
        <button type='button' className='pbs-track' aria-label={'展开播放器 · ' + title} onClick={expand}>
          <strong className='truncate'>{title}</strong>
          {tts.playbackFailure || tts.castPreparationStatus ? <span role='status' data-error={!!tts.playbackFailure || undefined} className='break-words font-medium'>{caption}</span>
            : <span className='truncate'>{caption}</span>}
        </button>
        <button type='button' className={icon + ' pbs-wide'} aria-label='上一段' onClick={() => command(() => tts.handleBackward(false))}><ChevronsLeft /></button>
        <button type='button' className={icon + ' pbs-wide'} aria-label='上一句' onClick={() => command(() => tts.handleBackward(true))}><ChevronLeft /></button>
        <button type='button' className={icon} aria-label='下一句' onClick={() => command(() => tts.handleForward(true))}>
          <StepForward size={20} fill='currentColor' />
        </button>
        <button type='button' className={icon + ' pbs-wide'} aria-label='下一段' onClick={() => command(() => tts.handleForward(false))}><ChevronsRight /></button>
        {timer && <span className='pbs-timer pbs-wide' aria-label={'定时剩余 ' + timer}><Moon size={14} />{timer}</span>}
        <TTSPlayPauseButton bookshelf iconSize={20} className={icon + ' pbs-toggle'} label={toggle}
          isPlaying={isPlaying} isWaiting={isWaiting} onTogglePlay={() => command(tts.handleTogglePlay)} />
        <MenuButton aria-label='更多播放操作' className={icon}><Ellipsis size={20} /></MenuButton>
        <Button type='button' className={`${icon} ${styles['collapse']}`} autoFocus={restoreCollapseFocus} aria-label='收起播放器' onClick={() => { setDockOrigin(undefined); setRestoreCollapseFocus(false); setFocused(false); setCollapsed(true); }}>
          <ChevronsRight size={22} />
        </Button>
        <MenuItems anchor='top end' className={`pbs-play-menu ${styles['menu']} z-[300] mb-2 grid w-56 rounded-2xl border p-2 shadow-xl`}>
          <div className='px-3 py-2 text-xs tabular-nums' role='presentation'>
            {hasTime ? '整章播放' : '逐段播放'}
            {remainingLabel && ` · ${remainingLabel}`}
            {timer && ` · 定时 ${timer}`}
          </div>
          <MenuItem><button type='button' className='btn btn-ghost justify-start' onClick={() => returnToReading()}>回到正在朗读的位置</button></MenuItem>
          <MenuItem><button type='button' className='btn btn-ghost justify-start' onClick={() => returnToReading(true)}>打开原书目录</button></MenuItem>
          <MenuItem><button type='button' className='btn btn-ghost justify-start' onClick={() => command(() => tts.handleBackward(true))}>上一句</button></MenuItem>
          <MenuItem><button type='button' className='btn btn-ghost justify-start' onClick={() => command(() => tts.handleBackward(false))}>上一段</button></MenuItem>
          <MenuItem><button type='button' className='btn btn-ghost justify-start' onClick={() => command(() => tts.handleForward(false))}>下一段</button></MenuItem>
          <MenuItem><button type='button' className='btn btn-ghost justify-start' onClick={expand}>音色、语速与定时</button></MenuItem>
          <MenuItem><button type='button' className={`btn btn-ghost justify-start ${styles['danger']}`} onClick={() => command(stop)}><CircleStop size={18} />停止朗读</button></MenuItem>
        </MenuItems>
        <span className={`pbs-timeline ${styles['timeline']}`} aria-hidden='true'>
          {hasTime && <>
            <span style={{ width: Math.max(fraction, Math.min(measuredFraction, 1)) * 100 + '%' }} />
            <span style={{ width: fraction * 100 + '%' }} />
          </>}
        </span>
      </section>
    )}
  </Menu>;
}

/**
 * Floating ball gestures. Tap toggles play/pause (never
 * expands). Dragging out makes a full ball anywhere; releasing near either
 * side edge snaps partially offscreen; dragging to the bottom returns to Dock.
 */
const BALL_SIZE = 56;
// Playback.module.css extends the touch target inward without moving the ring.
const BALL_EXPOSED = 32;
const RING_RADIUS = 25;
const DOCK_APPROACH = 32;
type Point = { x: number; y: number };
type BallViewport = { left: number; right: number; top: number; bottom: number; minX: number; maxX: number; clipLeft: number; clipRight: number };

function ballViewport(host: Window, bounds?: HTMLElement) {
  const visual = host.visualViewport;
  const left = visual?.offsetLeft ?? 0;
  const top = visual?.offsetTop ?? 0;
  const right = left + (visual?.width ?? host.innerWidth);
  const bottom = top + (visual?.height ?? host.innerHeight);
  // The fixed bounds resolve env(safe-area-inset-*) in the portal document.
  bounds?.style.setProperty('--viewport-left', `${left}px`);
  bounds?.style.setProperty('--viewport-top', `${top}px`);
  bounds?.style.setProperty('--viewport-right', `${host.innerWidth - right}px`);
  bounds?.style.setProperty('--viewport-bottom', `${host.innerHeight - bottom}px`);
  const safe = bounds?.getBoundingClientRect();
  const safeLeft = safe?.width ? safe.left : left;
  const safeRight = safe?.width ? safe.right : right;
  return {
    left: safeLeft, right: safeRight, top: safe?.height ? safe.top : top, bottom: safe?.height ? safe.bottom : bottom,
    clipLeft: left, clipRight: right,
    // A landscape cutout can occupy a side edge. Keep the whole button in
    // the safe area at that edge, with hemispheres where clipping is safe.
    minX: safeLeft > left ? safeLeft : left - (BALL_SIZE - BALL_EXPOSED),
    maxX: safeRight < right ? safeRight - BALL_SIZE : right - BALL_EXPOSED,
  };
}
function clampBall({ x, y }: Point, viewport: BallViewport): Point {
  return {
    x: Math.min(Math.max(x, viewport.minX), viewport.maxX),
    y: Math.max(viewport.top + 8, Math.min(y, viewport.bottom - BALL_SIZE - 8)),
  };
}

function FloatingBall({ host, readerBottom, mobileToolbarVisible, hidden, isPlaying, isWaiting, label, fraction, exact, onToggle, onDock }: {
  fraction?: number; exact: boolean;
  host: Window; readerBottom?: number; mobileToolbarVisible?: boolean; hidden: boolean;
  isPlaying: boolean; isWaiting: boolean; label: string;
  onToggle: () => void; onDock: (origin?: DockOrigin) => void;
}) {
  const size = BALL_SIZE;
  const bounds = useRef<HTMLDivElement>(null);
  const [viewport, setViewport] = useState(() => ballViewport(host));
  const viewportRef = useRef(viewport);
  const [pos, setPos] = useState(() => clampBall({ x: viewport.maxX, y: viewport.bottom - 148 }, viewport));
  const [preview, setPreview] = useState<{ top: number; proximity: number; armed: boolean }>();
  const dragging = !!preview;
  const button = useRef<HTMLButtonElement>(null);
  type Contact = Pick<Touch, 'clientX' | 'clientY'>;
  type Drag = {
    pointerId?: number; touchId?: number; dx: number; dy: number; startX: number; startY: number;
    origin: Point; moved: boolean; stopWatching?: () => void;
  };
  const drag = useRef<Drag | null>(null);
  const suppressClick = useRef(false);
  function beginDrag(target: HTMLElement, { clientX, clientY }: Contact, origin: Point, pointerId?: number): Drag {
    // A previous snap may still be animating when the ball is grabbed.
    const { left, top } = target.getBoundingClientRect();
    suppressClick.current = false;
    drag.current = { pointerId, dx: clientX - left, dy: clientY - top, startX: clientX, startY: clientY, origin, moved: false };
    return drag.current;
  }
  function clearDrag() {
    drag.current?.stopWatching?.();
    drag.current = null;
    setPreview(undefined);
  }
  useLayoutEffect(() => {
    if (hidden) {
      cancelDrag();
      return;
    }
    const resize = () => {
      const previous = viewportRef.current;
      const next = ballViewport(host, bounds.current ?? undefined);
      const origin = drag.current?.origin;
      if (drag.current) {
        clearDrag();
        suppressClick.current = true;
      }
      viewportRef.current = next;
      setViewport(next);
      setPos(current => {
        const { x, y } = origin ?? current;
        return clampBall({ x: x === previous.minX ? next.minX : x === previous.maxX ? next.maxX : x, y }, next);
      });
    };
    resize();
    host.addEventListener('resize', resize);
    host.visualViewport?.addEventListener('resize', resize);
    host.visualViewport?.addEventListener('scroll', resize);
    return () => {
      drag.current?.stopWatching?.();
      host.removeEventListener('resize', resize);
      host.visualViewport?.removeEventListener('resize', resize);
      host.visualViewport?.removeEventListener('scroll', resize);
    };
  }, [host, hidden, mobileToolbarVisible]);
  const dockPreview = (y: number) => {
    let dockTop = readerBottom === undefined ? viewport.bottom : Math.min(viewport.bottom, host.innerHeight - readerBottom);
    const selector = readerBottom === undefined ? '.pbs-dockbar:not(.pbs-reading-tools), .pbs-admin-bottom' : '.pbs-reading-tools';
    for (const dock of host.document.querySelectorAll<HTMLElement>(selector)) {
      const rect = dock.getBoundingClientRect();
      const style = host.getComputedStyle(dock);
      if (!rect.height || !rect.width || rect.top >= viewport.bottom || rect.bottom <= viewport.top ||
          dock.closest('[inert], [aria-hidden="true"]') || style.visibility === 'hidden' || style.pointerEvents === 'none') continue;
      dockTop = Math.min(dockTop, rect.top);
    }
    // The displayed target itself accepts a drop, as does the tab bar below it.
    const activation = Math.max(viewport.top, dockTop - 72);
    const center = y + size / 2;
    return {
      top: activation - viewport.top,
      proximity: Math.min(1, Math.max(0, (center - activation + DOCK_APPROACH) / DOCK_APPROACH)),
      armed: center >= activation,
    };
  };
  function cancelDrag() {
    const active = drag.current;
    if (!active) return;
    clearDrag();
    setPos(active.origin);
    suppressClick.current = true;
  }
  const edge = pos.x < viewport.clipLeft ? 'left' : pos.x + size > viewport.clipRight ? 'right' : undefined;
  useLayoutEffect(() => {
    const ball = button.current;
    if (!ball || edge !== 'left') return;
    // iOS decides whether to navigate back at touchstart. React delegates it passively.
    const start = (event: TouchEvent) => {
      if (event.touches.length !== 1) return cancelDrag();
      const touch = event.touches[0];
      if (!touch || drag.current?.moved || !event.cancelable || event.defaultPrevented) return;
      event.preventDefault();
      // Reuse the primary pointer when available. Both streams finish the same drag.
      const active = drag.current ?? beginDrag(ball, touch, pos);
      active.touchId = touch.identifier;
      // A second finger can land outside the button, including in a portal's document.
      const doc = ball.ownerDocument;
      doc.addEventListener('touchstart', cancelDrag, { capture: true, passive: true });
      active.stopWatching = () => doc.removeEventListener('touchstart', cancelDrag, true);
    };
    ball.addEventListener('touchstart', start, { passive: false });
    return () => ball.removeEventListener('touchstart', start);
  }, [edge, pos]);
  const isTap = (active: Drag, point: Contact) => !active.moved &&
    Math.hypot(point.clientX - active.startX, point.clientY - active.startY) <= 6;
  const moveDrag = (point: Contact) => {
    const active = drag.current;
    if (!active || isTap(active, point)) return;
    const { clientX, clientY } = point;
    active.moved = true;
    const next = clampBall({ x: clientX - active.dx, y: clientY - active.dy }, viewport);
    setPos(next);
    setPreview(dockPreview(next.y));
  };
  const releaseDrag = (point: Contact, target: HTMLElement) => {
    const active = drag.current;
    if (!active) return;
    clearDrag();
    const tap = isTap(active, point);
    // A cancelled touchstart can suppress the browser's click. Handle that tap once here.
    if (tap && active.touchId === undefined) return;
    suppressClick.current = true;
    if (tap) return onToggle();
    const next = clampBall({ x: point.clientX - active.dx, y: point.clientY - active.dy }, viewport);
    if (dockPreview(next.y).armed) {
      const width = size * 1.16;
      const height = size * .92;
      onDock({ x: next.x + (size - width) / 2, y: next.y + (size - height) / 2, width, height,
        color: host.getComputedStyle(target).backgroundColor });
      return;
    }
    // Snap to a hemisphere at the nearer edge, stay a ball in between.
    if (next.x < viewport.left + 28) next.x = viewport.minX;
    else if (next.x > viewport.right - size - 28) next.x = viewport.maxX;
    setPos(next);
  };
  const clipped = Math.max(0, viewport.clipLeft - pos.x, pos.x + size - viewport.clipRight);
  // Interpolate the icon as the exposed part grows or shrinks during a drag.
  const iconShift = edge === 'left' ? clipped / 2 : -clipped / 2;
  const iconSize = 24 - Math.min(24, clipped) / 4;
  const played = fraction != null && Number.isFinite(fraction) ? Math.min(1, Math.max(0, fraction)) : null;
  // The exposed width exceeds a half circle. Start at the actual top intersection
  // of the ring and the screen edge, and finish at the bottom intersection.
  const cut = (clipped - size / 2) / RING_RADIUS;
  const halfAngle = cut > -1 ? Math.acos(Math.min(1, cut)) : Math.PI;
  const arc = halfAngle / Math.PI;
  const rotation = arc < 1 ? -halfAngle * 180 / Math.PI : -90;
  const description = played == null ? '' : `本章${exact ? '' : '约'}${Math.round(played * 100)}%，`;
  return (
    <>
    <div ref={bounds} className={styles['ballBounds']} aria-hidden='true' data-reader-dock={mobileToolbarVisible || undefined}>
      {preview && <div className={styles['dockPreview']} data-testid='pbs-dock-preview'
        data-near={preview.proximity > 0 || undefined} data-armed={preview.armed || undefined} style={{ top: preview.top }} />}
    </div>
    <Button ref={button} type='button' className={`pbs-ball ${styles['ball']}`} autoFocus={!hidden} aria-description={description + '下一项可恢复播放器，也可拖到底部或按 Escape'} data-testid='pbs-floating-ball' aria-label={label}
      data-edge={edge} data-dragging={dragging || undefined}
      style={{ left: pos.x, top: pos.y, '--dock-proximity': preview?.proximity ?? 0 } as CSSProperties}
      onClick={event => {
        if (!event.detail || !suppressClick.current) onToggle();
        suppressClick.current = false;
      }}
      onKeyDown={event => {
        if (event.key === 'Escape') { event.stopPropagation(); onDock(); }
      }}
      onPointerDown={event => {
        if (!event.isPrimary || event.button !== 0 || drag.current) return;
        beginDrag(event.currentTarget, event, pos, event.pointerId);
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={event => { if (drag.current?.pointerId === event.pointerId) moveDrag(event); }}
      onPointerUp={event => { if (drag.current?.pointerId === event.pointerId) releaseDrag(event, event.currentTarget); }}
      onPointerCancel={event => { if (drag.current?.pointerId === event.pointerId) cancelDrag(); }}
      onLostPointerCapture={event => { if (drag.current?.pointerId === event.pointerId) cancelDrag(); }}
      onTouchMove={event => {
        const active = drag.current;
        if (active?.touchId === undefined || active.pointerId !== undefined) return;
        const touch = Array.from(event.changedTouches).find(t => t.identifier === active.touchId);
        if (touch) moveDrag(touch);
      }}
      onTouchEnd={event => {
        const id = drag.current?.touchId;
        if (id === undefined) return;
        const touch = Array.from(event.changedTouches).find(t => t.identifier === id);
        if (touch) releaseDrag(touch, event.currentTarget);
      }}
      onTouchCancel={() => { if (drag.current?.touchId !== undefined) cancelDrag(); }}>
      <svg className={styles['ring']} viewBox='0 0 56 56' aria-hidden='true' fill='none' stroke='currentColor' strokeWidth='2.5'>
        <circle cx='28' cy='28' r={RING_RADIUS} opacity='.3' />
        {played != null && <circle key={edge ?? 'full'} cx='28' cy='28' r={RING_RADIUS} pathLength='1' transform={`rotate(${rotation} 28 28)`}
          strokeLinecap={played ? 'round' : 'butt'} strokeDasharray={`${arc * played} 1`} />}
      </svg>
      <span className='pbs-ball-icon' aria-hidden='true' style={{ transform: `translateX(${iconShift}px)` }}>
        {isPlaying || isWaiting ? <Pause size={iconSize} /> : <Play size={iconSize} />}
      </span>
    </Button>
    </>
  );
}
