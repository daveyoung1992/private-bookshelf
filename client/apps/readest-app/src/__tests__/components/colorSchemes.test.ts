import { describe, expect, it } from 'vitest';
import {
  activeScheme,
  COLOR_SCHEMES,
  shelfSchemeVars,
} from '@/components/privateBookshelf/colorSchemes';
import { themes } from '@/styles/themes';

describe('unified colour schemes', () => {
  it('offers the ten prototype presets, each mapping to a real reader theme', () => {
    expect(COLOR_SCHEMES.map((scheme) => scheme.label)).toEqual([
      '纸白', '米黄', '护眼绿', '浅灰', '羊皮纸', '雾蓝', '豆沙粉', '夜间黑', '深灰', '墨绿夜',
    ]);
    for (const scheme of COLOR_SCHEMES) {
      expect(themes.some((theme) => theme.name === scheme.themeColor)).toBe(true);
    }
  });

  it('resolves the active scheme from shared theme state, including auto mode', () => {
    expect(activeScheme('sepia', 'light', false)?.label).toBe('米黄');
    expect(activeScheme('grass', 'dark', true)?.label).toBe('墨绿夜');
    expect(activeScheme('sepia', 'auto', false)?.label).toBe('米黄');
    expect(activeScheme('default', 'auto', true)?.label).toBe('夜间黑');
    expect(activeScheme('nord', 'light', false)).toBeUndefined();
  });

  it('derives shelf variables from the same scheme tokens', () => {
    const vars = shelfSchemeVars('sepia', 'light', false) as Record<string, string>;
    expect(vars['--bg']).toBe('#f1e7d2');
    expect(vars['--accent']).toBe('#12685a');
    const night = shelfSchemeVars('grass', 'dark', true) as Record<string, string>;
    expect(night['--bg']).toBe('#0c211b');
  });
});
