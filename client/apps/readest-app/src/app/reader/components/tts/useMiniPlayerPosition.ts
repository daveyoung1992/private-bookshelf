import { useLayoutEffect, useState } from 'react';
import { useEnv } from '@/context/EnvContext';
import { useReaderStore } from '@/store/readerStore';
import type { Insets } from '@/types/misc';
import { isForcedMobileLayout } from '../../utils/mobileLayout';
import { getTTSMiniPlayerBottomOffset } from '../../utils/ttsMiniPlayerPosition';

// The reader's toolbars and expanded footer panels share the bottom edge.
export function useMiniPlayerPosition(bookKey: string, gridInsets: Insets) {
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
  const [panelTopOffset, setPanelTopOffset] = useState(0);
  useLayoutEffect(() => {
    const cell = document.getElementById(`gridcell-${bookKey}`);
    const panel =
      barVisible && bottomBarTab ? cell?.querySelector(`.footerbar-${bottomBarTab}-mobile`) : null;
    const rect = panel?.getBoundingClientRect();
    if (!cell || !panel || !rect || rect.height === 0) {
      setPanelTopOffset(0);
      return;
    }
    const transform = getComputedStyle(panel).transform;
    const translateY = transform && transform !== 'none' ? new DOMMatrixReadOnly(transform).m42 : 0;
    const settledTop = rect.top - translateY;
    setPanelTopOffset(
      Math.max(0, Math.round(cell.getBoundingClientRect().bottom - settledTop - safeAreaMargin)),
    );
  }, [barVisible, bottomBarTab, bookKey, safeAreaMargin, usesMobileBar]);

  const bottomOffset = viewSettings
    ? getTTSMiniPlayerBottomOffset(viewSettings, { barVisible, usesMobileBar, panelTopOffset })
    : 16;
  return { bottomOffset, safeAreaMargin };
}
