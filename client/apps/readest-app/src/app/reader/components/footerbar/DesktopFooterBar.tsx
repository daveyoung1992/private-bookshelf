import clsx from 'clsx';
import React, { useCallback, useEffect, useRef } from 'react';
import { Palette, Pause, Users } from 'lucide-react';
import { isPrivateReader } from '@/services/privateBookshelf/readerHost';
import { FaHeadphones } from 'react-icons/fa6';
import { RiArrowLeftSLine, RiArrowRightSLine } from 'react-icons/ri';
import { RiArrowGoBackLine, RiArrowGoForwardLine } from 'react-icons/ri';
import { RiArrowLeftDoubleLine, RiArrowRightDoubleLine } from 'react-icons/ri';
import { useReaderStore } from '@/store/readerStore';
import { useTranslation } from '@/hooks/useTranslation';
import type { FooterBarChildProps } from './types';
import { getNavigationIcon } from './utils';
import Button from '@/components/Button';
import { ReaderPluginButtons } from '@/components/privateBookshelf/ReaderPlugins';
import PageJumpInput from './PageJumpInput';
import { useChapterCharacters } from './useChapterCharacters';

function CharactersButton({
  bookKey, bookId, onSetActionTab,
}: Pick<FooterBarChildProps, 'bookKey' | 'bookId' | 'onSetActionTab'>) {
  const { canShowCharacters, showCharacters } = useChapterCharacters(bookKey, bookId, onSetActionTab);
  return (
    <button type='button' title='人物' aria-label='人物'
      className='pbs-tool-people touch-target btn btn-ghost h-8 min-h-8 w-8 shrink-0 p-0'
      disabled={!canShowCharacters} onClick={showCharacters}>
      <Users size={19} aria-hidden />
    </button>
  );
}

const DesktopFooterBar: React.FC<FooterBarChildProps> = ({
  bookKey,
  bookId,
  gridInsets,
  progressValid,
  progressFraction,
  navigationHandlers,
  forceMobileLayout,
  ttsFromHere,
  ttsPlaying,
  onSetActionTab,
  onSpeakText,
}) => {
  const _ = useTranslation();
  const { hoveredBookKey, getView, getViewState, getViewSettings } = useReaderStore();
  const view = getView(bookKey);
  const viewState = getViewState(bookKey);
  const viewSettings = getViewSettings(bookKey);

  const [progressValue, setProgressValue] = React.useState(
    progressValid ? progressFraction * 100 : 0,
  );

  const rangeInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (hoveredBookKey !== bookKey) {
      if (rangeInputRef.current && document.activeElement === rangeInputRef.current) {
        rangeInputRef.current.blur();
      }
    }
  }, [hoveredBookKey, bookKey]);

  useEffect(() => {
    if (progressValid) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setProgressValue(progressFraction * 100);
    }
  }, [progressValid, progressFraction]);

  const handleProgressChange = useCallback(
    (value: number) => {
      setProgressValue(value);
      navigationHandlers.onProgressChange(value);
    },
    [navigationHandlers],
  );

  const isMobile = window.innerWidth < 640 || window.innerHeight < 640;

  return (
    <div
      className={clsx(
        'hidden h-8 w-full items-center gap-x-4 overflow-x-auto px-4',
        !forceMobileLayout && 'sm:flex',
      )}
      style={{
        bottom: isMobile ? `${gridInsets.bottom * 0.33}px` : '0px',
        scrollbarWidth: 'none',
        msOverflowStyle: 'none',
      }}
    >
      {!viewSettings?.showPaginationButtons && (
        <Button
          icon={getNavigationIcon(
            viewSettings?.rtl,
            <RiArrowLeftDoubleLine />,
            <RiArrowRightDoubleLine />,
          )}
          onClick={navigationHandlers.onPrevSection}
          label={_('Previous Section')}
        />
      )}
      {!viewSettings?.showPaginationButtons && (
        <Button
          icon={getNavigationIcon(viewSettings?.rtl, <RiArrowLeftSLine />, <RiArrowRightSLine />)}
          onClick={navigationHandlers.onPrevPage}
          label={_('Previous Page')}
        />
      )}
      <Button
        icon={getNavigationIcon(viewSettings?.rtl, <RiArrowGoBackLine />, <RiArrowGoForwardLine />)}
        onClick={navigationHandlers.onGoBack}
        label={_('Go Back')}
        disabled={!view?.history.canGoBack}
      />
      <Button
        icon={getNavigationIcon(viewSettings?.rtl, <RiArrowGoForwardLine />, <RiArrowGoBackLine />)}
        onClick={navigationHandlers.onGoForward}
        label={_('Go Forward')}
        disabled={!view?.history.canGoForward}
      />
      {progressValid && <PageJumpInput bookKey={bookKey} className='mx-2 text-sm' />}
      <input
        ref={rangeInputRef}
        type='range'
        className='text-base-content mx-2 min-w-0 flex-1'
        min={0}
        max={100}
        aria-label={_('Jump to Location')}
        value={progressValue}
        onChange={(e) => handleProgressChange(parseInt(e.target.value, 10))}
      />
      {isPrivateReader && (
        <div className='flex shrink-0 items-center gap-2'>
          <CharactersButton bookKey={bookKey} bookId={bookId} onSetActionTab={onSetActionTab} />
          <Button icon={<Palette size={19} />} label='配色' className='pbs-tool-color'
            onClick={() => onSetActionTab('color')} />
        </div>
      )}
      <ReaderPluginButtons bookKey={bookKey} />
      {isPrivateReader && ttsFromHere ? (
        <Button icon={<><FaHeadphones /><span className='whitespace-nowrap'>从这里听</span></>}
          className='pbs-tool-tts !w-auto shrink-0 gap-1 !px-2' onClick={onSpeakText} label='从这里听' />
      ) : (
        <Button
          icon={isPrivateReader && ttsPlaying ? <Pause size={19} /> :
            <FaHeadphones className={clsx(viewState?.ttsEnabled &&
              (isPrivateReader ? 'text-[color:var(--pbs-chrome-accent)]' : 'text-blue-500'))} />}
          onClick={onSpeakText}
          className={isPrivateReader ? 'pbs-tool-tts' : undefined}
          label={isPrivateReader && ttsPlaying ? '暂停' : _('Speak')}
        />
      )}
      {!viewSettings?.showPaginationButtons && (
        <Button
          icon={getNavigationIcon(viewSettings?.rtl, <RiArrowRightSLine />, <RiArrowLeftSLine />)}
          onClick={navigationHandlers.onNextPage}
          label={_('Next Page')}
        />
      )}
      {!viewSettings?.showPaginationButtons && (
        <Button
          icon={getNavigationIcon(
            viewSettings?.rtl,
            <RiArrowRightDoubleLine />,
            <RiArrowLeftDoubleLine />,
          )}
          onClick={navigationHandlers.onNextSection}
          label={_('Next Section')}
        />
      )}
    </div>
  );
};

export default DesktopFooterBar;
