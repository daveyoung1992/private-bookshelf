import { useLayoutEffect, useState } from 'react';
import { useEnv } from '@/context/EnvContext';
import { useReaderStore } from '@/store/readerStore';
import type { Insets } from '@/types/misc';
import { isForcedMobileLayout } from '../../utils/mobileLayout';
import { getTTSMiniPlayerBottomOffset } from '../../utils/ttsMiniPlayerPosition';

// The reader's toolbars and expanded footer panels share the bottom edge.
export function useMiniPlayerPosition(bookKey: string, gridInsets: Insets, privateMobile = false) {
  const { appService } = useEnv();
  const { hoveredBookKey, getViewSettings, bottomBarTab } = useReaderStore();
  const viewSettings = getViewSettings(bookKey);
  const barVisible = hoveredBookKey === bookKey;
  const safeAreaMargin = appService?.hasSafeAreaInset ? gridInsets.bottom * 0.33 : 0;
  const forceMobileLayout = isForcedMobileLayout(appService?.isMobile);
  const usesMobileBar = forceMobileLayout || window.innerWidth < 640 || window.innerHeight < 640;

  // Distance from the bottom edge (safe-area margin excluded) to the top of
  // the expanded action panel, so the card rides above it. Measured from the
  // DOM because panel heights are content-driven and their anchor differs per
  // platform. The panels' paddings are constant and the slide is
  // transform-only, so subtracting the in-flight translate yields the settled
  // top edge even mid-animation.
  const [dockHeight, setDockHeight] = useState(0);
  const [panelTopOffset, setPanelTopOffset] = useState(0);
  useLayoutEffect(() => {
    // Mobile private panels take the player's place. The dock and player
    // share the CSS dock height, including its safe-area padding.
    if (privateMobile) return;
    const cell = document.getElementById(`gridcell-${bookKey}`);
    // The private reader shares the shelf Dock. Panels open above the player.
    const dock = barVisible && cell?.querySelector<HTMLElement>('.pbs-reading-tools');
    if (dock && dock.offsetHeight) {
      const footer = dock.closest<HTMLElement>('.footer-bar');
      const player = document.querySelector<HTMLElement>('.pbs-player[data-reading]');
      const measure = () => {
        setDockHeight(dock.offsetHeight);
        if (player) footer?.style.setProperty('--pbs-reader-player-height', `${player.offsetHeight}px`);
      };
      measure();
      const observer = new ResizeObserver(measure);
      observer.observe(dock, { box: 'border-box' });
      if (player) observer.observe(player, { box: 'border-box' });
      return () => {
        observer.disconnect();
        footer?.style.removeProperty('--pbs-reader-player-height');
      };
    }
    setDockHeight(0);
    const panel =
      barVisible && bottomBarTab ? cell?.querySelector(`.footerbar-${bottomBarTab}-mobile`) : null;
    const rect = panel?.getBoundingClientRect();
    if (!cell || !panel || !rect || rect.height === 0) {
      setPanelTopOffset(0);
      return undefined;
    }
    const transform = getComputedStyle(panel).transform;
    const translateY = transform && transform !== 'none' ? new DOMMatrixReadOnly(transform).m42 : 0;
    const settledTop = rect.top - translateY;
    setPanelTopOffset(
      Math.max(0, Math.round(cell.getBoundingClientRect().bottom - settledTop - safeAreaMargin)),
    );
    return undefined;
  }, [barVisible, bottomBarTab, bookKey, privateMobile, safeAreaMargin, usesMobileBar]);

  if (privateMobile) {
    return {
      bottomOffset: viewSettings ? getTTSMiniPlayerBottomOffset(viewSettings) : 16,
      safeAreaMargin,
    };
  }
  const bottomOffset = viewSettings
    ? getTTSMiniPlayerBottomOffset(viewSettings, { barVisible, usesMobileBar, panelTopOffset })
    : 16;
  return dockHeight ? { bottomOffset: dockHeight, safeAreaMargin: 0 } : { bottomOffset, safeAreaMargin };
}
