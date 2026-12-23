import type { DatabaseSync } from 'node:sqlite';
import type { UsageRow } from '../types.ts';
import {
  quotaTime, TTS_ATTEMPT_BUDGETS, TTS_ATTEMPT_SOURCES, TTS_ATTEMPT_STATUSES,
  type AttemptStatus, type TtsUsageAttempt,
} from './tts-quota.ts';

export { monthlyCharsUsed, recordUsage } from './personal-usage.ts';

export function usageReport(db: DatabaseSync): UsageRow[] {
  const rows = db.prepare(`SELECT u.username AS username, t.user_id AS user_id,
      t.provider AS provider, t.month AS month, t.chars AS chars, t.requests AS requests
    FROM tts_usage t JOIN users u ON u.id = t.user_id
    ORDER BY t.month DESC, u.username, t.provider`).all() as UsageRow[];
  return rows;
}

export type UsageSummary = {
  total_chars: number;
  total_requests: number;
  by_user: Array<{ username: string; chars: number; requests: number }>;
  by_provider: Array<{ provider: string; chars: number; requests: number }>;
  by_month: Array<{ month: string; chars: number; requests: number }>;
};

/** Admin-facing aggregate; no provider internals or per-user audio data. */
export function usageSummary(db: DatabaseSync, month?: string): UsageSummary {
  const where = month ? "WHERE t.month = ?" : "";
  const args = month ? [month] : [];
  const total = db.prepare(`SELECT
      COALESCE(SUM(chars), 0) AS chars, COALESCE(SUM(requests), 0) AS requests
    FROM tts_usage t ${where}`).get(...args) as { chars: number; requests: number };
  const byUser = db.prepare(`SELECT u.username AS username,
      SUM(t.chars) AS chars, SUM(t.requests) AS requests
    FROM tts_usage t JOIN users u ON u.id = t.user_id ${where ? "WHERE t.month = ?" : ""}
    GROUP BY u.username ORDER BY chars DESC`).all(...args) as UsageSummary["by_user"];
  const byProvider = db.prepare(`SELECT provider, SUM(chars) AS chars, SUM(requests) AS requests
    FROM tts_usage t ${where} GROUP BY provider ORDER BY chars DESC`).all(...args) as UsageSummary["by_provider"];
  const byMonth = db.prepare(`SELECT month, SUM(chars) AS chars, SUM(requests) AS requests
    FROM tts_usage t ${where} GROUP BY month ORDER BY month DESC`).all(...args) as UsageSummary["by_month"];
  return {
    total_chars: total.chars,
    total_requests: total.requests,
    by_user: byUser,
    by_provider: byProvider,
    by_month: byMonth,
  };
}

type AttemptCounts = { requests: number; chars: number };
export type TtsAttemptUsage = {
  attempts: TtsUsageAttempt[];
  next_cursor: string | null;
  summary: AttemptCounts & { by_status: Record<AttemptStatus, AttemptCounts> };
};

type AttemptRow = Omit<TtsUsageAttempt, 'started_at' | 'finished_at' | 'estimates'> & {
  estimates_json: string | null;
  rowid: number;
  started_at: number;
  finished_at: number | null;
};

const attemptSource = 'managed_tts_attempts a';
const attemptProjection = `SELECT a.rowid, a.id, a.account_id, a.voice_id, a.group_id, a.book_id, a.provider,
    a.source, a.budget, a.requested_chars, a.work_key, a.request_bytes, a.estimates_json, a.render_digest,
    a.status, a.error, a.upstream_status, a.failure_scope, a.failure_detail, a.latency_ms, a.dispatched_at AS started_at, a.finished_at FROM ${attemptSource}`;

export class TtsUsageError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, status: number) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

function invalidQuery(): never {
  throw new TtsUsageError('invalid_tts_usage_query', 400);
}

function usageCursor(cursor: string | null): [number, number] | undefined {
  if (cursor === null) return;
  if (!/^[A-Za-z0-9_-]{1,96}$/u.test(cursor)) invalidQuery();
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    invalidQuery();
  }
  if (!Array.isArray(decoded) || decoded.length !== 2 || !Number.isSafeInteger(decoded[0]) ||
      !Number.isSafeInteger(decoded[1]) || decoded[1] < 1) invalidQuery();
  return [decoded[0], decoded[1]];
}

function periodBoundary(value: string | null): number | undefined {
  if (value === null) return;
  if (/^\d{4}-\d{2}-\d{2}$/u.test(value)) {
    const time = Date.parse(value);
    if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== value) invalidQuery();
    return time;
  }
  const time = quotaTime(value);
  if (time === null) invalidQuery();
  return time;
}

function projectAttempt(row: AttemptRow): TtsUsageAttempt {
  const { rowid: _rowid, started_at, finished_at, estimates_json, ...attempt } = row;
  return {
    ...attempt,
    estimates: estimates_json === null ? null : JSON.parse(estimates_json) as TtsUsageAttempt['estimates'],
    started_at: new Date(started_at).toISOString(),
    finished_at: finished_at === null ? null : new Date(finished_at).toISOString(),
  };
}

/** Report only dispatched attempts. Filtered totals cover the entire selection across pages. */
export function listTtsAttemptUsage(db: DatabaseSync, params = new URLSearchParams(), now = Date.now()): TtsAttemptUsage {
  const rawLimit = params.get('limit');
  if (rawLimit !== null && !/^(?:[1-9][0-9]?|100)$/u.test(rawLimit)) invalidQuery();
  const limit = rawLimit === null ? 100 : Number(rawLimit);
  const cursor = usageCursor(params.get('cursor'));
  const predicates = ['a.dispatched_at IS NOT NULL'];
  const values: (string | number)[] = [];
  for (const name of ['account_id', 'provider', 'book_id', 'group_id', 'status', 'source', 'budget'] as const) {
    let value = params.get(name);
    if (name === 'provider' || name === 'book_id' || name === 'group_id') {
      const missing = params.get(`${name}_missing`);
      if (missing !== null) {
        if (missing !== '1' || (value !== null && value !== '')) invalidQuery();
        value = '';
      }
    }
    if (value === null) continue;
    if (value.length > 128 || /[\u0000-\u001f\u007f]/u.test(value) ||
        (name === 'status' && !TTS_ATTEMPT_STATUSES.some((status) => status === value)) ||
        (name === 'source' && !TTS_ATTEMPT_SOURCES.some((source) => source === value)) ||
        (name === 'budget' && !TTS_ATTEMPT_BUDGETS.some((budget) => budget === value)) ||
        (name === 'account_id' && !value)) invalidQuery();
    predicates.push(value === '' ? `a.${name} IS NULL` : `a.${name} = ?`);
    if (value !== '') values.push(value);
  }
  const month = params.get('month');
  const from = periodBoundary(params.get('from'));
  const to = periodBoundary(params.get('to'));
  if (from !== undefined && to !== undefined && from >= to) invalidQuery();
  if (month !== null) {
    if (from !== undefined || to !== undefined || !/^\d{4}-(?:0[1-9]|1[0-2])$/u.test(month)) invalidQuery();
    const start = new Date(`${month}-01T00:00:00Z`);
    const end = new Date(start);
    end.setUTCMonth(end.getUTCMonth() + 1);
    predicates.push('a.dispatched_at >= ? AND a.dispatched_at < ?');
    values.push(start.getTime(), end.getTime());
  }
  if (from !== undefined) { predicates.push('a.dispatched_at >= ?'); values.push(from); }
  if (to !== undefined) { predicates.push('a.dispatched_at < ?'); values.push(to); }

  const where = predicates.join(' AND ');
  const read = () => {
    const by_status = { pending: { requests: 0, chars: 0 }, succeeded: { requests: 0, chars: 0 },
      rejected: { requests: 0, chars: 0 }, uncertain: { requests: 0, chars: 0 } };
    const summary = { requests: 0, chars: 0, by_status };
    const counts = db.prepare(`SELECT status, COUNT(*) AS requests, SUM(requested_chars) AS chars
      FROM ${attemptSource} WHERE ${where} GROUP BY status`).all(...values) as (AttemptCounts & { status: AttemptStatus })[];
    for (const { status, requests, chars } of counts) {
      by_status[status] = { requests, chars };
      summary.requests += requests;
      summary.chars += chars;
    }
    const pageFilter = cursor ? ' AND (a.dispatched_at, a.rowid) < (?, ?)' : '';
    const rows = db.prepare(`${attemptProjection} WHERE ${where}${pageFilter}
      ORDER BY a.dispatched_at DESC, a.rowid DESC LIMIT ?`).all(...values, ...(cursor ?? []), limit + 1) as AttemptRow[];
    const more = rows.length > limit;
    if (more) rows.pop();
    const last = rows.at(-1);
    return {
      attempts: rows.map(projectAttempt), summary,
      next_cursor: more && last ? Buffer.from(JSON.stringify([last.started_at, last.rowid])).toString('base64url') : null,
    };
  };
  // Usage queries are strictly read-only. Expired reservations are maintained by dispatch/maintenance jobs.
  return read();
}
