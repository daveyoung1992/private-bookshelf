import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { AdminAudioJobs } from '@/components/privateBookshelf/AdminAudioJobs';
import { AdminTtsUsage } from '@/components/privateBookshelf/AdminTtsUsage';
import type { AdminBook, PrivateBookshelfApi } from '@/services/privateBookshelf';

const book = { id: 'book/1', title: '用量测试书' } as AdminBook;
const timestamp = '2026-05-01T00:00:00.000Z';

afterEach(() => {
  cleanup();
  window.location.hash = '';
});

test('lists uncertain usage as result unknown without manual reconciliation or redispatch entry points', async () => {
  const attempt = {
    id: 'attempt/1', book_id: book.id, account_id: 'legacy:tts', voice_id: 'voice-1',
    group_id: null, provider: null, requested_chars: 24, status: 'uncertain', error: 'timeout',
    started_at: timestamp, finished_at: timestamp,
  };
  const adminTtsUsage = vi.fn(async (_query: URLSearchParams) => ({ accounts: [], next_cursor: null,
    attempts: [
      attempt,
      { ...attempt, id: 'attempt/2', requested_chars: 12, status: 'succeeded', error: null },
    ],
  }));
  const api = { adminTtsUsage, adminAiAccounts: async () => [],
    adminTtsAccounts: async () => ({ accounts: [] }), adminVoiceGroups: async () => [], adminBooks: async () => [book],
  } as unknown as PrivateBookshelfApi;

  window.location.hash = '#tts-usage/book%2F1';
  render(<AdminTtsUsage api={api} />);
  const unknown = await screen.findByRole('link', { name: /结果未知/ });
  expect(unknown.textContent).toContain('24 字符');
  expect(screen.getByRole('link', { name: /成功/ }).textContent).toContain('12 字符');
  expect(adminTtsUsage.mock.calls[0]?.[0].get('book_id')).toBe(book.id);
  expect(adminTtsUsage.mock.calls[0]?.[0].has('reconciliation')).toBe(false);
  const statusFilter = screen.getByRole('combobox', { name: '状态' });
  expect(within(statusFilter).getByRole('option', { name: '结果未知' })).toBeTruthy();
  expect(screen.queryByRole('combobox', { name: /^对账状态/ })).toBeNull();
  expect(screen.queryByRole('columnheader', { name: '对账' })).toBeNull();
  fireEvent.click(unknown);
  await screen.findByText('请求可能已经计费，请核对供应商读数。');
  expect(screen.getByText('默认账号')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '结清' })).toBeNull();
  expect(screen.queryByRole('button', { name: '批准重发' })).toBeNull();
});

test('shows bounded automatic retry state in audio job details without manual entry links', async () => {
  const adminAudioJob = vi.fn(async () => ({
    id: 'audio-1', book_id: book.id, chapter_start: 1, chapter_end: 1, content_version: 3,
    status: 'failed', error: 'attempt_interrupted', actions: ['retry', 'cancel'],
    selection: { kind: 'range', start: 1, end: 1 }, retry_count: 2, max_retries: 5,
    progress: { chapters_completed: 0, chapters_total: 1, current_chapter_ordinal: 1, segments_total: 3, segments_completed: 1 },
  }));
  const api = { adminAudioJob } as unknown as PrivateBookshelfApi;
  render(<AdminAudioJobs api={api} books={[book]} initialBookId={book.id} jobId='audio-1' />);
  expect(await screen.findByText('需处理')).toBeTruthy();
  expect(screen.getByText('上次生成中断。')).toBeTruthy();
  expect(screen.getByText('自动重试 2 / 5 次')).toBeTruthy();
  expect(screen.getByRole('button', { name: '重试任务' })).toBeTruthy();
  expect(screen.queryByRole('link', { name: /处理对账|处理重发/ })).toBeNull();
});
