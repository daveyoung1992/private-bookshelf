import { Button } from '@headlessui/react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ApiError } from '@/services/privateBookshelf';
import { aiError } from './AdminAiState';
import { useAdminWindow } from './AdminMobile';
import { TaskFeedback } from './AdminTaskDetail';
import {
  extendHistory, historyRows, locateHistory, PAGE_SIZE, restoredBatches, type Anchor, type Batch, type HistoryQuery,
  type HistoryReturn, type HistoryRow, type LoadHistory,
} from './AdminTaskHistory';

export type HistoryMeasure = { index: number; start: number; measure: (node: HTMLElement | null) => void };
type Action = 'open' | 'before' | 'after';
type Props = {
  entry: string; position: HistoryReturn; load: LoadHistory; query: HistoryQuery;
  render: (row: HistoryRow, measure?: HistoryMeasure) => ReactNode;
  empty: ReactNode; queue: (batch: Batch) => ReactNode;
};

export function AdminTaskHistoryMobile({ entry, position, load, query, render, empty, queue }: Props) {
  const [saved, setSaved] = useState(() => position.current?.entry === entry ? position.current : undefined);
  const [batches, setBatches] = useState<Batch[]>([]);
  const [action, setAction] = useState<Action | null>('open');
  const [restoring, setRestoring] = useState(false);
  const [failure, setFailure] = useState<{ action: Action; error: string; changed?: boolean }>();
  const rows = useMemo(() => historyRows(batches), [batches]);
  const first = batches[0];
  const last = batches.at(-1);
  const earlier = !!first?.offset;
  const more = last?.next_offset != null && last.next_offset > last.offset && !!last.tasks.length;
  // A complete single batch has its real height immediately, including wrapped errors.
  const windowed = rows.length > PAGE_SIZE || batches.length > 1 || earlier || more;
  const keyOf = useCallback((index: number) => rows[index]!.task.id, [rows]);
  const { ref, virtualizer } = useAdminWindow({ count: rows.length, estimate: 160, keyOf, enabled: windowed });
  const pending = useRef<Anchor | undefined>(undefined);
  const section = useRef<HTMLDivElement>(null);
  const main = () => section.current?.closest<HTMLElement>('.pbs-admin-main');
  const anchor = useCallback((): Anchor | undefined => {
    const element = main();
    const list = ref.current;
    if (!element || !list) return;
    const top = element.getBoundingClientRect().top;
    const item = windowed ? virtualizer.getVirtualItemForOffset(element.scrollTop) : undefined;
    const index = item?.index ?? Math.max(0, Array.from(list.children).findIndex(node => node.getBoundingClientRect().bottom > top));
    const row = rows[index];
    if (!row) return;
    const relativeTop = item ? item.start - element.scrollTop : list.children[index]!.getBoundingClientRect().top - top;
    return { id: row.task.id, offset: row.offset, index: row.index, top: relativeTop };
  }, [ref, rows, virtualizer, windowed]);

  useLayoutEffect(() => {
    position.rememberList = () => {
      const current = anchor();
      if (current && !pending.current) position.current = { entry, batches, anchor: current };
    };
    return () => { position.rememberList = undefined; };
  }, [position, entry, batches, anchor]);

  useLayoutEffect(() => {
    position.current = undefined;
    const element = main();
    if (element) element.scrollTop = 0;
  }, [position]);

  useEffect(() => {
    if (!action) return;
    const controller = new AbortController();
    const { signal } = controller;
    async function read(direction: Action) {
      if (direction === 'open') {
        const fresh = await locateHistory(load, { ...query, offset: saved?.anchor.offset ?? query.offset }, signal, saved?.anchor.id);
        pending.current = saved?.anchor;
        return restoredBatches(fresh, saved);
      }
      const extended = await extendHistory(load, query, batches, direction === 'before');
      signal.throwIfAborted();
      if (extended && direction === 'before') pending.current = anchor();
      return extended;
    }
    void read(action).then(result => {
      if (signal.aborted) return;
      if (result) {
        setRestoring(!!pending.current && result.some(batch => batch.tasks.length));
        setBatches(result);
      } else setFailure({ action, changed: true, error: '任务列表已变化，请刷新列表后继续。' });
      setAction(null);
    }, error => {
      if (signal.aborted) return;
      const denied = error instanceof ApiError && [401, 403].includes(error.status);
      if (denied) {
        setBatches([]);
        setSaved(undefined);
        pending.current = undefined;
        setRestoring(false);
      }
      setFailure({ action: denied ? 'open' : action, error: aiError(error, '暂时无法读取任务。') });
      setAction(null);
    });
    return () => controller.abort();
  }, [action, anchor, batches, load, query, saved]);

  const items = virtualizer.getVirtualItems();
  const ready = !windowed || items.length > 0;
  // The full height must be committed before writing scrollTop. A prepend uses the
  // same anchor as detail return, captured at response time in case the user moved.
  useLayoutEffect(() => {
    const target = pending.current;
    const element = main();
    if (!ready || !restoring || !element || !target || !rows.length) return;
    const found = rows.findIndex(row => row.task.id === target.id);
    const index = found >= 0 ? found : Math.min(rows.length - 1, Math.max(0, target.index - rows[0]!.offset));
    let frame = 0;
    let attempts = 0;
    let stable = 0;
    let lastHeight = -1;
    let observer: ResizeObserver | undefined;
    const finish = () => {
      cancelAnimationFrame(frame);
      observer?.disconnect();
      pending.current = undefined;
      setRestoring(false);
    };
    const align = () => {
      const list = ref.current;
      if (!list) return;
      const item = virtualizer.measurementsCache[index];
      const margin = list.getBoundingClientRect().top - element.getBoundingClientRect().top + element.scrollTop;
      const node = item ? list.querySelector<HTMLElement>(`[data-index="${index}"]`) : list.children[index];
      const start = node ? node.getBoundingClientRect().top - element.getBoundingClientRect().top + element.scrollTop
        : (item?.start ?? 0) + margin - virtualizer.options.scrollMargin;
      const top = Math.max(0, start - target.top);
      const aligned = Math.abs(element.scrollTop - top) < 1;
      if (!aligned) element.scrollTo({ top, behavior: 'instant' });
      const height = element.scrollHeight;
      stable = aligned && node && height === lastHeight ? stable + 1 : 0;
      lastHeight = height;
      if (++attempts < 45 && stable < 4) {
        frame = requestAnimationFrame(align);
        return;
      }
      finish();
    };
    if (typeof ResizeObserver !== 'undefined' && ref.current) {
      observer = new ResizeObserver(() => {
        stable = 0;
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(align);
      });
      observer.observe(ref.current);
    }
    const events = ['touchstart', 'wheel', 'keydown', 'pointerdown'];
    events.forEach(event => element.addEventListener(event, finish));
    align();
    return () => {
      cancelAnimationFrame(frame);
      observer?.disconnect();
      events.forEach(event => element.removeEventListener(event, finish));
    };
  }, [ready, rows, ref, restoring, virtualizer]);

  // Capture the end before TanStack measures newly visible rows. Only follow
  // growth at the actual end of the data, never a batch that can still append.
  useLayoutEffect(() => {
    const element = main();
    if (!element || !windowed || more || restoring || action || failure) return;
    let frame = 0;
    const atEnd = () => {
      const top = element.scrollTop;
      if (top <= 0 || element.scrollHeight - element.clientHeight - top > 1) return;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (element.scrollTop >= top && element.scrollHeight - element.clientHeight - element.scrollTop > 1) {
          virtualizer.scrollToEnd();
        }
      });
    };
    element.addEventListener('scroll', atEnd, { capture: true, passive: true });
    return () => {
      element.removeEventListener('scroll', atEnd, true);
      cancelAnimationFrame(frame);
    };
  }, [action, failure, more, restoring, virtualizer, windowed]);

  const range = virtualizer.range;
  useEffect(() => {
    if (action || failure || !first || restoring) return;
    if (range && Math.abs((virtualizer.scrollOffset ?? 0) - (main()?.scrollTop ?? 0)) > 1) return;
    if (more && range && range.endIndex >= rows.length - 7) setAction('after');
    else if (earlier && range && range.startIndex <= 6) setAction('before');
  }, [action, failure, first, earlier, more, range, rows.length, virtualizer, restoring]);

  function remember(event: React.MouseEvent<HTMLUListElement>) {
    const clicked = (event.target as Element).closest<HTMLElement>('li[data-index]');
    const index = Number(clicked?.dataset['index']);
    const record = rows[index];
    const current = record && clicked ? {
      id: record.task.id, offset: record.offset, index: record.index,
      top: clicked.getBoundingClientRect().top - (main()?.getBoundingClientRect().top ?? 0),
    } : anchor();
    if (current && !pending.current) position.current = { entry, batches, anchor: current };
  }
  function retry() {
    setFailure(undefined);
    setAction(failure?.action ?? 'before');
  }
  const feedback = failure?.changed ? <div className='pbs-admin-feedback'>
    <p role='alert' className='pbs-admin-message error'>{failure.error}</p>
    <Button className='pbs-admin-button' onClick={() => {
      setFailure(undefined);
      setSaved(undefined);
      setBatches([]);
      setAction('open');
    }}>刷新列表</Button>
  </div> : <TaskFeedback loading={!!action} error={failure?.error ?? ''} refresh={async () => retry()} />;
  // Loading feedback must not insert height above the visible anchor during a prepend.
  const before = failure?.action === 'before';
  return <div ref={section} className='pbs-admin-stack pbs-task-mobile-history'>
    {before && <div style={{ position: 'sticky', top: 0, zIndex: 1, height: 0 }}>
      <div className='pbs-admin-panel'>{feedback}</div>
    </div>}
    {earlier && !rows.length && !action && !failure && <Button className='pbs-admin-button' onClick={retry}>加载较新记录</Button>}
    {!!rows.length && <ul ref={node => { ref.current = node; }} className='pbs-task-history' onClickCapture={remember}
      style={windowed ? { position: 'relative', height: virtualizer.getTotalSize() } : undefined}>
      {windowed ? items.map(item => render(rows[item.index]!, {
        index: item.index, start: item.start - virtualizer.options.scrollMargin, measure: virtualizer.measureElement,
      })) : rows.map(row => render(row))}
    </ul>}
    {!before && feedback}
    {first && !rows.length && empty}
    {first && queue(first)}
  </div>;
}
