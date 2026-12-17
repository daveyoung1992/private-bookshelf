import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import ReadPage from '@/pages/read.moke';
import { saveHostConfig } from '@/services/privateBookshelf/config';
import { saveSession } from '@/services/privateBookshelf/session';

vi.mock('@/services/privateBookshelf/readerHost', async (load) => ({
  ...await load<typeof import('@/services/privateBookshelf/readerHost')>(),
  isPrivateReader: false,
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
  window.history.replaceState(null, '', '/');
});

it('restores a chapter without writing, then displays a user selection even if its save is stalled', async () => {
  window.history.replaceState(null, '', '/readest/read.html?book=book-a');
  saveHostConfig('https://books.example');
  saveSession({ accessToken: 'access', refreshToken: 'refresh', loginId: 'login' });
  const chapters = [
    { id: 'one', ordinal: 1, title: '第一章', word_count: 10, text: '第一章正文' },
    { id: 'two', ordinal: 2, title: '第二章', word_count: 10, text: '第二章正文' },
    { id: 'three', ordinal: 3, title: '第三章', word_count: 10, text: '第三章正文' },
  ];
  let failSave!: (value: Response) => void;
  const save = vi.fn((_body: unknown) => new Promise<Response>(resolve => { failSave = resolve; }));
  vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname } = new URL(String(input));
    if (pathname === '/api/books/book-a/chapters') return Response.json({ chapters });
    if (pathname.startsWith('/api/books/book-a/chapters/')) {
      return Response.json({ chapter: chapters[Number(pathname.split('/').at(-1)) - 1] });
    }
    if (pathname === '/api/books/book-a') return Response.json({ book: { title: '书籍' } });
    if (pathname === '/api/voices') return Response.json({ voices: [] });
    if (pathname === '/api/capabilities') return Response.json({});
    if (pathname === '/api/me/books/book-a/cast') return Response.json({ bindings: [] });
    if (pathname === '/api/me/books/book-a/progress') {
      if (init?.method === 'PUT') return save(JSON.parse(String(init.body)));
      return Response.json({ progress: { chapter: 1, position: 0, cfi: null, chapter_title: '第二章' } });
    }
    throw new Error(`Unexpected request ${pathname}`);
  }));

  render(<ReadPage />);
  await screen.findByText('第二章正文');
  expect(save).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '第三章' }));
  await screen.findByText('第三章正文');
  expect(save).toHaveBeenCalledExactlyOnceWith({ chapter: 3, position: 0, cfi: null, chapter_title: '第三章' });
  await act(async () => failSave(new Response(null, { status: 503 })));
  expect((await screen.findByRole('status')).textContent).toContain('暂未保存');
  await waitFor(() => expect(screen.getByText('第三章正文')).toBeTruthy());
});
