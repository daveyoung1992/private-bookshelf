import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { saveHostConfig } from '@/services/privateBookshelf/config';
import { saveSession, clearSession } from '@/services/privateBookshelf/session';
import { forgetRecentFile, keepRecentFile, takeRecentFile } from '@/services/privateBookshelf/recentFile';

const file = { file: new File(['fixture'], 'book.epub'), contentVersion: 'v1:test', fileHash: 'ab'.repeat(32) };
const login = (loginId: string) => saveSession({ loginId, accessToken: 'test', refreshToken: 'test' });
beforeEach(() => {
  vi.useFakeTimers();
  saveHostConfig('https://test.invalid');
  login('a');
  localStorage.setItem('private-bookshelf:current-user', JSON.stringify({ id: 'reader', role: 'member' }));
  keepRecentFile('key', file);
});
afterEach(() => {
  forgetRecentFile();
  localStorage.clear();
  vi.useRealTimers();
});

it('keeps just one file and consumes it on a match', () => {
  expect(takeRecentFile('key')).toBe(file);
  expect(takeRecentFile('key')).toBeUndefined();
  keepRecentFile('key', file);
  keepRecentFile('replacement', file);
  expect(takeRecentFile('key')).toBeUndefined();
});

it.each(['logout', 'login', 'site', 'account', 'expiry', 'pagehide'])('drops cached bytes on %s', cause => {
  if (cause === 'logout') clearSession();
  if (cause === 'login') login('b');
  if (cause === 'site') saveHostConfig('https://another.invalid');
  if (cause === 'account') localStorage.removeItem('private-bookshelf:current-user');
  if (cause === 'expiry') vi.advanceTimersByTime(300_001);
  if (cause === 'pagehide') window.dispatchEvent(new Event('pagehide'));
  expect(takeRecentFile('key')).toBeUndefined();
});
