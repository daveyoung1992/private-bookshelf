import { useEffect, useLayoutEffect, useRef, type ReactNode } from 'react';
import { useAdminWindow } from './AdminMobile';

// Keep short lists in normal flow. The tail marker also covers a first batch
// that doesn't fill the screen and moves when filters or earlier sections resize.
export function AdminMobileRows<T>({ items, keyOf, render, estimate = 72, more, initialIndex = 0, position }: {
  items: readonly T[];
  keyOf: (item: T, index: number) => string | number;
  render: (item: T, index: number) => ReactNode;
  estimate?: number;
  initialIndex?: number;
  position?: { top: number };
  more?: () => void;
}) {
  const windowed = items.length > 24;
  const { ref, virtualizer } = useAdminWindow({ count: items.length, estimate, initialOffset: position?.top,
    keyOf: index => keyOf(items[index]!, index), enabled: windowed });
  const start = useRef(initialIndex);
  const savedTop = useRef(position?.top);
  useLayoutEffect(() => {
    const main = ref.current?.closest<HTMLElement>('.pbs-admin-main');
    if (!main || !position) return;
    if (savedTop.current && items.length) {
      main.scrollTop = savedTop.current;
      savedTop.current = undefined;
    }
    const remember = () => { position.top = main.scrollTop; };
    main.addEventListener('scroll', remember);
    return () => main.removeEventListener('scroll', remember);
  }, [ref, position, items.length]);
  const last = virtualizer.range?.endIndex;
  useLayoutEffect(() => {
    if (!start.current || !windowed || !virtualizer.scrollElement) return;
    const main = virtualizer.scrollElement;
    const margin = ref.current!.getBoundingClientRect().top - main.getBoundingClientRect().top + main.scrollTop;
    main.scrollTop = margin + start.current * estimate;
    start.current = 0;
  }, [windowed, virtualizer, estimate, ref]);
  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined' && windowed && last != null && last >= items.length - 7) more?.();
  }, [last, items.length, more, windowed]);
  useEffect(() => {
    const tail = ref.current?.lastElementChild;
    if (!more || !tail || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) more();
    }, { root: tail.closest('.pbs-admin-main'), rootMargin: `0px 0px ${estimate * 6}px` });
    observer.observe(tail);
    return () => observer.disconnect();
  }, [more, items.length, ref, estimate, windowed]);
  const rows = virtualizer.getVirtualItems();
  return <div ref={node => { ref.current = node; }} style={{ minWidth: 0 }}>
    {windowed ? <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
      <div style={{ position: 'absolute', width: '100%', top: 0,
        transform: `translateY(${(rows[0]?.start ?? virtualizer.options.scrollMargin) - virtualizer.options.scrollMargin}px)` }}>
        {rows.map(row => <div key={row.key} data-index={row.index} ref={virtualizer.measureElement} style={{ display: 'flow-root' }}>
          {render(items[row.index]!, row.index)}
        </div>)}
      </div>
    </div> : items.map((item, index) => <div key={keyOf(item, index)}>{render(item, index)}</div>)}
    {more && <div aria-hidden style={{ height: 1 }} />}
  </div>;
}
