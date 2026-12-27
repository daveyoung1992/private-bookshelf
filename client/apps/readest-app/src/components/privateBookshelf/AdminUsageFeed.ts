import { useEffect, useState, type Dispatch, type SetStateAction } from 'react';
import { ApiError, type AiUsageCall, type AiUsageCallsPage, type PrivateBookshelfApi,
  type TtsManagedUsage, type TtsUsageAttempt } from '@/services/privateBookshelf';
import { aiError } from './AdminAiState';

export type UsageRow = { kind: 'ai'; row: AiUsageCall } | { kind: 'tts'; row: TtsUsageAttempt };
export const usageRowKey = (entry: UsageRow) => `${entry.kind}:${entry.row.id}`;
type Kind = UsageRow['kind'];
type Ledger = {
  query: string;
  // undefined starts the ledger, null closes it. Only successful reads advance it.
  cursor: string | undefined | null;
  requested: (string | undefined)[];
  loading: boolean;
  error: string;
};
type Feed = {
  api: PrivateBookshelfApi;
  ai: Ledger;
  tts: Ledger;
  aiSummary?: AiUsageCallsPage['summary'];
  ttsSummary?: TtsManagedUsage['summary'];
  rows: (UsageRow & { page: number })[];
  page: number;
};

function ledger(query: string): Ledger {
  return { query, cursor: query ? undefined : null, requested: [], loading: !!query, error: '' };
}
function start(api: PrivateBookshelfApi, ai: string, tts: string): Feed {
  return { api, ai: ledger(ai), tts: ledger(tts), rows: [], page: 0 };
}

function append(feed: Feed, kind: Kind, result: AiUsageCallsPage | TtsManagedUsage): Feed {
  const { requested, cursor } = feed[kind];
  if (cursor === null) return feed;
  const cursors = [...requested, cursor];
  const next = result.next_cursor;
  const entries: UsageRow[] = 'calls' in result
    ? result.calls.map(row => ({ kind: 'ai', row }))
    : result.attempts.map(row => ({ kind: 'tts', row }));
  const seen = new Set(feed.rows.map(usageRowKey));
  const rows = [...feed.rows];
  for (const entry of entries) {
    const key = usageRowKey(entry);
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push({ ...entry, page: requested.length });
  }
  // The server repeats whole-range summaries on every page. Keep one per source.
  return { ...feed, rows,
    aiSummary: feed.aiSummary ?? ('calls' in result ? result.summary : undefined),
    ttsSummary: feed.ttsSummary ?? ('attempts' in result ? result.summary : undefined),
    [kind]: { ...feed[kind], requested: cursors, loading: false,
      cursor: next && !cursors.includes(next) ? next : null },
  };
}

function useLedgerRead(api: PrivateBookshelfApi, kind: Kind, source: Ledger, update: Dispatch<SetStateAction<Feed>>, enabled: boolean) {
  useEffect(() => {
    if (!enabled || !source.loading) return;
    let current = true;
    const params = new URLSearchParams(source.query);
    if (source.cursor) params.set('cursor', source.cursor);
    async function read() {
      try {
        const result = await (kind === 'ai' ? api.adminAiUsageCalls(params) : api.adminTtsUsage(params));
        if (current) update(feed => feed[kind] === source ? append(feed, kind, result) : feed);
      } catch (failure) {
        if (!current) return;
        const error = aiError(failure, '暂时无法读取调用明细。');
        update(feed => {
          if (feed[kind] !== source) return feed;
          if (failure instanceof ApiError && [401, 403].includes(failure.status)) {
            const empty = start(api, feed.ai.query, feed.tts.query);
            for (const item of [empty.ai, empty.tts]) {
              item.loading = false;
              if (item.query) item.error = error;
            }
            return empty;
          }
          return { ...feed, [kind]: { ...source, loading: false, error } };
        });
      }
    }
    void read();
    return () => { current = false; };
  }, [api, kind, source, update, enabled]);
}

function queue(source: Ledger, page?: number): Ledger {
  if (source.loading || source.error || source.cursor === null || (page != null && source.requested.length > page)) return source;
  return { ...source, loading: true };
}

export function useUsageFeed(api: PrivateBookshelfApi, ai: string, tts: string, detail?: string) {
  const [feed, update] = useState(() => start(api, ai, tts));
  if (feed.api !== api || feed.ai.query !== ai || feed.tts.query !== tts) update(start(api, ai, tts));
  // The admin host aborts pending route reads on navigation. Resume the same
  // cursor on return. A direct TTS detail can only look in the first batch.
  useLedgerRead(api, 'ai', feed.ai, update, !detail);
  useLedgerRead(api, 'tts', feed.tts, update, !detail || (detail.startsWith('tts/') && !feed.tts.requested.length));

  function retry(kind: Kind) {
    update(prev => prev[kind].error ? { ...prev, [kind]: { ...prev[kind], loading: true, error: '' } } : prev);
  }
  function more(page?: number) {
    update(prev => {
      const ai = queue(prev.ai, page);
      const tts = queue(prev.tts, page);
      if (ai === prev.ai && tts === prev.tts && page == null) return prev;
      return { ...prev, ai, tts, page: page ?? prev.page };
    });
  }
  const sources = [feed.ai, feed.tts];
  return { ...feed, retry, more, reset: () => update(start(api, ai, tts)),
    loading: sources.some(item => item.loading),
    canLoad: sources.some(item => !item.loading && !item.error && item.cursor !== null),
    hasNext: sources.some(item => item.requested.length > feed.page + 1 || item.cursor !== null),
  };
}
