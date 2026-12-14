import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { recordAudit } from '../audit.ts';
import { withImmediateTransaction } from '../db.ts';
import type { UsageRow, User } from '../types.ts';
import { TtsProviderError } from './provider.ts';
import { releaseUnchargedForegroundWork } from './plan-work.ts';
import {
  finishTtsAttempt, insertTtsAttempt, quotaTime, recoverExpiredTtsAttempts, TTS_ATTEMPT_STATUSES,
  type AttemptStatus, type TtsReconciliationOutcome, type TtsUsageAttempt,
} from './tts-quota.ts';

export type { TtsReconciliationOutcome } from './tts-quota.ts';

/** Local usage accounting, adapted from TTS core `usage.ts` / `reports.py` (ISC). */
export function recordUsage(
  db: DatabaseSync,
  userId: string,
  provider: string,
  chars: number,
  now = new Date(),
): void {
  const month = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
  db.prepare(`INSERT INTO tts_usage (user_id, provider, month, chars, requests)
    VALUES (?, ?, ?, ?, 1)
    ON CONFLICT(user_id, provider, month) DO UPDATE SET
      chars = chars + excluded.chars,
      requests = requests + 1`)
    .run(userId, provider, month, chars);
}

export function monthlyCharsUsed(db: DatabaseSync, userId: string, now = new Date()): number {
  const month = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
  const row = db.prepare("SELECT chars FROM tts_usage WHERE user_id = ? AND month = ?")
    .get(userId, month) as { chars: number } | undefined;
  return row?.chars ?? 0;
}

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

type AttemptRow = Omit<TtsUsageAttempt, 'started_at' | 'finished_at' | 'reconciliation' | 'estimates'> & {
  estimates_json: string | null;
  rowid: number;
  started_at: number;
  finished_at: number | null;
  outcome: TtsReconciliationOutcome | null;
  reconciled_at: number | null;
  actor_id: string | null;
};

const attemptSource = 'managed_tts_attempts a LEFT JOIN tts_attempt_reconciliations r ON a.id = r.attempt_id';
const attemptProjection = `SELECT a.rowid, a.id, a.account_id, a.voice_id, a.group_id, a.book_id, a.provider,
    a.requested_chars, a.work_key, a.request_bytes, a.estimates_json, a.render_digest,
    a.status, a.error, a.dispatched_at AS started_at, a.finished_at,
    r.outcome, r.reconciled_at, r.actor_id FROM ${attemptSource}`;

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
  const { rowid: _rowid, started_at, finished_at, outcome, reconciled_at, actor_id, estimates_json, ...attempt } = row;
  return {
    ...attempt,
    estimates: estimates_json === null ? null : JSON.parse(estimates_json) as TtsUsageAttempt['estimates'],
    started_at: new Date(started_at).toISOString(),
    finished_at: finished_at === null ? null : new Date(finished_at).toISOString(),
    reconciliation: outcome !== null && reconciled_at !== null && actor_id !== null
      ? { outcome, reconciled_at: new Date(reconciled_at).toISOString(), actor_id } : null,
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
  for (const name of ['account_id', 'provider', 'book_id', 'group_id', 'status'] as const) {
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

  const reconciliation = params.get('reconciliation');
  if (reconciliation === 'unresolved') {
    predicates.push("a.status = 'uncertain' AND r.outcome IS NULL");
  } else if (reconciliation === 'charged' || reconciliation === 'not_charged') {
    predicates.push('r.outcome = ?');
    values.push(reconciliation);
  } else if (reconciliation !== null) {
    invalidQuery();
  }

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
  // The router already recovered expired leases for its account snapshots in the same transaction.
  if (db.isTransaction) return read();
  return withImmediateTransaction(db, () => {
    recoverExpiredTtsAttempts(db, now);
    return read();
  });
}

/** Store an explicit administrative billing decision independently of response and quota accounting. */
export function reconcileTtsAttempt(db: DatabaseSync, attemptId: string, outcome: unknown,
  admin: Pick<User, 'id' | 'username' | 'role'>, now = Date.now(),
): TtsUsageAttempt {
  if (admin.role !== 'admin') throw new TtsUsageError('tts_reconciliation_forbidden', 403);
  if (outcome !== 'charged' && outcome !== 'not_charged') throw new TtsUsageError('invalid_tts_reconciliation', 400);
  const reconcile = () => {
    recoverExpiredTtsAttempts(db, now);
    const find = db.prepare(`${attemptProjection} WHERE a.id = ? AND a.dispatched_at IS NOT NULL`);
    const row = find.get(attemptId) as AttemptRow | undefined;
    if (!row) throw new TtsUsageError('tts_attempt_not_found', 404);
    if (row.outcome === outcome) return projectAttempt(row);
    if (row.status !== 'uncertain' || row.outcome !== null) throw new TtsUsageError('tts_reconciliation_conflict', 409);
    db.prepare(`INSERT INTO tts_attempt_reconciliations (attempt_id, outcome, reconciled_at, actor_id)
      VALUES (?, ?, ?, ?)`).run(attemptId, outcome, now, admin.id);
    if (outcome === 'not_charged') releaseUnchargedForegroundWork(db, attemptId, now);
    recordAudit(db, { actor_id: admin.id, actor_username: admin.username, action: 'admin.tts.usage.reconcile',
      target: attemptId, outcome: 'success', detail: outcome, at: new Date(now).toISOString() });
    return projectAttempt({ ...row, outcome, reconciled_at: now, actor_id: admin.id });
  };
  return db.isTransaction ? reconcile() : withImmediateTransaction(db, reconcile);
}

/** Legacy routing uses the same ledger after HTTP input and provider preflight have passed. */
export async function trackUnmanagedTtsAttempt<T>(db: DatabaseSync, attempt: {
  provider: string; voiceId: string; bookId: string | null; userId: string; chars: number; signal?: AbortSignal;
}, run: () => Promise<T>): Promise<T> {
  attempt.signal?.throwIfAborted();
  const id = randomUUID();
  insertTtsAttempt(db, { ...attempt, id, accountId: `legacy:${attempt.provider}`, groupId: null }, Date.now(), true);
  let result: T;
  try {
    result = await run();
  } catch (failure) {
    const error = failure instanceof TtsProviderError ? failure : undefined;
    // The legacy adapters use ordinary errors for format and Qwen length checks. Transport
    // failures are typed, with caller cancellation handled separately after dispatch.
    if (!error && !attempt.signal?.aborted && failure instanceof Error &&
        (failure.message.startsWith('unsupported format') ||
          (attempt.provider === 'mock' && failure.message.startsWith('format ') && failure.message.endsWith(' requires a real provider')) ||
          (attempt.provider === 'qwen' && failure.message === 'Qwen text exceeds 240 characters'))) {
      db.prepare("DELETE FROM managed_tts_attempts WHERE id = ? AND status = 'pending'").run(id);
      throw failure;
    }
    const uncertain = !error || error.uncertain || error.code === 'timeout' || error.code === 'invalid_output';
    const code = error?.code ?? (attempt.signal?.aborted ? 'canceled' : 'unavailable');
    finishTtsAttempt(db, id, uncertain ? 'uncertain' : 'rejected', code, Date.now());
    throw failure;
  }
  finishTtsAttempt(db, id, 'succeeded', null, Date.now());
  return result;
}
