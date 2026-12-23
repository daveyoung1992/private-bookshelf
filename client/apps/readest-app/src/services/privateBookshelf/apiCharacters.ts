import type { components } from '@/contract-types/generatedApiTypes';
import type { PrivateBookshelfApi } from './api';
import { ApiAuth } from './apiAuth';
import { ApiError } from './apiTransport';
import { loadHostConfig } from './config';
import { loadSession } from './session';

export type BookCharacters = components['schemas']['BookCharacters'];
export type CharacterClient = Pick<PrivateBookshelfApi, 'playbackLoginId' | 'voices' | 'speak' | 'bookContentVersion'>;

/** Bind the read to the same stored login and server as the calling reader. */
export async function readCharacters(client: CharacterClient, bookId: string, chapter: number | null,
  signal: AbortSignal): Promise<BookCharacters> {
  const login = client.playbackLoginId();
  const host = loadHostConfig();
  if (!login || !host) throw new ApiError(401, '请重新登录');
  if (!bookId || bookId === '.' || bookId === '..' ||
      (chapter !== null && (!Number.isSafeInteger(chapter) || chapter < 1))) {
    throw new ApiError(400, '无效的书籍或章节');
  }
  const auth = new ApiAuth({ host, session: loadSession });
  if (auth.getSession()?.loginId !== login) throw new ApiError(401, '请重新登录');
  const result = await auth.request<BookCharacters>(`/api/books/${encodeURIComponent(bookId)}/characters`, {
    signal, cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
  }, true, false, { chapter: chapter?.toString() });
  if (client.playbackLoginId() !== login || auth.getSession()?.loginId !== login) {
    throw new ApiError(401, '请重新登录');
  }
  if (result.view !== (chapter === null ? 'book' : 'chapter') || result.chapter !== chapter ||
      !Array.isArray(result.characters) || !Array.isArray(result.relations) || !result.cast) {
    throw new ApiError(502, '人物数据不可用');
  }
  return result;
}
