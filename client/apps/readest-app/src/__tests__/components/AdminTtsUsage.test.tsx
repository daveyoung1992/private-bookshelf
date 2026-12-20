import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { AdminTtsUsage } from '@/components/privateBookshelf/AdminTtsUsage';
import type { PrivateBookshelfApi, TtsUsageAttempt } from '@/services/privateBookshelf';

const month = new Date().toISOString().slice(0, 7);
const id = 'same/id';
const ai = {
  id, label: '分析账号', usage: {
    official: { source: 'gateway', status: 'known', windows: [], metrics: [], balance: null },
    recorded: [{ account_id: id, model_id: 'model/one', month, total_tokens: 14300, calls: 4, input_tokens: 12480, output_tokens: 1820 }],
  },
};
const tts = { id, label: '合成账号', provider: 'azure', voices: [{ id: 'voice', label: '青川' }] };
const quota = {
  account_id: id, billing: 'plan', holds: [{ code: 'rate_limit', retry_at: null }],
  windows: [{ period: 'month', local_chars: 40, reserved_chars: 12 }],
  official: { source: 'azure_monitor', status: 'known', windows: [
    { period: 'month', unit: 'characters', used: 180000, limit: 500000, used_percent: 36 },
  ], metrics: [], balance: null },
};
const attempt: TtsUsageAttempt = {
  id: 't/103', account_id: id, requested_chars: 126, voice_id: 'voice', provider: 'azure',
  book_id: 'book', group_id: 'group', started_at: '2026-06-18T09:29:00+08:00', finished_at: null,
  status: 'uncertain', source: 'immediate', budget: 'personal', error: 'timeout',
};
function setup(hash = '#tts-usage') {
  const methods = {
    adminAiAccounts: vi.fn(async () => [ai]),
    adminTtsAccounts: vi.fn(async () => ({ accounts: [tts] })),
    adminTtsAccountConfig: vi.fn(async () => ({ background_reserve_chars: 10000 })),
    adminBooks: vi.fn(async () => [{ id: 'book', title: '雾港来信' }]),
    adminVoiceGroups: vi.fn(async () => [{ id: 'group', label: '沉稳男声' }]),
    adminTtsUsage: vi.fn(async (query: URLSearchParams) => ({
      accounts: [quota], attempts: query.has('cursor') ? [{ ...attempt, id: 'next', status: 'succeeded' }] : [attempt],
      next_cursor: query.has('cursor') ? null : 'second', summary: { requests: 2, chars: 990 },
    })),
    adminAiUsageCalls: vi.fn(async (query: URLSearchParams) => ({
      calls: query.has('cursor') ? [] : [{ id: 'ai/101', at: '2026-06-18T01:29:00Z', account_id: id, model_id: 'model/one',
        source: 'chapter_analysis', status: 'succeeded', error: null, job_id: 'job/1', book_id: 'book', chapter_id: 'chapter/1',
        input_tokens: 12480, output_tokens: 1820, total_tokens: 14300, calls: 4, granularity: 'aggregate' }],
      summary: { detailed: { input_tokens: 12480, output_tokens: 1820, total_tokens: 14300, calls: 4 },
        analysis_batches: { input_tokens: 0, output_tokens: 0, total_tokens: 0, calls: 0 },
        monthly: { input_tokens: 12480, output_tokens: 1820, total_tokens: 14300, calls: 4 } }, next_cursor: query.has('cursor') ? null : 'ai-next',
    })),
    adminAiUsageCall: vi.fn(async () => ({ id: 'ai/101', at: '2026-06-18T01:29:00Z', account_id: id, model_id: 'model/one',
      source: 'chapter_analysis', status: 'succeeded', error: null, job_id: 'job/1', book_id: 'book', chapter_id: 'chapter/1',
      input_tokens: 12480, output_tokens: 1820, total_tokens: 14300, calls: 4, granularity: 'aggregate' })),

  };
  window.history.replaceState(null, '', hash);
  render(<AdminTtsUsage api={methods as unknown as PrivateBookshelfApi} />);
  return { ...methods, query: () => Object.fromEntries(methods.adminTtsUsage.mock.calls.at(-1)![0]) };
}
const link = (name: string) => screen.findByRole('link', { name });
const select = (name: string, value: string) => fireEvent.change(screen.getByRole('combobox', { name }), { target: { value } });
afterEach(() => { cleanup(); window.history.replaceState(null, '', '/'); });

test('unifies usage and separates AI and TTS with the same ID, including AI monthly detail without invented requests', async () => {
  const methods = setup();
  expect(screen.getByRole('heading', { name: '用量与额度' })).toBeTruthy();
  expect((await link('分析账号')).getAttribute('href')).toBe('#tts-usage/account/ai/same%2Fid');
  expect((await link('合成账号')).getAttribute('href')).toBe('#tts-usage/account/tts/same%2Fid');
  expect(methods.adminBooks).not.toHaveBeenCalled();
  fireEvent.click(await link('分析账号'));
  await screen.findByText('本站账期');
  expect(screen.getByText('14,300').textContent).toContain('Token');
  fireEvent.click(await link('调用明细'));
  fireEvent.click(await link('model/one · 章节分析 · 成功'));
  await screen.findByText('调用详情');
  expect(screen.getByText('12,480')).toBeTruthy();
  expect(screen.getByText('1,820')).toBeTruthy();
  expect(screen.getByText('调用详情')).toBeTruthy();
  expect((await link('查看账号额度')).getAttribute('href')).toBe('#tts-usage/account/ai/same%2Fid');
  expect(methods.adminTtsUsage).toHaveBeenCalledTimes(1);
});

test('shows provider and site quota separately and carries inclusive dates and locked account through to actual TTS details', async () => {
  const methods = setup('#tts-usage/account/tts/same%2Fid');
  await screen.findByText('36% 已用');
  expect(methods.query()).toMatchObject({ account_id: id, month });
  expect(screen.getByText(/本站配置上限 500,000 字符/)).toBeTruthy();
  expect(screen.getByText(/在途预留 12 字符/)).toBeTruthy();
  expect(screen.getByText('后台预留 10,000 字符')).toBeTruthy();
  expect(screen.getByText(/供应商限制了请求频率/)).toBeTruthy();
  expect(screen.getByText('990')).toBeTruthy();
  select('账期（UTC）', 'custom');
  fireEvent.change(screen.getByLabelText('开始日'), { target: { value: '2026-06-01' } });
  fireEvent.change(screen.getByLabelText('结束日'), { target: { value: '2026-06-30' } });
  await waitFor(() => expect(methods.query()).toEqual({ from: '2026-06-01', to: '2026-07-01', account_id: id, limit: '25' }));
  fireEvent.click(await link('调用明细'));
  const row = await link('青川 · 结果未知');
  expect(methods.query()).toMatchObject({ from: '2026-06-01', to: '2026-07-01', account_id: id });
  expect((screen.getByRole('combobox', { name: '账号' }) as HTMLSelectElement).disabled).toBe(true);
  expect(screen.getByText('共 2 次调用')).toBeTruthy();
  expect(row.textContent).toContain('126 字符');
  fireEvent.click(row);
  await screen.findByText('请求可能已经计费，请核对供应商读数。');
  for (const value of ['t/103', '2026-06-18 01:29 UTC', '雾港来信', '即时朗读', '个人', '合成账号', '沉稳男声', '青川', '126']) {
    expect(screen.getByText(value)).toBeTruthy();
  }
  expect((await link('查看账号额度')).getAttribute('href')).toBe('#tts-usage/account/tts/same%2Fid');
  expect(methods.adminAiAccounts).not.toHaveBeenCalled();
  fireEvent.click(await link('返回'));
  await link('青川 · 结果未知');
  fireEvent.click(screen.getByText('重置筛选'));
  await waitFor(() => expect(methods.query()).toMatchObject({ month, account_id: id }));
});

test('combines full filtered totals, preserves the page on return, clears cursors and excludes aggregates from TTS filters', async () => {
  const methods = setup('#tts-usage/calls');
  await screen.findByText('共 6 次调用');
  expect(screen.getByText('14,300 Token · 990 字符')).toBeTruthy();
  fireEvent.click(screen.getByText('下一页'));
  fireEvent.click(await link('青川 · 成功'));
  await screen.findByText('next');
  fireEvent.click(await link('返回'));
  await screen.findByText('第 2 页');
  expect(methods.query()['cursor']).toBe('second');
  select('状态', 'value:uncertain');
  select('来源', 'value:immediate');
  select('书籍', 'value:');
  await waitFor(() => expect(methods.query()).toEqual({ month, limit: '25', book_id_missing: '1', status: 'uncertain', source: 'immediate' }));
  expect(screen.queryByText(/model\/one/)).toBeNull();
  expect(screen.getByText('0 Token · 990 字符')).toBeTruthy();
  select('账期（UTC）', 'custom');
  select('账号', `value:ai:${id}`);
  await screen.findByText('14,300 Token · 0 字符');
  expect((screen.getByRole('combobox', { name: '账期（UTC）' }) as HTMLSelectElement).value).toBe('custom');
  expect(screen.queryByText('青川 · 结果未知')).toBeNull();
  fireEvent.click(screen.getByText('重置筛选'));
  await screen.findByText('共 6 次调用');
  expect(methods.query()).toEqual({ month, limit: '25' });
});
