import { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';

// A phone rotated into landscape still needs touch navigation and continuous lists.
export const adminMobileQuery = '(max-width: 800px), (orientation: landscape) and (pointer: coarse) and (hover: none) and (max-height: 500px)';

function subscribe(update: () => void) {
  const media = window.matchMedia?.(adminMobileQuery);
  media?.addEventListener?.('change', update);
  return () => media?.removeEventListener?.('change', update);
}

export function useAdminMobile() {
  return useSyncExternalStore(subscribe, () => window.matchMedia?.(adminMobileQuery)?.matches ?? window.innerWidth <= 800, () => false);
}

// react-window owns its viewport. These lists share the surrounding page instead.
export function useAdminWindow({ count, estimate, keyOf, enabled, initialOffset }: {
  count: number; estimate: number; keyOf: (index: number) => string | number; enabled: boolean; initialOffset?: number;
}) {
  const ref = useRef<HTMLElement | null>(null);
  const [margin, setMargin] = useState(0);
  const scrollElement = () => ref.current?.closest<HTMLElement>('[role="dialog"], .pbs-admin-main') ?? null;
  useLayoutEffect(() => {
    const node = ref.current;
    const main = scrollElement();
    if (!enabled || !node || !main) return;
    const update = () => setMargin(node.getBoundingClientRect().top - main.getBoundingClientRect().top + main.scrollTop);
    update();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(update);
    // Headers, filters and earlier lists may change height independently of this list.
    for (let el: HTMLElement | null = node; el && el !== main; el = el.parentElement) observer.observe(el);
    observer.observe(main);
    return () => observer.disconnect();
  }, [enabled, count > 0]);
  const virtualizer = useVirtualizer<HTMLElement, HTMLElement>({
    count, enabled, estimateSize: () => estimate, getItemKey: keyOf,
    getScrollElement: scrollElement, initialOffset: initialOffset ?? (() => scrollElement()?.scrollTop ?? 0),
    scrollMargin: margin, overscan: 6,
  });
  return { ref, virtualizer };
}
