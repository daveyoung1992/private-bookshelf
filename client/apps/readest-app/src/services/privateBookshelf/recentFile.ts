import type { Book } from './types';
import type { PrivateBookshelfApi } from './api';
import { loadCurrentUser, loadSession } from './session';
import { loadHostConfig } from './config';

type Download = Awaited<ReturnType<PrivateBookshelfApi['bookFileWithVersion']>>;
type Recent = { key: string; loginId: string; account: string; host: string; download: Download };
let recent: Recent | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;

// One verified File in this document only. Never reuse a caller's authorization,
// reading state, rendered document or progress. The caller just fetched /open.
export function recentFileKey(book: Book, version: string) {
  if (!book.id || !book.updated_at || !version) return null;
  return JSON.stringify([book.id, version, book.updated_at, book.title, book.author, book.language]);
}

export function forgetRecentFile() {
  recent = undefined;
  clearTimeout(timer);
  window.removeEventListener('pagehide', forgetRecentFile);
  window.removeEventListener('storage', checkOwner);
  window.removeEventListener('pbs:session', checkOwner);
}

function checkOwner() {
  if (recent && (recent.loginId !== loadSession()?.loginId || recent.account !== loadCurrentUser()?.id ||
    recent.host !== loadHostConfig()?.baseUrl)) forgetRecentFile();
}

export function takeRecentFile(key: string | null) {
  checkOwner();
  const download = recent?.key === key ? recent?.download : undefined;
  forgetRecentFile();
  return download;
}

export function keepRecentFile(key: string | null, download: Download) {
  forgetRecentFile();
  if (!key || !download.fileHash || window.parent !== window || download.file.size > 32 * 1024 * 1024) return;
  const loginId = loadSession()?.loginId;
  const account = loadCurrentUser()?.id;
  const host = loadHostConfig()?.baseUrl;
  if (!loginId || !account || !host) return;
  recent = { key, loginId, account, host, download };
  timer = setTimeout(forgetRecentFile, 5 * 60_000);
  window.addEventListener('pagehide', forgetRecentFile);
  window.addEventListener('storage', checkOwner);
  window.addEventListener('pbs:session', checkOwner);
}
