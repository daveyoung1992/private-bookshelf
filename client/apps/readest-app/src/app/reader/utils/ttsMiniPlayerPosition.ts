import type { ViewSettings } from '@/types/book';
import { footerInfoVisible } from './footerBand';

// Card height of the TTS mini player (h-14). See getTTSMiniPlayerClearance for
// when the reader text reserves a band of this height.
export const TTS_MINI_PLAYER_HEIGHT = 56;
export const BOOKSHELF_BAR_HEIGHT = 74;
export const BOOKSHELF_DOCK_HEIGHT = 74;
export const BOOKSHELF_WIDE_BAR_HEIGHT = 78;

// 64px mobile nav bar / 52px desktop footer bar. The player fuses flush
// with the bar below it (one Dock), so no gap is added.
const ABOVE_MOBILE_BAR = 64;
const ABOVE_DESKTOP_BAR = 52;
const PANEL_GAP = 8;
const BASE_OFFSET = 16;

/**
 * Bottom offset (px) of the TTS mini player, excluding the safe-area inset
 * (applied separately as margin-bottom). The card stacks above whatever
 * occupies the bottom edge:
 *   - the bottom bar while it is shown (hoveredBookKey === bookKey), or the
 *     expanded action panel above it (panelTopOffset: measured distance from
 *     the bottom edge to the open panel's top, safe-area margin excluded)
 *   - the footer info band / floating pills once the bar is dismissed
 *   - otherwise a 16px resting offset above the bottom edge
 */
export const getTTSMiniPlayerBottomOffset = (
  viewSettings: ViewSettings,
  { barVisible = false, usesMobileBar = false, panelTopOffset = 0 } = {},
): number => {
  if (barVisible) {
    const aboveBar = usesMobileBar ? ABOVE_MOBILE_BAR : ABOVE_DESKTOP_BAR;
    return Math.max(aboveBar, panelTopOffset + PANEL_GAP);
  }
  const footerAtBottom =
    viewSettings.showFooter &&
    !viewSettings.vertical &&
    (footerInfoVisible(viewSettings) || viewSettings.showStickyProgressBar);
  return footerAtBottom ? Math.max(viewSettings.marginBottomPx, BASE_OFFSET) : BASE_OFFSET;
};

/**
 * Band of book text (px) kept clear for the mini player while a TTS session is
 * active, measured at the card's resting position (bottom bar dismissed).
 * FoliateViewer consumes it via applyMarginAndGap.
 *
 * The persistent 'minimal' card reserves its resting position. In Private
 * Bookshelf the common bar reserves a stable band through toolbar changes,
 * so the text does not reflow as controls hide.
 */
export const getTTSMiniPlayerClearance = (
  viewSettings: ViewSettings,
  safeAreaBottom: number,
  keepClearAboveMobileToolbar = false,
  height = TTS_MINI_PLAYER_HEIGHT,
): number => {
  if (!keepClearAboveMobileToolbar && viewSettings.ttsPlayerStyle !== 'minimal') return 0;
  const restingOffset = getTTSMiniPlayerBottomOffset(viewSettings);
  const bottomOffset = keepClearAboveMobileToolbar
    ? Math.max(restingOffset, BOOKSHELF_DOCK_HEIGHT)
    : restingOffset;
  return bottomOffset + height + safeAreaBottom;
};
