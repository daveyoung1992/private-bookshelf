import clsx from 'clsx';
import React from 'react';
import { IoIosList as TOCIcon } from 'react-icons/io';
import { RxSlider as SliderIcon } from 'react-icons/rx';
import { RiFontFamily as FontIcon } from 'react-icons/ri';
import { PiSun as ColorIcon } from 'react-icons/pi';
import { MdOutlineHeadphones as TTSIcon } from 'react-icons/md';
import { PiUsers as PeopleIcon } from 'react-icons/pi';
import { useEnv } from '@/context/EnvContext';
import { useReaderStore } from '@/store/readerStore';
import { useTranslation } from '@/hooks/useTranslation';
import { useSidebarStore } from '@/store/sidebarStore';
import { useResponsiveSize } from '@/hooks/useResponsiveSize';
import Button from '@/components/Button';
import { isPrivateReader } from '@/services/privateBookshelf/readerHost';
import { Insets } from '@/types/misc';

interface NavigationBarProps {
  bookKey: string;
  actionTab: string;
  gridInsets: Insets;
  forceMobileLayout: boolean;
  onSetActionTab: (tab: string) => void;
}

export const NavigationBar: React.FC<NavigationBarProps> = ({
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

  const [peopleOpen, setPeopleOpen] = React.useState(false);
  const viewState = getViewState(bookKey);
  const tocIconSize = useResponsiveSize(23);
  const fontIconSize = useResponsiveSize(18);
  const navPadding = isMobile ? `${gridInsets.bottom * 0.33 + 16}px` : '0px';

  return (
    <div
      className={clsx(
        'not-eink:bg-base-200 eink:bg-base-100 z-30 mt-auto flex w-full justify-between px-8 py-4',
        isPrivateReader && 'pbs-reading-tools',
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
          className={isPrivateReader ? 'pbs-tool-toc' : undefined}
          onClick={() => onSetActionTab('toc')}
        />
      )}
      {/* In-book order is 目录/人物/配色/排版/听书 everywhere (detail and
          reader share one bar; items must not swap places between scopes). */}
      {isPrivateReader && (
        <Button
          label='人物'
          icon={<PeopleIcon className={clsx(peopleOpen && 'text-blue-500')} />}
          className='pbs-tool-people'
          onClick={() => setPeopleOpen(true)}
        />
      )}
      <Button
        label={_('Color')}
        icon={<ColorIcon className={clsx(actionTab === 'color' && 'text-blue-500')} />}
        className={isPrivateReader ? 'pbs-tool-color' : undefined}
        onClick={() => onSetActionTab('color')}
      />
      {!isPrivateReader && (
        <Button
          label={_('Reading Progress')}
          icon={<SliderIcon className={clsx(actionTab === 'progress' && 'text-blue-500')} />}
          onClick={() => onSetActionTab('progress')}
        />
      )}
      <Button
        label={_('Font & Layout')}
        icon={
          <FontIcon size={fontIconSize} className={clsx(actionTab === 'font' && 'text-blue-500')} />
        }
        className={isPrivateReader ? 'pbs-tool-font' : undefined}
        onClick={() => onSetActionTab('font')}
      />
      <Button
        label={_('Speak')}
        icon={<TTSIcon className={viewState?.ttsEnabled ? 'text-blue-500' : ''} />}
        className={isPrivateReader ? 'pbs-tool-tts' : undefined}
        onClick={() => onSetActionTab('tts')}
      />
      {isPrivateReader && peopleOpen && (
        <div className='fixed inset-0 z-40' role='dialog' aria-modal='true' aria-label='人物'>
          <button type='button' aria-label='关闭人物' className='absolute inset-0 h-full w-full bg-black/40'
            onClick={() => setPeopleOpen(false)} />
          <div className='bg-base-100 text-base-content absolute inset-x-0 bottom-0 rounded-t-3xl p-6 pb-[max(24px,env(safe-area-inset-bottom))] shadow-xl'>
            <h2 className='text-lg font-semibold'>人物</h2>
            <p className='mt-3 text-sm opacity-70'>
              人物关系与按角色配音正在接入：后端读者人物接口（GET /api/books/:id/characters）尚未提供，
              上线后这里会按当前阅读进度显示人物卡、关系图与临时换音色，并自动防剧透截断。
            </p>
            <button type='button' className='btn mt-5 w-full' onClick={() => setPeopleOpen(false)}>知道了</button>
          </div>
        </div>
      )}
    </div>
  );
};
