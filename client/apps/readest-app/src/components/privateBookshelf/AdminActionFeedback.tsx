import { useEffect, useRef, type ReactNode } from 'react';

/** Keep feedback and its next action together in the owning scroll area. */
export function AdminActionFeedback({ message, children, autoFocus = true, className }: {
  message: string; children?: ReactNode; autoFocus?: boolean; className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const target = ref.current;
    if (!target || !autoFocus) return;
    target.focus({ preventScroll: true });
    const scroller = target.closest<HTMLElement>('footer, main');
    if (!scroller) return;
    const viewport = window.visualViewport;
    function reveal() {
      if (!target || !scroller || document.activeElement !== target) return;
      const bounds = scroller.getBoundingClientRect();
      const padding = getComputedStyle(scroller);
      const top = Math.max(bounds.top + (parseFloat(padding.scrollPaddingTop) || 0), viewport?.offsetTop ?? 0);
      const bottom = Math.min(bounds.bottom - (parseFloat(padding.scrollPaddingBottom) || 0),
        viewport ? viewport.offsetTop + viewport.height : window.innerHeight);
      const rect = target.getBoundingClientRect();
      if (rect.top < top || rect.bottom > bottom) {
        scroller.scrollTop += Math.min(rect.top - top, Math.max(0, rect.bottom - bottom));
      }
    }
    const frame = requestAnimationFrame(reveal);
    viewport?.addEventListener('resize', reveal);
    return () => { cancelAnimationFrame(frame); viewport?.removeEventListener('resize', reveal); };
  }, [autoFocus, message]);
  return <div ref={ref} role='alert' tabIndex={-1} className={className} style={{ overflowWrap: 'anywhere' }}>
    {message}{children}
  </div>;
}
