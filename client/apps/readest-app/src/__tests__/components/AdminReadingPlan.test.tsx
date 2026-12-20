import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { AdminReadingPlan } from '@/components/privateBookshelf/AdminReadingPlan';
import { ApiError, type PrivateBookshelfApi } from '@/services/privateBookshelf';
import type { ReadingPlanPage, ReadingPlanPart } from '@/services/privateBookshelf/readingPlanAdmin';

const bookId = 'book/1';
const titles = ['雨夜', '雾港', '灯下'];
const base = { content_version: 4, content_hash: 'hash', analysis_revision_id: null,
  cast_revision_id: 'cast-1', dictionary_revision_id: null };
const mark = { start: 23, end: 25, original: '银行', pinyin: ['yin2', 'hang2'], replacement: null };
const part: ReadingPlanPart = { position: 0, source: 'text', start: 18, end: 26, text: '甲𠀀\r\n银行。',
  character_id: 'hero', pronunciations: [], unresolved_count: 1, expression: { volume: 'soft' } };

function fixture(parts = [part]) {
  const page: ReadingPlanPage = { ...base, chapter_ordinal: 2, chapter_count: 3, generation: 7, draft_id: null,
    analysis_pending_audio: true, review_digest: 'review-secret', plan_revision_id: 'plan-secret', manifest_id: 'manifest-secret',
    rollback: { plan_revision_id: 'previous', manifest_id: null }, status: 'ready', total: parts.length, offset: 0, limit: 50, parts };
  const diff = { diff_id: 'diff-1', expires_at: Date.now() + 60_000, estimated_chars: 31, unresolved_count: 1,
    chapters: [{ chapter_ordinal: 2, reuse: 5, missing: 2, replace: 3, retire: 4, chars: 31,
      estimates: [{ unit: '积分', min: 1, max: 2, incomplete: false }], unknown_estimates: 1 }] };
  const readingPlanAdmin = vi.fn(async (_book: string, tail: string, init?: RequestInit,
    query?: Record<string, string>): Promise<unknown> => {
    switch (tail) {
      case '': return { ...page, chapter_ordinal: Number(query?.['chapter_ordinal']), offset: Number(query?.['offset']) };
      case '/annotations': {
        page.draft_id = 'draft-1';
        return { draft_id: page.draft_id, affected_chapters: [1, 2] };
      }
      case '/diff': return diff;
      case '/apply': return { job_id: 'audio/1' };
      default: throw new Error(`Unexpected request ${tail} ${init?.method}`);
    }
  });
  const list = vi.fn(async () => ({ chapters: titles.map((title, i) => ({ chapter_ordinal: i + 1, title })),
    content_version: 4, total_chapters: titles.length, per_page: 32 }));
  const api = { readingPlanAdmin, adminChapterMedia: { list },
    adminBookCast: vi.fn(async () => ({ characters: [{ id: 'hero', name: '林舟' }] })),
  } as unknown as PrivateBookshelfApi;
  function writes(path: string) {
    return readingPlanAdmin.mock.calls.filter(([, tail]) => tail === path)
      .map(([id, , init]) => ({ id, method: init?.method, body: JSON.parse(String(init?.body)) }));
  }
  const reads = () => readingPlanAdmin.mock.calls.filter(([, tail]) => tail === '');
  return { api, readingPlanAdmin, reads, list, writes, page, diff };
}

function mount(api: PrivateBookshelfApi) {
  return render(<AdminReadingPlan api={api} bookId={bookId} chapterOrdinal={2} />);
}
const button = (name: string) => screen.getByRole('button', { name });
const click = async (name: string) => fireEvent.click(await screen.findByRole('button', { name }));
function select(start: number, end: number) {
  const input = screen.getByLabelText('片段原文') as HTMLTextAreaElement;
  input.setSelectionRange(start, end);
  fireEvent.click(button('使用所选原文'));
}
function fill(label: RegExp, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}
afterEach(cleanup);

test('loads only the requested chapter, uses titles and names, and resets pagination and dialogs on navigation', async () => {
  const { api, list, reads, page, readingPlanAdmin } = fixture();
  page.total = 51;
  const view = mount(api);
  await screen.findByText('林舟');
  expect(screen.getByRole('heading', { name: '雾港' })).toBeTruthy();
  expect(screen.getByRole('link', { name: '返回分析' }).getAttribute('href')).toBe('#books/book%2F1/chapters/2/analysis');
  expect(screen.getByText(/分析已更新，录音尚未更新/)).toBeTruthy();
  expect(screen.getByText('有 1 处读音待复核')).toBeTruthy();
  expect(view.container.textContent).not.toMatch(/第\s*2\s*章|secret|回滚|版本|表达|情绪|试听|补分析|hero/);
  expect(screen.queryByRole('spinbutton')).toBeNull();
  expect(readingPlanAdmin).toHaveBeenCalledExactlyOnceWith(bookId, '', { cache: 'no-store', signal: expect.any(AbortSignal) },
    { chapter_ordinal: '2', offset: '0', limit: '50' });
  await click('下一页片段');
  await screen.findByRole('button', { name: '上一页片段' });
  expect(reads().at(-1)?.[3]?.['offset']).toBe('50');
  await click('新增标音');
  await screen.findByRole('dialog');
  view.rerender(<AdminReadingPlan api={api} bookId={bookId} chapterTitle='初晴' />);
  await screen.findByRole('heading', { name: '初晴' });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(reads().at(-1)?.[3]).toEqual({ chapter_ordinal: '1', offset: '0', limit: '50' });
  expect(list).toHaveBeenCalledTimes(1);
});

test('saves a whole-word rule at the original UTF-16 range, then removes it using the refreshed draft', async () => {
  const { api, writes, page } = fixture();
  mount(api);
  await click('新增标音');
  select(4, 6);
  fill(/^拼音/, 'yin2 hang2');
  fill(/^读音规则/, 'book');
  expect(button('保存调整')).toHaveProperty('disabled', true);
  fireEvent.click(screen.getByRole('checkbox'));
  fill(/^同音替换/, '航');
  expect(button('保存调整')).toHaveProperty('disabled', true);
  fill(/^同音替换/, '银航');
  const rule = { ...mark, replacement: '银航', chapter_ordinal: 2, source: 'text', scope: 'book' };
  page.parts = [{ ...part, pronunciations: [{ ...rule, origin: 'confirmed' }] }];
  await click('保存调整');
  await screen.findByText(/已保存调整，影响 2 章/);
  expect(writes('/annotations')).toEqual([{ id: bookId, method: 'PUT', body: { ...base, expected_draft_id: null,
    operations: [{ ...rule, op: 'set' }] } }]);
  expect(writes('/apply')).toEqual([]);
  await click('银行 · yin2 hang2');
  expect(screen.getByLabelText('读音规则')).toHaveProperty('value', 'book');
  fireEvent.click(screen.getByRole('checkbox'));
  await click('恢复默认');
  expect(writes('/annotations')).toHaveLength(1);
  await click('确认恢复默认');
  await screen.findByText(/已恢复默认/);
  expect(writes('/annotations')[1]?.body).toEqual({ ...base, expected_draft_id: 'draft-1', operations: [{ ...rule, op: 'remove' }] });
});

test('protects a word spanning contiguous fragments and never joins across speakers or gaps', async () => {
  const { api, writes } = fixture([
    { ...part, text: '山下的银', end: 22 },
    { ...part, position: 1, text: '行门', start: 22, end: 24 },
    { ...part, position: 2, text: '旁', start: 24, end: 25, character_id: null },
    { ...part, position: 3, text: '白', start: 26, end: 27, character_id: null },
  ]);
  mount(api);
  await click('合读跨段词');
  select(0, 2);
  expect(screen.getByRole('alert').textContent).toMatch(/断点两侧/);
  select(3, 5);
  fill(/^拼音/, 'yin2 hang2');
  await click('保存调整');
  await screen.findByText(/已保存调整/);
  expect(writes('/annotations')[0]?.body.operations).toEqual([{ ...mark, start: 21, end: 23, source: 'text',
    scope: 'occurrence', op: 'set', chapter_ordinal: 2 }]);
});

test('clears an invalid selection, validates tone numbers and saves a heading independently of body offsets', async () => {
  const { api, writes } = fixture([{ ...part, text: '吕。', start: 0, end: 2, source: 'heading', character_id: null }]);
  mount(api);
  await click('新增标音');
  select(0, 1);
  fill(/^拼音/, 'lv3');
  select(0, 2);
  expect(button('保存调整')).toHaveProperty('disabled', true);
  select(0, 1);
  expect(screen.getByRole('option', { name: /全书同词/ })).toHaveProperty('disabled', true);
  fill(/^拼音/, 'lv6');
  expect(button('保存调整')).toHaveProperty('disabled', true);
  fill(/^拼音/, 'lü3');
  await click('保存调整');
  await screen.findByText(/已保存调整/);
  expect(writes('/annotations')[0]?.body.operations).toEqual([{ op: 'set', scope: 'occurrence', source: 'heading',
    chapter_ordinal: 2, start: 0, end: 1, original: '吕', pinyin: ['lv3'], replacement: null }]);
});

test('allows local overrides of dictionary suggestions but only removes saved manual marks', async () => {
  const { api, page, writes } = fixture([{ ...part, pronunciations: [{ ...mark, origin: 'dictionary' }] }]);
  mount(api);
  await click('银行 · yin2 hang2');
  expect(screen.queryByRole('button', { name: '恢复默认' })).toBeNull();
  page.parts = [{ ...part, pronunciations: [{ ...mark, origin: 'manual' }] }];
  await click('保存调整');
  await screen.findByText(/已保存调整/);
  await click('银行 · yin2 hang2');
  await click('恢复默认');
  await click('确认恢复默认');
  await screen.findByText(/已恢复默认/);
  expect(writes('/annotations')[1]?.body.operations).toEqual([{ ...mark, op: 'remove', scope: 'occurrence',
    source: 'text', chapter_ordinal: 2 }]);
});

test('reviews billable differences for the chapter by title and applies only the confirmed diff', async () => {
  const { api, page, writes } = fixture();
  page.draft_id = 'draft-1';
  mount(api);
  await click('预览差量');
  const review = within(await screen.findByRole('dialog', { name: '差量预览' }));
  expect(review.getByText('雾港')).toBeTruthy();
  expect(review.getByText(/复用 5 段 · 补录 2 段 · 替换 3 段 · 移除 4 段/)).toBeTruthy();
  expect(review.getByText('1–2 积分')).toBeTruthy();
  expect(review.getByText('1 段费用暂无法估算')).toBeTruthy();
  expect(writes('/diff')[0]?.body).toEqual({ ...base, draft_id: 'draft-1', start: 2, end: 2, purpose: 'migrate' });
  expect(writes('/apply')).toHaveLength(0);
  await click('确认应用差量');
  const task = await screen.findByRole('link', { name: '查看录音任务' });
  expect(task.getAttribute('href')).toBe('#audio-jobs/book%2F1/audio%2F1');
  expect(writes('/apply')).toEqual([{ id: bookId, method: 'POST', body: {
    diff_id: 'diff-1', request_id: expect.stringMatching(/^[\da-f-]{36}$/i), confirm: true } }]);
});

test('reviews the whole book by title, blocks expired previews and can close without applying', async () => {
  const { api, diff, writes } = fixture();
  diff.expires_at = Date.now() - 1;
  diff.chapters = titles.map((_, index) => ({ ...diff.chapters[0]!, chapter_ordinal: index + 1 }));
  mount(api);
  await click('应用范围 · 本章');
  await click('全书');
  await click('预览差量');
  const review = within(await screen.findByRole('dialog'));
  await review.findByText('灯下');
  expect(review.getByText('雨夜')).toBeTruthy();
  expect(review.queryByText(/第\s*\d+\s*章/)).toBeNull();
  expect(writes('/diff')[0]?.body).toMatchObject({ start: 1, end: 3, purpose: 'migrate' });
  expect(button('确认应用差量')).toHaveProperty('disabled', true);
  await click('关闭');
  expect(writes('/apply')).toHaveLength(0);
});

test.each(['/annotations', '/apply'])('discards stale %s and reads again without replaying the write', async (path) => {
  const { api, reads, writes, readingPlanAdmin } = fixture([{ ...part, pronunciations: [{ ...mark, origin: 'manual' }] }]);
  const read = readingPlanAdmin.getMockImplementation()!;
  readingPlanAdmin.mockImplementation((...args) => args[1] === path ? Promise.reject(new ApiError(409, 'conflict', 'diff_stale')) : read(...args));
  mount(api);
  if (path === '/apply') {
    await click('预览差量');
    await click('确认应用差量');
  } else {
    await click('银行 · yin2 hang2');
    await click('保存调整');
  }
  await screen.findByText(/请核对最新内容/);
  await waitFor(() => expect(reads()).toHaveLength(2));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(writes(path)).toHaveLength(1);
});

test('retains the apply request ID for explicit reconciliation after a lost response', async () => {
  const { api, readingPlanAdmin, writes, reads } = fixture();
  mount(api);
  await click('预览差量');
  await screen.findByRole('dialog');
  readingPlanAdmin.mockRejectedValueOnce(new Error('network')).mockResolvedValueOnce({ job_id: null });
  await click('确认应用差量');
  await screen.findByText(/应用结果未确认/);
  expect(writes('/apply')).toHaveLength(1);
  await click('确认应用差量');
  await screen.findByText('已应用断句与纠音。');
  expect(writes('/apply')).toEqual([writes('/apply')[0], writes('/apply')[0]]);
  expect(reads()).toHaveLength(2);
  expect(screen.queryByRole('link', { name: '查看录音任务' })).toBeNull();
});
