import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { AdminChapterGrid } from '@/components/privateBookshelf/AdminChapterGrid';
import { bookViewport } from '@/__tests__/components/adminBookViewport';
import type { ChapterGridCell } from '@/services/privateBookshelf/adminTasks';

const bookId = '书/甲 &乙';
function cell(ordinal: number, state: ChapterGridCell['state'], title: string): ChapterGridCell {
  return { ordinal, title, state, queued: false, paused: false, awaiting_confirmation: false, audio_partial: false,
    task_ids: [], primary_task_id: null, reason: null };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});

test('uses the server state, complete titles and independent badges, without exposing ordinals or task IDs', () => {
  const title = '暮色渐深时穿过长长的隧道终于抵达港口';
  const chapters: ChapterGridCell[] = [
    { ...cell(101, 'failed', title), task_ids: ['audio:private'], primary_task_id: 'audio:private' },
    { ...cell(102, 'audio_processing', '归航'), queued: true },
    { ...cell(103, 'analyzing', '晨雾'), paused: true, awaiting_confirmation: true },
    cell(104, 'audio_ready', '信号'), { ...cell(105, 'analysis_ready', '山路'), audio_partial: true },
    cell(106, 'reclaimed', '海风'), cell(107, 'empty', '启程'),
  ];
  render(<AdminChapterGrid bookId={bookId} chapters={chapters} mobile={false} />);
  const legend = within(screen.getByRole('group', { name: '状态图例' }));
  const labels = ['需处理', '音频处理中', '分析中', '可播放', '待合成', '已回收', '未开始'];
  for (const text of [...labels, '排队中', '已暂停', '待确认']) expect(legend.getByText(text)).toBeTruthy();
  const buttons = screen.getAllByRole('button');
  expect(buttons).toHaveLength(7);
  buttons.forEach((button, i) => {
    const chapter = chapters[i]!;
    expect(button.title).toContain(chapter.title);
    expect(button.title).toContain(labels[i]);
    expect(button.getAttribute('aria-label')).toBe(button.title);
    expect(`${button.textContent} ${button.title}`).not.toMatch(/\d|private/);
    expect(within(button).getByText(chapter.audio_partial ? '部分可播' : labels[i]!)).toBeTruthy();
    expect(getComputedStyle(within(button).getByText(chapter.title)).textOverflow).toBe('ellipsis');
  });
  expect(buttons[1]!.title).toContain('排队中');
  expect(buttons[1]!.querySelector('.lucide-clock')).toBeTruthy();
  expect(buttons[2]!.title).toMatch(/已暂停.*待确认/);
  expect(buttons[2]!.querySelector('.lucide-pause')).toBeTruthy();
  expect(buttons[2]!.querySelector('.lucide-circle-question-mark, .lucide-circle-help')).toBeTruthy();
  expect(buttons[3]!.querySelectorAll('svg')).toHaveLength(1);
  expect(buttons[4]!.title).toContain('部分可播');
  expect(within(buttons[4]!).getByText('部分可播')).toBeTruthy();
  expect(buttons[6]!.querySelector('svg')).toBeNull();
  fireEvent.click(buttons[0]!);
  expect(window.location.hash).toBe(`#books/${encodeURIComponent(bookId)}/chapters/101/audio`);
  expect(screen.queryByRole('dialog')).toBeNull();
});

test.each([true, false])('virtualizes 2000 chapters through the final row (mobile=%s)', (mobile) => {
  const chapters = Array.from({ length: 2000 }, (_, i) => cell(i + 1, 'empty', `标题${i + 1}`));
  const { main, scroll } = bookViewport();
  render(<AdminChapterGrid bookId={bookId} chapters={chapters} mobile={mobile} />, { baseElement: main });
  expect(screen.getAllByRole('button').length).toBeLessThan(100);
  expect(screen.getByText('标题1')).toBeTruthy();
  expect(screen.queryByText('标题2000')).toBeNull();
  const viewport = screen.getByRole('region', { name: '章节状态' }).lastElementChild as HTMLElement;
  if (mobile) {
    expect(viewport.firstElementChild).toHaveProperty('style.height', `${Math.ceil(2000 / 3) * 66}px`);
    scroll(Math.ceil(2000 / 3) * 66 - main.clientHeight);
  } else {
    const scrollHeight = parseInt((viewport.firstElementChild as HTMLElement).style.height);
    const clientHeight = parseInt(viewport.style.height);
    Object.defineProperties(viewport, { scrollHeight: { value: scrollHeight }, clientHeight: { value: clientHeight } });
    fireEvent.scroll(viewport, { target: { scrollTop: scrollHeight - clientHeight } });
  }
  expect(screen.queryByText('标题1')).toBeNull();
  expect(screen.getAllByRole('button').length).toBeLessThan(100);
  fireEvent.click(screen.getByRole('button', { name: /标题2000/ }));
  expect(window.location.hash).toBe(`#books/${encodeURIComponent(bookId)}/chapters/2000/audio`);
});
