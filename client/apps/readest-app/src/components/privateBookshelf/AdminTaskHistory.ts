import type { AdminTask, AdminTaskPage, AdminTaskQuery } from '@/services/privateBookshelf/adminTasks';

export const PAGE_SIZE = 30;
export type LoadHistory = (query: AdminTaskQuery) => Promise<AdminTaskPage>;
export type HistoryQuery = AdminTaskQuery & { offset: number };
export type Batch = AdminTaskPage & { offset: number };
export type HistoryRow = { task: AdminTask; offset: number; index: number };
export type Anchor = { id: string; offset: number; top: number; index: number };
export type HistoryReturn = { current?: { entry: string; batches: Batch[]; anchor: Anchor }; rememberList?: () => void };

export function historyRows(batches: Batch[]) {
  const rows = new Map<string, HistoryRow>();
  for (const { tasks, offset } of batches) {
    tasks.forEach((task, i) => {
      if (!rows.has(task.id)) rows.set(task.id, { task, offset, index: offset + i });
    });
  }
  return Array.from(rows.values());
}

// Only look one batch either side of the original position. Never scan the history by ID.
export async function locateHistory(load: LoadHistory, query: HistoryQuery, signal: AbortSignal, id?: string) {
  const read = async (offset: number) => {
    const page = await load({ ...query, offset, limit: PAGE_SIZE });
    signal.throwIfAborted();
    return { ...page, offset };
  };
  const initial = await read(query.offset);
  if (id && !initial.tasks.some(task => task.id === id)) {
    const adjacent = [query.offset - PAGE_SIZE, initial.next_offset];
    for (const offset of adjacent) {
      if (offset == null || offset < 0 || Math.abs(offset - query.offset) !== PAGE_SIZE) continue;
      const batch = await read(offset);
      if (batch.tasks.some(task => task.id === id) || (!initial.tasks.length && batch.tasks.length)) return batch;
    }
  }
  return initial;
}

export function restoredBatches(fresh: Batch, saved?: HistoryReturn['current']) {
  const old = saved?.batches.find(batch => batch.offset === fresh.offset);
  // Reuse the rest of the session's range only if the anchor batch still lines up.
  if (!saved || !old || fresh.next_offset !== old.next_offset || fresh.tasks.length !== old.tasks.length ||
      fresh.tasks.some((task, i) => task.id !== old.tasks[i]?.id)) return [fresh];
  return saved.batches.map(batch => batch === old ? fresh : batch);
}

// Read one extra record across the join in either direction. Keep raw batches for
// boundary checks, even when a repeated ID is omitted from the displayed rows.
export async function extendHistory(load: LoadHistory, query: HistoryQuery, batches: Batch[], before: boolean) {
  const edge = before ? batches[0]! : batches.at(-1)!;
  const next = edge.next_offset;
  if (before ? !edge.offset : next == null || next <= edge.offset) return batches;
  const offset = before ? Math.max(0, edge.offset - PAGE_SIZE) : next! - 1;
  const limit = before ? edge.offset - offset + 1 : PAGE_SIZE + 1;
  const page = await load({ ...query, offset, limit });
  if (before) {
    if (!edge.tasks.length) return [{ ...page, offset }];
    if (page.tasks[limit - 1]?.id !== edge.tasks[0]?.id) return null;
    const batch = { ...page, offset, tasks: page.tasks.slice(0, limit - 1), next_offset: edge.offset };
    return [batch, ...batches];
  }
  if (!edge.tasks.length || page.tasks[0]?.id !== edge.tasks.at(-1)?.id) return null;
  return [...batches, { ...page, offset: next!, tasks: page.tasks.slice(1) }];
}
