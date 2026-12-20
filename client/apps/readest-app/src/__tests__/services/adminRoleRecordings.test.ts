import { expect, test, vi } from 'vitest';
import { PrivateBookshelfApi } from '@/services/privateBookshelf';

test('sends the discrete role preview and confirmation through the authenticated API transport', async () => {
  const preview = { diff_id: 'diff-1', expires_at: 12345, chapter_count: 2, segment_count: 3,
    estimated_chars: 50, estimates: [], unknown_estimates: 0, same_voice_count: 1 };
  const result = { job_id: 'job-1', cast_revision_id: 'new-cast', binding_saved: true };
  const fetchImpl = vi.fn(async (url: RequestInfo | URL, _init?: RequestInit) => Response.json(String(url).endsWith('/preview') ? preview : result));
  const api = new PrivateBookshelfApi({ host: { baseUrl: 'https://reader.example.org' }, session: () => null, fetchImpl });
  const input = { expected_cast_revision_id: 'cast-1', character_id: 'role-1', voice_id: null, scope: 'chapter' as const };
  expect(await api.adminRoleRecordings.preview('book/1', input)).toEqual(preview);
  expect(await api.adminRoleRecordings.execute('book/1', { diff_id: preview.diff_id, confirm: true, confirm_same_voice: true })).toEqual(result);
  const calls = fetchImpl.mock.calls;
  expect(calls.map(([url]) => String(url))).toEqual([
    'https://reader.example.org/api/admin/tts/books/book%2F1/cast/regeneration/preview',
    'https://reader.example.org/api/admin/tts/books/book%2F1/cast/regeneration',
  ]);
  expect(JSON.parse(String(calls[0]?.[1]?.body))).toEqual(input);
  expect(JSON.parse(String(calls[1]?.[1]?.body))).toEqual({ diff_id: 'diff-1', confirm: true, confirm_same_voice: true });
  expect(calls.every(([, init]) => init?.method === 'POST' && init.redirect === 'error')).toBe(true);
});

test('does not retry a role recording confirmation when dispatch is uncertain', async () => {
  const fetchImpl = vi.fn(async () => { throw new TypeError('network failure'); });
  const api = new PrivateBookshelfApi({ host: { baseUrl: 'https://reader.example.org' }, session: () => null, fetchImpl });
  await expect(api.adminRoleRecordings.execute('book', { diff_id: 'diff', confirm: true })).rejects.toThrow('network failure');
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});
