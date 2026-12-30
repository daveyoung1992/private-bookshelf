import clsx from 'clsx';
import React, { useLayoutEffect, useRef, useState } from 'react';
import { Button as DockButton, Popover, PopoverButton, PopoverPanel } from '@headlessui/react';
import { Ellipsis, Headphones, List, Palette, Pause, Type, Users, X } from 'lucide-react';
import { IoIosList as TOCIcon } from 'react-icons/io';
import { RxSlider as SliderIcon } from 'react-icons/rx';
import { RiFontFamily as FontIcon } from 'react-icons/ri';
import { PiSun as ColorIcon } from 'react-icons/pi';
import { MdOutlineHeadphones as TTSIcon } from 'react-icons/md';
import { useEnv } from '@/context/EnvContext';
import { useReaderStore } from '@/store/readerStore';
import { useBookProgress } from '@/store/readerProgressStore';
import { useTranslation } from '@/hooks/useTranslation';
import { useSidebarStore } from '@/store/sidebarStore';
import { useResponsiveSize } from '@/hooks/useResponsiveSize';
import Button from '@/components/Button';
import { ReaderPluginButtons, useToolbarPlugins } from '@/components/privateBookshelf/ReaderPlugins';
import { isPrivateReader } from '@/services/privateBookshelf/readerHost';
import { Insets } from '@/types/misc';
import playback from '@/components/privateBookshelf/Playback.module.css';
import styles from './ReaderTools.module.css';

interface NavigationBarProps {
  bookKey: string;
  bookId?: string;
  actionTab: string;
  gridInsets: Insets;
  forceMobileLayout: boolean;
  ttsFromHere?: boolean;
  ttsPlaying?: boolean;
  onSetActionTab: (tab: string) => void;
}

function useDockCapacity(shortLabel: string) {
  const dock = useRef<HTMLElement>(null);
  const measure = useRef<HTMLSpanElement>(null);
  const [layout, setLayout] = useState({ slots: 6, fitsLabel: true });
  useLayoutEffect(() => {
    const nav = dock.current!;
    const sample = measure.current!;
    const update = () => {
      const style = getComputedStyle(nav);
      const width = nav.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      if (!(width > 0)) return;
      const min = Math.max(52, parseFloat(style.fontSize) * 4);
      const slots = Math.max(3, Math.min(6, Math.floor(width / min)));
      const fitsLabel = sample.getBoundingClientRect().width <= width / 6;
      setLayout(old => old.slots === slots && old.fitsLabel === fitsLabel ? old : { slots, fitsLabel });
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(nav);
    observer.observe(sample);
    return () => observer.disconnect();
  }, [shortLabel]);
  return { dock, measure, ...layout };
}

function BookTools({ bookKey, bookId, actionTab, ttsFromHere, ttsPlaying, onSetActionTab }: NavigationBarProps) {
  const _ = useTranslation();
  const { hoveredBookKey } = useReaderStore();
  const { plugins, capture, snapshot } = useToolbarPlugins(bookKey);
  const single = plugins.length === 1 ? plugins[0] : undefined;
  const shortLabel = single?.toolbarLabel || single?.label || '';
  const { dock, measure, slots, fitsLabel } = useDockCapacity(shortLabel);
  const chapterIndex = useBookProgress(bookKey)?.index;
  const playing = ttsPlaying && !ttsFromHere;
  const canShowCharacters = !!bookId && chapterIndex !== undefined && Number.isInteger(chapterIndex) && chapterIndex >= 0;
  const showCharacters = () => {
    if (!canShowCharacters) return;
    onSetActionTab('people');
    window.dispatchEvent(new CustomEvent('pbs:characters', {
      detail: { bookId, chapterIndex },
    }));
  };
  const tools = [
    { id: 'toc', label: '目录', name: _('Table of Contents'), icon: List },
    { id: 'people', label: '人物', name: '人物', icon: Users },
    { id: 'color', label: '配色', name: _('Color'), icon: Palette },
    { id: 'font', label: '排版', name: _('Font & Layout'), icon: Type },
    { id: 'tts', label: ttsFromHere ? '此处听' : playing ? '暂停' : '听书',
      name: ttsFromHere ? '从这里听' : playing ? '暂停' : _('Speak'), icon: playing ? Pause : Headphones },
  ];
  const direct = !!single && slots === 6 && fitsLabel;
  const more = slots < tools.length || (plugins.length > 0 && !direct);
  const fold = ['color', 'people', 'font'].slice(0, more ? Math.max(0, tools.length + 1 - slots) : 0);
  const renderTool = ({ id, label, name, icon: Icon }: typeof tools[number]) => (
    <DockButton key={id} type='button' className={`pbs-dockbar-item pbs-tool-${id}`}
      aria-label={name} data-active={(id === 'tts' ? playing : actionTab === id) || undefined}
      aria-expanded={['toc', 'color', 'font'].includes(id) ? actionTab === id : undefined}
      disabled={id === 'people' && !canShowCharacters}
      onClick={id === 'people' ? showCharacters : () => onSetActionTab(id)}>
      <Icon size={23} aria-hidden />
      <span>{label}</span>
    </DockButton>
  );
  return (
    <nav ref={dock} aria-label='书内工具' className={clsx('pbs-dockbar pbs-reading-tools', playback['dockbar'], styles['dock'])}>
      <span ref={measure} aria-hidden className={styles['measure']}>{shortLabel}</span>
      {tools.filter(tool => !fold.includes(tool.id)).map(renderTool)}
      {direct && <ReaderPluginButtons bookKey={bookKey} mobile />}
      {more && <Popover className={styles['more']} key={`${bookKey}:${slots}:${hoveredBookKey === bookKey}:${plugins.map(p => p.id).join(',')}`}>
        {({ open, close }) => <>
          <PopoverButton className='pbs-dockbar-item pbs-tool-more' data-active={open || fold.includes(actionTab) || undefined}
            data-includes-people={fold.includes('people') || undefined}
            onPointerDown={capture} onKeyDown={event => {
              if (event.key === 'Enter' || event.key === ' ') capture();
            }} onClick={() => { if (actionTab) onSetActionTab(''); }}>
            <Ellipsis size={23} aria-hidden /><span>更多</span>
          </PopoverButton>
          <PopoverPanel aria-label='更多工具' role='group' data-pbs-more-tools
            className={clsx(styles['panel'], styles['morePanel'])}>
            <div className={styles['moreHeading']}><strong>更多工具</strong>
              <DockButton aria-label='关闭更多工具' onClick={() => close()}><X size={20} /></DockButton>
            </div>
            <div className={styles['moreGrid']} onClick={event => {
              if (event.target instanceof Element && event.target.closest('button:enabled')) close();
            }}>
              {tools.filter(tool => fold.includes(tool.id)).map(renderTool)}
              <ReaderPluginButtons bookKey={bookKey} mobile overflow={snapshot} />
            </div>
          </PopoverPanel>
        </>}
      </Popover>}
    </nav>
  );
}

export const NavigationBar: React.FC<NavigationBarProps> = (props) =>
  isPrivateReader ? <BookTools {...props} /> : <ReaderNavigation {...props} />;

const ReaderNavigation: React.FC<NavigationBarProps> = ({
  bookKey,
  actionTab,
  gridInsets,
  forceMobileLayout,
  onSetActionTab,
}) => {
  const isMobile = forceMobileLayout || window.innerWidth < 640 || window.innerHeight < 640;
  const _ = useTranslation();
  const { appService } = useEnv();
  const { getViewState } = useReaderStore();
  const { isSideBarVisible, isSideBarPinned } = useSidebarStore();
  const viewState = getViewState(bookKey);
  const tocIconSize = useResponsiveSize(23);
  const fontIconSize = useResponsiveSize(18);
  const navPadding = isMobile ? `${gridInsets.bottom * 0.33 + 16}px` : '0px';

  return (
    <div
      className={clsx(
        'not-eink:bg-base-200 eink:bg-base-100 z-30 mt-auto flex w-full justify-between px-8 py-4',
        'eink:border-base-content eink:border-t',
        !forceMobileLayout && 'sm:hidden',
      )}
      style={{
        paddingBottom: appService?.isAndroidApp
          ? `calc(env(safe-area-inset-bottom) + 16px)`
          : navPadding,
      }}
    >
      {isSideBarVisible && isSideBarPinned ? null : (
        <Button
          label={_('Table of Contents')}
          icon={<TOCIcon size={tocIconSize} />}
          onClick={() => onSetActionTab('toc')}
        />
      )}
      <ReaderPluginButtons bookKey={bookKey} mobile />
      <Button
        label={_('Color')}
        icon={<ColorIcon className={clsx(actionTab === 'color' && 'text-blue-500')} />}
        onClick={() => onSetActionTab('color')}
      />
      <Button
        label={_('Reading Progress')}
        icon={<SliderIcon className={clsx(actionTab === 'progress' && 'text-blue-500')} />}
        onClick={() => onSetActionTab('progress')}
      />
      <Button
        label={_('Font & Layout')}
        icon={
          <FontIcon size={fontIconSize} className={clsx(actionTab === 'font' && 'text-blue-500')} />
        }
        onClick={() => onSetActionTab('font')}
      />
      <Button
        label={_('Speak')}
        icon={<TTSIcon className={viewState?.ttsEnabled ? 'text-blue-500' : ''} />}
        onClick={() => onSetActionTab('tts')}
      />
    </div>
  );
};
