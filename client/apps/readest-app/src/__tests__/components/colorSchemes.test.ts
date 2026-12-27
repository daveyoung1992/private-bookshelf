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

function luminance(hex: string) {
  const channels = [1, 3, 5].map(start => parseInt(hex.slice(start, start + 2), 16) / 255);
  return channels.reduce((sum, channel, index) => {
    const linear = channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    return sum + linear * [0.2126, 0.7152, 0.0722][index]!;
  }, 0);
}

it.each(COLOR_SCHEMES)('keeps $label captions, controls and errors at 4.5:1 on their surfaces', scheme => {
  const vars = shelfSchemeVars(scheme.themeColor, scheme.mode, scheme.mode === 'dark');
  const check = (fg: string, bg: string) => {
    const [darker, lighter] = [luminance(fg), luminance(bg)].sort((a, b) => a - b);
    expect((lighter! + 0.05) / (darker! + 0.05), `${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);
  };
  for (const surface of [vars['--bg'], vars['--surface'], vars['--surface2'], vars['--accent-soft']]) {
    check(vars['--ink'], surface);
    check(vars['--sub'], surface);
    check(vars['--danger'], surface);
  }
  check(vars['--danger'], vars['--danger-soft']);
  check(vars['--on-danger'], vars['--danger']);
  check(vars['--on-accent'], vars['--accent']);
  expect(vars['--accent-shadow']).toContain(scheme.tokens.accent);
});
