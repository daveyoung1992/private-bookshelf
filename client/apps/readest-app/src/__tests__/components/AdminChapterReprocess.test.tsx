import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { AdminChapterReprocess } from '@/components/privateBookshelf/AdminChapterReprocess';
import { ApiError, type BookAudioPage, type PrivateBookshelfApi } from '@/services/privateBookshelf';
import type { ChapterReprocessPreview } from '@/services/privateBookshelf/readingPlanAdmin';

const bookId = 'book/1';
const titles = ['序言', '第341章 远航日', '灯塔来客', '逆风航行', '空房间', '旧信', '渡口', '晚班船', '旧船的名字', '风向', '潮水', '终章'];
const total = titles.length;
const inventory = { active: true, current: [8, 1], audio: [2, 9], analysis: [1, 2, 3, 8, 9], ready: [1, 3, 8, 9, 12] };
const running = { id: 'reprocess-1', status: 'running', start: 1, end: 1, mode: 'update', completed: 0, error: null };
type Scope = Parameters<PrivateBookshelfApi['previewChapterReprocess']>[1];

function preview(scope: Scope, override: Partial<ChapterReprocessPreview> = {}): ChapterReprocessPreview {
  return {
    chapters: Array.from({ length: scope.end - scope.start + 1 }, (_, index) => ({
      ordinal: scope.start + index, ai_chars: scope.mode === 'audio' ? 0 : 100, conflict: false,
      ...(scope.mode !== 'analysis' && { chars: scope.force ? 90 : 20, reuse: scope.force ? 0 : 4, replace: 1, missing: 0,
        estimates: [{ unit: '字符', min: 20, max: 90, incomplete: false }], unknown_estimates: 0 }),
    })),
    missing: [], unknown_usage: scope.mode !== 'audio', expires_at: Date.now() + 60_000, ...override,
  };
}

function setup() {
  const list = vi.fn<PrivateBookshelfApi['adminChapterMedia']['list']>(async (_id, query = {}): Promise<BookAudioPage> => {
    const { page = 1, per_page = 32, q = '' } = query;
    const normalized = (text: string) => text.normalize('NFKC').replace(/\s+/g, '').toLowerCase();
    const matches = titles.map((title, index) => ({ chapter_ordinal: index + 1, title,
      segments: 1, expected_segments: 1, bytes: 100, status: 'complete' as const }))
      .filter(({ title }) => normalized(title).includes(normalized(q)));
    return { total_chapters: total, chapters: matches.slice((page - 1) * per_page, page * per_page), filtered_total: matches.length,
      page, per_page, content_version: 1, analysis_base: '1:snapshot', cast_revision_id: 'cast' };
  });
  const methods = {
    adminChapterMedia: { list },
    adminStartAiJob: vi.fn(async () => ({ id: 'analysis/1' })),
    adminAiJobs: vi.fn(async () => []),
    adminAiSettings: vi.fn(async () => ({ models: [{ enabled: true, active: true }] })),
    getAnalysisInventory: vi.fn<PrivateBookshelfApi['getAnalysisInventory']>(async () => inventory),
    getChapterReprocess: vi.fn<PrivateBookshelfApi['getChapterReprocess']>(async () => null),
    previewChapterReprocess: vi.fn<PrivateBookshelfApi['previewChapterReprocess']>(async (_id, input) => preview(input)),
    startChapterReprocess: vi.fn<PrivateBookshelfApi['startChapterReprocess']>(async (_id, input) => ({
      ...running, start: input.start, end: input.end, mode: input.mode,
    })),
  };
  return { methods, api: methods as unknown as PrivateBookshelfApi };
}

const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const nextLabel = '下一步，核对范围';
const submitLabel = /^确认(?:重新分析 \d+ 章|分析 \d+ 章|录制 \d+ 章|更新音频)$/;
function target(start: number, end: number, mode = 'missing') {
  return { target: { book_id: bookId, analysis_base: '1:snapshot', ranges: [{ start, end }] }, mode, request_id: expect.any(String) };
}
const submit = () => screen.getByRole('button', { name: submitLabel });
const next = () => screen.getByRole('button', { name: nextLabel });
const confirmLabel = '我已核对范围和用量，确认可能产生的费用';
async function open(name = '分析或录制章节') {
  click(name);
  const dialog = await screen.findByRole('dialog', { name: name === '重新分析' ? '分析章节' : name });
  if (name !== '更新音频') await waitFor(() => expect(next()).toHaveProperty('disabled', false));
  return dialog;
}
async function reviewRange() {
  await waitFor(() => expect(next()).toHaveProperty('disabled', false));
  fireEvent.click(next());
}
async function expectReadyToSubmit() {
  await waitFor(() => expect(submit()).toHaveProperty('disabled', false));
  expect(screen.queryByRole('checkbox', { name: confirmLabel })).toBeNull();
}

afterEach(async () => {
  cleanup();
  vi.useRealTimers();
  // Headless UI restores focus and the dialog removes its same-URL history entry on close.
  await new Promise((resolve) => setTimeout(resolve, 20));
});

test('legacy entry shows inventory targets and task range using original titles, counting only ready analysis', async () => {
  const { methods, api } = setup();
  methods.getChapterReprocess.mockResolvedValue({ ...running, start: 2, end: 4 });
  render(<AdminChapterReprocess api={api} bookId={bookId} total={total} />);
  expect(await screen.findByText('当前章 序言、晚班船')).toBeTruthy();
  expect(screen.getByText('音频目标 第341章 远航日、旧船的名字 · 分析目标 序言、第341章 远航日、灯塔来客、晚班船 等 5 章')).toBeTruthy();
  expect(screen.getByText('目标内分析已就绪 4 / 5 章 · 缺口 第341章 远航日')).toBeTruthy();
  expect(screen.getByText('全书分析已就绪 5 / 12 章')).toBeTruthy();
  expect(await screen.findByText('重新分析并更新音频 · 第341章 远航日 至 逆风航行')).toBeTruthy();
  expect(methods.getAnalysisInventory).toHaveBeenCalledWith(bookId);
  expect(methods.getChapterReprocess).toHaveBeenCalledWith(bookId);
  expect(methods.startChapterReprocess).not.toHaveBeenCalled();
  expect(screen.queryByText(/第 2[–章]/)).toBeNull();
});

test('whole-book confirmation shows only the summary, keeps the range on return, and submits once after fresh consent', async () => {
  const { methods, api } = setup();
  render(<AdminChapterReprocess api={api} bookId={bookId} total={total} />);
  const dialog = await open();
  expect(screen.getByLabelText('操作')).toHaveProperty('value', 'update');
  expect(screen.queryByRole('button', { name: submitLabel })).toBeNull();
  click('全书');
  expect(await within(dialog).findByText('至 终章')).toBeTruthy();
  fireEvent.click(screen.getByLabelText('完整录制每一章'));
  await reviewRange();
  await expectReadyToSubmit();
  expect(screen.getByText('全书 · 共 12 章')).toBeTruthy();
  expect(screen.getByText('预计 AI 字符数 1,200')).toBeTruthy();
  expect(screen.queryByRole('button', { name: nextLabel })).toBeNull();
  expect(screen.queryByRole('button', { name: '全书' })).toBeNull();
  expect(screen.queryByLabelText('操作')).toBeNull();
  expect(methods.previewChapterReprocess).toHaveBeenLastCalledWith(bookId, { start: 1, end: 12, mode: 'update', force: true });
  expect(methods.startChapterReprocess).not.toHaveBeenCalled();
  click('修改范围');
  expect(screen.getByRole('button', { name: '全书', pressed: true })).toBeTruthy();
  fireEvent.change(screen.getByLabelText('操作'), { target: { value: 'analysis' } });
  expect(screen.queryByLabelText('完整录制每一章')).toBeNull();
  expect(screen.queryByText(/预计 AI 字符数/)).toBeNull();
  expect(screen.queryByLabelText(confirmLabel)).toBeNull();
  await reviewRange();
  await expectReadyToSubmit();
  const button = submit();
  fireEvent.click(button);
  fireEvent.click(button);
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(methods.adminStartAiJob).toHaveBeenCalledExactlyOnceWith(target(1, 12));
  expect(methods.startChapterReprocess).not.toHaveBeenCalled();
});

test.each([
  ['analysis', '重新分析', 'analysis', false, '确认分析 1 章'],
  ['audio', '重新生成音频', 'audio', true, '确认录制 1 章'],
  ['update', '更新音频', 'audio', false, '确认更新音频'],
] as const)('chapter action %s uses the operation-specific copy and selected chapter', async (action, label, mode, force, confirm) => {
  const { methods, api } = setup();
  const workspace = { api, bookId, book: { title: '海上书简' }, total, initialOrdinal: 2, action };
  render(<AdminChapterReprocess {...workspace} />);
  expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual([label]);
  const dialog = await open(label);
  expect(await within(dialog).findByText('《海上书简》 · 第341章 远航日')).toBeTruthy();
  expect(screen.queryByLabelText('操作')).toBeNull();
  expect(screen.queryByLabelText('完整录制每一章')).toBeNull();
  expect(methods.getAnalysisInventory).not.toHaveBeenCalled();
  if (action === 'update') {
    expect(screen.queryByRole('group', { name: '章节范围' })).toBeNull();
    expect(screen.queryByRole('button', { name: '修改范围' })).toBeNull();
    expect(screen.getByText('按最新分析只重录有变化的片段。不再调用 AI。')).toBeTruthy();
  } else {
    expect(within(dialog).getByText('本章 · 共 1 章')).toBeTruthy();
    expect(methods.previewChapterReprocess).not.toHaveBeenCalled();
    await reviewRange();
  }
  await expectReadyToSubmit();
  if (action !== 'analysis') {
    expect(screen.queryByText(/预计 AI 字符数/)).toBeNull();
    expect(screen.getByText(`预计合成 ${force ? 90 : 20} 字符`)).toBeTruthy();
  } else {
    expect(screen.getByText('仅补缺，保留现有录音，不更新音频。')).toBeTruthy();
  }
  expect(dialog.textContent).not.toMatch(/预览|重处理/);
  expect(methods.startChapterReprocess).not.toHaveBeenCalled();
  click(confirm);
  expect(methods.previewChapterReprocess).toHaveBeenCalledExactlyOnceWith(bookId, { start: 2, end: 2, mode, force });
  if (mode === 'analysis') {
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(methods.adminStartAiJob).toHaveBeenCalledExactlyOnceWith(target(2, 2));
    expect(methods.startChapterReprocess).not.toHaveBeenCalled();
  } else {
    expect(await screen.findByText('已提交音频任务。')).toBeTruthy();
    expect(methods.startChapterReprocess).toHaveBeenCalledExactlyOnceWith(bookId, { start: 2, end: 2, mode, force, confirm: true });
  }
});

test('analysis can explicitly include audio changes, and a changed scope needs a fresh confirmation', async () => {
  const { methods, api } = setup();
  render(<AdminChapterReprocess api={api} bookId={bookId} total={total} initialOrdinal={2} action='analysis' />);
  await open('重新分析');
  await reviewRange();
  await expectReadyToSubmit();
  click('修改范围');
  fireEvent.click(screen.getByRole('checkbox', { name: '同时更新受影响的音频' }));
  expect(screen.getByText('分析和语音合成可能消耗额度。')).toBeTruthy();
  await reviewRange();
  expect(screen.queryByRole('checkbox', { name: '同时更新受影响的音频' })).toBeNull();
  await expectReadyToSubmit();
  expect(screen.getByText('重新分析，只重录有变化的片段。')).toBeTruthy();
  expect(screen.getByText(/分析后如需超出已确认范围的合成，将重新请求确认/)).toBeTruthy();
  expect(methods.previewChapterReprocess).toHaveBeenLastCalledWith(bookId, { start: 2, end: 2, mode: 'update', force: false });
  click('确认分析 1 章');
  await screen.findByText('已提交分析和音频更新任务。');
  expect(methods.startChapterReprocess).toHaveBeenCalledExactlyOnceWith(bookId, { start: 2, end: 2, mode: 'update', force: false, confirm: true });
});

test('conflicting submit reads the latest task without automatically resending and displays the failure reason', async () => {
  const { methods, api } = setup();
  methods.getChapterReprocess.mockResolvedValueOnce(null).mockResolvedValue({ ...running, status: 'waiting' });
  methods.startChapterReprocess.mockRejectedValueOnce(new ApiError(409, 'conflict', 'active_job_exists'));
  render(<AdminChapterReprocess api={api} bookId={bookId} total={total} initialOrdinal={1} action='audio' />);
  await open('重新生成音频');
  await reviewRange();
  await expectReadyToSubmit();
  fireEvent.click(submit());
  expect(await screen.findByText(/这本书已有进行中的任务/)).toBeTruthy();
  expect(await screen.findByText('等待处理')).toBeTruthy();
  expect(submit()).toHaveProperty('disabled', true);
  expect(methods.getChapterReprocess).toHaveBeenCalledTimes(2);
  expect(methods.startChapterReprocess).toHaveBeenCalledTimes(1);
  methods.getChapterReprocess.mockResolvedValue({ ...running, status: 'failed', error: 'quota_exceeded' });
  click('重新读取任务');
  expect(await screen.findByText(/供应商额度已用完/)).toBeTruthy();
  expect(methods.startChapterReprocess).toHaveBeenCalledTimes(1);
});

test('first analysis submits just this chapter despite overlapping audio and Back returns to its analysis', async () => {
  const { methods, api } = setup();
  const origin = '#books/book%2F1/chapters/1/analysis';
  window.history.replaceState(null, '', origin);
  methods.getChapterReprocess.mockResolvedValue(running);
  methods.previewChapterReprocess.mockImplementationOnce(async (_id, scope) => preview(scope, { missing: [1],
    chapters: [{ ordinal: 1, ai_chars: 50, conflict: true }] }));
  render(<AdminChapterReprocess api={api} bookId={bookId} total={total} book={{ title: '海上书简' }} initialOrdinal={1} action='analysis' />);
  await open('重新分析');
  await reviewRange();
  await expectReadyToSubmit();
  expect(screen.getByText('首次分析 1 章')).toBeTruthy();
  expect(screen.getByText(/预计 AI 字符数 50/)).toBeTruthy();
  expect(methods.previewChapterReprocess).toHaveBeenCalledExactlyOnceWith(bookId, { start: 1, end: 1, mode: 'analysis', force: false });
  fireEvent.click(submit());
  await waitFor(() => expect(window.location.hash).toBe('#tasks/detail/ai%3Aanalysis%2F1'));
  await act(async () => window.history.back());
  await waitFor(() => expect(window.location.hash).toBe(origin));
  expect(window.history.state?.pbsChapterDialog).toBeFalsy();
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(methods.adminStartAiJob).toHaveBeenCalledExactlyOnceWith(target(1, 1));
  expect(methods.startChapterReprocess).not.toHaveBeenCalled();
});

test('a mixed range identifies gaps and can be narrowed to one analyzed chapter without starting a whole book job', async () => {
  const { methods, api } = setup();
  methods.previewChapterReprocess.mockImplementationOnce(async (_id, scope) => preview(scope, { missing: [3, 5] }));
  render(<AdminChapterReprocess api={api} bookId={bookId} total={total} initialOrdinal={2} action='analysis' />);
  await open('重新分析');
  click('连续章节');
  click('5 章');
  await reviewRange();
  expect(await screen.findByText('选中 5 章 · 可复用 3 章 · 需分析 2 章')).toBeTruthy();
  expect(screen.getByText(/预计 AI 字符数 200/)).toBeTruthy();
  await expectReadyToSubmit();
  click('修改范围');
  click('本章');
  fireEvent.click(screen.getByRole('checkbox', { name: '重新分析已有结果的章节' }));
  await reviewRange();
  await expectReadyToSubmit();
  expect(screen.queryByRole('link', { name: '前往全书分析' })).toBeNull();
  fireEvent.click(submit());
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(methods.adminStartAiJob).toHaveBeenCalledExactlyOnceWith(target(2, 2, 'rebuild'));
  expect(methods.startChapterReprocess).not.toHaveBeenCalled();
});

test('a whole-book selection with missing chapters shows every missing ordinal and expires on content change', async () => {
  const { methods, api } = setup();
  const missing = Array.from({ length: total }, (_, i) => i + 1);
  methods.previewChapterReprocess.mockImplementationOnce(async (_id, scope) => preview(scope, { missing }));
  const props = { api, bookId, total, initialOrdinal: 1, action: 'analysis' as const };
  const view = render(<AdminChapterReprocess {...props} book={{ title: '书简', content_version: 1 }} />);
  await open('重新分析');
  click('全书');
  await reviewRange();
  await expectReadyToSubmit();
  fireEvent.click(screen.getByText('查看全部未分析章节的目录序号'));
  expect(screen.getByText(missing.join('、'))).toBeTruthy();
  view.rerender(<AdminChapterReprocess {...props} book={{ title: '书简', content_version: 2 }} />);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(methods.startChapterReprocess).not.toHaveBeenCalled();
  expect(methods.adminStartAiJob).not.toHaveBeenCalled();
});

test('stale analysis confirmation never falls back to a book job', async () => {
  const { methods, api } = setup();
  methods.adminStartAiJob.mockRejectedValueOnce(new ApiError(409, 'stale', 'book_changed'));
  render(<AdminChapterReprocess api={api} bookId={bookId} total={total} initialOrdinal={2} action='analysis' />);
  await open('重新分析');
  await reviewRange();
  await expectReadyToSubmit();
  fireEvent.click(submit());
  expect(await screen.findByText('正文已更新，请刷新。')).toBeTruthy();
  expect(screen.queryByRole('button', { name: submitLabel })).toBeNull();
  expect(methods.startChapterReprocess).not.toHaveBeenCalled();
  expect(methods.adminStartAiJob).toHaveBeenCalledExactlyOnceWith(target(2, 2));
});

test('shows missing and conflicting chapter titles and discards stale estimates after returning to edit the range', async () => {
  const { methods, api } = setup();
  const pending = Promise.withResolvers<ChapterReprocessPreview>();
  methods.previewChapterReprocess.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(preview({ start: 1, end: 12, mode: 'update', force: false }, {
    chapters: Array.from({ length: total }, (_, index) => ({ ordinal: index + 1, ai_chars: 100, conflict: index === 0 })),
    missing: [2], unknown_usage: true,
  }));
  render(<AdminChapterReprocess api={api} bookId={bookId} total={total} />);
  await open();
  await reviewRange();
  expect(screen.getByText('正在核对用量…')).toBeTruthy();
  expect(submit()).toHaveProperty('disabled', true);
  click('修改范围');
  click('全书');
  await reviewRange();
  expect(await screen.findByText(/未完成的任务：序言/)).toBeTruthy();
  expect(await screen.findByText(/其中 1 章将首次分析/)).toBeTruthy();
  await act(async () => pending.resolve(preview({ start: 1, end: 1, mode: 'update', force: false })));
  expect(screen.getByText('预计 AI 字符数 1,200')).toBeTruthy();
  expect(screen.queryByLabelText(confirmLabel)).toBeNull();
  expect(submit()).toHaveProperty('disabled', true);
  expect(methods.startChapterReprocess).not.toHaveBeenCalled();
});

test('expired and stale confirmations require fresh estimates and consent for audio updates', async () => {
  const { methods, api } = setup();
  methods.previewChapterReprocess.mockResolvedValueOnce(preview({ start: 2, end: 2, mode: 'audio', force: false }, { expires_at: Date.now() - 1 }));
  methods.startChapterReprocess.mockRejectedValueOnce(new ApiError(409, 'conflict', 'diff_stale'));
  render(<AdminChapterReprocess api={api} bookId={bookId} total={total} initialOrdinal={2} action='update' />);
  await open('更新音频');
  expect(await screen.findByText('用量信息已过期，请重新核对并确认。')).toBeTruthy();
  expect(submit()).toHaveProperty('disabled', true);
  click('重新核对用量');
  await expectReadyToSubmit();
  click('确认更新音频');
  expect(await screen.findByText(/范围、分析或配音已变化/)).toBeTruthy();
  expect(submit()).toHaveProperty('disabled', true);
  expect(methods.startChapterReprocess).toHaveBeenCalledTimes(1);
  click('重新核对用量');
  await expectReadyToSubmit();
  click('确认更新音频');
  await screen.findByText('已提交音频任务。');
  expect(methods.startChapterReprocess).toHaveBeenCalledTimes(2);
});

test('an estimate that expires after consent still blocks the final click', async () => {
  const { methods, api } = setup();
  const expiresAt = Date.now() + 60_000;
  methods.previewChapterReprocess.mockImplementationOnce(async (_id, scope) => preview(scope, { expires_at: expiresAt }));
  render(<AdminChapterReprocess api={api} bookId={bookId} total={total} action='audio' initialOrdinal={2} />);
  await open('重新生成音频');
  await reviewRange();
  await expectReadyToSubmit();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(expiresAt + 1);
  try {
    click('确认录制 1 章');
    expect(submit()).toHaveProperty('disabled', true);
    expect(screen.getByText('用量信息已过期，请重新核对并确认。')).toBeTruthy();
    expect(methods.startChapterReprocess).not.toHaveBeenCalled();
  } finally {
    clock.mockRestore();
  }
});

test('unknown submit plus failed status read blocks a fresh check until status is known', async () => {
  const { methods, api } = setup();
  methods.getChapterReprocess.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('offline')).mockResolvedValue(null);
  methods.startChapterReprocess.mockRejectedValueOnce(new Error('connection lost'));
  render(<AdminChapterReprocess api={api} bookId={bookId} total={total} action='audio' initialOrdinal={2} />);
  await open('重新生成音频');
  await reviewRange();
  await expectReadyToSubmit();
  fireEvent.click(submit());
  expect(await screen.findByText(/提交结果暂不明确/)).toBeTruthy();
  const recheck = screen.getByRole('button', { name: '重新核对用量' });
  expect(recheck).toHaveProperty('disabled', true);
  expect(submit()).toHaveProperty('disabled', true);
  click('重新读取任务');
  await waitFor(() => expect(recheck).toHaveProperty('disabled', false));
  expect(methods.startChapterReprocess).toHaveBeenCalledTimes(1);
});

test('a failed title read blocks the next step and can be retried without fabricating a chapter label', async () => {
  const { methods, api } = setup();
  methods.adminChapterMedia.list.mockRejectedValueOnce(new Error('offline'));
  render(<AdminChapterReprocess api={api} bookId={bookId} total={total} initialOrdinal={2} action='analysis' />);
  click('重新分析');
  expect(await screen.findByText('暂时无法读取章名，请重新读取。')).toBeTruthy();
  expect(next()).toHaveProperty('disabled', true);
  expect(screen.queryByText('第 2 章')).toBeNull();
  click('重试读取章名');
  await waitFor(() => expect(next()).toHaveProperty('disabled', false));
  expect(within(screen.getByRole('group', { name: '章节范围' })).getByText('第341章 远航日')).toBeTruthy();
  expect(methods.previewChapterReprocess).not.toHaveBeenCalled();
  expect(methods.startChapterReprocess).not.toHaveBeenCalled();
});

test('unknown or unavailable casting and authorization block confirmation with accessible resolution links', async () => {
  const { methods, api } = setup();
  methods.previewChapterReprocess.mockResolvedValueOnce({ chapters: [{ ordinal: 2, ai_chars: 0, conflict: false }], missing: [], unknown_usage: true });
  methods.previewChapterReprocess.mockRejectedValueOnce(new ApiError(403, 'forbidden', 'book_not_authorized'));
  render(<AdminChapterReprocess api={api} bookId={bookId} total={total} initialOrdinal={2} action='audio' />);
  await open('重新生成音频');
  await reviewRange();
  expect(await screen.findByRole('link', { name: '人物与配音' })).toBeTruthy();
  expect(submit()).toHaveProperty('disabled', true);
  const recheck = screen.getByRole('button', { name: '重新核对用量' });
  await waitFor(() => expect(recheck).toHaveProperty('disabled', false));
  fireEvent.click(recheck);
  expect(await screen.findByText(/本书尚未获得分析授权/)).toBeTruthy();
  expect(screen.getByRole('link', { name: '分析设置' }).getAttribute('href')).toBe('#analysis-settings');
  expect(submit()).toHaveProperty('disabled', true);
  expect(methods.startChapterReprocess).not.toHaveBeenCalled();
});

test('system Back closes the picker, returns from review to the selected range, and finally closes without a write', async () => {
  const { methods, api } = setup();
  render(<AdminChapterReprocess api={api} bookId={bookId} total={total} initialOrdinal={2} action='analysis' />);
  const dialog = await open('重新分析');
  await waitFor(() => expect(window.history.state?.pbsChapterDialog).toBeTruthy());
  const outer = window.history.state.pbsChapterDialog;
  fireEvent.click(within(dialog).getByRole('button', { name: '连续章节' }));
  fireEvent.click(within(dialog).getByRole('button', { name: /选择起始章节：/ }));
  await screen.findByRole('dialog', { name: '选择起始章节' });
  await waitFor(() => expect(window.history.state?.pbsChapterDialog).not.toBe(outer));
  await act(async () => window.history.back());
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '选择起始章节' })).toBeNull());
  expect(screen.getByRole('dialog', { name: '分析章节' })).toBeTruthy();
  expect(window.history.state?.pbsChapterDialog).toBe(outer);
  await reviewRange();
  await expectReadyToSubmit();
  await act(async () => window.history.back());
  await screen.findByRole('button', { name: nextLabel });
  expect(screen.getByRole('button', { name: '连续章节', pressed: true })).toBeTruthy();
  expect(screen.queryByLabelText(confirmLabel)).toBeNull();
  expect(window.history.state?.pbsChapterDialog).toBe(outer);
  await act(async () => window.history.back());
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(methods.startChapterReprocess).not.toHaveBeenCalled();
});

test('polls real tasks, notifies completion once and stops polling after unmount', async () => {
  vi.useFakeTimers();
  const { methods, api } = setup();
  const onComplete = vi.fn();
  methods.getChapterReprocess.mockResolvedValue(running);
  const view = render(<AdminChapterReprocess api={api} bookId={bookId} total={total} onComplete={onComplete} />);
  await act(async () => {});
  await act(() => vi.advanceTimersByTimeAsync(5000));
  expect(methods.getAnalysisInventory).toHaveBeenCalledTimes(2);
  expect(methods.getChapterReprocess).toHaveBeenCalledTimes(2);
  methods.getChapterReprocess.mockResolvedValue({ ...running, status: 'ready', completed: 1 });
  await act(() => vi.advanceTimersByTimeAsync(5000));
  expect(onComplete).toHaveBeenCalledTimes(1);
  expect(screen.getByText('1 / 1 章已处理')).toBeTruthy();
  view.unmount();
  await act(() => vi.advanceTimersByTimeAsync(10000));
  expect(methods.getAnalysisInventory).toHaveBeenCalledTimes(3);
  expect(methods.getChapterReprocess).toHaveBeenCalledTimes(3);
});

test('changing chapters closes the dialog and ignores pending estimates from the previous chapter', async () => {
  const { methods, api } = setup();
  const pending = Promise.withResolvers<ChapterReprocessPreview>();
  methods.previewChapterReprocess.mockReturnValueOnce(pending.promise);
  const view = render(<AdminChapterReprocess api={api} bookId={bookId} total={total} initialOrdinal={2} action='analysis' />);
  await open('重新分析');
  await reviewRange();
  view.rerender(<AdminChapterReprocess api={api} bookId={bookId} total={total} initialOrdinal={4} action='analysis' />);
  await act(async () => pending.resolve(preview({ start: 2, end: 2, mode: 'analysis', force: false })));
  expect(screen.queryByRole('dialog')).toBeNull();
  await open('重新分析');
  expect(within(screen.getByRole('group', { name: '章节范围' })).getByText('逆风航行')).toBeTruthy();
  expect(screen.queryByLabelText(confirmLabel)).toBeNull();
  expect(methods.startChapterReprocess).not.toHaveBeenCalled();
});
