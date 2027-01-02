import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { AdminAudioJobs } from '@/components/privateBookshelf/AdminAudioJobs';
import { ApiError, type AdminBook, type PrivateBookshelfApi } from '@/services/privateBookshelf';

const book = { id: 'book/1', title: '雾港来信', enabled: true, content_version: 1 } as AdminBook;
const directory = {
  content_version: 1, cast_revision_id: 'cast', total_chapters: 5, per_page: 32,
  chapters: ['序幕', '来信', '旧港', '风暴', '归来'].map((title, index) => ({ title, chapter_ordinal: index + 1 })),
};
const audioJob = {
  book_id: book.id, id: 'job/1', content_version: 1, status: 'failed', error: 'timeout', actions: ['retry', 'cancel'],
  chapter_start: 1, chapter_end: 4, selection: { kind: 'range', start: 1, end: 4 }, regeneration: {},
  progress: { chapters_total: 4, chapters_completed: 1, current_chapter_ordinal: 3, segments_total: 7, segments_completed: 3 },
};
function detail(job = {}, extra = {}) {
  const adminAudioJob = vi.fn(async () => ({ ...audioJob, ...job }));
  const adminAudioJobAction = vi.fn(async () => audioJob);
  const list = vi.fn(async () => directory);
  const api = { adminAudioJob, adminAudioJobAction, adminChapterMedia: { list }, ...extra } as unknown as PrivateBookshelfApi;
  render(<AdminAudioJobs api={api} books={[book]} initialBookId={book.id} jobId={audioJob.id} />);
  return { adminAudioJob, adminAudioJobAction, list };
}
afterEach(cleanup);

test('detail resolves real titles, follows the current chapter and retries once without a billing prompt', async () => {
  const { adminAudioJob, adminAudioJobAction } = detail({ dispatch_count: 7, max_dispatches_per_segment: 11, retry_count: 0 });
  expect(await screen.findByRole('link', { name: /查看源章节.*旧港/ })).toHaveProperty('hash', '#books/book%2F1/chapters/3/audio');
  expect(screen.getByRole('link', { name: '查看章节分析' })).toHaveProperty('hash', '#books/book%2F1/chapters/3/analysis');
  const region = screen.getByRole('region', { name: '任务详情' });
  expect(region.textContent).toContain('序幕 至 风暴 · 共 4 章');
  expect(region.textContent).not.toMatch(/派发|重试 0|job\/1|book\/1|供应商返回代码/);
  expect(screen.getByText('25%')).toBeTruthy();
  expect(screen.getByText('需处理')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '暂停任务' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '重试任务' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(region.textContent).not.toMatch(/重复扣费|核对供应商用量/);
  await waitFor(() => expect(adminAudioJob).toHaveBeenCalledTimes(2));
  expect(adminAudioJobAction).toHaveBeenCalledExactlyOnceWith(audioJob.id, 'retry');
});

test('a completed fill links to the first recording before secondary metadata and retains segment progress', async () => {
  detail({ regeneration: undefined, status: 'ready', actions: [], error: null,
    progress: { chapters_completed: 4, chapters_total: 4, segments_completed: 23, segments_total: 23 } });
  expect(await screen.findByRole('heading', { name: '补齐章节音频' })).toBeTruthy();
  const panel = screen.getByRole('region', { name: '任务详情' });
  const result = await screen.findByRole('link', { name: /播放章节录音.*序幕/ });
  expect(result).toHaveProperty('hash', '#books/book%2F1/chapters/1/audio');
  expect(panel.querySelector('a')).toBe(result);
  expect(screen.getByText('23 / 23 段')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '处理完成' })).toBeNull();
});

test('only matching inventory jobs explain retry from the current listening position', async () => {
  const adminTaskBooks = vi.fn(async () => ({ books: [{ book_id: book.id, content_version: 1,
    synthesis: { job_id: audioJob.id, automatic: true, kind: 'replenishment' } }] }));
  const { adminAudioJobAction } = detail({ regeneration: undefined }, { adminTaskBooks });
  expect(await screen.findByRole('heading', { name: '自动补货' })).toBeTruthy();
  expect(screen.getByText(/重试时按当前收听位置续补/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '重试任务' }));
  await waitFor(() => expect(adminAudioJobAction).toHaveBeenCalledExactlyOnceWith(audioJob.id, 'retry'));
});

test.each([[5, '自动重试 2 / 5 次'], [undefined, '已重试 2 次']] as const)('shows only the known retry information for limit %s', async (max_retries, message) => {
  detail({ retry_count: 2, max_retries, error: 'attempt_interrupted' });
  expect(await screen.findByText(message)).toBeTruthy();
  expect(screen.getByText('上次生成中断。')).toBeTruthy();
});

test('cancel requires a scoped confirmation and dismissing does not write', async () => {
  const { adminAudioJobAction } = detail();
  await screen.findByText('序幕 至 风暴 · 共 4 章');
  fireEvent.click(screen.getByRole('button', { name: '取消任务' }));
  const panel = within(await screen.findByRole('dialog', { name: '取消任务' }));
  expect(panel.getByText('重新生成音频 · 雾港来信')).toBeTruthy();
  expect(panel.getByText('序幕 至 风暴 · 共 4 章')).toBeTruthy();
  expect(panel.getByText(/保留已完成的分析和录音/)).toBeTruthy();
  fireEvent.click(panel.getByRole('button', { name: '返回详情' }));
  expect(adminAudioJobAction).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '取消任务' }));
  fireEvent.click(screen.getByRole('button', { name: '确认取消任务' }));
  await waitFor(() => expect(adminAudioJobAction).toHaveBeenCalledExactlyOnceWith(audioJob.id, 'cancel'));
});

test('sparse re-recordings show counts only and superseded history cannot be resubmitted', async () => {
  const { list } = detail({ status: 'superseded', error: 'cast_superseded', selection: { kind: 'recordings', count: 2 },
    chapter_start: undefined, chapter_end: undefined, progress: { ...audioJob.progress, chapters_total: 2 } });
  expect(await screen.findByText('已有录音 · 共 2 章')).toBeTruthy();
  expect(screen.queryByRole('link', { name: /源章节/ })).toBeNull();
  expect(screen.getByRole('link', { name: '人物与配音' })).toHaveProperty('hash', '#books/book%2F1/cast/tasks');
  expect(screen.queryByRole('button', { name: /重试|取消任务/ })).toBeNull();
  expect(document.body.textContent).not.toContain('段');
  expect(list).not.toHaveBeenCalled();
});

test('a mismatched task never exposes actions or chapter navigation', async () => {
  const { list } = detail({ book_id: 'another-book' });
  await screen.findByRole('alert');
  expect(screen.queryByRole('button', { name: '取消任务' })).toBeNull();
  expect(list).not.toHaveBeenCalled();
});

test('reading analysis links recover by book and job ID, honor server actions and avoid a fabricated chapter', async () => {
  const readingPlanAdmin = vi.fn(async () => ({ id: audioJob.id, book_id: book.id, status: 'paused', completed: 1, total: 3,
    model_id: 'private-model', retry_count: 0, actions: ['resume'] }));
  detail({}, { adminAudioJob: async () => { throw new ApiError(404, 'not found'); }, readingPlanAdmin });
  expect(await screen.findByRole('button', { name: '恢复任务' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: '取消任务' })).toBeNull();
  expect(screen.getByRole('link', { name: /查看书籍章节/ })).toHaveProperty('hash', '#books/book%2F1/chapters');
  expect(document.body.textContent).not.toMatch(/private-model|朗读补分析|已重试 0/);
  expect(readingPlanAdmin).toHaveBeenCalledWith(book.id, '/jobs/job%2F1', { cache: 'no-store' });
});

test.each([
  ['timeout', /供应商响应超时/],
  ['invalid_input', /无法朗读所选内容/],
  ['invalid_request', /合成服务未接受本次请求/],
  ['voice_unavailable', /当前配音音色不可用/],
  ['model_unavailable', /当前合成模型不可用/],
  ['dispatch_limit', /已达到生成次数上限/],
  ['private-provider-error', /任务暂时无法继续/],
])('explains %s without displaying raw codes or zero counters', async (error, message) => {
  detail({ error, actions: [], progress: { chapters_completed: 0, chapters_total: 0, segments_completed: 0, segments_total: 0 } });
  expect(await screen.findByText(message)).toBeTruthy();
  expect(screen.getByRole('region', { name: '任务详情' }).textContent).not.toMatch(/0 章|0 段|0%|private-provider-error/);
  expect(screen.queryByRole('progressbar')).toBeNull();
});

test('a running role re-recording names the role and shows the exact chapter and line being synthesized', async () => {
  const current = { character_id: 'lin-zhou', character_name: '林舟', chapter_ordinal: 23, chapter_title: '第二十三章 旧港',
    position: 5, source: 'text', text: '“你终于回来了。”', live: true, chapter_segments_remaining: 3, chapter_segments_total: 7 };
  detail({ status: 'running', error: null, actions: ['pause', 'cancel'], selection: { kind: 'recordings', count: 57 },
    regeneration: { character_id: 'lin-zhou', character_name: '林舟' }, current,
    progress: { chapters_total: 57, chapters_completed: 22, current_chapter_ordinal: 23, segments_total: 0, segments_completed: 0 } });
  expect(await screen.findByText('正在合成 林舟 · 第二十三章 旧港')).toBeTruthy();
  const list = within(screen.getByRole('region', { name: '任务详情' }).querySelector('dl')!);
  expect(list.getByText('重录角色').nextElementSibling?.textContent).toBe('林舟');
  expect(list.getByText('任务类型').nextElementSibling?.textContent).toBe('语音');
  expect(list.getByText('正在合成').nextElementSibling?.textContent).toBe('林舟 · 第二十三章 旧港 · 第 5 / 7 句“你终于回来了。”');
  expect(list.getByText('“你终于回来了。”')).toBeTruthy();
  expect(screen.getByText(/正在合成 林舟 · 第二十三章 旧港/)).toBeTruthy();
  expect(screen.getByRole('progressbar', { name: '任务进度' })).toHaveProperty('value', 22);
  expect(screen.getByText('22 / 57 章')).toBeTruthy();
});

test('a waiting role re-recording names the role and the next line instead of pretending to progress', async () => {
  const next = { character_id: null, character_name: '旁白', chapter_ordinal: 237, chapter_title: '第二百三十三章 海港',
    position: 72, source: 'text', text: '清晨的薄雾散去，码头上传来了钟声。', live: false, chapter_segments_remaining: 15, chapter_segments_total: 21 };
  detail({ status: 'waiting', error: 'capacity', actions: ['pause', 'cancel'], selection: { kind: 'recordings', count: 57 },
    diff_id: 'diff/1', regeneration: { character_id: null, character_name: '旁白' }, current: next,
    progress: { chapters_total: 57, chapters_completed: 25, current_chapter_ordinal: 237, segments_total: 993, segments_completed: 978 } });
  const list = within((await screen.findByRole('region', { name: '任务详情' })).querySelector('dl')!);
  expect(list.getByText('重录角色').nextElementSibling?.textContent).toBe('旁白');
  expect(list.getByText('下一段').nextElementSibling?.textContent).toBe('等待中 · 旁白 · 第二百三十三章 海港 · 第 7 / 21 句清晨的薄雾散去，码头上传来了钟声。');
  expect(screen.getByText('等待中 旁白 · 第二百三十三章 海港')).toBeTruthy();
  expect(screen.queryByText('正在合成')).toBeNull();
});

test('a paused role re-recording still names the role without a live line', async () => {
  detail({ status: 'paused', error: null, actions: ['resume', 'cancel'], selection: { kind: 'recordings', count: 4 },
    regeneration: { character_id: null, character_name: '旁白' }, current: undefined,
    progress: { chapters_total: 4, chapters_completed: 1, current_chapter_ordinal: 2, segments_total: 0, segments_completed: 0 } });
  const list = within((await screen.findByRole('region', { name: '任务详情' })).querySelector('dl')!);
  expect(list.getByText('重录角色').nextElementSibling?.textContent).toBe('旁白');
  expect(list.queryByText('正在合成')).toBeNull();
});
