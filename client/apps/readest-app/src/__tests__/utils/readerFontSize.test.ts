import { afterEach, expect, it } from 'vitest';
import { DEFAULT_BOOK_FONT, DEFAULT_BOOK_STYLE } from '@/services/constants';
import { getStyles } from '@/utils/style';
import type { ViewSettings } from '@/types/book';

const viewSettings = (patch: Partial<ViewSettings> = {}) => ({
  ...DEFAULT_BOOK_FONT,
  ...DEFAULT_BOOK_STYLE,
  userStylesheet: '',
  overrideColor: true,
  invertImgColorInDark: false,
  showTranslateSource: false,
  isEink: false,
  backgroundTextureId: 'none',
  ...patch,
} as unknown as ViewSettings);

const bodyFontSize = (css: string) => {
  const declared = /html, body \{[^}]*font-size: ([^;]+) !important;/.exec(css);
  return declared?.[1];
};

afterEach(() => { localStorage.clear(); });

it('emits the configured body font size and minimum font size', () => {
  const css = getStyles(viewSettings({ defaultFontSize: 18, minimumFontSize: 9 }));
  expect(bodyFontSize(css)).toBe('18px');
  expect(css).toContain('--min-font-size: 9px;');
});

it('falls back to the default for an out-of-range or unusable body font size', () => {
  for (const defaultFontSize of [1, 0, -8, 999, Number.NaN, Number.POSITIVE_INFINITY]) {
    expect(bodyFontSize(getStyles(viewSettings({ defaultFontSize })))).toBe('16px');
  }
  expect(bodyFontSize(getStyles(viewSettings({ defaultFontSize: undefined as unknown as number })))).toBe('16px');
  expect(bodyFontSize(getStyles(viewSettings({ defaultFontSize: '1' as unknown as number })))).toBe('16px');
});

it('leaves zoom scaling untouched', () => {
  expect(bodyFontSize(getStyles(viewSettings({ defaultFontSize: 20, zoomLevel: 200 })))).toBe('40px');
  expect(bodyFontSize(getStyles(viewSettings({ defaultFontSize: 20, zoomLevel: 0 })))).toBe('20px');
});
