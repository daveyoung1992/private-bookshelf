import { useCallback, useEffect, useRef, useState } from 'react';
import { aiError } from './AdminAiState';

// Bind every continuation to the exact first response, including a manual re-read of the same query.
export function useEditorPages<T>(first: T | undefined, enabled: boolean, hasNext: (last: T) => boolean,
  read: (last: T, signal: AbortSignal) => Promise<T>, fallback: string) {
  const [state, setState] = useState<{ first?: T; pages: T[]; loading: boolean; error: string }>({
    pages: [], loading: false, error: '',
  });
  const pending = useRef<AbortController | null>(null);
  const current = enabled ? first : undefined;
  if (state.first !== current) setState({ first: current, pages: current ? [current] : [], loading: false, error: '' });
  useEffect(() => () => {
    pending.current?.abort();
    pending.current = null;
  }, [current]);

  const last = state.pages.at(-1);
  const append = useCallback(async () => {
    if (!last || pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setState(previous => ({ ...previous, loading: true, error: '' }));
    try {
      const next = await read(last, controller.signal);
      if (!controller.signal.aborted) {
        setState(previous => ({ ...previous, pages: [...previous.pages, next], loading: false }));
      }
    } catch (failure) {
      if (!controller.signal.aborted) {
        setState(previous => ({ ...previous, loading: false, error: aiError(failure, fallback) }));
      }
    } finally {
      if (pending.current === controller) pending.current = null;
    }
  }, [last, read, fallback]);
  const more = last && hasNext(last) && !state.loading && !state.error ? append : undefined;
  return { pages: state.pages, loading: state.loading, error: state.error, more, retry: append };
}
