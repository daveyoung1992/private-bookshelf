import clsx from 'clsx';
import React from 'react';
import { IoIosList as TOCIcon } from 'react-icons/io';
import { RxSlider as SliderIcon } from 'react-icons/rx';
import { RiFontFamily as FontIcon } from 'react-icons/ri';
import { PiSun as ColorIcon } from 'react-icons/pi';
import { MdOutlineHeadphones as TTSIcon } from 'react-icons/md';
import { Button as DialogButton, Dialog, DialogBackdrop, DialogPanel, DialogTitle } from '@headlessui/react';
import { PiUsers as PeopleIcon } from 'react-icons/pi';
import { useEnv } from '@/context/EnvContext';
import { useReaderStore } from '@/store/readerStore';
import { useTranslation } from '@/hooks/useTranslation';
import { useSidebarStore } from '@/store/sidebarStore';
import { useResponsiveSize } from '@/hooks/useResponsiveSize';
import Button from '@/components/Button';
import { ReaderPluginButtons } from '@/components/privateBookshelf/ReaderPlugins';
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
      {/* Keep the shared book tools in the same relative order as the detail page. */}
      {isPrivateReader && (
        <Button
          label='人物'
          icon={<PeopleIcon className={clsx(peopleOpen && 'text-blue-500')} />}
          className='pbs-tool-people'
          onClick={() => setPeopleOpen(true)}
        />
      )}
      <ReaderPluginButtons bookKey={bookKey} mobile />
      <Button
        label={_('Color')}
        icon={<ColorIcon className={clsx(actionTab === 'color' && 'text-blue-500')} />}
        className={isPrivateReader ? 'pbs-tool-color' : undefined}
        onClick={() => onSetActionTab('color')}
      />
      <Button
        label={_('Reading Progress')}
        className={isPrivateReader ? 'pbs-tool-progress' : undefined}
        icon={<SliderIcon className={clsx(actionTab === 'progress' && 'text-blue-500')} />}
        onClick={() => onSetActionTab('progress')}
      />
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
        <Dialog open={peopleOpen} onClose={() => setPeopleOpen(false)} className='relative z-[100]'>
          <DialogBackdrop className='fixed inset-0 bg-black/40' />
          <DialogPanel className='bg-base-100 text-base-content fixed inset-x-0 bottom-0 rounded-t-3xl p-6 pb-[max(24px,env(safe-area-inset-bottom))] shadow-xl'>
            <DialogTitle className='text-lg font-semibold'>人物</DialogTitle>
            <p className='mt-3 text-sm'>暂时无法查看本书的人物关系。</p>
            <DialogButton className='btn mt-5 w-full' onClick={() => setPeopleOpen(false)}>知道了</DialogButton>
          </DialogPanel>
        </Dialog>
      )}
    </div>
  );
};
