import clsx from 'clsx';
import React from 'react';
import styles from './ReaderTools.module.css';
import { useThemeStore } from '@/store/themeStore';
import { shelfSchemeVars } from '@/components/privateBookshelf/colorSchemes';
import { isPrivateReader } from '@/services/privateBookshelf/readerHost';
import { useResponsiveSize } from '@/hooks/useResponsiveSize';
import { FooterBarChildProps } from './types';
import { NavigationPanel } from './NavigationPanel';
import { FontLayoutPanel } from './FontLayoutPanel';
import { ColorPanel } from './ColorPanel';
import { NavigationBar } from './NavigationBar';

const MobileFooterBar: React.FC<FooterBarChildProps> = ({
  bookKey,
  bookId,
  gridInsets,
  actionTab,
  progressValid,
  progressFraction,
  navigationHandlers,
  forceMobileLayout,
  ttsFromHere,
  ttsPlaying,
  onSetActionTab,
}) => {
  const isMobile = forceMobileLayout || window.innerWidth < 640 || window.innerHeight < 640;
  const sliderHeight = useResponsiveSize(28);
  const marginIconSize = useResponsiveSize(20);
  const bottomOffset = isMobile ? `${gridInsets.bottom * 0.33 + 64}px` : '64px';

  const { themeColor, themeMode, isDarkMode } = useThemeStore();
  const colorPanel = (
    <ColorPanel
      onClose={() => onSetActionTab('')}
      actionTab={actionTab}
      bottomOffset={bottomOffset}
      forceMobileLayout={forceMobileLayout}
    />
  );
  // The desktop palette button opens the very same dialog, outside any hidden mobile toolbar.
  if (isPrivateReader && !forceMobileLayout && window.innerWidth >= 640) return colorPanel;
  const content = (
    <>
      {colorPanel}
      <NavigationPanel
        bookKey={bookKey}
        actionTab={actionTab}
        progressFraction={progressFraction}
        progressValid={progressValid}
        navigationHandlers={navigationHandlers}
        bottomOffset={bottomOffset}
        sliderHeight={sliderHeight}
        forceMobileLayout={forceMobileLayout}
      />
      <FontLayoutPanel
        bookKey={bookKey}
        actionTab={actionTab}
        bottomOffset={bottomOffset}
        marginIconSize={marginIconSize}
        forceMobileLayout={forceMobileLayout}
      />
      <NavigationBar
        bookKey={bookKey}
        bookId={bookId}
        actionTab={actionTab}
        gridInsets={gridInsets}
        forceMobileLayout={forceMobileLayout}
        ttsFromHere={ttsFromHere}
        ttsPlaying={ttsPlaying}
        onSetActionTab={onSetActionTab}
      />
    </>
  );
  if (!isPrivateReader) return content;
  return (
    <div className={clsx(styles['tools'], !forceMobileLayout && 'sm:hidden')}
      style={shelfSchemeVars(themeColor, themeMode, isDarkMode)}>
      {content}
    </div>
  );
};

export default MobileFooterBar;
