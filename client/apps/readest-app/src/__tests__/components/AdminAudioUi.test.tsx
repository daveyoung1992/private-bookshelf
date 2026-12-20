import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { AudioProgress, castHref, taskReason } from '@/components/privateBookshelf/AdminAudioUi';

afterEach(cleanup);

test('list and detail share the same progress, excluding empty totals and rounding only completed work to 100%', () => {
  const { rerender, container } = render(<AudioProgress completed={0} total={0} />);
  expect(container.textContent).toBe('');
  rerender(<AudioProgress completed={0} total={5} />);
  expect(container.textContent).toBe('');
  rerender(<AudioProgress completed={1} total={800} compact />);
  expect(screen.getByText('<1%')).toBeTruthy();
  expect(screen.queryByText('1 / 800 章')).toBeNull();
  rerender(<AudioProgress completed={799} total={800} />);
  expect(screen.getByText('99%')).toBeTruthy();
  expect(screen.getByText('799 / 800 章')).toBeTruthy();
  expect(screen.getByRole('progressbar', { name: '任务进度' })).toHaveProperty('value', 799);
  rerender(<AudioProgress completed={800} total={800} />);
  expect(screen.getByText('100%')).toBeTruthy();
});

test('cast routes distinguish task records, inventory and ordinary book navigation', () => {
  expect(castHref('b/1', 'stock')).toBe('#books/b%2F1/cast/stock');
  expect(castHref('b/1', 'tasks')).toBe('#books/b%2F1/cast/tasks');
  expect(castHref('b/1')).toBe('#books/b%2F1/cast');
});

test('reasons present a safe explanation for unrecognized service responses', () => {
  expect(taskReason('provider/private/key', true)).not.toContain('provider');
  expect(taskReason('unknown_usage', true)).toMatch(/避免重复扣费/);
  expect(taskReason('capacity', true)).not.toMatch(/并发|派发/);
  expect(taskReason('toString')).toMatch(/核对/);
});
