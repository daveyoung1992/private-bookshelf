import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ReaderCharacters } from '@/components/privateBookshelf/ReaderCharacters';
import { PrivateBookshelfApi } from '@/services/privateBookshelf/api';
import type { BookCharacters } from '@/services/privateBookshelf/apiCharacters';
import { saveHostConfig } from '@/services/privateBookshelf/config';
import { clearSession, loadSession, saveSession } from '@/services/privateBookshelf/session';

vi.mock('@/store/themeStore', () => ({
  useThemeStore: () => ({ themeColor: 'sepia', themeMode: 'light', isDarkMode: false }),
}));

const host = { baseUrl: 'https://books.invalid' };
const fetchMock = vi.fn<typeof fetch>();
function props() {
  return { client: new PrivateBookshelfApi({ host, session: loadSession }),
    bookId: 'book', bookTitle: '灯塔', chapterIndex: 0, onBack: vi.fn() };
}
function data(chapter: number | null = null): BookCharacters {
  return {
    view: chapter === null ? 'book' : 'chapter', chapter, brief_status: 'not_triggered',
    analysis_incomplete: true, brief_updated_at: null,
    characters: ['小青', '周伯'].map((name, index) => ({
      name, id: String(index), aliases: [], gender: null, tier: null, identity: null, intro: null,
      first_chapter: 1, dialogue_count: 2, total_dialogue_count: 3, has_voice: false, voice_id: null,
    })),
    relations: [{ from_id: '0', to_id: '1', label: '同章对白' }], cast: { total: 2, voiced: 0 },
  };
}

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  saveHostConfig(host.baseUrl);
  saveSession({ loginId: 'fixture', accessToken: 'access-fixture', refreshToken: 'refresh-fixture' });
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  fetchMock.mockReset();
  vi.unstubAllGlobals();
});

it('opens on demand, displays factual co-occurrence and maps zero-based chapter indexes once', async () => {
  const input = props();
  fetchMock.mockResolvedValueOnce(Response.json(data())).mockResolvedValueOnce(Response.json(data(1)));
  render(<ReaderCharacters {...input} />);
  await screen.findByRole('img', { name: '同章对白简图' });
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [url, init] = fetchMock.mock.calls[0]!;
  expect(url).toBe('https://books.invalid/api/books/book/characters');
  expect(init?.cache).toBe('no-store');
  expect(new Headers(init?.headers).get('authorization')).toBe('Bearer access-fixture');
  fireEvent.click(screen.getByRole('button', { name: /全部同章对白/ }));
  expect(screen.getByText('小青 · 同章对白 · 周伯', { selector: 'li' })).toBeTruthy();
  fireEvent.click(screen.getByRole('radio', { name: '本章' }));
  await screen.findByText('本章人物');
  expect(fetchMock.mock.calls[1]?.[0]).toBe('https://books.invalid/api/books/book/characters?chapter=1');
  expect(fetchMock).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByRole('button', { name: '返回详情' }));
  expect(input.onBack).toHaveBeenCalledOnce();
});

it.each([
  ['pending', '人物简介生成中。'],
  ['failed', '人物简介生成失败。'],
] as const)('shows a previous brief for %s and falls back to factual data in another book', async (status, message) => {
  const input = props();
  const previous = { ...data(), brief_status: status, analysis_incomplete: false };
  Object.assign(previous.characters[0]!, { tier: 'main', identity: '灯塔看守人', intro: '曾在海上引航。' });
  previous.relations[0]!.label = '师徒';
  const fallback = { ...data(), brief_status: status, analysis_incomplete: false };
  fallback.characters[0]!.name = '新书人物';
  fetchMock.mockResolvedValueOnce(Response.json(previous)).mockResolvedValueOnce(Response.json(fallback));

  const { rerender } = render(<ReaderCharacters {...input} />);
  await screen.findByRole('img', { name: '人物关系简图' });
  expect(screen.getByRole('status').textContent).toBe(`${message}当前展示上一份人物资料。`);
  expect(screen.getByText('灯塔看守人')).toBeTruthy();
  expect(screen.getByText('曾在海上引航。')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: /全部关系/ }));
  expect(screen.getByText('小青 · 师徒 · 周伯', { selector: 'li' })).toBeTruthy();

  rerender(<ReaderCharacters {...input} bookId='other' bookTitle='海湾' />);
  expect(screen.queryByText('曾在海上引航。')).toBeNull();
  expect(screen.queryByRole('img', { name: '人物关系简图' })).toBeNull();
  await screen.findByRole('img', { name: '同章对白简图' });
  expect(screen.getByRole('status').textContent).toBe(message);
  expect(screen.getByText('新书人物', { selector: 'strong' })).toBeTruthy();
  expect(screen.queryByText('灯塔看守人')).toBeNull();
  expect(screen.queryByText('师徒')).toBeNull();
});

it('discards late responses on book change and removes visible data when the login ends', async () => {
  const input = props();
  const first = Promise.withResolvers<Response>();
  fetchMock.mockReturnValueOnce(first.promise).mockResolvedValueOnce(Response.json(data(2)));
  const { rerender } = render(<ReaderCharacters {...input} initialView='chapter' />);
  rerender(<ReaderCharacters {...input} bookId='other' chapterIndex={1} initialView='chapter' />);
  expect(fetchMock.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  await screen.findByText('本章人物');
  const old = { ...data(1), brief_status: 'pending' as const };
  Object.assign(old.characters[0]!, { name: '旧书人物', intro: '旧书简介' });
  old.relations[0]!.label = '同门';
  await act(async () => first.resolve(Response.json(old)));
  expect(screen.queryByText('旧书人物')).toBeNull();
  expect(screen.queryByText('旧书简介')).toBeNull();
  expect(screen.queryByRole('img', { name: '人物关系简图' })).toBeNull();
  expect(screen.getByText('小青', { selector: 'strong' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '返回阅读' }));
  expect(input.onBack).toHaveBeenCalledOnce();
  act(() => clearSession());
  expect(screen.queryByText('小青')).toBeNull();
  expect(screen.getByRole('alert').textContent).toContain('登录');
});

it('replaces chapter data in the open panel and ignores a response after returning to the previous chapter', async () => {
  const input = { ...props(), initialView: 'chapter' as const };
  const pending = Promise.withResolvers<Response>();
  fetchMock.mockResolvedValueOnce(Response.json(data(1)))
    .mockReturnValueOnce(pending.promise).mockResolvedValueOnce(Response.json(data(1)));

  const { rerender } = render(<ReaderCharacters {...input} />);
  await screen.findByText('小青', { selector: 'strong' });
  rerender(<ReaderCharacters {...input} chapterIndex={1} />);
  expect(screen.getByText('第 2 章')).toBeTruthy();
  expect(screen.queryByText('小青', { selector: 'strong' })).toBeNull();
  rerender(<ReaderCharacters {...input} chapterIndex={1} />);
  expect(fetchMock).toHaveBeenCalledTimes(2);

  rerender(<ReaderCharacters {...input} />);
  expect(fetchMock.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
  await screen.findByText('小青', { selector: 'strong' });
  const late = data(2);
  late.characters[0]!.name = '第二章人物';
  await act(async () => pending.resolve(Response.json(late)));
  expect(screen.getByText('第 1 章')).toBeTruthy();
  expect(screen.queryByText('第二章人物')).toBeNull();
  expect(fetchMock.mock.calls.map(([url]) => new URL(String(url)).search)).toEqual(['?chapter=1', '?chapter=2', '?chapter=1']);
});

it('does not fall back to the whole book on a missing chapter or a rejected request', async () => {
  const input = props();
  fetchMock.mockResolvedValueOnce(Response.json({ error: 'private-error' }, { status: 404 }))
    .mockResolvedValueOnce(Response.json({ ...data(1), characters: [], relations: [], cast: { total: 0, voiced: 0 } }));
  const { rerender } = render(<ReaderCharacters {...input} chapterIndex={null} initialView='chapter' />);
  expect(fetchMock).not.toHaveBeenCalled();
  rerender(<ReaderCharacters {...input} initialView='chapter' />);
  expect((await screen.findByRole('alert')).textContent).not.toContain('private-error');
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  await screen.findByText('本章暂无人物资料');
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(Array(2).fill('https://books.invalid/api/books/book/characters?chapter=1'));
});
