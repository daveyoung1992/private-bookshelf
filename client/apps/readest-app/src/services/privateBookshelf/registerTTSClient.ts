/**
 * ReaderHost explicitly registers the private TTS factory and book resolver.
 * No credential or endpoint is accepted here. Importing this module registers nothing.
 * Only the stable Reader hash is resolved. The view key stays local to the host.
 */
import type { TTSClient } from '../tts/TTSClient';
import { PrivateBookshelfTTSClient, type PlaybackQualityIntent } from './PrivateBookshelfTTSClient';

export type PrivateBookshelfTTSBook = {
  /** Stable Reader book hash (the part of bookKey before the view suffix). */
  bookHash?: string;
  /** Ephemeral per-view key. Never sent to the server. */
  bookKey?: string;
  /** Full server book id resolved from `bookHash`, when available. */
  bookId?: string;
  /** Content version from the response that supplied the book file. */
  contentVersion?: string;
  qualityIntent?: PlaybackQualityIntent;
  signal?: AbortSignal;
};

export type PrivateBookshelfTTSFactory = (
  options: PrivateBookshelfTTSBook,
) => Promise<TTSClient | null>;

/**
 * Explicit Reader-hash -> server-book-id mapping owned by the host.
 *
 * Return null or undefined for unmapped books. ReaderHost rejects missing mappings.
 */
export type PrivateBookshelfBookIdResolver = (
  bookHash: string,
) => string | null | undefined | Promise<string | null | undefined>;

let factory: PrivateBookshelfTTSFactory | null = null;
let bookIdResolver: PrivateBookshelfBookIdResolver | null = null;

export function registerPrivateBookshelfTTSClient(custom: PrivateBookshelfTTSFactory): void {
  factory = custom;
}

export function getPrivateBookshelfTTSClient(client: TTSClient): PrivateBookshelfTTSClient | null {
  return client instanceof PrivateBookshelfTTSClient ? client : null;
}

export function getPrivateBookshelfCastClient(client: TTSClient): PrivateBookshelfTTSClient | null {
  const own = getPrivateBookshelfTTSClient(client);
  return own?.usesBookCast() ? own : null;
}

export function unregisterPrivateBookshelfTTSClient(): void {
  factory = null;
}

export function hasPrivateBookshelfTTSClient(): boolean {
  return factory !== null;
}

export function registerPrivateBookshelfBookIdResolver(
  resolver: PrivateBookshelfBookIdResolver,
): void {
  bookIdResolver = resolver;
}

export function unregisterPrivateBookshelfBookIdResolver(): void {
  bookIdResolver = null;
}

function normalizeBookId(value: string | null | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Reader hash -> full server book id. Missing mapping/resolver returns
 * `undefined`; it never falls back to splitting the temporary bookKey.
 */
export async function resolvePrivateBookshelfBookId(
  bookHash: string | null | undefined,
): Promise<string | undefined> {
  if (!bookHash || !bookIdResolver) return undefined;
  return normalizeBookId(await bookIdResolver(bookHash));
}

/**
 * Creates the explicitly registered client. Returns null when no factory is
 * registered (the upstream engine chain then remains untouched).
 *
 * When a resolver is registered, `bookId` is filled before the factory sees
 * the options. An explicit `bookId` always wins. No server id is ever derived
 * from the temporary `bookKey`.
 */
export async function createPrivateBookshelfTTSClient(
  options: PrivateBookshelfTTSBook = {},
): Promise<TTSClient | null> {
  if (!factory || options.signal?.aborted) return null;
  const currentFactory = factory;
  const { bookId: explicitId, ...resolved } = options;
  const { bookHash } = resolved;
  const resolver = bookIdResolver;
  const bookId = normalizeBookId(explicitId) ?? (await resolvePrivateBookshelfBookId(bookHash));
  if (resolver !== bookIdResolver) return null;
  if (factory !== currentFactory || options.signal?.aborted) return null;
  return currentFactory(bookId ? { ...resolved, bookId } : resolved);
}
