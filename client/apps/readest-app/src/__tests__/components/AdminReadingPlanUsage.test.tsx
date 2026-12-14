import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { AdminAudioJobs } from '@/components/privateBookshelf/AdminAudioJobs';
import { AdminTtsUsage } from '@/components/privateBookshelf/AdminTtsUsage';
import type { AdminBook, PrivateBookshelfApi } from '@/services/privateBookshelf';

const book = { id: 'book/1', title: '重发测试书' } as AdminBook;
const timestamp = '2026-05-01T00:00:00.000Z';

afterEach(() => {
  cleanup();
  window.location.hash = '';
});

test('settles the request without dispatch and enables confirmed redispatch only for server-eligible work', async () => {
  let reconciled = false;
  let dispatched = false;
  const attempt = {
    id: 'attempt/1', book_id: book.id, account_id: 'legacy:tts', voice_id: 'voice-1',
    group_id: null, provider: null, requested_chars: 24, status: 'uncertain', started_at: timestamp,
  };
  const reconciliation = { outcome: 'charged', reconciled_at: timestamp, actor_id: 'admin' };
  const adminTtsUsage = vi.fn(async (query: URLSearchParams) => ({ accounts: [], next_cursor: null,
    attempts: query.get('reconciliation') === 'unresolved'
      ? (reconciled ? [] : [{ ...attempt, reconciliation: null }])
      : [
        { ...attempt, reconciliation, redispatch_eligible: !dispatched },
        { ...attempt, id: 'ineligible-charged', requested_chars: 12, reconciliation },
        { ...attempt, id: 'failed-commit', requested_chars: 18, status: 'succeeded', reconciliation: null, redispatch_eligible: true },
      ],
  }));
  const adminTtsReconcileAttempt = vi.fn(async () => { reconciled = true; });
  const readingPlanAdmin = vi.fn(async (_bookId: string, _tail: string, _init: RequestInit) => {
    dispatched = true;
    return { job_id: 'job/1' };
  });
  const api = { adminTtsUsage, adminTtsReconcileAttempt, readingPlanAdmin,
    adminTtsAccounts: async () => ({ accounts: [] }), adminVoiceGroups: async () => [], adminBooks: async () => [book],
  } as unknown as PrivateBookshelfApi;

  window.location.hash = '#tts-usage/book%2F1/unresolved';
  render(<AdminTtsUsage api={api} />);
  fireEvent.click(await screen.findByRole('button', { name: '结清' }));
  expect(adminTtsUsage.mock.calls[0]?.[0].get('book_id')).toBe(book.id);
  expect(adminTtsUsage.mock.calls[0]?.[0].get('reconciliation')).toBe('unresolved');
  fireEvent.click(screen.getByRole('button', { name: '确认已收费' }));
  await screen.findByText('没有符合条件的合成请求。');
  expect(adminTtsReconcileAttempt).toHaveBeenCalledExactlyOnceWith('attempt/1', 'charged');
  expect(readingPlanAdmin).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '查看已对账及可重发请求' }));
  const charged = within(await screen.findByRole('row', { name: /24.*确认已收费/ }));
  const ineligible = within(screen.getByRole('row', { name: /12.*确认已收费/ }));
  const failedCommit = within(screen.getByRole('row', { name: /18.*成功/ }));
  expect(ineligible.queryByRole('button', { name: '批准重发' })).toBeNull();
  expect(failedCommit.getByRole('button', { name: '批准重发' })).toBeTruthy();
  fireEvent.click(charged.getByRole('button', { name: '批准重发' }));
  expect(readingPlanAdmin).not.toHaveBeenCalled();
  fireEvent.click(charged.getByRole('button', { name: '确认重新计费' }));
  expect((await screen.findByRole('link', { name: '查看重发任务' })).getAttribute('href')).toBe('#audio-jobs/book%2F1/job%2F1');
  expect(readingPlanAdmin).toHaveBeenCalledExactlyOnceWith(book.id, '/redispatch', expect.objectContaining({ method: 'POST' }));
  expect(JSON.parse(String(readingPlanAdmin.mock.calls[0]?.[2].body))).toEqual({
    attempt_id: 'attempt/1', request_id: expect.stringMatching(/^[\da-f-]{36}$/i), confirm: true,
  });
  await waitFor(() => expect(charged.queryByRole('button', { name: '批准重发' })).toBeNull());
});

test('shows the reconciliation entry from audio job details and suppresses blocked retry controls', async () => {
  let canRetry = false;
  const adminAudioJob = vi.fn(async () => ({
    id: 'audio-1', book_id: book.id, chapter_start: 1, chapter_end: 1, content_version: 3,
    status: 'failed', error: 'reconciliation_required', actions: canRetry ? ['retry', 'cancel'] : ['cancel'],
    progress: { chapters_completed: 0, chapters_total: 1, current_chapter_ordinal: 1, segments_total: 3, segments_completed: 1 },
  }));
  const api = { adminAudioJob } as unknown as PrivateBookshelfApi;
  render(<AdminAudioJobs api={api} books={[book]} initialBookId={book.id} jobId='audio-1' />);
  expect(await screen.findByText('待对账')).toBeTruthy();
  expect(screen.getByRole('link', { name: '处理对账' }).getAttribute('href')).toBe('#tts-usage/book%2F1/unresolved');
  expect(screen.queryByRole('button', { name: '重试' })).toBeNull();
  canRetry = true;
  fireEvent.click(screen.getByRole('button', { name: '刷新任务' }));
  expect(await screen.findByRole('button', { name: '重试' })).toBeTruthy();
  expect(screen.queryByRole('link', { name: '处理对账' })).toBeNull();
});
