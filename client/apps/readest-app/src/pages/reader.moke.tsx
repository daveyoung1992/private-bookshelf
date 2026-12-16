import '@/utils/polyfill';
import Head from 'next/head';
import dynamic from 'next/dynamic';
import { isPrivateReader, privateShelfUrl } from '@/services/privateBookshelf/readerHost';

const ReaderHost = dynamic(() => import('@/components/privateBookshelf/ReaderHost'), { ssr: false });

import Reader from '@/app/reader/components/Reader';
import Providers from '@/components/Providers';
import { EnvProvider } from '@/context/EnvContext';
import { bootstrapMokeLaunchContext } from '@/helpers/mokeLaunchContext';


if (!isPrivateReader && typeof window !== 'undefined') {
  bootstrapMokeLaunchContext();
}

export default function MokeReaderPage({ bookId }: { bookId?: string }) {
  return (
    <>
      <Head>
        <title>Readest</title>
        {isPrivateReader
          ? <link rel='icon' href={`${privateShelfUrl}favicon.ico`} />
          : <style>{'@view-transition { navigation: auto; }'}</style>}
        <meta
          name='viewport'
          content='initial-scale=1, width=device-width, viewport-fit=cover'
        />
      </Head>
      {isPrivateReader ? <ReaderHost bookId={bookId} /> : (
        <EnvProvider>
          <Providers>
            <Reader />
          </Providers>
        </EnvProvider>
      )}
    </>
  );
}
