import type { AppProps } from 'next/app';
import Head from 'next/head';
import { useThemeStore } from '@/store/themeStore';
import { shelfSchemeVars } from '@/components/privateBookshelf/colorSchemes';
import { isPrivateReader, privateShelfUrl } from '@/services/privateBookshelf/readerHost';
import BookshelfShell from '@/components/privateBookshelf/BookshelfShell';
import '../styles/globals.css';
import playback from '@/components/privateBookshelf/Playback.module.css';

// Next keeps a playing Reader mounted behind the shelf. Only the visible route
// owns system chrome, including on direct entry and history navigation.
function PrivateChrome({ reading }: { reading: boolean }) {
  const { themeColor, themeMode, isDarkMode, themeCode } = useThemeStore();
  const shelf = shelfSchemeVars(themeColor, themeMode, isDarkMode);
  const background = reading && /^#[0-9a-f]{6}$/i.test(themeCode.bg) ? themeCode.bg : shelf['--bg'];
  // Portals also inherit the visible document's theme, including a promoted iframe player.
  const tokens = Object.entries(shelf).filter(([key]) => key.startsWith('--'))
    .map(([key, value]) => `--pbs-chrome-${key.slice(2)}:${value};`).join('');
  return <Head>
    {/* Keep one viewport node across shelf, reader and admin navigation. */}
    <meta name='viewport' content='width=device-width, initial-scale=1, viewport-fit=cover' />
    <meta name='theme-color' content={background} data-pbs-theme='' />
    <meta name='mobile-web-app-capable' content='yes' />
    <meta name='apple-mobile-web-app-capable' content='yes' />
    <meta name='apple-mobile-web-app-status-bar-style' content='black-translucent' />
    <meta name='apple-mobile-web-app-title' content='听说' />
    <link rel='icon' type='image/png' sizes='32x32' href={`${privateShelfUrl}talechord-icon-32.png`} />
    <link rel='icon' type='image/png' sizes='16x16' href={`${privateShelfUrl}talechord-icon-16.png`} />
    <link rel='apple-touch-icon' sizes='180x180' href={`${privateShelfUrl}talechord-icon-180.png`} />
    <link rel='manifest' href={`${privateShelfUrl}private-bookshelf.webmanifest`} />
    <style>{`html:root { ${tokens} --pbs-chrome-scheme:${shelf.colorScheme}; }
      dialog.modal:not([open]) > .dialog-overlay { display: none; }
      html:root, html:root body, html:root #__next { border-radius: 0; background-color: ${background}; }`}</style>
  </Head>;
}

export default function App(props: AppProps) {
  const { Component, pageProps } = props;
  return isPrivateReader ? <>
    <PrivateChrome reading={props.router.pathname === '/reader'} />
    {/* The portaled player outlives the Reader route, including on admin pages. */}
    <span hidden className={playback['palette']} />
    <BookshelfShell {...props} />
  </> : <Component {...pageProps} />;
}
