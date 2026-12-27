import { themes, type ThemeMode } from '@/styles/themes';

/**
 * One colour-scheme list for the whole app (prototype alignment, slice 2).
 *
 * The ten presets and their tokens are the prototype's. Each scheme also
 * maps onto an existing reader theme colour + light/dark mode, and Settings,
 * the book-detail 配色 sheet and the reader colour panel all read and write
 * the same themeStore state — picking a scheme anywhere restyles the shelf,
 * the detail page and the reader together.
 */
export type SchemeTokens = {
  bg: string;
  surface: string;
  surface2: string;
  ink: string;
  sub: string;
  faint: string;
  line: string;
  accent: string;
  onAccent: string;
  accentSoft: string;
  hl: string;
};

export type ColorScheme = {
  id: string;
  label: string;
  themeColor: string;
  mode: Extract<ThemeMode, 'light' | 'dark'>;
  tokens: SchemeTokens;
};

export const COLOR_SCHEMES: ColorScheme[] = [
  {
    id: 'paper-white', label: '纸白', themeColor: 'default', mode: 'light',
    tokens: { bg: '#f6f6f2', surface: '#ffffff', surface2: '#eef1ec', ink: '#1d2c27', sub: '#58695f', faint: '#7c8d84', line: '#e0e6df', accent: '#106454', onAccent: '#ffffff', accentSoft: '#dcebe2', hl: '#cfe5d6' },
  },
  {
    id: 'rice-yellow', label: '米黄', themeColor: 'sepia', mode: 'light',
    tokens: { bg: '#f1e7d2', surface: '#faf2df', surface2: '#eadfc6', ink: '#3c3122', sub: '#6a5942', faint: '#94805c', line: '#dfd0ae', accent: '#12685a', onAccent: '#fff8ea', accentSoft: '#e6dcbc', hl: '#ecd9a4' },
  },
  {
    id: 'eye-green', label: '护眼绿', themeColor: 'grass', mode: 'light',
    tokens: { bg: '#dbe7d1', surface: '#eaf2e0', surface2: '#cfdfc2', ink: '#24351f', sub: '#4f6247', faint: '#71856a', line: '#b9cdae', accent: '#2e6b3e', onAccent: '#f2f8ec', accentSoft: '#c9dec0', hl: '#bcd8a8' },
  },
  {
    id: 'light-gray', label: '浅灰', themeColor: 'gray', mode: 'light',
    tokens: { bg: '#e8e9ea', surface: '#f5f5f5', surface2: '#dcdede', ink: '#26282a', sub: '#5d6165', faint: '#7e8388', line: '#d2d4d6', accent: '#3d5a73', onAccent: '#ffffff', accentSoft: '#d7e0e8', hl: '#cfdbe6' },
  },
  {
    id: 'parchment', label: '羊皮纸', themeColor: 'gruvbox', mode: 'light',
    tokens: { bg: '#e9dcc0', surface: '#f4ead2', surface2: '#e0cfab', ink: '#40331d', sub: '#655334', faint: '#968257', line: '#d8c294', accent: '#7c4f16', onAccent: '#fff8ea', accentSoft: '#e8d9b4', hl: '#e3cb92' },
  },
  {
    id: 'mist-blue', label: '雾蓝', themeColor: 'sky', mode: 'light',
    tokens: { bg: '#dfe8ee', surface: '#eef4f8', surface2: '#cfdde8', ink: '#22333f', sub: '#425c6e', faint: '#70899c', line: '#c2d3df', accent: '#2f6385', onAccent: '#ffffff', accentSoft: '#c9dcea', hl: '#bcd4e6' },
  },
  {
    id: 'bean-pink', label: '豆沙粉', themeColor: 'cherry', mode: 'light',
    tokens: { bg: '#f0e0dc', surface: '#faf0ec', surface2: '#e8d2cc', ink: '#3f2a28', sub: '#6d4f4a', faint: '#9c7a73', line: '#e0c4bc', accent: '#9c4a52', onAccent: '#ffffff', accentSoft: '#eed3cd', hl: '#ecc7bd' },
  },
  {
    id: 'night-black', label: '夜间黑', themeColor: 'default', mode: 'dark',
    tokens: { bg: '#0f1a17', surface: '#1a2925', surface2: '#22342f', ink: '#e4ede8', sub: '#a9bfb4', faint: '#829a8e', line: '#2a3d37', accent: '#4cc2a4', onAccent: '#0c1a15', accentSoft: '#1e4034', hl: '#24503f' },
  },
  {
    id: 'dark-gray', label: '深灰', themeColor: 'gray', mode: 'dark',
    tokens: { bg: '#1c1d1f', surface: '#2a2b2e', surface2: '#35373b', ink: '#e8e8e6', sub: '#b8bab6', faint: '#92959a', line: '#3d3f44', accent: '#d8b36a', onAccent: '#211a0d', accentSoft: '#3d382a', hl: '#4a4230' },
  },
  {
    id: 'ink-green-night', label: '墨绿夜', themeColor: 'grass', mode: 'dark',
    tokens: { bg: '#0c211b', surface: '#143129', surface2: '#1c4034', ink: '#e2efe6', sub: '#a9c8b6', faint: '#7fa08d', line: '#24503f', accent: '#5fd0a8', onAccent: '#0a1f17', accentSoft: '#1a4536', hl: '#25604a' },
  },
];

export function readerPalette(scheme: ColorScheme) {
  return themes.find(theme => theme.name === scheme.themeColor)!.colors[scheme.mode];
}

/** The scheme matching the current store state, if it is one of the presets. */
function resolvedMode(mode: ThemeMode, isDarkMode: boolean) {
  return mode === 'light' || mode === 'dark' ? mode : isDarkMode ? 'dark' : 'light';
}

export function activeScheme(themeColor: string, mode: ThemeMode, isDarkMode: boolean) {
  const effective = resolvedMode(mode, isDarkMode);
  return COLOR_SCHEMES.find(
    (scheme) => scheme.themeColor === themeColor && scheme.mode === effective,
  );
}

/**
 * CSS variables for the shelf pages, from the active scheme's tokens, so the
 * shelf follows the same scheme as the reader instead of fixed colours.
 * Reader themes without a preset fall back to the nearest preset by mode.
 */
export function shelfSchemeVars(themeColor: string, mode: ThemeMode, isDarkMode: boolean) {
  const scheme = activeScheme(themeColor, mode, isDarkMode)
    ?? COLOR_SCHEMES.find((entry) => entry.mode === resolvedMode(mode, isDarkMode))!;
  const t = scheme.tokens;
  const dark = scheme.mode === 'dark';
  return {
    '--bg': t.bg,
    '--surface': t.surface,
    '--surface2': t.surface2,
    '--paper': t.surface,
    '--ink': t.ink,
    '--muted': t.sub,
    '--sub': t.sub,
    '--faint': t.faint,
    '--line': t.line,
    '--wash': t.surface2,
    '--accent': t.accent,
    '--on-accent': t.onAccent,
    '--accent-text': dark ? t.accent : `color-mix(in srgb, ${t.accent} 82%, ${t.ink})`,
    '--accent-hover': `color-mix(in srgb, ${t.accent} 88%, ${t.ink})`,
    '--accent-pressed': `color-mix(in srgb, ${t.accent} 78%, ${t.ink})`,
    '--accent-shadow': `color-mix(in srgb, ${t.accent} 30%, transparent)`,
    '--accent-soft': t.accentSoft,
    '--danger': dark ? '#ffaaa0' : '#9b2e25',
    '--on-danger': dark ? '#2b1110' : '#ffffff',
    '--danger-soft': dark ? '#422b2c' : '#fbeae2',
    '--hl': t.hl,
    colorScheme: scheme.mode,
  } satisfies React.CSSProperties & Record<`--${string}`, string>;
}
