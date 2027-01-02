import { useCallback, useEffect, useLayoutEffect, useRef, type ReactNode, type RefObject } from 'react';
import { useAdminWindow } from './AdminMobile';
import { usageRowKey, type UsageRow } from './AdminUsageFeed';

export type UsagePosition = { key: string; top: number; scroll: number };
const estimate = 90;

export function AdminUsageMobile({ rows, render, more, position }: {
  rows: UsageRow[]; render: (entry: UsageRow) => ReactNode; more?: () => void;
  position: RefObject<UsagePosition | undefined>;
}) {
  const windowed = rows.length > 24;
  const keyOf = useCallback((index: number) => usageRowKey(rows[index]!), [rows]);
  const { ref, virtualizer } = useAdminWindow({ count: rows.length, estimate, keyOf, enabled: windowed });
  const tail = useRef<HTMLDivElement>(null);
  const height = virtualizer.getTotalSize();
  // WebKit reports a resize loop when measuring new rows changes the observed panel
  // in the same delivery. The virtualizer refreshes its options on every render.
  useLayoutEffect(() => {
    virtualizer.options.useAnimationFrameWithResizeObserver = true;
  });
  const main = () => ref.current?.closest<HTMLElement>('.pbs-admin-main');

  function remember() {
    const element = main();
    if (!element) return;
    const top = element.getBoundingClientRect().top;
    const first = Array.from(ref.current!.querySelectorAll<HTMLElement>('[data-index]'))
      .find(node => node.getBoundingClientRect().bottom > top);
    if (first) position.current = { key: keyOf(Number(first.dataset['index'])),
      top: first.getBoundingClientRect().top - top, scroll: element.scrollTop };
  }

  // Restore against the new virtual height, not the old scrollTop. Previously measured
  // rows outside the window are estimates again after returning from a detail page.
  useLayoutEffect(() => {
    const element = main();
    const saved = position.current;
    position.current = undefined;
    if (!element || !ref.current) return;
    const index = saved ? rows.findIndex(entry => usageRowKey(entry) === saved.key) : -1;
    const item = virtualizer.measurementsCache[index];
    if (!saved || !windowed || !item) {
      element.scrollTop = saved?.scroll ?? 0;
      return;
    }
    const margin = ref.current.getBoundingClientRect().top - element.getBoundingClientRect().top + element.scrollTop;
    element.scrollTop = margin + item.start - virtualizer.options.scrollMargin - saved.top;
    // Correct the residual offset as the virtualizer measures the partially visible
    // row. Stop on a stable anchor, after a bounded wait, or on user input.
    let frame = 0;
    let stable = 0;
    let remaining = 8;
    const finish = () => {
      cancelAnimationFrame(frame);
      element.removeEventListener('pointerdown', finish);
      element.removeEventListener('wheel', finish);
    };
    const align = () => {
      const node = ref.current?.querySelector<HTMLElement>(`[data-index="${index}"]`);
      const delta = node && node.getBoundingClientRect().top - element.getBoundingClientRect().top - saved.top;
      stable = delta != null && Math.abs(delta) < 1 ? stable + 1 : 0;
      if (delta) element.scrollTop += delta;
      remaining -= 1;
      if (stable >= 3 || !remaining) finish();
      else frame = requestAnimationFrame(align);
    };
    element.addEventListener('pointerdown', finish);
    element.addEventListener('wheel', finish);
    frame = requestAnimationFrame(align);
    return finish;
  }, [position]);

  useEffect(() => {
    if (!more || !tail.current || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) more();
    }, { root: main(), rootMargin: `0px 0px ${6 * estimate}px` });
    observer.observe(tail.current);
    return () => observer.disconnect();
  }, [more]);

  const items = virtualizer.getVirtualItems();
  return <div data-managed-scroll='true' ref={node => { ref.current = node; }} onClickCapture={remember}>
    {windowed ? <div style={{ position: 'relative', height }}>
      {items.map(item => <div key={item.key} data-index={item.index} ref={virtualizer.measureElement}
        style={{ position: 'absolute', width: '100%', top: 0, transform: `translateY(${item.start - virtualizer.options.scrollMargin}px)`,
          borderTop: '1px solid var(--admin-line)' }}>
        {render(rows[item.index]!)}
      </div>)}
    </div> : rows.map((entry, index) => <div key={usageRowKey(entry)} data-index={index}
      style={{ borderTop: '1px solid var(--admin-line)' }}>{render(entry)}</div>)}
    <div ref={tail} aria-hidden style={{ height: 1 }} />
  </div>;
}
