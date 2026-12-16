import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { AdminBookAudio } from '@/components/privateBookshelf/AdminAudioBook';
import { ApiError, type AdminBook, type PrivateBookshelfApi } from '@/services/privateBookshelf';
import type { ReadingPlanPage } from '@/services/privateBookshelf/readingPlanAdmin';
import { bindNarration } from '@/services/privateBookshelf/previewAudio';

const book = { id: 'book/1', title: '雾港来信' } as AdminBook;
const base = {
  content_version: 4, content_hash: 'hash', analysis_revision_id: null,
  cast_revision_id: 'cast-1', dictionary_revision_id: null,
};
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const rollback = { plan_revision_id: 'old-plan', manifest_id: 'old-manifest' };

function fixture() {
  let draftId: string | null = null;
  const actions = ['pause', 'cancel'];
  const page: ReadingPlanPage = {
    ...base, draft_id: draftId, chapter_count: 3, chapter_ordinal: 1, generation: 7,
    plan_revision_id: 'plan-1', manifest_id: 'manifest-1', rollback, status: 'active',
    offset: 0, limit: 50, total: 51,
    parts: [{ position: 0, source: 'text', start: 18, end: 28, text: '甲\r\n重重迷雾。𠀀', character_id: 'hero',
      pronunciations: [{ start: 21, end: 23, original: '重重', pinyin: ['chong2', 'chong2'], replacement: null, origin: 'manual' }],
      unresolved_count: 1 }],
  };
  const readingPlanAdmin = vi.fn(async (_book: string, tail: string, init?: RequestInit,
    query?: Record<string, string>): Promise<unknown> => {
    switch (tail) {
      case '': return { ...page, draft_id: draftId, chapter_ordinal: Number(query?.['chapter_ordinal']), offset: Number(query?.['offset']) };
      case '/annotations': draftId = 'draft-1'; return { draft_id: draftId, affected_chapters: [1, 2] };
      case '/analyze': return { job_id: 'analysis/1' };
      case '/jobs/analysis%2F1': return { id: 'analysis/1', status: actions[0] === 'pause' ? 'running' : 'paused', completed: 1, total: 3, error: null, actions: [...actions] };
      case '/jobs/analysis%2F1/action': actions[0] = 'resume'; return {};
      case '/diff': return { diff_id: 'diff-1', expires_at: Date.now() + 60_000,
        chapters: [{ chapter_ordinal: 2, reuse: 5, missing: 2, replace: 3, retire: 4, chars: 31 }],
        estimated_chars: 31, unresolved_count: 2 };
      case '/apply': return { job_id: 'audio/1' };
      case '/rollback': return { generation: 8, ...rollback };
      default: throw new Error(`Unexpected test request: ${tail} ${init?.method}`);
    }
  });
  const readingPlanAudition = vi.fn(async () => new Blob(['audio'], { type: 'audio/wav' }));
  const api = {
    readingPlanAdmin, readingPlanAudition,
    adminBookAudio: vi.fn(async () => ({ chapters: [], total_chapters: 3, page: 1, per_page: 30,
      filtered_total: 3, content_version: 4, cast_revision_id: 'cast-1' })),
    adminBookCast: vi.fn(async () => ({ characters: [{ id: 'hero', name: '林舟' }],
      voice_options: [{ id: 'logical-voice', label: '逻辑音色' }] })),
  } as unknown as PrivateBookshelfApi;
  function writes(tail: string) {
    return readingPlanAdmin.mock.calls.filter(([, path]) => path === tail)
      .map(([id, , init]) => ({ id, method: init?.method, body: JSON.parse(String(init?.body)) }));
  }
  return { api, readingPlanAdmin, readingPlanAudition, writes };
}

function mount(api: PrivateBookshelfApi, suffix = '') {
  window.location.hash = `#books/book%2F1/audio/reading-plan${suffix}`;
  return render(<AdminBookAudio api={api} book={book} />);
}

function button(name: string) { return screen.getByRole('button', { name }); }

function rootCalls(readingPlanAdmin: ReturnType<typeof fixture>['readingPlanAdmin']) {
  return readingPlanAdmin.mock.calls.filter(([, path]) => path === '');
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.location.hash = '';
});

test('opens from the book audio tab and queries chapters and fragment pages independently', async () => {
  const { api, readingPlanAdmin } = fixture();
  const audio = render(<AdminBookAudio api={api} book={book} />);
  expect(screen.getByRole('link', { name: '朗读计划' }).getAttribute('href')).toBe('#books/book%2F1/audio/reading-plan');
  expect(readingPlanAdmin).not.toHaveBeenCalled();
  audio.unmount();
  mount(api);
  expect(await screen.findByText('待复核或未落实 1 项')).toBeTruthy();
  expect(await screen.findByRole('cell', { name: /林舟/ })).toBeTruthy();
  fireEvent.click(button('下一页片段'));
  await waitFor(() => expect(rootCalls(readingPlanAdmin).at(-1)?.[3]?.['offset']).toBe('50'));
  await waitFor(() => expect(button('上一页片段')).toHaveProperty('disabled', false));
  fireEvent.change(screen.getByLabelText(/章节（共/), { target: { value: '2' } });
  fireEvent.click(button('查看章节'));
  await waitFor(() => expect(rootCalls(readingPlanAdmin).at(-1)?.[3]).toEqual({ chapter_ordinal: '2', offset: '0', limit: '50' }));
});

test('saves book annotations at the raw UTF-16 range and removes a saved occurrence from the draft', async () => {
  const { api, writes } = fixture();
  mount(api);
  fireEvent.click(await screen.findByRole('button', { name: '新增标音' }));
  const dialog = within(await screen.findByRole('dialog', { name: '标音草稿' }));
  const text = dialog.getByLabelText('片段原文') as HTMLTextAreaElement;
  text.setSelectionRange(2, 4);
  fireEvent.click(dialog.getByRole('button', { name: '使用所选原文' }));
  fireEvent.change(dialog.getByLabelText(/拼音/), { target: { value: 'chong2 chong2' } });
  fireEvent.change(dialog.getByLabelText('标音范围'), { target: { value: 'book' } });
  const save = dialog.getByRole('button', { name: '保存到草稿' }) as HTMLButtonElement;
  expect(save.disabled).toBe(true);
  fireEvent.click(dialog.getByRole('checkbox'));
  fireEvent.click(save);
  const annotation = { chapter_ordinal: 1, source: 'text', start: 21, end: 23, original: '重重',
    pinyin: ['chong2', 'chong2'], replacement: null };
  await screen.findByText('已保存标音草稿，影响 2 章。');
  expect(writes('/annotations')).toEqual([{ id: book.id, method: 'PUT', body: { ...base, expected_draft_id: null,
    operations: [{ ...annotation, op: 'set', scope: 'book' }] } }]);

  fireEvent.click(await screen.findByRole('button', { name: '重重 · chong2 chong2' }));
  fireEvent.click(await screen.findByRole('button', { name: '移除标音' }));
  fireEvent.click(button('确认移除标音'));
  await waitFor(() => expect(writes('/annotations').at(-1)?.body).toEqual({ ...base, expected_draft_id: 'draft-1',
    operations: [{ ...annotation, op: 'remove', scope: 'occurrence' }] }));
});

test('previews without synthesis, confirms apply with the diff ID only, and links to the resulting audio job', async () => {
  const { api, writes, readingPlanAudition } = fixture();
  mount(api);
  await screen.findByRole('option', { name: '林舟' });
  fireEvent.change(screen.getByLabelText('起始章'), { target: { value: '2' } });
  fireEvent.change(screen.getByLabelText('结束章'), { target: { value: '3' } });
  fireEvent.change(screen.getByLabelText('差异用途'), { target: { value: 'regenerate' } });
  fireEvent.change(screen.getByLabelText('发声对象'), { target: { value: 'narration' } });
  fireEvent.click(button('预览差异'));
  const diff = within(await screen.findByRole('dialog', { name: '朗读计划差异' }));
  expect(diff.getByText('第 2 章')).toBeTruthy();
  expect(diff.getByText(/预计合成 31 字符/)).toBeTruthy();
  expect(writes('/diff')[0]?.body).toEqual({ ...base, draft_id: null, start: 2, end: 3,
    purpose: 'regenerate', character_id: null });
  expect(readingPlanAudition).not.toHaveBeenCalled();
  fireEvent.click(diff.getByRole('button', { name: '应用差异' }));
  expect(writes('/apply')).toEqual([]);
  fireEvent.click(diff.getByRole('button', { name: '确认应用差异' }));
  const link = await screen.findByRole('link', { name: '查看计划音频任务' });
  expect(link.getAttribute('href')).toBe('#audio-jobs/book%2F1/audio%2F1');
  expect(writes('/apply')[0]?.body).toEqual({ diff_id: 'diff-1', request_id: expect.stringMatching(uuid), confirm: true });
});

test('refreshes after a stale diff and requires a new preview before another apply', async () => {
  const { api, readingPlanAdmin, writes } = fixture();
  const read = readingPlanAdmin.getMockImplementation()!;
  readingPlanAdmin.mockImplementation((...args) => {
    if (args[1] === '/apply') return Promise.reject(new ApiError(409, 'conflict', 'diff_stale'));
    return read(...args);
  });
  mount(api);
  fireEvent.click(await screen.findByRole('button', { name: '预览差异' }));
  fireEvent.click(await screen.findByRole('button', { name: '应用差异' }));
  fireEvent.click(button('确认应用差异'));
  expect(await screen.findByText(/有冲突/)).toBeTruthy();
  expect(writes('/apply')).toHaveLength(1);
  await waitFor(() => expect(rootCalls(readingPlanAdmin)).toHaveLength(2));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByRole('button', { name: '确认应用差异' })).toBeNull();
});

test('keeps the apply request ID after a lost response and refreshes after a plan-only apply', async () => {
  const { api, readingPlanAdmin, writes } = fixture();
  const read = readingPlanAdmin.getMockImplementation()!;
  let applies = 0;
  readingPlanAdmin.mockImplementation((...args) => {
    if (args[1] !== '/apply') return read(...args);
    applies++;
    return applies === 1 ? Promise.reject(new Error('network')) : Promise.resolve({ job_id: null });
  });
  mount(api);
  fireEvent.click(await screen.findByRole('button', { name: '预览差异' }));
  fireEvent.click(await screen.findByRole('button', { name: '应用差异' }));
  fireEvent.click(button('确认应用差异'));
  await screen.findByRole('alert');
  expect(writes('/apply')).toHaveLength(1);
  fireEvent.click(button('确认应用差异'));
  expect(await screen.findByText('朗读计划已更新。')).toBeTruthy();
  expect(writes('/apply')).toEqual([writes('/apply')[0], writes('/apply')[0]]);
  expect(screen.queryByRole('link', { name: '查看计划音频任务' })).toBeNull();
  await waitFor(() => expect(rootCalls(readingPlanAdmin)).toHaveLength(2));
});

test('confirms paid auditions before inline playback and restores narration on completion', async () => {
  const { api, readingPlanAudition, writes } = fixture();
  const pending = Promise.withResolvers<Blob>();
  readingPlanAudition.mockImplementationOnce(() => pending.promise);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  const revoke = vi.fn();
  vi.stubGlobal('URL', Object.assign(class extends URL {}, {
    createObjectURL: () => 'blob:reading-plan-test', revokeObjectURL: revoke,
  }));
  const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  let narrating = true;
  const toggle = vi.fn(async () => { narrating = !narrating; });
  const unbind = bindNarration({ playing: () => narrating, toggle });
  try {
    const { container } = mount(api);
    fireEvent.click(await screen.findByRole('button', { name: /试听音色 · 当前配音/ }));
    fireEvent.mouseDown(await screen.findByRole('option', { name: /逻辑音色/ }), { button: 0 });
    await screen.findByRole('button', { name: '试听音色 · 逻辑音色' });
    fireEvent.click(button('试听'));
    expect(readingPlanAudition).not.toHaveBeenCalled();
    fireEvent.click(button('确认付费试听'));
    const stop = await screen.findByRole('button', { name: '停止试听' });
    expect(stop.getAttribute('aria-busy')).toBe('true');
    expect(readingPlanAudition).toHaveBeenCalledExactlyOnceWith(book.id, { ...base, draft_id: null,
      chapter_ordinal: 1, position: 0, voice_id: 'logical-voice' }, expect.any(AbortSignal));
    expect(narrating).toBe(true);
    pending.resolve(new Blob(['audio'], { type: 'audio/wav' }));
    await waitFor(() => expect(stop.getAttribute('aria-busy')).toBe('false'));
    expect(container.querySelector('audio[controls]')).toBeNull();
    const audio = play.mock.contexts[0] as HTMLAudioElement;
    expect(audio.hasAttribute('playsinline')).toBe(true);
    expect(narrating).toBe(false);
    fireEvent.ended(audio);
    await screen.findByRole('button', { name: '试听' });
    await waitFor(() => expect(narrating).toBe(true));
    expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:reading-plan-test');

    fireEvent.click(button('回滚计划'));
    expect(writes('/rollback')).toEqual([]);
    fireEvent.click(button('确认回滚计划'));
    expect(await screen.findByText('已回滚本章朗读计划。')).toBeTruthy();
    expect(writes('/rollback')[0]?.body).toEqual({ ...base, ...rollback, chapter_ordinal: 1,
      expected_generation: 7, request_id: expect.stringMatching(uuid), confirm: true });
  } finally {
    unbind();
  }
});

test('replays the same paid clip from the row when the browser requires another gesture', async () => {
  const { api, readingPlanAudition } = fixture();
  const revokeObjectURL = vi.fn();
  vi.stubGlobal('URL', Object.assign(class extends URL {}, {
    createObjectURL: () => 'blob:gesture-test', revokeObjectURL,
  }));
  const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  play.mockRejectedValueOnce(new DOMException('A gesture is required', 'NotAllowedError'));
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  mount(api);
  fireEvent.click(await screen.findByRole('button', { name: '试听' }));
  fireEvent.click(button('确认付费试听'));
  fireEvent.click(await screen.findByRole('button', { name: '播放试听' }));
  const stop = await screen.findByRole('button', { name: '停止试听' });
  await waitFor(() => expect(stop.getAttribute('aria-busy')).toBe('false'));
  expect(play).toHaveBeenCalledTimes(2);
  expect(play.mock.contexts[0]).toBe(play.mock.contexts[1]);
  expect(readingPlanAudition).toHaveBeenCalledTimes(1);
  fireEvent.click(stop);
  await screen.findByRole('button', { name: '试听' });
  expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:gesture-test');
});

test('queues a supplement, uses the job action endpoint and opens an existing job via the audio route', async () => {
  const { api, writes, readingPlanAdmin } = fixture();
  const view = mount(api);
  fireEvent.click(await screen.findByRole('button', { name: '提交补分析' }));
  const pause = await screen.findByRole('button', { name: '暂停' });
  expect(writes('/analyze')[0]?.body).toEqual({ ...base, start: 1, end: 1, request_id: expect.stringMatching(uuid) });
  fireEvent.click(pause);
  await screen.findByRole('button', { name: '恢复' });
  expect(writes('/jobs/analysis%2F1/action')[0]).toEqual({ id: book.id, method: 'POST', body: { action: 'pause' } });
  view.unmount();
  mount(api, '/analysis%2F1');
  await screen.findByRole('button', { name: '恢复' });
  expect(readingPlanAdmin).toHaveBeenCalledWith(book.id, '/jobs/analysis%2F1', { cache: 'no-store' });
});
