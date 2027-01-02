import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { focusVisibleControl, useReaderLayer } from '@/components/privateBookshelf/readerLayers';

// Headless UI owns the font Disclosure, including its keyboard interactions.
// Observe its public expanded state and use the same toggle for traversal.
export function useReaderToolHistory(
  footer: RefObject<HTMLDivElement | null>, enabled: boolean, tab: string,
  setTab: (tab: string) => void, showToolbar: () => void,
) {
  const tool = tab === 'toc' || tab === 'color' || tab === 'people' || tab === 'font' ? tab : '';
  const last = useRef('');
  const [advanced, setAdvanced] = useState(false);
  const disclosure = () => footer.current?.querySelector<HTMLButtonElement>('.footerbar-font-mobile button[aria-expanded]');
  useReaderLayer(tool, next => {
    showToolbar();
    setTab(next);
  }, enabled);
  useReaderLayer(advanced ? 'advanced' : '', next => {
    const button = disclosure();
    if (!button || (button.getAttribute('aria-expanded') === 'true') === !!next) return;
    button.click();
    if (!next) focusVisibleControl(button);
  }, enabled && tool === 'font', 'font');

  useLayoutEffect(() => {
    if (!enabled || tool !== 'font') {
      setAdvanced(false);
      return;
    }
    const button = disclosure();
    if (!button) return;
    const sync = () => setAdvanced(button.getAttribute('aria-expanded') === 'true');
    const observer = new MutationObserver(sync);
    observer.observe(button, { attributeFilter: ['aria-expanded'] });
    sync();
    return () => observer.disconnect();
  }, [enabled, tool]);

  useLayoutEffect(() => {
    const previous = last.current;
    last.current = enabled ? tool : '';
    if (!enabled) return;
    if (!tool) {
      if (!previous) return;
      const bar = footer.current;
      if (!bar || bar.inert || bar.closest('[inert]')) return;
      const target = bar.querySelector<HTMLButtonElement>(`.pbs-tool-${previous}`) ??
        bar.querySelector<HTMLButtonElement>('.pbs-tool-more');
      // Restore in the same commit. A deferred focus could steal the user's next Tab.
      focusVisibleControl(target);
      return;
    }
    if (tool === 'color') return; // Native dialog cancellation handles Escape.
    const dismiss = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing ||
          document.querySelector('dialog[open], [aria-modal="true"], [data-pbs-more-tools]')) return;
      event.preventDefault();
      event.stopPropagation();
      const button = tool === 'font' && disclosure();
      if (button && button.getAttribute('aria-expanded') === 'true') {
        button.click();
        focusVisibleControl(button);
      } else setTab('');
    };
    window.addEventListener('keydown', dismiss, true);
    return () => window.removeEventListener('keydown', dismiss, true);
  }, [enabled, tool, footer, setTab]);
}
