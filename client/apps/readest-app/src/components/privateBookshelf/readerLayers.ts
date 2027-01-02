import { useEffectEvent, useLayoutEffect, useRef } from 'react';
import { playbackHost } from '@/services/privateBookshelf/playbackNavigation';

// Pages Router preserves options when re-entering a page. Never copy a form,
// account, book, character, query or playback command into a history entry.
type Layer = 'toc' | 'people' | 'color' | 'font' | 'advanced' | 'settings' | 'player' | 'voice' | 'filter' | 'speed' | 'timer';
type Entry = { owner: string; layer: Layer };

function stack(state: History['state']): Entry[] {
  return state?.options?.pbsLayers ?? [];
}

// Sibling tools replace each other. Children (e.g. voice -> filter) have their
// own owner. Only the owner of the current layer can consume a Back action.
export function useReaderLayer<T extends Layer>(
  value: T | '', restore: (layer: T | '') => void, enabled = true, parent?: 'voice' | 'player' | 'font',
) {
  const owner = useRef('');
  const previous = useRef<T | ''>('');
  const switching = useRef<number | null>(null);
  const traverse = useEffectEvent(restore);
  useLayoutEffect(() => {
    if (!enabled) {
      previous.current = '';
      owner.current = '';
      switching.current = null;
      return;
    }
    const host = playbackHost();
    if (!host.history) return;
    // A nested panel can remount when Forward first reopens its parent.
    // Derive its identity from that visit, without retaining the previous draft.
    const source = parent && stack(host.history.state).findLast(item => item.layer === parent);
    owner.current ||= source ? `${source.owner}/${parent}` : crypto.randomUUID();
    const pop = (event: PopStateEvent) => {
      const layers = stack(event.state);
      const depth = switching.current;
      switching.current = null;
      if (depth === layers.length && layers.at(-1)?.owner === owner.current && previous.current) {
        const state = host.history.state;
        const pbsLayers = [...layers.slice(0, -1), { owner: owner.current, layer: previous.current }];
        host.history.replaceState({ ...state, options: { ...state.options, pbsLayers } }, '');
        return;
      }
      const next = layers.find(item => item.owner === owner.current)?.layer as T | undefined;
      if ((next ?? '') === previous.current) return;
      previous.current = next ?? '';
      traverse(previous.current);
    };
    host.addEventListener('popstate', pop);
    return () => host.removeEventListener('popstate', pop);
  }, [enabled, parent]);

  useLayoutEffect(() => {
    if (!enabled || !owner.current || previous.current === value) return;
    previous.current = value;
    const { history } = playbackHost();
    const state = history.state;
    const layers = stack(state);
    // Child layout effects run before the parent's first push in the same commit.
    const source = parent && layers.findLast(item => item.layer === parent);
    if (source) owner.current = `${source.owner}/${parent}`;
    const index = layers.findIndex(item => item.owner === owner.current);
    if (!value) {
      if (index >= 0) history.go(index - layers.length);
      return;
    }
    const entry = { owner: owner.current, layer: value };
    const withLayers = (pbsLayers: Entry[]) => ({ ...state, options: { ...state?.options, pbsLayers } });
    if (index >= 0 && index < layers.length - 1) {
      // Switching tabs with a nested Disclosure open first consumes that child.
      switching.current = index + 1;
      history.go(index + 1 - layers.length);
    } else if (index >= 0) {
      history.replaceState(withLayers([...layers.slice(0, index), entry]), '');
    } else {
      if (!state?.options?.pbsLayers) history.replaceState(withLayers([]), '');
      history.pushState(withLayers([...layers, entry]), '');
    }
  }, [enabled, value, parent]);
}

// A route push made before history.go() settles would itself be popped.
// Only continue from the same parent page, never replay a command on Forward.
export function afterPlayerClose(action: () => void) {
  const host = playbackHost();
  const layers = stack(host.history.state);
  if (layers.at(-1)?.layer !== 'player') return action();
  const source = host.location.href;
  host.addEventListener('popstate', event => {
    if (host.location.href === source && stack(event.state).length === layers.length - 1) action();
  }, { once: true });
}

export function focusVisibleControl(target: HTMLElement | null) {
  if (!target || !target.isConnected || target.closest('[inert], [hidden]')) return;
  target.focus({ preventScroll: true });
  const rect = target.getBoundingClientRect();
  const doc = target.ownerDocument;
  const center = doc.elementFromPoint?.(rect.x + rect.width / 2, rect.y + rect.height / 2);
  if (!center || !target.contains(center)) target.scrollIntoView?.({ block: 'center', behavior: 'instant' });
}
