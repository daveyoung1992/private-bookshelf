import { vi } from 'vitest';

export function mockListHeight(rowHeight: number) {
  // JSDOM does not dispatch a scroll event for a programmatic restoration.
  const scroll = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')!;
  vi.spyOn(Element.prototype, 'scrollTop', 'set').mockImplementation(function (this: Element, top: number) {
    if (this.scrollTop === top) return;
    scroll.set!.call(this, top);
    queueMicrotask(() => this.dispatchEvent(new Event('scroll')));
  });
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.matches('main') ? 558 : rowHeight;
  });
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.clientHeight;
  });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return new DOMRect(0, this.matches('main') ? 0 : -(this.closest('main')?.scrollTop ?? 0), 390, this.clientHeight);
  });
}
