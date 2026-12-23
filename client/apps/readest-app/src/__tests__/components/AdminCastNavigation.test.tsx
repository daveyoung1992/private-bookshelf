import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import AdminPage from '@/pages/admin.moke';
import { saveHostConfig, saveSession, type AdminBook, type BookAudioChapter, type BookCastAdmin } from '@/services/privateBookshelf';
import type { ChapterMedia } from '@/services/privateBookshelf/adminChapterMedia';

const book: AdminBook = {
  id: 'book/一', title: '测试书', author: '', summary: '', language: 'zh-CN', tags: [], age_min: null,
  has_cover: false, created_at: '', updated_at: '', enabled: true,
};
const root = `#books/${encodeURIComponent(book.id)}`;
const apiRoot = `/api/admin/tts/books/${encodeURIComponent(book.id)}`;
const characters = Array.from({ length: 41 }, (_, index) => ({
  id: `role-${index + 1}`, name: `船员${index + 1}`, aliases: [], age: null, gender: 'unknown', personality: [],
}));
const cast: BookCastAdmin = {
  book_id: book.id, content_version: 1, analysis_revision_id: 'analysis', cast_revision_id: null,
  ready: false, reason: 'cast_not_published', characters, voice_options: [],
};
const chapters: BookAudioChapter[] = [1, 2, 3].map((ordinal) => ({
  chapter_ordinal: ordinal, title: `标题${ordinal}`, status: 'partial', segments: 1, expected_segments: 2, bytes: 24,
}));
const media: ChapterMedia = {
  ...chapters[1]!, book_id: book.id, content_version: 1, cast_revision_id: null, manifest_id: null,
  media_revision: 'media', can_delete: false, clips: [], analysis: { ready: true,
    lines: characters.slice(0, 40).map(({ id }, position) => ({ position, character_id: id, source: 'text',
      start: position, end: position + 1, text: '话', expression: null })),
  },
  roles: characters.slice(0, 40).map(({ id, name }) => ({ character_id: id, name, voice_id: null, actual_voice_ids: [] })),
  analysis_pending_audio: false, analysis_changed: false,
};

beforeEach(() => {
  saveHostConfig('https://test.invalid');
  saveSession({ accessToken: 'test-access', refreshToken: 'test-refresh' });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    switch (url.pathname) {
      case '/api/capabilities': return Response.json({ source_url: null });
      case '/api/account/security': return Response.json({ admin_verification: 'password', passkey_available: true });
      case '/api/admin/books': return Response.json({ books: [book], page: 1, per_page: 1, total: 1 });
      case '/api/admin/categories': return Response.json({ categories: [] });
      case '/api/admin/book-groups': return Response.json({ groups: [] });
      case '/api/admin/users': return Response.json({ users: [] });
      case `/api/admin/books/${encodeURIComponent(book.id)}/reprocess`: return Response.json(null);
      case `/api/admin/books/${encodeURIComponent(book.id)}/analysis-inventory`: return Response.json({ current: [], ready: [2] });
      case '/api/admin/tts/tags': return Response.json({ tags: [], effective: [], inherited: [], added: [], removed: [], revision: 'tags' });
      case `${apiRoot}/cast`: return Response.json(cast);
      case `${apiRoot}/audio/2`: return Response.json(media);
      case `${apiRoot}/audio`: {
        const rows = chapters.filter((row) => row.title.includes(url.searchParams.get('q') ?? ''));
        return Response.json({ chapters: rows, page: 1, per_page: Number(url.searchParams.get('per_page')), total_chapters: chapters.length,
          filtered_total: rows.length, content_version: 1, cast_revision_id: null });
      }
      default: throw new Error(`Unexpected request: ${url.pathname}`);
    }
  }));
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
});

function open(path: string) {
  window.history.replaceState(null, '', `${root}/${path}`);
  return render(<AdminPage />);
}

async function follow(name: string, path: string) {
  const link = await screen.findByRole('link', { name });
  expect(link).toHaveProperty('hash', `${root}/${path}`);
  fireEvent.click(link);
  await waitFor(() => expect(window.location.hash).toBe(`${root}/${path}`));
}

function roleViewport() {
  return screen.getAllByRole('group').find((row) => row.getAttribute('aria-label')?.startsWith('船员'))!
    .parentElement!.parentElement!.parentElement!;
}

// This round trip renders several 40-role lists under jsdom. Keep individual query timeouts intact.
test.each(['desktop', 'mobile'])('returns to the chapter roles and restores search and list position on %s', { timeout: 45_000 }, async (device) => {
  const mobile = device === 'mobile';
  vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({
    matches: mobile, media: query, onchange: null, addEventListener() {}, removeEventListener() {},
    addListener() {}, removeListener() {}, dispatchEvent: () => false,
  }));
  open('chapters');
  fireEvent.change(await screen.findByRole('searchbox', { name: '查找章节' }), { target: { value: '标题2' } });
  await screen.findByText('共 1 章');
  fireEvent.change(screen.getByRole('combobox', { name: '筛选状态' }), { target: { value: 'partial' } });
  await follow('标题2 部分可播', 'chapters/2/audio');
  await screen.findByText('本章还没有录音，已有分析可用于生成。');
  await follow('角色', 'chapters/2/roles');
  await screen.findByRole('group', { name: '船员1' });
  fireEvent.change(screen.getByRole('searchbox', { name: '搜索角色' }), { target: { value: '船员' } });
  if (mobile) {
    const viewport = roleViewport();
    Object.defineProperties(viewport, { scrollHeight: { value: 40 * 92 }, clientHeight: { value: 558 } });
    fireEvent.scroll(viewport, { target: { scrollTop: 20 * 92 } });
    await screen.findByRole('group', { name: '船员21' });
  } else {
    fireEvent.click(screen.getByRole('button', { name: '下一页' }));
    expect(screen.getByText('第 2 / 2 页 · 共 40 位')).toBeTruthy();
  }
  const name = mobile ? '船员21' : '船员31';
  fireEvent.click(screen.getByRole('button', { name: `${name}详情` }));
  await screen.findByRole('heading', { name });
  expect(screen.queryByRole('dialog')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '返回本章角色' }));
  await screen.findByRole('group', { name });
  expect(screen.getByRole('searchbox', { name: '搜索角色' })).toHaveProperty('value', '船员');
  await follow('全书人物与配音', 'cast/2');
  await screen.findByRole('group', { name: '旁白' });
  fireEvent.change(screen.getByRole('searchbox', { name: '搜索角色' }), { target: { value: '船员41' } });
  expect(screen.getByRole('group', { name: '船员41' })).toBeTruthy();
  await follow('返回本章角色', 'chapters/2/roles');
  await screen.findByRole('group', { name: mobile ? '船员21' : '船员31' });
  expect(screen.getByRole('link', { name: '角色' }).getAttribute('aria-current')).toBe('page');
  expect(screen.getByRole('searchbox', { name: '搜索角色' })).toHaveProperty('value', '船员');
  if (mobile) {
    expect(roleViewport().scrollTop).toBe(20 * 92);
    await follow('章节列表', 'chapters');
  } else {
    expect(screen.getByText('第 2 / 2 页 · 共 40 位')).toBeTruthy();
  }
  // The directory entry returns to the directory, even alongside the roles tab on desktop.
  await follow('人物与配音', 'cast');
  await screen.findByRole('group', { name: '船员41' });
  expect(screen.getByRole('searchbox', { name: '搜索角色' })).toHaveProperty('value', '船员41');
  await follow('返回章节列表', 'chapters');
  expect(await screen.findByRole('searchbox', { name: '查找章节' })).toHaveProperty('value', '标题2');
  expect(screen.getByRole('combobox', { name: '筛选状态' })).toHaveProperty('value', 'partial');
});

test('chapter role workspace opens with the chapter context', async () => {
  open('chapters/2/roles');
  await screen.findByRole('heading', { name: book.title });
  expect(await screen.findByRole('group', { name: '船员1' })).toBeTruthy();
  expect(window.location.hash).toBe(`${root}/chapters/2/roles`);
});

test.each([
  ['tasks', '返回任务', '#tasks'],
  ['stock', '返回章节列表', `${root}/chapters`],
])('returns to the %s source after opening a detail', async (source, label, destination) => {
  open(`cast/${source}`);
  fireEvent.click(await screen.findByRole('button', { name: '船员1详情' }));
  expect(screen.getByRole('heading', { name: '船员1' })).toBeTruthy();
  const back = screen.getByRole('button', { name: '全部人物与配音' });
  // The button traverses browser history asynchronously before React restores the list.
  await act(async () => {
    const returned = new Promise<void>((resolve) => {
      window.addEventListener('popstate', () => resolve(), { once: true });
    });
    fireEvent.click(back);
    await returned;
  });
  expect(window.location.hash).toBe(`${root}/cast/${source}`);
  expect(screen.getByRole('link', { name: label })).toHaveProperty('hash', destination);
});

test.each([
  ['cast/2', '返回本章角色', 'chapters/2/roles'],
  ['cast', '返回章节列表', 'chapters'],
  ['cast/0', '返回章节列表', 'chapters'],
  ['cast/9007199254740992', '返回章节列表', 'chapters'],
])('a fresh mount at %s has a deterministic return target', async (path, label, destination) => {
  open(path);
  await follow(label, destination);
  if (destination === 'chapters') {
    const directory = await screen.findByRole('list', { name: '章节' });
    expect(await within(directory).findByText('标题2')).toBeTruthy();
  } else {
    expect(await screen.findByRole('heading', { name: '本章角色' })).toBeTruthy();
  }
});
