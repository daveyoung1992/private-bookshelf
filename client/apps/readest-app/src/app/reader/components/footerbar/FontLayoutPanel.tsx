import clsx from 'clsx';
import React, { useCallback } from 'react';
import { Button, Disclosure, DisclosureButton, DisclosurePanel } from '@headlessui/react';
import { ChevronDown } from 'lucide-react';
import { isPrivateReader } from '@/services/privateBookshelf/readerHost';
import {
  clampReadingFontSize, DEFAULT_READING_FONT_SIZE,
  MAX_READING_FONT_SIZE, MIN_READING_FONT_SIZE,
} from '@/services/privateBookshelf/shelfPreferences';
import styles from './ReaderTools.module.css';
import { TbBoxMargin } from 'react-icons/tb';
import { RxLineHeight } from 'react-icons/rx';
import { PiGear } from 'react-icons/pi';
import { useEnv } from '@/context/EnvContext';
import { useReaderStore } from '@/store/readerStore';
import { useSettingsStore } from '@/store/settingsStore';
import { useTranslation } from '@/hooks/useTranslation';
import { saveViewSettings } from '@/helpers/settings';
import Slider from '@/components/Slider';

const FONT_SIZE_LIMITS = {
  MIN: 8,
  MAX: 30,
  DEFAULT: 16,
} as const;

const LINE_HEIGHT_LIMITS = {
  MIN: 8,
  MAX: 24,
  DEFAULT: 16,
  MULTIPLIER: 10,
} as const;

const MARGIN_CONSTANTS = {
  MAX_MARGIN_PX: 88,
  MAX_GAP_PERCENT: 10,
  MARGIN_RATIO: 50,
} as const;

interface FontLayoutPanelProps {
  bookKey: string;
  actionTab: string;
  bottomOffset: string;
  marginIconSize: number;
  forceMobileLayout: boolean;
}

export const FontLayoutPanel: React.FC<FontLayoutPanelProps> = ({
  bookKey,
  actionTab,
  bottomOffset,
  marginIconSize,
  forceMobileLayout,
}) => {
  const _ = useTranslation();
  const { envConfig, appService } = useEnv();
  const { getView, getViewSettings, setHoveredBookKey } = useReaderStore();
  const { setSettingsDialogBookKey, setSettingsDialogOpen, setRequestedPanel } = useSettingsStore();
  const viewSettings = getViewSettings(bookKey);
  const view = getView(bookKey);

  const handleFontSizeChange = useCallback(
    (value: number) => {
      saveViewSettings(envConfig, bookKey, 'defaultFontSize', value);
    },
    [envConfig, bookKey],
  );

  // The private panel keeps every edit inside the safe range, so an
  // out-of-range value (a restored form value, a non-finite slider reading)
  // can never reach the reader, the server or the shelf preference.
  const handlePrivateFontSizeChange = useCallback(
    (value: number) => {
      const next = clampReadingFontSize(value);
      if (next === undefined) return;
      saveViewSettings(envConfig, bookKey, 'defaultFontSize', Math.round(next));
    },
    [envConfig, bookKey],
  );

  const handleMarginChange = useCallback(
    (value: number) => {
      const currentViewSettings = getViewSettings(bookKey);
      if (!currentViewSettings) return;

      const { MAX_MARGIN_PX, MAX_GAP_PERCENT } = MARGIN_CONSTANTS;
      const marginPx = Math.round((value / 100) * MAX_MARGIN_PX);
      const gapPercent = Math.round((value / 100) * MAX_GAP_PERCENT);

      currentViewSettings.marginTopPx = marginPx;
      currentViewSettings.marginBottomPx = marginPx / 2;
      currentViewSettings.marginLeftPx = marginPx / 2;
      currentViewSettings.marginRightPx = marginPx / 2;

      saveViewSettings(envConfig, bookKey, 'gapPercent', gapPercent, false, false);
      view?.renderer.setAttribute('margin', `${marginPx}px`);
      view?.renderer.setAttribute('gap', `${gapPercent}%`);

      if (currentViewSettings?.scrolled) {
        view?.renderer.setAttribute('flow', 'scrolled');
      }
    },
    [envConfig, bookKey, view, getViewSettings],
  );

  const handleLineHeightChange = useCallback(
    (value: number) => {
      saveViewSettings(envConfig, bookKey, 'lineHeight', value / LINE_HEIGHT_LIMITS.MULTIPLIER);
    },
    [envConfig, bookKey],
  );

  const handleOpenSettings = useCallback(() => {
    setHoveredBookKey('');
    setSettingsDialogBookKey(bookKey);
    setRequestedPanel('Font');
    setSettingsDialogOpen(true);
  }, [
    bookKey,
    setHoveredBookKey,
    setSettingsDialogBookKey,
    setRequestedPanel,
    setSettingsDialogOpen,
  ]);

  const getMarginProgressValue = useCallback((marginPx: number, gapPercent: number) => {
    const { MAX_MARGIN_PX, MAX_GAP_PERCENT, MARGIN_RATIO } = MARGIN_CONSTANTS;
    return (marginPx / MAX_MARGIN_PX + gapPercent / MAX_GAP_PERCENT) * MARGIN_RATIO;
  }, []);

  const classes = clsx(
    'footerbar-font-mobile not-eink:bg-base-200 eink:bg-base-100 absolute flex w-full flex-col items-center gap-y-8 px-4 transition-all',
    'eink:border-base-content eink:border-t',
    !forceMobileLayout && 'sm:hidden',
    // Paddings stay constant in both states (the slide is transform-only) so
    // offsetHeight always reports the panel's settled height; the TTS mini
    // player measures it to stack above the expanded panel.
    'pb-4 pt-8',
    actionTab === 'font'
      ? 'pointer-events-auto translate-y-0 ease-out'
      : 'pointer-events-none invisible translate-y-full overflow-hidden ease-in',
  );

  if (isPrivateReader && actionTab !== 'font') return null;
  const advanced = (
    <>
      <div className={clsx('flex w-full items-center justify-between gap-x-6', isPrivateReader && styles['spacing'])}>
        <Slider
          label={isPrivateReader ? '页边距' : _('Page Margin')}
          showLabel={isPrivateReader}
          formatValue={isPrivateReader ? value => `${Math.round(value * MARGIN_CONSTANTS.MAX_MARGIN_PX / 100)} px` : undefined}
          initialValue={getMarginProgressValue(
            viewSettings?.marginTopPx ?? 44,
            viewSettings?.gapPercent ?? 5,
          )}
          bubbleElement={<TbBoxMargin size={marginIconSize} />}
          minLabel={_('Small')}
          maxLabel={_('Large')}
          step={10}
          onChange={handleMarginChange}
        />
        <Slider
          label={isPrivateReader ? '行距' : _('Line Spacing')}
          showLabel={isPrivateReader}
          formatValue={isPrivateReader ? value => String(value / LINE_HEIGHT_LIMITS.MULTIPLIER) : undefined}
          initialValue={(viewSettings?.lineHeight ?? 1.6) * LINE_HEIGHT_LIMITS.MULTIPLIER}
          bubbleElement={<RxLineHeight size={marginIconSize} />}
          minLabel={_('Small')}
          maxLabel={_('Large')}
          min={LINE_HEIGHT_LIMITS.MIN}
          max={LINE_HEIGHT_LIMITS.MAX}
          onChange={handleLineHeightChange}
        />
      </div>
      {/* -mt-4 halves the container's gap-y-8 above this row: the sliders are
          peers of each other, this is a trailing escape hatch and reads better
          tucked closer. `self-end` follows `dir`, so it mirrors in RTL. */}
      <button
        type='button'
        className={clsx('btn btn-ghost gap-1.5 self-end px-2 font-normal',
          isPrivateReader ? 'min-h-11 min-w-11 text-inherit' : 'btn-sm text-base-content/70 -mt-4 h-8 min-h-8')}
        onClick={handleOpenSettings}
      >
        <PiGear size={16} />
        {_('More Settings')}
      </button>
    </>
  );

  if (isPrivateReader) {
    const size = clampReadingFontSize(viewSettings?.defaultFontSize) ?? DEFAULT_READING_FONT_SIZE;
    return (
      <section aria-label='排版' className={clsx('footerbar-font-mobile', styles['panel'])}>
        <h3 className='font-semibold'>排版 · 正文字号</h3>
        <div className={styles['stepper']}>
          <Button className='btn' aria-label='减小字号' disabled={size <= MIN_READING_FONT_SIZE}
            onClick={() => handlePrivateFontSizeChange(size - 1)}>A−</Button>
          <div className='mx-2 flex min-w-0 flex-col items-center'>
            <output aria-live='polite'>{size} px</output>
            <input type='range' className='h-11 min-h-11 w-full min-w-11 max-w-36 cursor-pointer accent-[var(--accent)]'
              aria-label={_('Font Size')} aria-valuenow={size} aria-valuetext={`${size} px`}
              min={MIN_READING_FONT_SIZE} max={MAX_READING_FONT_SIZE} step={1} value={size}
              onChange={event => handlePrivateFontSizeChange(event.currentTarget.valueAsNumber)} />
          </div>
          <Button className='btn' aria-label='增大字号' disabled={size >= MAX_READING_FONT_SIZE}
            onClick={() => handlePrivateFontSizeChange(size + 1)}>A＋</Button>
        </div>
        <Disclosure>
          <div className='flex items-center justify-between'>
            <span className='min-w-0'>行距 {viewSettings?.lineHeight ?? 1.6}</span>
            <DisclosureButton className='btn btn-ghost min-h-11 min-w-11 shrink-0 gap-1 px-2 text-inherit'>
              进阶排版 <ChevronDown size={16} />
            </DisclosureButton>
          </div>
          <DisclosurePanel className='flex flex-col gap-3 pt-4'>{advanced}</DisclosurePanel>
        </Disclosure>
      </section>
    );
  }
  return (
    <div className={classes} style={{
      bottom: appService?.isAndroidApp ? 'calc(env(safe-area-inset-bottom) + 64px)' : bottomOffset,
    }}>
      <Slider
        label={_('Font Size')}
        initialValue={viewSettings?.defaultFontSize ?? FONT_SIZE_LIMITS.DEFAULT}
        bubbleLabel={`${viewSettings?.defaultFontSize ?? FONT_SIZE_LIMITS.DEFAULT}`}
        minLabel='A'
        maxLabel='A'
        minClassName='text-xs'
        maxClassName='text-base'
        onChange={handleFontSizeChange}
        min={FONT_SIZE_LIMITS.MIN}
        max={FONT_SIZE_LIMITS.MAX}
      />
      {advanced}
    </div>
  );
};
