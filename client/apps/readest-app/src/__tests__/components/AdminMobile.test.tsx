import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { AdminLayout } from '@/components/privateBookshelf/AdminLayout';
import { adminMobileQuery, useAdminMobile } from '@/components/privateBookshelf/AdminMobile';

function Page({ entry, managed = false }: { entry: string; managed?: boolean }) {
  const mobile = useAdminMobile();
  return <AdminLayout ready route='tasks' scrollKey={entry} current='tasks'>
    <section data-managed-scroll={managed}>{mobile ? '手机' : '桌面'}</section>
  </AdminLayout>;
}

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

test('phone navigation and list controls follow one media query on rotation', () => {
  const media = Object.assign(new EventTarget(), { matches: false });
  const match = vi.fn((query: string) => query === adminMobileQuery ? media : null);
  vi.stubGlobal('matchMedia', match);
  render(<Page entry='history' />);
  expect(screen.getByText('桌面')).toBeTruthy();
  expect(document.querySelector('main')?.parentElement?.textContent).toContain(adminMobileQuery);
  media.matches = true;
  act(() => { media.dispatchEvent(new Event('change')); });
  expect(screen.getByText('手机')).toBeTruthy();
});

test('same path with distinct filters restores separately and respects a list-owned anchor', () => {
  const { rerender } = render(<Page entry='history&failed' />);
  const main = screen.getByRole('main');
  fireEvent.scroll(main, { target: { scrollTop: 685 } });
  rerender(<Page entry='history&ready' />);
  expect(main.scrollTop).toBe(0);
  fireEvent.scroll(main, { target: { scrollTop: 115 } });
  rerender(<Page entry='history&failed' />);
  expect(main.scrollTop).toBe(685);
  rerender(<Page entry='history&ready' managed />);
  expect(main.scrollTop).toBe(685);
});
