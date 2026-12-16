import type { AppProps } from 'next/app';
import { isPrivateReader } from '@/services/privateBookshelf/readerHost';
import BookshelfShell from '@/components/privateBookshelf/BookshelfShell';
import '../styles/globals.css';

export default function App(props: AppProps) {
  const { Component, pageProps } = props;
  return isPrivateReader ? <BookshelfShell {...props} /> : <Component {...pageProps} />;
}
