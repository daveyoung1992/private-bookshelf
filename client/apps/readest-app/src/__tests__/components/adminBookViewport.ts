import { fireEvent } from '@testing-library/react';
import { onTestFinished, vi } from 'vitest';
import { adminMobileQuery } from '@/components/privateBookshelf/AdminMobile';

// jsdom has no layout or automatic scroll events for programmatic scrollTop writes.
export function bookViewport(margin = 180, height = 360) {
  const media = window.matchMedia('');
  vi.spyOn(window, 'matchMedia').mockImplementation(query => ({ ...media, matches: query === adminMobileQuery }));
  const main = document.createElement('main');
  main.className = 'pbs-admin-main';
  document.body.appendChild(main);
  onTestFinished(() => main.remove());
  Object.defineProperties(main, {
    clientHeight: { value: height }, clientWidth: { value: 360 }, scrollHeight: { value: 200000 },
  });
  const rect = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this !== main && main.contains(this)) {
      const row = this.classList.contains('pbs-ch-grid-row') ? parseFloat(this.style.top) : 0;
      const grid = this.closest('.pbs-ch-list') && main.querySelector<HTMLElement>('.pbs-ch-grid > div:last-child > div');
      return new DOMRect(0, margin + row + (grid ? parseFloat(grid.style.height) : 0) - main.scrollTop, 320, 62);
    }
    return rect.call(this);
  });
  return { main, scroll: (offset: number) => fireEvent.scroll(main, { target: { scrollTop: margin + offset } }) };
}
