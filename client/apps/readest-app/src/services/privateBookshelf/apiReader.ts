import type { HostConfig } from './config';
import { ApiError } from './apiTransport';
import type { Book, ReaderStatePatch, ReaderStateSnapshot } from './types';

export type ReadingProgress = {
  chapter: number;
  position: number;
  cfi: string | null;
  chapter_title?: string | null;
  book_fraction?: number | null;
  listening_version?: string;
};

type Request = <T>(path: string, init?: RequestInit, authenticated?: boolean, retried?: boolean,
  query?: Record<string, string | undefined>, decode?: (response: Response) => Promise<T>) => Promise<T>;

type ReaderApiDependencies = {
  host: HostConfig;
  request: Request;
};

export function createReaderApi({ host, request }: ReaderApiDependencies) {
  return {
    bookContentVersion(id: string, signal: AbortSignal): Promise<string | null> {
      return request(
        `/api/books/${encodeURIComponent(id)}`, { signal, cache: 'no-store', redirect: 'error' },
        true, false, {}, async (response) => {
          await response.arrayBuffer();
          return response.headers.get('x-pbs-content-version');
        },
      );
    },

    openBook(id: string, signal: AbortSignal) {
      return request<{
        book: Book;
        content_version: string;
        progress: ReadingProgress | null;
        state: ReaderStateSnapshot | null;
        state_available: boolean;
      }>(`/api/me/books/${encodeURIComponent(id)}/open`, { signal, cache: 'no-store', redirect: 'error' });
    },

    resumeBook(id: string, signal?: AbortSignal) {
      return request<{ chapter_count: number; chapter: number | null; title: string | null }>(
        `/api/me/books/${encodeURIComponent(id)}/resume`, { signal, cache: 'no-store', redirect: 'error' },
      );
    },

    bookFileWithVersion(id: string, signal: AbortSignal) {
      return request(
        `/api/books/${encodeURIComponent(id)}/file`,
        { signal, cache: 'no-store', redirect: 'error' }, true, false, {}, async (response) => {
          const blob = await response.blob();
          const length = response.headers.get('content-length');
          if (response.status !== 200 || !blob.size ||
              (length !== null && !response.headers.has('content-encoding') && Number(length) !== blob.size)) {
            throw new ApiError(422, 'incomplete reading file');
          }
          const hash = response.headers.get('x-pbs-file-sha256');
          const origin = new URL(host.baseUrl);
          const trusted = origin.protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname);
          return {
            file: new File([blob], 'book.epub', { type: 'application/epub+zip' }),
            contentVersion: response.headers.get('x-pbs-content-version'),
            fileHash: trusted && hash && /^[a-f0-9]{64}$/.test(hash) ? hash : null,
          };
        },
      );
    },

    async saveReaderState(id: string, contentVersion: string | null, patch: ReaderStatePatch, signal?: AbortSignal): Promise<ReaderStateSnapshot> {
      const body = JSON.stringify({ ...patch, content_version: patch.bookmarks ? contentVersion : undefined });
      const result = await request<{ state: ReaderStateSnapshot }>(
        `/api/me/books/${encodeURIComponent(id)}/reader-state`, {
          method: 'PUT', body, signal, redirect: 'error',
          keepalive: new TextEncoder().encode(body).byteLength <= 48 * 1024,
        },
      );
      return result.state;
    },

    saveReadingProgress(id: string, progress: ReadingProgress, signal: AbortSignal) {
      return request<{ ok: true }>(
        `/api/me/books/${encodeURIComponent(id)}/progress`,
        { method: 'PUT', body: JSON.stringify(progress), signal, keepalive: true, redirect: 'error' },
      );
    },
  };
}

export type ReaderApi = ReturnType<typeof createReaderApi>;
