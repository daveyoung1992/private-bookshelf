import clsx from 'clsx';
import { Button as CoverButton } from '@headlessui/react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  MdAlarm,
  MdArrowBackIosNew,
  MdCheck,
  MdChevronRight,
  MdClose,
  MdKeyboardArrowLeft,
  MdKeyboardArrowRight,
  MdKeyboardDoubleArrowLeft,
  MdKeyboardDoubleArrowRight,
  MdOutlineFileDownload,
} from 'react-icons/md';
import {
  AudioLines,
  BookOpen,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  CircleStop,
  Download,
  Gauge,
  List,
  Moon,
} from 'lucide-react';
import { RiVoiceAiFill } from 'react-icons/ri';
import { useRouter } from 'next/navigation';
import { TTSVoicesGroup } from '@/services/tts';
import { MEDIA_OVERLAY_VOICE_ID } from '@/services/tts/mediaOverlay';
import { BOOK_CAST_VOICE } from '@/services/privateBookshelf/PrivateBookshelfTTSClient';
import { hasPrivateBookshelfTTSClient } from '@/services/privateBookshelf/registerTTSClient';
import { returnToReading } from '@/services/privateBookshelf/playbackNavigation';
import { cancelPreview } from '@/services/privateBookshelf/previewAudio';
import { loadSession } from '@/services/privateBookshelf/session';
import { privateReaderBooks } from '@/services/privateBookshelf/readerHost';
import { ReaderVoicePicker } from '@/components/privateBookshelf/ReaderVoicePicker';
import { afterPlayerClose, useReaderLayer } from '@/components/privateBookshelf/readerLayers';
import playbackStyles from '@/components/privateBookshelf/Playback.module.css';
import { ShelfBookCover } from '@/components/privateBookshelf/ShelfBookCover';
import { useEnv } from '@/context/EnvContext';
import { useAuth } from '@/context/AuthContext';
import { useReaderStore } from '@/store/readerStore';
import { useBookProgress } from '@/store/readerProgressStore';
import { useBookDataStore } from '@/store/bookDataStore';
import { useSettingsStore } from '@/store/settingsStore';
import { TranslationFunc, useTranslation } from '@/hooks/useTranslation';
import { useResponsiveSize } from '@/hooks/useResponsiveSize';
import { useQuotaStats } from '@/hooks/useQuotaStats';
import { isTTSCacheAllowed } from '@/utils/access';
import { eventDispatcher } from '@/utils/event';
import { navigateToLogin, navigateToProfile } from '@/utils/nav';
import { getLanguageName } from '@/utils/lang';
import { formatPlaybackTime } from '@/utils/time';
import Dialog from '@/components/Dialog';
import { TTSPlaybackInfo } from './usePlaybackInfo';
import TTSPlayPauseButton from './TTSPlayPauseButton';
import { useCountdownLabel } from './useCountdownLabel';
import TTSScrubber from './TTSScrubber';
import SpeedRuler, { formatRate } from './SpeedRuler';
import TTSChaptersView from './TTSChaptersView';
import { getBookHashFromKey, TTS_STOP_AT_CHAPTER_END } from '@/services/tts/TTSSessionManager';
import type { UseTTSDownloadsResult } from '@/app/reader/hooks/useTTSDownloads';

type SheetView = 'main' | 'speed' | 'voice' | 'timer' | 'chapters';

const privateIconButton =
  'btn btn-ghost btn-circle size-11 min-h-11 shrink-0 text-inherit hover:bg-[var(--player-wash)]';
const privateOptionButton =
  'btn h-auto min-h-11 min-w-0 rounded-xl border-[var(--player-line)] bg-[var(--player-surface)] px-2 text-inherit shadow-none hover:border-[var(--player-accent)] hover:bg-[var(--player-wash)] aria-pressed:border-[var(--player-accent)] aria-pressed:bg-[var(--player-wash)] aria-pressed:text-[color:var(--player-accent-text)]';
const speedPresets = [0.75, 1, 1.25, 1.5, 2, 2.5];

// Shared with the audiobook player route.
export const getTTSTimeoutOptions = (_: TranslationFunc) => {
  return [
    { label: _('No Timeout'), value: 0 },
    { label: _('End of Chapter'), value: TTS_STOP_AT_CHAPTER_END },
    { label: _('{{value}} minute', { value: 1 }), value: 60 },
    { label: _('{{value}} minutes', { value: 3 }), value: 180 },
    { label: _('{{value}} minutes', { value: 5 }), value: 300 },
    { label: _('{{value}} minutes', { value: 10 }), value: 600 },
    { label: _('{{value}} minutes', { value: 20 }), value: 1200 },
    { label: _('{{value}} minutes', { value: 30 }), value: 1800 },
    { label: _('{{value}} minutes', { value: 45 }), value: 2700 },
    { label: _('{{value}} hour', { value: 1 }), value: 3600 },
    { label: _('{{value}} hours', { value: 2 }), value: 7200 },
    { label: _('{{value}} hours', { value: 3 }), value: 10800 },
    { label: _('{{value}} hours', { value: 4 }), value: 14400 },
    { label: _('{{value}} hours', { value: 6 }), value: 21600 },
    { label: _('{{value}} hours', { value: 8 }), value: 28800 },
  ];
};

type TTSPlayerSheetProps = {
  bookKey: string;
  isOpen: boolean;
  controllerReady?: boolean;
  ttsLang: string;
  isPlaying: boolean;
  isWaiting?: boolean;
  playbackFailure?: string;
  castPreparationStatus?: string;
  hasTimeline: boolean;
  timeoutOption: number;
  timeoutTimestamp: number;
  chapterRemainingSec: number | null;
  onClose: () => void;
  onTogglePlay: () => void;
  onBackward: (byMark: boolean) => void;
  onForward: (byMark: boolean) => void;
  onSetRate: (rate: number) => void;
  onGetVoices: (lang: string) => Promise<TTSVoicesGroup[]>;
  onSetVoice: (voice: string, lang: string, resumePreview?: boolean) => void | Promise<void>;
  onGetVoiceId: () => string;
  onSelectTimeout: (bookKey: string, value: number) => void;
  onSeek: (seconds: number) => Promise<void>;
  onSeekPreview: (seconds: number) => void;
  onGetPlaybackInfo: () => TTSPlaybackInfo | null;
  downloads: UseTTSDownloadsResult;
  activeSectionIndex: number | null;
};

// Scope history by login and book. The catalog intersects it with today's
// authorized ids, including when a provider or a group has been disabled.
function recentReaderVoices(key: string, id: string, save = false): string[] {
  const current = id && id !== BOOK_CAST_VOICE ? [id] : [];
  try {
    const login = loadSession()?.loginId;
    if (!login) return current;
    const storageKey = 'private-bookshelf:recent-voices:' + login + ':' + getBookHashFromKey(key);
    const raw: unknown = JSON.parse(sessionStorage.getItem(storageKey) ?? '[]');
    const previous = Array.isArray(raw) ? raw.filter((item): item is string => typeof item === 'string') : [];
    const recent = [...new Set([...current, ...previous])].slice(0, 10);
    if (save) sessionStorage.setItem(storageKey, JSON.stringify(recent));
    return recent;
  } catch { return current; }
}

const TTSPlayerSheet = ({
  bookKey,
  isOpen,
  controllerReady = true,
  ttsLang,
  isPlaying,
  isWaiting,
  playbackFailure,
  castPreparationStatus,
  hasTimeline,
  timeoutOption,
  timeoutTimestamp,
  chapterRemainingSec,
  onClose,
  onTogglePlay,
  onBackward,
  onForward,
  onSetRate,
  onGetVoices,
  onSetVoice,
  onGetVoiceId,
  onSelectTimeout,
  onSeek,
  onSeekPreview,
  onGetPlaybackInfo,
  downloads,
  activeSectionIndex,
}: TTSPlayerSheetProps) => {
  const _ = useTranslation();
  const router = useRouter();
  const { envConfig } = useEnv();
  const { user } = useAuth();
  const { getViewSettings, setViewSettings } = useReaderStore();
  const { getBookData } = useBookDataStore();
  const progress = useBookProgress(bookKey);
  const viewSettings = getViewSettings(bookKey);
  const { userProfilePlan } = useQuotaStats();
  const isDownloadPremium = isTTSCacheAllowed(userProfilePlan ?? 'free');
  const premiumBadge =
    !user || (userProfilePlan !== undefined && !isDownloadPremium) ? _('Premium') : undefined;

  const [coverFailed, setCoverFailed] = useState(false);
  const [view, setView] = useState<SheetView>('main');
  const [voiceGroups, setVoiceGroups] = useState<TTSVoicesGroup[]>([]);
  const [privateVoiceGroups, setPrivateVoiceGroups] = useState<TTSVoicesGroup[] | null>(null);
  const isPrivateMode = hasPrivateBookshelfTTSClient();
  const [rate, setRate] = useState(viewSettings?.ttsRate ?? 1.0);
  const [selectedVoice, setSelectedVoice] = useState('');
  const voiceButton = useRef<HTMLButtonElement>(null);
  const speedButton = useRef<HTMLButtonElement>(null);
  const timerButton = useRef<HTMLButtonElement>(null);
  const subpageBack = useRef<HTMLButtonElement>(null);
  const previousView = useRef<SheetView>('main');
  const [pickerHost, setPickerHost] = useState<HTMLDivElement | null>(null);
  const restoreVoiceFocus = useRef(false);
  const touchOpen = useRef(false);
  const [focusSearch, setFocusSearch] = useState(false);
  const [recent, setRecent] = useState<string[]>([]);
  const pickerDocument = useRef<Document | undefined>(undefined);
  pickerDocument.current = pickerHost?.ownerDocument;
  const currentView = useRef(view);
  currentView.current = view;
  useReaderLayer(view === 'voice' || view === 'speed' || view === 'timer' ? view : '', next => {
    if (!next && currentView.current === 'voice') restoreVoiceFocus.current = true;
    setView(next || 'main');
  }, isPrivateMode && isOpen, 'player');
  // Dialog installs a native Escape listener when it opens. Its callback must
  // read the current subpage, including a filter portaled outside the dialog.
  const dismiss = () => {
    if (!isPrivateMode || currentView.current === 'main') return onClose();
    if (pickerDocument.current?.querySelector('.vc-sheet-overlay')) return;
    if (currentView.current === 'voice') restoreVoiceFocus.current = true;
    setView('main');
  };
  const read = (toc = false) => {
    onClose();
    if (controllerReady) afterPlayerClose(() => returnToReading(toc));
  };
  const timerLabel = useCountdownLabel(timeoutTimestamp);
  const iconSize18 = useResponsiveSize(18);
  const iconSize24 = useResponsiveSize(24);
  const iconSize28 = useResponsiveSize(28);
  const iconSize32 = useResponsiveSize(32);

  const bookHash = getBookHashFromKey(bookKey);
  const entry = isPrivateMode ? privateReaderBooks.get(bookHash) : undefined;
  const book = getBookData(bookKey)?.book ?? entry?.book;
  const sectionLabel = progress?.sectionLabel;
  const isEink = viewSettings?.isEink ?? false;
  const hasNarrationVoice = voiceGroups.some((group) =>
    group.voices.some((voice) => voice.id === MEDIA_OVERLAY_VOICE_ID),
  );
  const isNarrating = selectedVoice === MEDIA_OVERLAY_VOICE_ID;

  useEffect(() => {
    if (!isOpen) return;
    setView('main');
    setRate(getViewSettings(bookKey)?.ttsRate ?? 1.0);
    const voice = onGetVoiceId();
    setSelectedVoice(voice);
    setRecent(isPrivateMode ? recentReaderVoices(bookKey, voice) : []);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, bookKey, controllerReady]);

  useEffect(() => {
    setCoverFailed(false);
  }, [isOpen, book?.coverImageUrl]);

  useEffect(() => {
    if (!isOpen || !isPrivateMode || !controllerReady) return;
    let cancelled = false;
    setPrivateVoiceGroups(null);
    // The private client already holds the complete server-authorized catalog.
    void onGetVoices('').catch(() => []).then((groups) => {
      if (!cancelled) setPrivateVoiceGroups(groups);
    });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, isPrivateMode, bookKey, controllerReady]);

  useEffect(() => {
    if (!isOpen || isPrivateMode) return;
    const fetchVoices = async () => {
      const groups = await onGetVoices(ttsLang);
      const voicesCount = groups.reduce((acc, group) => acc + group.voices.length, 0);
      if (!groups || voicesCount === 0) {
        setVoiceGroups([
          {
            id: 'no-voices',
            name: _('Voices for {{lang}}', { lang: getLanguageName(ttsLang) }),
            voices: [],
          },
        ]);
      } else {
        setVoiceGroups(groups);
      }
    };
    fetchVoices();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, isPrivateMode, ttsLang]);

  useEffect(() => {
    const previous = previousView.current;
    previousView.current = view;
    if (!isOpen || !isPrivateMode) return;
    if (view === 'speed' || view === 'timer') {
      subpageBack.current?.focus({ preventScroll: true });
    } else if (view === 'main' && restoreVoiceFocus.current) {
      restoreVoiceFocus.current = false;
      voiceButton.current?.focus({ preventScroll: true });
    } else if (view === 'main' && (previous === 'speed' || previous === 'timer')) {
      (previous === 'speed' ? speedButton : timerButton).current?.focus({ preventScroll: true });
    }
  }, [isOpen, isPrivateMode, view]);

  useEffect(() => {
    if (!isOpen || !isPrivateMode || view !== 'main') return;
    const button = voiceButton.current;
    const scroller = button?.parentElement;
    if (!button || !scroller) return;
    const reveal = () => {
      const bottom = button.getBoundingClientRect().bottom - scroller.getBoundingClientRect().bottom;
      if (bottom > 0) scroller.scrollTop += Math.ceil(bottom);
    };
    reveal();
    const observer = new ResizeObserver(reveal);
    observer.observe(scroller);
    observer.observe(button);
    return () => observer.disconnect();
  }, [isOpen, isPrivateMode, view, controllerReady, hasTimeline, chapterRemainingSec === null]);

  const handleSelectRate = (value: number) => {
    setRate(value);
    // The pauses are derived from the rate and persisted by onSetRate's handler.
    onSetRate(value);
    const vs = getViewSettings(bookKey)!;
    vs.ttsRate = value;
    setViewSettings(bookKey, vs);
    const { settings, setSettings, saveSettings } = useSettingsStore.getState();
    settings.globalViewSettings.ttsRate = value;
    setSettings(settings);
    saveSettings(envConfig, settings);
  };

  const handleSelectVoice = (voice: string, lang: string) => {
    onSetVoice(voice, lang);
    setSelectedVoice(voice);
    const vs = getViewSettings(bookKey)!;
    vs.ttsVoice = voice;
    if (hasNarrationVoice) vs.ttsUseNarration = voice === MEDIA_OVERLAY_VOICE_ID;
    setViewSettings(bookKey, vs);
    setView('main');
  };

  const closePicker = () => {
    restoreVoiceFocus.current = true;
    setView('main');
  };

  const confirmPrivateVoice = async (id: string, language: string, resumePreview: boolean) => {
    await onSetVoice(id, language, resumePreview);
    if (onGetVoiceId() !== id) throw new Error('Voice change was not applied');
    setSelectedVoice(id);
    if (id !== BOOK_CAST_VOICE) {
      setRecent(recentReaderVoices(bookKey, id, true));
    }
    closePicker();
  };

  const handleSelectTimeout = (value: number) => {
    onSelectTimeout(bookKey, value);
    setView('main');
  };

  const handleOpenDownloads = () => {
    if (isDownloadPremium) {
      setView('chapters');
    } else if (user) {
      onClose();
      navigateToProfile(router);
    } else {
      onClose();
      navigateToLogin(router);
    }
  };

  const timeoutOptions = getTTSTimeoutOptions(_);
  const currentVoice = useMemo(() => {
    const groups = isPrivateMode ? privateVoiceGroups ?? [] : voiceGroups;
    return groups.flatMap((group) => group.voices).find((voice) => voice.id === selectedVoice);
  }, [isPrivateMode, privateVoiceGroups, voiceGroups, selectedVoice]);
  const timerCaption =
    timeoutOption === TTS_STOP_AT_CHAPTER_END
      ? _('End of Chapter')
      : timeoutOption > 0 && timerLabel
        ? timerLabel
        : isPrivateMode ? '定时' : _('Sleep Timer');

  const privateMain = isPrivateMode && view === 'main';
  const privatePicker = isPrivateMode && view === 'voice';
  const subpageTitle = view === 'speed'
    ? _('Speed')
    : view === 'voice'
      ? _('Select Voice')
      : view === 'chapters'
        ? _('Offline Audio')
        : isPrivateMode ? '睡眠定时' : _('Set Timeout');
  const header = privatePicker ? <></> : isPrivateMode ? (
    <div className='grid min-h-12 w-full grid-cols-[44px_minmax(0,1fr)_44px] items-center'>
      <button type='button' ref={privateMain ? undefined : subpageBack}
        aria-label={privateMain ? _('Close') : _('Go Back')} className={privateIconButton}
        onClick={privateMain ? onClose : () => setView('main')}>
        {privateMain ? <ChevronDown size={24} /> : <ChevronLeft size={22} className='rtl:rotate-180' />}
      </button>
      {privateMain ? (
        playbackFailure ? (
          <p role='alert' className='pbs-playback-error whitespace-pre-wrap text-center text-sm font-semibold [overflow-wrap:anywhere]'>
            {playbackFailure}
          </p>
        ) : (
          <strong className='text-center' role='status'>
            {castPreparationStatus || (isWaiting || (!controllerReady && isPlaying) ? '正在准备朗读'
              : !controllerReady ? '尚未开始朗读' : isPlaying ? '正在朗读' : '朗读已暂停')}
          </strong>
        )
      ) : (
        <h2 className='text-center text-base font-bold'>{subpageTitle}</h2>
      )}
    </div>
  ) : view === 'main' ? (
    <button
      type='button'
      aria-label={_('Close')}
      onClick={onClose}
      className='bg-base-300/65 btn btn-ghost btn-circle absolute end-3 top-1 z-10 hidden h-6 min-h-6 w-6 focus:outline-none sm:flex'
    >
      <MdClose />
    </button>
  ) : (
    <div className='relative flex h-11 w-full items-center px-1'>
      <button
        type='button'
        aria-label={_('Go Back')}
        onClick={() => setView('main')}
        className='btn btn-ghost btn-circle z-10 flex h-8 min-h-8 w-8 hover:bg-transparent focus:outline-none'
      >
        <MdArrowBackIosNew size={iconSize24 * 0.8} className='rtl:rotate-180' />
      </button>
      <div className='pointer-events-none absolute inset-0 flex items-center justify-center'>
        <span className='line-clamp-1 text-center font-bold'>
          {subpageTitle}
        </span>
      </div>
    </div>
  );

  const cover = book?.coverImageUrl;
  const section = progress?.section;
  const transportButton = isPrivateMode ? privateIconButton : 'rounded-full p-2';
  const toolbarButton =
    'btn btn-ghost h-auto min-h-11 min-w-11 flex-col gap-1 px-1 py-2 text-xs font-medium text-inherit hover:bg-[var(--player-wash)]';
  const scrubber = hasTimeline && (
    <TTSScrubber
      bookKey={bookKey}
      isEink={isEink}
      onSeek={onSeek}
      onSeekPreview={onSeekPreview}
      onGetPlaybackInfo={onGetPlaybackInfo}
    />
  );
  const voiceLanguage = currentVoice?.lang;
  const languageLabel = voiceLanguage && /^(zh(-hans)?(-cn)?|cmn(-cn)?)$/i.test(voiceLanguage)
    ? '普通话' : voiceLanguage;

  return (
    <Dialog
      id='tts_player_sheet'
      isOpen={isOpen}
      snapHeight={isPrivateMode ? undefined : 0.65}
      title={_('Read Aloud')}
      header={header}
      boxClassName={isPrivateMode ? clsx(
        'pbs-tts-surface sm:!w-[460px] sm:!min-w-0 !overflow-hidden',
        (view === 'speed' || view === 'timer') && 'pbs-tts-options',
        privatePicker
          ? 'sm:!h-[min(88%,820px)] [&_.drag-handle]:hidden'
          : 'sm:!h-auto sm:!max-h-[92%] sm:pt-2 [&_.drag-handle]:mb-0 [&_.dialog-header]:pt-[env(safe-area-inset-top)] sm:[&_.dialog-header]:pt-0',
      ) : 'sm:!h-auto sm:!max-h-[85%] sm:!w-[420px] sm:!min-w-0'}
      contentClassName={isPrivateMode ? clsx(
        '!my-0 flex min-h-0 flex-col !px-4 !text-[color:var(--player-ink)] sm:!px-6',
        'pb-[max(0.5rem,env(safe-area-inset-bottom))] [&_:is(button,input):focus-visible]:outline [&_:is(button,input):focus-visible]:outline-2 [&_:is(button,input):focus-visible]:outline-[var(--player-accent)]',
        (privateMain || privatePicker) && '!overflow-hidden',
        privatePicker && 'pt-[env(safe-area-inset-top)]',
      ) : '!px-4 sm:!px-4 mt-[-4px]'}
      onClose={dismiss}
    >
      {/* Keep the shelf cover mounted while visiting settings inside the open sheet. */}
      {(view === 'main' || isPrivateMode) && (
        <div hidden={view !== 'main'} className={view === 'main' ? clsx(
          'flex w-full flex-col items-center',
          isPrivateMode
            ? 'pbs-player-main min-h-0 flex-1 gap-3 overflow-y-auto overscroll-contain py-4 after:mt-auto'
            : 'gap-4 pb-4 sm:pt-4',
        ) : undefined}>
          {isPrivateMode && isOpen && (
            <CoverButton aria-label='从封面回到原文' disabled={!controllerReady}
              onClick={() => read()} className='pbs-sheet-cover mt-auto w-[clamp(7rem,min(52vw,27dvh),13rem)] shrink-0 [&>span]:!w-full [&>span]:shadow-lg'>
              <ShelfBookCover bookId={entry?.bookId ?? bookHash} title={book?.title} loadCover={entry?.loadCover} />
            </CoverButton>
          )}
          {privateMain && (
            <div className='mt-1 w-full shrink-0 text-center'>
              <h2 className='line-clamp-2 break-words text-xl font-bold sm:text-2xl'>{book?.title || sectionLabel}</h2>
              <p className='mt-1 truncate text-sm text-[color:var(--player-muted)]'>
                {[book?.title && sectionLabel, book?.author].filter(Boolean).join(' · ')}
              </p>
              <button type='button'
                className='btn mt-3 min-h-11 rounded-full border-0 bg-[var(--player-wash)] px-5 text-[color:var(--player-accent-text)] shadow-none'
                onClick={() => read()}>
                <BookOpen size={18} aria-hidden='true' />回到原文
              </button>
            </div>
          )}
          {!isPrivateMode && (
            <>
              {cover && !coverFailed && (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={cover} alt='' className='not-eink:shadow-lg eink-bordered h-32 w-auto rounded-xl object-cover'
                  onError={() => setCoverFailed(true)} />
              )}
              <div className='flex w-full flex-col items-center gap-0.5 text-center'>
                <span className='line-clamp-1 font-semibold'>{book?.title ?? ''}</span>
                {sectionLabel && (
                  <span className='text-base-content/70 line-clamp-1 text-sm'>{sectionLabel}</span>
                )}
              </div>
            </>
          )}
          {privateMain ? (
            <div className='w-full shrink-0 space-y-1 text-xs text-[color:var(--player-muted)]'>
              {hasTimeline && <div className='[&_.tts-scrubber]:!text-[color:var(--player-accent)]'>{scrubber}</div>}
              <div className='flex flex-wrap items-center justify-between gap-x-2 gap-y-1'>
                {controllerReady && <span role='status'>{hasTimeline ? '整章播放' : '逐段播放'}</span>}
                {section && section.total > 0 && section.current >= 0 && section.current < section.total && (
                  <span className='tabular-nums'>第 {section.current + 1} / {section.total} 章</span>
                )}
              </div>
              {!hasTimeline && chapterRemainingSec !== null && (
                <p className='text-center tabular-nums'>本章预计剩余 {formatPlaybackTime(chapterRemainingSec)}</p>
              )}
            </div>
          ) : !isPrivateMode && (
            hasTimeline ? <div className='w-full shrink-0'>{scrubber}</div> : chapterRemainingSec !== null && (
              <span className='text-base-content/70 text-xs'>
                {_('{{time}} left in chapter', { time: formatPlaybackTime(chapterRemainingSec) })}
              </span>
            )
          )}
          {view === 'main' && (
            <div dir='ltr' className={isPrivateMode
              ? 'grid w-full shrink-0 grid-cols-[1fr_1fr_auto_1fr_1fr] items-center justify-items-center'
              : 'flex items-center justify-center gap-1'}>
              <button type='button' className={transportButton} title={_('Previous Paragraph')}
                aria-label={_('Previous Paragraph')} disabled={!controllerReady} onClick={() => onBackward(false)}>
                {isPrivateMode ? <ChevronsLeft size={23} /> : <MdKeyboardDoubleArrowLeft size={iconSize24} />}
              </button>
              <button type='button' className={transportButton} title={_('Previous Sentence')}
                aria-label={_('Previous Sentence')} disabled={!controllerReady} onClick={() => onBackward(true)}>
                {isPrivateMode ? <ChevronLeft size={23} /> : <MdKeyboardArrowLeft size={iconSize28} />}
              </button>
              <TTSPlayPauseButton
                bookshelf={isPrivateMode}
                className={isPrivateMode
                  ? 'btn btn-circle pbs-sheet-toggle size-14 min-h-14 border-0 min-[360px]:size-16'
                  : 'btn btn-primary btn-circle mx-2 h-14 min-h-14 w-14'}
                isPlaying={isPlaying}
                isWaiting={isWaiting}
                label={castPreparationStatus ? '取消准备' : undefined}
                onTogglePlay={() => {
                  if (isPrivateMode) cancelPreview();
                  onTogglePlay();
                }}
                iconSize={isPrivateMode ? 29 : iconSize32}
              />
              <button type='button' className={transportButton} title={_('Next Sentence')}
                aria-label={_('Next Sentence')} disabled={!controllerReady} onClick={() => onForward(true)}>
                {isPrivateMode ? <ChevronRight size={23} /> : <MdKeyboardArrowRight size={iconSize28} />}
              </button>
              <button type='button' className={transportButton} title={_('Next Paragraph')}
                aria-label={_('Next Paragraph')} disabled={!controllerReady} onClick={() => onForward(false)}>
                {isPrivateMode ? <ChevronsRight size={23} /> : <MdKeyboardDoubleArrowRight size={iconSize24} />}
              </button>
            </div>
          )}
          {privateMain ? (
            <button type='button' ref={voiceButton} data-pbs-voice='' aria-label={_('Voice')} disabled={!controllerReady}
              onPointerDown={(event) => { touchOpen.current = event.pointerType === 'touch' || event.pointerType === 'pen'; }}
              onClick={(event) => {
                const touch = (event.detail > 0 && touchOpen.current) || window.matchMedia?.('(pointer: coarse)').matches;
                setFocusSearch(!touch);
                setView('voice');
              }}
              className='btn h-auto min-h-11 w-full shrink-0 gap-2.5 rounded-2xl border border-transparent bg-[var(--player-wash)] px-3 py-3 text-inherit shadow-none hover:border-[var(--player-line)] hover:bg-[var(--player-wash)]'>
              <AudioLines size={25} className='shrink-0 text-[color:var(--player-accent)]' />
              <span className='flex min-w-0 flex-1 flex-col items-start gap-1 text-start'>
                <strong className='w-full truncate text-sm sm:text-base'>{currentVoice?.name || _('Voice')}</strong>
                <span className='w-full truncate text-xs font-normal text-[color:var(--player-muted)]'>
                  {selectedVoice === BOOK_CAST_VOICE ? '分角色朗读' : ['单人朗读', languageLabel].filter(Boolean).join(' · ')}
                </span>
              </span>
              <span className='flex shrink-0 items-center gap-0.5 text-xs text-[color:var(--player-accent-text)] sm:text-sm'>
                切换音色<ChevronRight size={17} className='rtl:rotate-180' />
              </span>
            </button>
          ) : !isPrivateMode && (
            <div className='flex w-full gap-2'>
              <button
                type='button'
                aria-label={_('Speed')}
                onClick={() => setView('speed')}
                className='not-eink:bg-base-200 eink-bordered flex h-14 min-w-0 flex-1 flex-col items-center justify-center gap-0.5 rounded-xl'
              >
                <span className='text-sm font-semibold tabular-nums'>{formatRate(rate)}</span>
                <span className='text-base-content/60 max-w-full truncate px-1 text-xs'>
                  {_('Speed')}
                </span>
              </button>
              <button
                type='button'
                aria-label={_('Voice')}
                onClick={() => setView('voice')}
                className='not-eink:bg-base-200 eink-bordered flex h-14 min-w-0 flex-1 flex-col items-center justify-center gap-0.5 rounded-xl'
              >
                <RiVoiceAiFill size={iconSize18} />
                <span className='text-base-content/60 max-w-full truncate px-1 text-xs'>
                  {currentVoice ? _(currentVoice.name) : _('Voice')}
                </span>
              </button>
              <button
                type='button'
                aria-label={_('Sleep Timer')}
                onClick={() => setView('timer')}
                className='not-eink:bg-base-200 eink-bordered flex h-14 min-w-0 flex-1 flex-col items-center justify-center gap-0.5 rounded-xl'
              >
                <MdAlarm size={iconSize18} />
                <span className='text-base-content/60 max-w-full truncate px-1 text-xs tabular-nums'>
                  {timerCaption}
                </span>
              </button>
            </div>
          )}
          {view === 'main' && !isNarrating && downloads.supported && downloads.chapters.length > 0 && (
            <button
              type='button'
              aria-label={_('Offline Audio')}
              onClick={handleOpenDownloads}
              className={clsx('eink-bordered flex w-full items-center gap-3 rounded-xl px-3 py-2.5',
                isPrivateMode ? 'min-h-11 shrink-0 bg-[var(--player-wash)]' : 'not-eink:bg-base-200')}
            >
              {isPrivateMode ? <Download size={22} className='shrink-0' /> : <MdOutlineFileDownload size={iconSize24} className='shrink-0' />}
              <div className='flex min-w-0 flex-1 flex-col items-start'>
                <span className='text-sm font-semibold'>{_('Offline Audio')}</span>
                <span className={clsx('line-clamp-1 text-start text-xs',
                  isPrivateMode ? 'text-[color:var(--player-muted)]' : 'text-base-content/60')}>
                  {premiumBadge
                    ? _('Download chapters for offline playback')
                    : _('{{done}} of {{total}} downloaded', {
                        done: downloads.chapters.filter((c) => downloads.statusOf(c) === 'complete')
                          .length,
                        total: downloads.chapters.length,
                      })}
                </span>
              </div>
              {premiumBadge && (
                <span className='badge badge-sm badge-ghost shrink-0'>{premiumBadge}</span>
              )}
              {isPrivateMode ? <ChevronRight size={20} className='shrink-0 rtl:rotate-180' />
                : <MdChevronRight size={iconSize24} className='shrink-0 rtl:rotate-180' />}
            </button>
          )}
        </div>
      )}
      {privateMain && (
        <div className='grid w-full shrink-0 grid-cols-4 border-t border-[var(--player-line)] pt-1.5 text-[color:var(--player-muted)]'>
          <button type='button' className={toolbarButton} disabled={!controllerReady} onClick={() => read(true)}>
            <List size={21} />原文目录
          </button>
          <button type='button' ref={speedButton} className={toolbarButton} aria-label={_('Speed')} onClick={() => setView('speed')}>
            <Gauge size={21} />{formatRate(rate)}
          </button>
          <button type='button' ref={timerButton} className={toolbarButton} aria-label={_('Sleep Timer')}
            disabled={!controllerReady} onClick={() => setView('timer')}>
            <Moon size={21} /><span className='max-w-full truncate tabular-nums'>{timerCaption}</span>
          </button>
          <button type='button' className={toolbarButton} aria-label={_('Stop')}
            disabled={!controllerReady && !isPlaying && !isWaiting}
            onClick={() => { cancelPreview(); onClose(); void eventDispatcher.dispatch('tts-stop', { bookKey }); }}>
            <CircleStop size={21} />停止
          </button>
        </div>
      )}
      {view === 'chapters' && (
        <TTSChaptersView
          downloads={downloads}
          activeSectionIndex={activeSectionIndex}
          isEink={isEink}
        />
      )}
      {view === 'speed' && (
        isPrivateMode ? (
          <div className='grid w-full gap-3 py-4'>
            <div className='rounded-2xl border border-[var(--player-line)] bg-[var(--player-wash)] p-3 [&:has(input:focus-visible)]:ring-2 [&:has(input:focus-visible)]:ring-[var(--player-accent)] [&_.font-semibold]:text-[color:var(--player-accent-text)] [&_span:not(.font-semibold)]:text-[color:var(--player-muted)]'>
              <SpeedRuler rate={rate} onSelect={handleSelectRate} />
            </div>
            <div className='grid grid-cols-3 gap-2'>
              {speedPresets.map((preset) => (
                <button key={preset} type='button' aria-pressed={rate === preset}
                  className={clsx(privateOptionButton, 'tabular-nums')} onClick={() => handleSelectRate(preset)}>
                  {formatRate(preset)}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className='flex w-full flex-col items-center pb-4 pt-2'>
            <SpeedRuler rate={rate} onSelect={handleSelectRate} />
          </div>
        )
      )}
      {/* Dialog stops native keydown propagation. Delegate React events inside
          it so the combobox receives arrows, Enter, IME and Escape first. */}
      {privatePicker && <div ref={setPickerHost} className={clsx(playbackStyles['voicePicker'], 'min-h-0 flex-1')} />}
      {privatePicker && pickerHost && createPortal(
        <ReaderVoicePicker groups={privateVoiceGroups} current={selectedVoice} recent={recent}
          autoFocus={focusSearch} isPlaying={isPlaying} isWaiting={isWaiting} onTogglePlay={onTogglePlay}
          onBack={closePicker} onConfirm={confirmPrivateVoice} />,
        pickerHost,
      )}
      {view === 'voice' && !isPrivateMode && (
        <div className='flex w-full flex-col pb-4'>
          {voiceGroups.map((voiceGroup) => (
            <div key={voiceGroup.id}>
              <div className='text-base-content/60 px-2 py-1 text-sm sm:text-xs'>
                {voiceGroup.voices.length === 1
                  ? _(voiceGroup.name)
                  : _('{{engine}}: {{count}} voices', {
                      engine: _(voiceGroup.name),
                      count: voiceGroup.voices.length,
                    })}
              </div>
              {voiceGroup.voices.map((voice) => (
                <button
                  key={`${voiceGroup.id}-${voice.id}`}
                  type='button'
                  disabled={voice.disabled}
                  onClick={() => handleSelectVoice(voice.id, voice.lang)}
                  className='flex w-full items-center gap-2 rounded-lg px-2 py-2 text-start'
                >
                  <span className='flex h-6 w-6 items-center justify-center'>
                    {selectedVoice === voice.id && <MdCheck className='text-base-content' />}
                  </span>
                  <span
                    className={clsx(
                      'overflow-hidden text-ellipsis text-base sm:text-sm',
                      voice.disabled && 'text-base-content/40',
                    )}
                  >
                    {_(voice.name)}
                  </span>
                </button>
              ))}
            </div>
          ))}
        </div>
      )}
      {view === 'timer' && (
        <div className={isPrivateMode ? 'grid w-full grid-cols-2 gap-2 py-4' : 'flex w-full flex-col pb-4'}>
          {timeoutOptions.map((option) => {
            const selected = timeoutOption === option.value;
            return (
              <button
                key={option.value}
                type='button'
                aria-pressed={isPrivateMode ? selected : undefined}
                onClick={() => handleSelectTimeout(option.value)}
                className={isPrivateMode
                  ? clsx(privateOptionButton, 'justify-between gap-1.5 whitespace-normal py-2 text-start sm:px-3')
                  : 'flex w-full items-center gap-2 rounded-lg px-2 py-2 text-start'}
              >
                {isPrivateMode ? (
                  <>
                    <span className='min-w-0 break-words'>{option.label}</span>
                    <span className='grid size-4 shrink-0 place-items-center'>{selected && <Check size={16} />}</span>
                  </>
                ) : (
                  <>
                    <span className='flex h-6 w-6 items-center justify-center'>
                      {selected && <MdCheck className='text-base-content' />}
                    </span>
                    <span className='text-base sm:text-sm'>{option.label}</span>
                  </>
                )}
              </button>
            );
          })}
        </div>
      )}
    </Dialog>
  );
};

export default TTSPlayerSheet;
