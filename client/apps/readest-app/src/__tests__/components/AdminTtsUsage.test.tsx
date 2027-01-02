import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { AdminTtsUsage } from '@/components/privateBookshelf/AdminTtsUsage';
import { ApiError, type AiUsageCall, type PrivateBookshelfApi, type TtsUsageAttempt } from '@/services/privateBookshelf';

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
const analysis: AiUsageCall = {
  id: 'analysis:101', at: '2026-06-18T01:29:00Z', account_id: id, model_id: 'model/one',
  source: 'chapter_analysis', plugin_id: null, operation: null, status: 'succeeded', error: null,
  job_id: 'job/1', book_id: 'book', chapter_id: 'chapter/1',
  input_tokens: 12480, output_tokens: 1820, total_tokens: 14300, calls: 4, granularity: 'aggregate',
};
function setup(hash = '#tts-usage', call = analysis, ttsAttempt = attempt, overrides: Partial<PrivateBookshelfApi> = {}) {
  const methods = {
    adminAiAccounts: vi.fn(async () => [ai]),
    adminTtsAccounts: vi.fn(async () => ({ accounts: [tts] })),
    adminTtsAccountConfig: vi.fn(async () => ({ background_reserve_chars: 10000 })),
    adminBooks: vi.fn(async () => [{ id: 'book', title: '雾港来信' }]),
    adminVoiceGroups: vi.fn(async () => [{ id: 'group', label: '沉稳男声' }]),
    adminTtsUsage: vi.fn(async (query: URLSearchParams) => ({
      accounts: [quota], attempts: query.has('cursor') ? [{ ...ttsAttempt, id: 'next', status: 'succeeded' }] : [ttsAttempt],
      next_cursor: query.has('cursor') ? null : 'second', summary: { requests: 2, chars: 990 },
    })),
    adminAiUsageCalls: vi.fn(async (query: URLSearchParams) => ({
      calls: query.has('cursor') ? [{ ...call, id: 'request:99', model_id: 'model/two' }] : [call],
      summary: { detailed: { input_tokens: 12480, output_tokens: 1820, total_tokens: 14300, calls: 4 },
        analysis_batches: { input_tokens: 0, output_tokens: 0, total_tokens: 0, calls: 0 },
        monthly: { input_tokens: 12480, output_tokens: 1820, total_tokens: 14300, calls: 4 } }, next_cursor: query.has('cursor') ? null : 'ai-next',
    })),
    adminAiUsageCall: vi.fn(async () => call),
  };
  window.history.replaceState(null, '', hash);
  render(<main className='pbs-admin-main'><AdminTtsUsage api={{ ...methods, ...overrides } as unknown as PrivateBookshelfApi} /></main>);
  return { ...methods, query: () => Object.fromEntries(methods.adminTtsUsage.mock.calls.at(-1)![0]) };
}
const link = (name: string) => screen.findByRole('link', { name });
const select = (name: string, value: string) => fireEvent.change(screen.getByRole('combobox', { name }), { target: { value } });
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); window.history.replaceState(null, '', '/'); });

function mobileTail() {
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  const listeners = new Set<() => void>();
  vi.stubGlobal('IntersectionObserver', class {
    #notify: () => void;
    constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
      this.#notify = () => callback([{ isIntersecting: true }]);
    }
    observe() { listeners.add(this.#notify); }
    disconnect() { listeners.delete(this.#notify); }
  });
  const emit = () => act(() => {
    for (const notify of Array.from(listeners)) {
      notify();
      notify();
    }
  });
  return {
    emit,
    observed: () => listeners.size,
    // A row can commit before the passive effect registers the observer.
    // Dispatch only after observe(), not merely after a row appears.
    more: () => waitFor(() => {
      expect(listeners.size).toBeGreaterThan(0);
      emit();
    }),
  };
}

const aiSummary = { input_tokens: 9, output_tokens: 3, total_tokens: 12, calls: 3 };
const summary = { ...aiSummary, detailed: aiSummary, analysis_batches: aiSummary, monthly: aiSummary };
const cursors = (requests: [URLSearchParams][]) => requests.map(([params]) => params.get('cursor'));

test('mobile appends three TTS pages after AI ends, deduplicates by source and restores details from any page', async () => {
  const tail = mobileTail();
  const calls = vi.fn(async (_query: URLSearchParams) => ({ calls: [analysis], summary, next_cursor: null }));
  const methods = setup('#tts-usage/calls', analysis, { ...attempt, id: analysis.id }, { adminAiUsageCalls: calls });
  await screen.findByText('共 8 次调用');
  await link('青川 · 结果未知');
  expect(screen.queryByText('下一页')).toBeNull();
  methods.adminTtsUsage.mockResolvedValueOnce({ accounts: [], attempts: [
    { ...attempt, id: analysis.id }, { ...attempt, id: 'middle', voice_id: '第二批' },
  ], next_cursor: 'third', summary: { requests: 2, chars: 990 } });
  await tail.more();
  await link('第二批 · 结果未知');
  await tail.more();
  await link('青川 · 成功');
  expect(screen.getAllByText('青川 · 结果未知')).toHaveLength(1);
  expect(screen.getByText('model/one · 章节分析 · 成功')).toBeTruthy();
  expect(screen.getByText('共 8 次调用')).toBeTruthy();
  expect(screen.getByText('24 Token · 990 字符')).toBeTruthy();
  const main = screen.getByRole('main');
  for (const [name, request] of [['青川 · 结果未知', analysis.id], ['青川 · 成功', 'next']] as const) {
    main.scrollTop = 380;
    const row = await link(name);
    vi.spyOn(row.parentElement!, 'getBoundingClientRect').mockReturnValue({ top: -12, bottom: 60 } as DOMRect);
    fireEvent.click(row);
    await screen.findByText(request);
    main.scrollTop = 0;
    fireEvent.click(await link('返回'));
    await link(name);
    expect(main.scrollTop).toBe(380);
  }
  tail.emit();
  expect(cursors(methods.adminTtsUsage.mock.calls)).toEqual([null, 'second', 'third']);
  expect(calls).toHaveBeenCalledTimes(1);
});

test('mobile keeps loading AI while TTS fails, retries only the failed cursor and stops on a repeated cursor', async () => {
  const tail = mobileTail();
  const methods = setup('#tts-usage/calls');
  await screen.findByText('共 6 次调用');
  methods.adminTtsUsage.mockRejectedValueOnce(new ApiError(503, 'unavailable'));
  methods.adminAiUsageCalls.mockResolvedValueOnce({ calls: [{ ...analysis, id: 'two', model_id: 'model/two' }],
    summary, next_cursor: 'third' });
  await tail.more();
  await screen.findByText(/语音合成 · 暂时无法读取/);
  expect((await link('model/two · 章节分析 · 成功')).getAttribute('href')).toBe('#tts-usage/calls/detail/ai/two');
  await tail.more();
  // These two different requests intentionally share the same display label.
  await waitFor(() => expect(screen.getAllByRole('link', { name: 'model/two · 章节分析 · 成功' })
    .map(row => row.getAttribute('href'))).toEqual(['#tts-usage/calls/detail/ai/two', '#tts-usage/calls/detail/ai/request%3A99']));
  expect(methods.adminAiUsageCalls).toHaveBeenCalledTimes(3);
  expect(methods.adminTtsUsage).toHaveBeenCalledTimes(2);
  expect(screen.getByText('青川 · 结果未知')).toBeTruthy();
  methods.adminTtsUsage.mockResolvedValueOnce({ accounts: [], attempts: [{ ...attempt, id: 'more', voice_id: '重试成功' }],
    next_cursor: 'second', summary: { requests: 2, chars: 990 } });
  fireEvent.click(screen.getByText('重新读取'));
  await link('重试成功 · 结果未知');
  tail.emit();
  expect(cursors(methods.adminAiUsageCalls.mock.calls)).toEqual([null, 'ai-next', 'third']);
  expect(cursors(methods.adminTtsUsage.mock.calls)).toEqual([null, 'second', 'second']);
  expect(screen.getByText('14,300 Token · 990 字符')).toBeTruthy();
  expect(methods.adminBooks).toHaveBeenCalledTimes(1);
});

test('mobile ignores an old page after changing filters and clears earlier TTS detail rows', async () => {
  const tail = mobileTail();
  const methods = setup('#tts-usage/calls');
  await screen.findByText('共 6 次调用');
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof methods.adminAiUsageCalls>>>();
  methods.adminAiUsageCalls.mockReturnValueOnce(pending.promise);
  await tail.more();
  await link('青川 · 成功');
  expect(screen.queryByRole('combobox', { name: '书籍' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '筛选调用' }));
  select('书籍', 'value:book');
  await screen.findByText('共 2 次调用');
  await act(async () => pending.resolve({ calls: [analysis], summary, next_cursor: null }));
  expect(screen.queryByText(/model\/one/)).toBeNull();
  expect(methods.query()).toEqual({ month, limit: '25', book_id: 'book' });
  window.location.hash = '#tts-usage/calls/detail/tts/next';
  await screen.findByText('调用记录不可用');
  fireEvent.click(await link('查看调用明细'));
  await link('青川 · 结果未知');
  expect((screen.getByLabelText('书籍') as HTMLSelectElement).value).toBe('value:book');
  expect(methods.adminTtsUsage).toHaveBeenCalledTimes(3);
});

test('mobile ends TTS on its first response and retries an initial AI failure without re-reading TTS', async () => {
  const tail = mobileTail();
  const ttsRead = vi.fn(async () => ({ accounts: [], attempts: [attempt], next_cursor: null }));
  const aiRead = vi.fn(async (query: URLSearchParams) => ({ calls: [query.has('cursor')
    ? { ...analysis, id: 'two', model_id: 'second' } : analysis], summary, next_cursor: query.has('cursor') ? null : 'more' }))
    .mockRejectedValueOnce(new ApiError(503, 'unavailable'));
  setup('#tts-usage/calls', analysis, attempt, { adminTtsUsage: ttsRead, adminAiUsageCalls: aiRead });
  await link('青川 · 结果未知');
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof aiRead>>>();
  aiRead.mockReturnValueOnce(pending.promise);
  fireEvent.click(await screen.findByText('重新读取'));
  await waitFor(() => expect(aiRead).toHaveBeenCalledTimes(2));
  // The AI retry is still loading; TTS has ended. There is no active
  // observer to receive a synthetic tail event yet.
  expect(tail.observed()).toBe(0);
  tail.emit();
  expect(cursors(aiRead.mock.calls)).toEqual([null, null]);
  expect(ttsRead).toHaveBeenCalledTimes(1);
  pending.resolve({ calls: [analysis], summary, next_cursor: 'more' });
  await link('model/one · 章节分析 · 成功');
  await tail.more();
  await link('second · 章节分析 · 成功');
  expect(cursors(aiRead.mock.calls)).toEqual([null, null, 'more']);
  expect(ttsRead).toHaveBeenCalledTimes(1);
});

test('direct TTS detail without list context checks only the first page', async () => {
  const tail = mobileTail();
  const methods = setup('#tts-usage/calls/detail/tts/next');
  await screen.findByText('调用记录不可用');
  tail.emit();
  expect((await link('查看调用明细')).getAttribute('href')).toBe('#tts-usage/calls');
  expect(methods.adminTtsUsage).toHaveBeenCalledTimes(1);
  expect(methods.adminAiUsageCalls).not.toHaveBeenCalled();
});

test('resumes the pending cursor after navigating to a loaded detail and discards a late result', async () => {
  const tail = mobileTail();
  const methods = setup('#tts-usage/calls');
  await screen.findByText('共 6 次调用');
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof methods.adminTtsUsage>>>();
  methods.adminTtsUsage.mockReturnValueOnce(pending.promise);
  await tail.more();
  await link('model/two · 章节分析 · 成功');
  fireEvent.click(await link('青川 · 结果未知'));
  await screen.findByText('t/103');
  await act(async () => pending.reject(new DOMException('Route changed', 'AbortError')));
  fireEvent.click(await link('返回'));
  await link('青川 · 成功');
  expect(screen.queryByRole('alert')).toBeNull();
  expect(cursors(methods.adminTtsUsage.mock.calls)).toEqual([null, 'second', 'second']);
  expect(cursors(methods.adminAiUsageCalls.mock.calls)).toEqual([null, 'ai-next']);
});

test('permission loss clears both ledgers, totals and the TTS detail lookup', async () => {
  const tail = mobileTail();
  const methods = setup('#tts-usage/calls');
  await screen.findByText('共 6 次调用');
  methods.adminTtsUsage.mockRejectedValueOnce(new ApiError(403, 'forbidden'));
  await tail.more();
  await screen.findByText('0 Token · 0 字符');
  expect(screen.queryByText(/model\/one|青川/)).toBeNull();
  window.location.hash = '#tts-usage/calls/detail/tts/t%2F103';
  await screen.findByText('调用记录不可用');
  expect(screen.queryByText('t/103')).toBeNull();
});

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

test('shows recorded diagnostics when HTTP 200 returns invalid audio', async () => {
  setup('#tts-usage/calls/tts/same%2Fid', analysis, {
    ...attempt, error: 'invalid_output', upstream_status: 200, latency_ms: 1234,
    failure_scope: 'provider', failure_detail: 'wave_header',
  });
  fireEvent.click(await link('青川 · 结果未知'));
  await screen.findByText('请求可能已经计费，请核对供应商读数。');
  const fields = {
    'HTTP 状态': '200', '耗时': '1,234 ms', '失败范围': '语音供应商',
    '具体原因': 'WAV 音频文件头无效', '错误码': 'invalid_output', '错误说明': '供应商返回了无效音频。',
  };
  for (const [label, value] of Object.entries(fields)) {
    expect(screen.getByText(label).nextElementSibling?.textContent).toBe(value);
  }
});

test.each([
  attempt,
  { ...attempt, finished_at: '2026-06-18T09:29:02+08:00', upstream_status: null,
    latency_ms: null, failure_scope: null, failure_detail: null },
])('leaves unrecorded TTS diagnostics blank for historical attempts (%#)', async (legacy) => {
  setup('#tts-usage/calls/tts/same%2Fid', analysis, legacy);
  fireEvent.click(await link('青川 · 结果未知'));
  await screen.findByText('调用详情');
  for (const label of ['HTTP 状态', '耗时', '失败范围', '具体原因']) {
    expect(screen.getByText(label).nextElementSibling?.textContent).toBe('—');
  }
  expect(screen.getByText('错误码').nextElementSibling?.textContent).toBe('timeout');
  expect(screen.getByText('供应商响应超时。')).toBeTruthy();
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
  expect(methods.adminAiUsageCalls.mock.calls.at(-1)![0].get('cursor')).toBe('ai-next');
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

test('shows a removed plugin without inventing a legacy operation and clears TTS filters', async () => {
  const methods = setup('#tts-usage/calls', { ...analysis, id: 'request:88', source: 'plugin',
    plugin_id: 'sample-retired', operation: null, job_id: null, book_id: null, chapter_id: null });
  await screen.findByText('共 6 次调用');
  select('状态', 'value:uncertain');
  select('来源', 'value:plugin');
  fireEvent.click(await link('model/one · 插件 · sample-retired · 成功'));
  expect(Object.fromEntries(methods.adminAiUsageCalls.mock.calls.at(-1)![0])).toEqual({ month, limit: '25', source: 'plugin' });
  await screen.findByText('未记录');
  expect(screen.getByText('sample-retired')).toBeTruthy();
});

test('labels and filters character brief calls and shows the label in details', async () => {
  const brief = { ...analysis, id: 'request:102', source: 'character_brief' as const,
    job_id: null, chapter_id: null, calls: 1, granularity: 'call' as const };
  const methods = setup('#tts-usage/calls', brief);
  await screen.findByText('共 6 次调用');
  select('来源', 'value:character_brief');
  fireEvent.click(await link('model/one · 人物简报 · 成功'));
  expect(Object.fromEntries(methods.adminAiUsageCalls.mock.calls.at(-1)![0])).toEqual({ month, limit: '25', source: 'character_brief' });
  await screen.findByText('调用详情');
  expect(screen.getByText('人物简报')).toBeTruthy();
});

test('filters plugin calls by host metadata, paginates AI calls and displays the recorded origin', async () => {
  const plugin = { ...analysis, id: 'request:101', source: 'plugin' as const, plugin_id: 'sample-alpha',
    operation: 'POST translate', job_id: null, book_id: null, chapter_id: null, calls: 1, granularity: 'call' as const };
  const methods = setup('#tts-usage/calls/ai/same%2Fid', plugin);
  const query = () => Object.fromEntries(methods.adminAiUsageCalls.mock.calls.at(-1)![0]);
  await link('model/one · 插件 · sample-alpha · POST translate · 成功');
  select('来源', 'value:plugin');
  select('状态', 'value:succeeded');
  fireEvent.change(screen.getByLabelText('插件 ID'), { target: { value: plugin.plugin_id } });
  fireEvent.change(screen.getByLabelText('操作'), { target: { value: plugin.operation } });
  fireEvent.click(screen.getByText('筛选插件调用'));
  const expected = { month, limit: '25', account_id: id, source: 'plugin', status: 'succeeded',
    plugin_id: plugin.plugin_id, operation: plugin.operation };
  await waitFor(() => expect(query()).toEqual(expected));
  fireEvent.click(await link('model/one · 插件 · sample-alpha · POST translate · 成功'));
  await screen.findByText('调用详情');
  expect(screen.getByText(plugin.plugin_id)).toBeTruthy();
  expect(screen.getByText(plugin.operation)).toBeTruthy();
  fireEvent.click(await link('返回'));
  fireEvent.click(await screen.findByText('下一页'));
  await link('model/two · 插件 · sample-alpha · POST translate · 成功');
  expect(query()).toEqual({ ...expected, cursor: 'ai-next' });
  select('来源', 'value:connection_test');
  await waitFor(() => expect(query()).toEqual({ month, limit: '25', account_id: id, source: 'connection_test', status: 'succeeded' }));
  expect(methods.adminTtsUsage).not.toHaveBeenCalled();
});
