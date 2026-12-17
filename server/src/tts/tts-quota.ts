import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { withImmediateTransaction } from '../db.ts';
import { recordUsage } from './personal-usage.ts';
import type { TtsFailure } from './provider.ts';
import { recoverTtsPlanWorkStates } from './plan-work.ts';
import type { Estimate, SpeechUnit } from './prepare-speech.ts';

export type TtsBilling = 'auto' | 'plan' | 'payg';

type WindowPeriod = '1h' | '5h' | 'day' | 'week' | 'month' | 'other';
type UsageUnit = Exclude<SpeechUnit, 'currency'>;
export const TTS_ATTEMPT_STATUSES = ['pending', 'succeeded', 'rejected', 'uncertain'] as const;
export type AttemptStatus = typeof TTS_ATTEMPT_STATUSES[number];
export const TTS_ATTEMPT_SOURCES = ['immediate', 'background', 'preview'] as const;
export type TtsAttemptSource = typeof TTS_ATTEMPT_SOURCES[number];
export const TTS_ATTEMPT_BUDGETS = ['personal', 'public', 'admin'] as const;
export type TtsAttemptBudget = typeof TTS_ATTEMPT_BUDGETS[number];
export const MAX_DISPATCHES_PER_TARGET = 11;
const PERIODS: readonly string[] = ['1h', '5h', 'day', 'week', 'month', 'other'];
const UNITS: readonly string[] = ['characters', 'seconds', 'credits', 'requests', 'tokens', 'percent'];
const MAX_FILE_BYTES = 256 * 1024;
export const TTS_RESERVATION_MS = 5 * 60_000;

/** One trusted, server-local file per account. Absolute times are ISO 8601 with a timezone. */
export type TtsQuotaFile = {
  as_of: string;
  valid_until?: string;
  windows?: {
    period: WindowPeriod;
    unit: UsageUnit | 'currency';
    currency?: string;
    starts_at?: string;
    reset_at?: string;
    used?: number;
    limit?: number;
    used_percent?: number;
    exhausted?: boolean;
  }[];
  balance?: {
    currency?: string;
    unit?: Exclude<UsageUnit, 'percent'>;
    remaining?: number;
    insufficient?: boolean;
  };
};

type NormalizedWindow = {
  period: WindowPeriod;
  unit: UsageUnit | 'currency';
  currency: string | null;
  starts_at: string | null;
  reset_at: string | null;
  used: number | null;
  limit: number | null;
  used_percent: number | null;
  exhausted: boolean | null;
  local_chars: number | null;
  reserved_chars: number | null;
  effective_used: number | null;
  local_usage: number | null;
  reserved_usage: number | null;
  usage_unknown: boolean;
};

type NormalizedBalance = {
  currency: string | null;
  unit: Exclude<UsageUnit, 'percent'> | null;
  remaining: number | null;
  insufficient: boolean | null;
  effective_remaining: number | null;
  usage_unknown: boolean;
};

export type AccountQuotaSnapshot = {
  account_id: string;
  billing: TtsBilling;
  status: 'known' | 'unknown';
  as_of: string | null;
  windows: NormalizedWindow[];
  balance: NormalizedBalance | null;
  holds: { code: TtsFailure; retry_at: string | null }[];
};

export type TtsUsageAttempt = {
  id: string;
  account_id: string;
  voice_id: string;
  group_id: string | null;
  book_id: string | null;
  provider: string | null;
  source: TtsAttemptSource | null;
  budget: TtsAttemptBudget | null;
  requested_chars: number;
  work_key: string | null;
  request_bytes: number | null;
  estimates: Estimate[] | null;
  render_digest: string | null;
  status: AttemptStatus;
  error: TtsFailure | 'canceled' | null;
  started_at: string;
  finished_at: string | null;
};

type AttemptInput = {
  id: string;
  accountId: string;
  voiceId: string;
  groupId: string | null;
  bookId: string | null;
  provider: string;
  userId: string;
  chars: number;
  source?: TtsAttemptSource;
  budget?: TtsAttemptBudget;
  jobId?: string;
  budgetKey?: string;
  workKey?: string;
  requestBytes?: number;
  estimates?: readonly Estimate[];
  renderDigest?: string;
};

export function insertTtsAttempt(db: DatabaseSync, attempt: AttemptInput, now: number, dispatched = false): void {
  db.prepare(`INSERT INTO managed_tts_attempts
    (id, account_id, voice_id, group_id, book_id, provider, user_id, requested_chars, started_at, lease_until, dispatched_at,
      work_key, request_bytes, estimates_json, render_digest, source, budget, job_id, budget_key, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`)
    .run(attempt.id, attempt.accountId, attempt.voiceId, attempt.groupId, attempt.bookId, attempt.provider,
      attempt.userId, attempt.chars, now, now + TTS_RESERVATION_MS, dispatched ? now : null, attempt.workKey ?? null,
      attempt.requestBytes ?? null, attempt.estimates ? JSON.stringify(attempt.estimates) : null, attempt.renderDigest ?? null,
      attempt.source ?? null, attempt.budget ?? null, attempt.jobId ?? null, attempt.budgetKey ?? null);
}

/** Reclaim unsent reservations and retain potentially billable attempts after a crash. */
export function recoverExpiredTtsReservations(db: DatabaseSync, now: number): void {
  const recover = () => {
    db.prepare(`DELETE FROM managed_tts_attempts
      WHERE status = 'pending' AND lease_until <= ? AND dispatched_at IS NULL`).run(now);
    // Recovery can run before the personal-usage migration on a legacy schema.
    if (!db.prepare("SELECT 1 FROM pragma_table_info('managed_tts_attempts') WHERE name = 'personal_month'").get()) {
      db.prepare(`UPDATE managed_tts_attempts SET status = 'uncertain', error = 'timeout', finished_at = lease_until
        WHERE status = 'pending' AND lease_until <= ? AND dispatched_at IS NOT NULL`).run(now);
      return;
    }
    // A dispatched attempt whose outcome was lost may already have been charged. Settle it as
    // uncertain and charge personal usage exactly once, like any other uncertain finish.
    const expired = db.prepare(`UPDATE managed_tts_attempts SET status = 'uncertain', error = 'timeout', finished_at = lease_until
      WHERE status = 'pending' AND lease_until <= ? AND dispatched_at IS NOT NULL
      RETURNING personal_month, user_id, provider, requested_chars`).all(now);
    for (const attempt of expired) {
      if (!attempt.personal_month) continue;
      recordUsage(db, String(attempt.user_id), String(attempt.provider), Number(attempt.requested_chars),
        new Date(String(attempt.personal_month) + '-01T00:00:00Z'));
    }
  };
  if (db.isTransaction) recover();
  else withImmediateTransaction(db, recover);
}

/** Scheduler recovery also reconciles plan work rows after expired attempts are settled. */
export function recoverExpiredTtsAttempts(db: DatabaseSync, now: number): void {
  const recover = () => {
    recoverExpiredTtsReservations(db, now);
    recoverTtsPlanWorkStates(db, now);
  };
  if (db.isTransaction) recover();
  else withImmediateTransaction(db, recover);
}

export function finishTtsAttempt(db: DatabaseSync, id: string, status: Exclude<AttemptStatus, 'pending'>,
  error: TtsUsageAttempt['error'], now: number,
): void {
  const finish = () => {
    const previous = db.prepare('SELECT status FROM managed_tts_attempts WHERE id = ?').get(id)?.status;
    const updated = db.prepare(`UPDATE managed_tts_attempts SET status = ?, error = ?, finished_at = ?, latency_ms = MAX(1, ? - started_at)
      WHERE id = ? AND dispatched_at IS NOT NULL AND (status = 'pending' OR (status = 'uncertain' AND ? = 'succeeded'))
      RETURNING work_key,personal_month,user_id,provider,requested_chars`).get(status, error, now, now, id, status);
    // Uncertain attempts may already have been charged by the provider, so they count toward
    // personal monthly usage just like successes; definite rejections do not. The pending-only
    // guard keeps a later uncertain -> succeeded reconciliation from charging twice.
    if (updated?.personal_month && previous === 'pending' && (status === 'succeeded' || status === 'uncertain')) {
      recordUsage(db, String(updated.user_id), String(updated.provider), Number(updated.requested_chars),
        new Date(String(updated.personal_month) + '-01T00:00:00Z'));
    }
    if (!updated?.work_key) return;
    const state = status === 'succeeded' ? 'awaiting_commit' : 'ready';
    db.prepare(`UPDATE tts_plan_work SET state = ?, updated_at = ?, job_id = CASE WHEN ? = 'ready' THEN NULL ELSE job_id END
      WHERE work_key = ? AND attempt_id = ? AND state = 'dispatched'`).run(state, now, state, updated.work_key, id);
  };
  if (db.isTransaction) finish();
  else withImmediateTransaction(db, finish);
}

type QuotaAccount = { id: string; billing: TtsBilling; quotaFile?: string };
type Hold = { code: TtsFailure; blocked_at: number; retry_at: number | null };

type LocalMeter = { local: number; pending: number; unknown: boolean };
type MeterRow = { requested_chars: number; status: AttemptStatus; dispatched_at: number | null; estimates_json: string | null };

function estimateAmount(estimates: readonly Estimate[], unit: SpeechUnit, currency?: string | null): number | null {
  return estimates.find((estimate) => estimate.unit === unit && (estimate.currency ?? null) === (currency ?? null))?.amount ?? null;
}

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function amount(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER
    ? value : null;
}

function signedAmount(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER ? value : null;
}

export function quotaTime(value: unknown): number | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/u.test(value)) {
    return null;
  }
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : null;
}

function iso(time: number | null): string | null {
  return time === null ? null : new Date(time).toISOString();
}

function readQuotaFile(path: string): Record<string, unknown> | null {
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return null;
      const buffer = Buffer.alloc(stat.size + 1);
      let bytes = 0;
      while (bytes < buffer.length) {
        const read = readSync(fd, buffer, bytes, buffer.length - bytes, null);
        if (read === 0) break;
        bytes += read;
      }
      if (bytes !== stat.size) return null;
      return object(JSON.parse(buffer.toString('utf8', 0, bytes)));
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

function normalizeWindow(value: unknown, asOf: number, now: number): NormalizedWindow | null {
  const raw = object(value);
  if (!raw || typeof raw.period !== 'string' || !PERIODS.includes(raw.period)
    || typeof raw.unit !== 'string' || (raw.unit !== 'currency' && !UNITS.includes(raw.unit))) return null;
  const currency = raw.unit === 'currency' && typeof raw.currency === 'string' && /^[A-Z]{3}$/u.test(raw.currency) ? raw.currency : null;
  if (raw.unit === 'currency' && currency === null) return null;
  const start = quotaTime(raw.starts_at);
  const reset = quotaTime(raw.reset_at);
  if ((raw.starts_at !== undefined && start === null) || (raw.reset_at !== undefined && reset === null)
    || (start !== null && start > asOf) || (reset !== null && reset <= now)) return null;

  const used = amount(raw.used);
  const limit = amount(raw.limit);
  const percent = amount(raw.used_percent) ?? (raw.unit === 'percent' ? used : null);
  if (typeof raw.exhausted !== 'boolean' && used === null && percent === null && limit === null) return null;
  const computed = usagePercent(used, limit);
  const usedPercent = computed === null ? percent : Math.max(computed, percent ?? 0);
  const exhausted = raw.unit === 'percent' ? (typeof raw.exhausted === 'boolean' ? raw.exhausted : null)
    : raw.exhausted === true || (usedPercent !== null && usedPercent >= 100)
      ? true : raw.exhausted === false || usedPercent !== null ? false : null;
  return {
    period: raw.period as WindowPeriod,
    unit: raw.unit as UsageUnit | 'currency',
    currency,
    starts_at: iso(start),
    reset_at: iso(reset),
    used,
    limit,
    used_percent: usedPercent === null ? null : Math.min(100, usedPercent),
    exhausted,
    local_chars: null,
    reserved_chars: null,
    effective_used: null,
    local_usage: null,
    reserved_usage: null,
    usage_unknown: false,
  };
}

function usagePercent(used: number | null, limit: number | null): number | null {
  if (limit === 0) return 100;
  return used !== null && limit !== null ? (used / limit) * 100 : null;
}

function normalizeBalance(value: unknown): NormalizedBalance | null {
  const raw = object(value);
  if (!raw) return null;
  const currency = typeof raw.currency === 'string' && /^[A-Z]{3}$/u.test(raw.currency) ? raw.currency : null;
  const unit = typeof raw.unit === 'string' && raw.unit !== 'percent' && UNITS.includes(raw.unit)
    ? raw.unit as NormalizedBalance['unit'] : null;
  const remaining = Boolean(currency) !== Boolean(unit) ? signedAmount(raw.remaining) : null;
  const insufficient = raw.insufficient === true || (remaining !== null && remaining <= 0)
    ? true : raw.insufficient === false || remaining !== null ? false : null;
  return insufficient === null ? null : { currency, unit, remaining, insufficient, effective_remaining: remaining, usage_unknown: false };
}

export function quotaAllows(snapshot: AccountQuotaSnapshot, estimates: readonly Estimate[], reserveChars = 0): boolean {
  const fits = (unit: SpeechUnit, available: number | null, currency?: string | null) => {
    const estimate = estimateAmount(estimates, unit, currency);
    const reserve = unit === 'characters' ? reserveChars : 0;
    return available === null || (estimate === null ? reserve <= available : estimate + reserve <= available);
  };
  const balance = snapshot.balance;
  return snapshot.holds.length === 0 && balance?.insufficient !== true &&
    (!balance || fits(balance.unit ?? 'currency', balance.effective_remaining, balance.currency)) &&
    snapshot.windows.every((window) => window.exhausted !== true && (window.unit === 'percent' ||
      fits(window.unit, window.effective_used === null || window.limit === null ? null : window.limit - window.effective_used, window.currency)));
}

function recovered(snapshot: AccountQuotaSnapshot, billing = snapshot.billing): boolean {
  if (!quotaAllows(snapshot, [{ unit: 'characters', amount: 1 }])) return false;
  const windowAvailable = snapshot.windows.some((window) => window.exhausted === false);
  const balanceAvailable = snapshot.balance?.insufficient === false;
  if (billing === 'plan') return windowAvailable;
  if (billing === 'payg') return balanceAvailable;
  return windowAvailable || balanceAvailable;
}

export class TtsQuota {
  readonly #db: DatabaseSync;

  readonly #officialQuota?: (accountId: string) => TtsQuotaFile | null;

  constructor(db: DatabaseSync, officialQuota?: (accountId: string) => TtsQuotaFile | null) {
    this.#officialQuota = officialQuota;
    this.#db = db;
    db.exec(`
      CREATE TABLE IF NOT EXISTS managed_tts_attempts (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        voice_id TEXT NOT NULL,
        group_id TEXT,
        book_id TEXT,
        provider TEXT,
        dispatched_at INTEGER,
        user_id TEXT NOT NULL,
        requested_chars INTEGER NOT NULL,
        started_at INTEGER NOT NULL,
        lease_until INTEGER NOT NULL,
        finished_at INTEGER,
        status TEXT NOT NULL CHECK (status IN ('pending', 'succeeded', 'rejected', 'uncertain')),
        error TEXT,
        latency_ms INTEGER
      );
      CREATE INDEX IF NOT EXISTS managed_tts_attempts_account_idx
        ON managed_tts_attempts(account_id, status, finished_at, lease_until);
      CREATE INDEX IF NOT EXISTS managed_tts_attempts_recent_idx ON managed_tts_attempts(started_at DESC);
      CREATE INDEX IF NOT EXISTS managed_tts_attempts_lease_idx
        ON managed_tts_attempts(lease_until) WHERE status = 'pending';
      CREATE INDEX IF NOT EXISTS managed_tts_attempts_voice_idx
        ON managed_tts_attempts(account_id, voice_id, finished_at DESC) WHERE status = 'succeeded';
      CREATE TABLE IF NOT EXISTS managed_tts_holds (
        account_id TEXT NOT NULL,
        connection_key TEXT NOT NULL,
        code TEXT NOT NULL,
        blocked_at INTEGER NOT NULL,
        retry_at INTEGER,
        legacy_unscoped INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (account_id, connection_key, code)
      );
    `);
    const migrate = () => {
      const holdColumns = db.prepare('PRAGMA table_info(managed_tts_holds)').all();
      if (!holdColumns.some(({ name }) => name === 'legacy_unscoped')) {
        db.exec('ALTER TABLE managed_tts_holds ADD COLUMN legacy_unscoped INTEGER NOT NULL DEFAULT 1');
      }
      const columns = db.prepare('PRAGMA table_info(managed_tts_attempts)').all();
      if (!columns.some(({ name }) => name === 'book_id')) db.exec('ALTER TABLE managed_tts_attempts ADD COLUMN book_id TEXT');
      if (!columns.some(({ name }) => name === 'provider')) db.exec('ALTER TABLE managed_tts_attempts ADD COLUMN provider TEXT');
      if (!columns.some(({ name }) => name === 'dispatched_at')) {
        db.exec('ALTER TABLE managed_tts_attempts ADD COLUMN dispatched_at INTEGER');
        // Legacy rows carry no dispatch marker. Preserve their original timestamp and conservative metering.
        db.exec('UPDATE managed_tts_attempts SET dispatched_at = started_at');
      }
      for (const [name, type] of [['work_key', 'TEXT'], ['request_bytes', 'INTEGER'], ['estimates_json', 'TEXT'],
        ['render_digest', 'TEXT'], ['committed_hash', 'TEXT'], ['source', 'TEXT'], ['budget', 'TEXT'],
        ['job_id', 'TEXT'], ['budget_key', 'TEXT'], ['personal_month', 'TEXT'], ['upstream_status', 'INTEGER'], ['failure_scope', 'TEXT']]) {
        if (!columns.some((column) => column.name === name)) db.exec(`ALTER TABLE managed_tts_attempts ADD COLUMN ${name} ${type}`);
      }
      db.exec(`
        CREATE INDEX IF NOT EXISTS tts_personal_reservations ON managed_tts_attempts(user_id,personal_month,lease_until)
          WHERE status='pending';
        CREATE INDEX IF NOT EXISTS tts_attempts_work_idx ON managed_tts_attempts(work_key) WHERE work_key IS NOT NULL;
        CREATE INDEX IF NOT EXISTS tts_attempts_budget_idx ON managed_tts_attempts(budget_key) WHERE budget_key IS NOT NULL;
        CREATE INDEX IF NOT EXISTS tts_attempts_source_idx ON managed_tts_attempts(account_id, source, status);
        CREATE TABLE IF NOT EXISTS managed_tts_scoped_holds (
          scope TEXT NOT NULL,
          scope_key TEXT NOT NULL,
          code TEXT NOT NULL,
          blocked_at INTEGER NOT NULL,
          retry_at INTEGER,
          PRIMARY KEY (scope, scope_key, code)
        );
        CREATE TABLE IF NOT EXISTS tts_plan_work (
          work_key TEXT PRIMARY KEY, book_id TEXT NOT NULL, manifest_id TEXT, attempt_id TEXT, job_id TEXT,
          state TEXT NOT NULL CHECK (state IN ('ready', 'reserved', 'dispatched', 'awaiting_commit', 'completed')),
          committed_hash TEXT, updated_at INTEGER NOT NULL
        );
        CREATE UNIQUE INDEX IF NOT EXISTS tts_plan_work_attempt_idx ON tts_plan_work(attempt_id) WHERE attempt_id IS NOT NULL;
        CREATE INDEX IF NOT EXISTS tts_plan_work_job_idx ON tts_plan_work(job_id) WHERE job_id IS NOT NULL;
        CREATE INDEX IF NOT EXISTS tts_plan_work_book_idx ON tts_plan_work(book_id);
        CREATE INDEX IF NOT EXISTS tts_attempts_dispatch_idx ON managed_tts_attempts(dispatched_at);
        CREATE INDEX IF NOT EXISTS tts_attempts_book_idx ON managed_tts_attempts(book_id, dispatched_at);
        CREATE INDEX IF NOT EXISTS tts_attempts_provider_idx ON managed_tts_attempts(provider, dispatched_at);
        UPDATE tts_plan_work SET state = 'ready', job_id = NULL WHERE state = 'reconciliation_required';
      `);
    };
    if (db.isTransaction) migrate();
    else withImmediateTransaction(db, migrate);
  }

  /** Usage maintenance: settle expired reservations without touching scheduler plan work. */
  recoverExpired(now: number): void {
    recoverExpiredTtsReservations(this.#db, now);
  }

  inFlight(accountId: string): number {
    const row = this.#db.prepare(`SELECT COUNT(*) AS count FROM managed_tts_attempts
      WHERE account_id = ? AND status = 'pending'`).get(accountId) as { count: number };
    return row.count;
  }

  foregroundInFlight(accountId: string): number {
    const row = this.#db.prepare(`SELECT COUNT(*) AS count FROM managed_tts_attempts
      WHERE account_id = ? AND status = 'pending' AND (source IS NULL OR source <> 'background')`).get(accountId) as { count: number };
    return row.count;
  }

  lastDispatchedAt(accountId: string, source: TtsAttemptSource): number | null {
    const row = this.#db.prepare(`SELECT MAX(dispatched_at) AS last FROM managed_tts_attempts
      WHERE account_id = ? AND source = ? AND dispatched_at IS NOT NULL`).get(accountId, source) as { last: number | null };
    return row.last;
  }

  /** Actual dispatches since the target's last valid commit. Provider success alone does not reset the budget. */
  dispatchesSinceSuccess(budgetKey: string): number {
    const row = this.#db.prepare(`SELECT COUNT(*) AS count FROM managed_tts_attempts
      WHERE budget_key = ? AND dispatched_at IS NOT NULL AND rowid > COALESCE((
        SELECT MAX(rowid) FROM managed_tts_attempts
        WHERE budget_key = ? AND dispatched_at IS NOT NULL AND status = 'succeeded' AND committed_hash IS NOT NULL
      ), 0)`).get(budgetKey, budgetKey) as { count: number };
    return row.count;
  }

  scopedHolds(scope: string, scopeKey: string, now: number): { code: TtsFailure; retry_at: string | null }[] {
    this.#db.prepare(`DELETE FROM managed_tts_scoped_holds
      WHERE scope = ? AND scope_key = ? AND retry_at IS NOT NULL AND retry_at <= ?`).run(scope, scopeKey, now);
    const rows = this.#db.prepare(`SELECT code, retry_at FROM managed_tts_scoped_holds
      WHERE scope = ? AND scope_key = ? AND (retry_at IS NULL OR retry_at > ?) ORDER BY code`)
      .all(scope, scopeKey, now) as { code: TtsFailure; retry_at: number | null }[];
    return rows.map(({ code, retry_at }) => ({ code, retry_at: iso(retry_at) }));
  }

  holdScoped(scope: string, scopeKey: string, code: TtsFailure, now: number, retryAt: number | null): void {
    this.#db.prepare(`INSERT INTO managed_tts_scoped_holds (scope, scope_key, code, blocked_at, retry_at)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT(scope, scope_key, code) DO UPDATE SET
      retry_at = CASE WHEN managed_tts_scoped_holds.retry_at IS NULL OR excluded.retry_at IS NULL THEN NULL
        ELSE MAX(managed_tts_scoped_holds.retry_at, excluded.retry_at) END,
      blocked_at = MAX(managed_tts_scoped_holds.blocked_at, excluded.blocked_at)`)
      .run(scope, scopeKey, code, now, retryAt);
  }

  /** Caller holds a write transaction covering the eligibility check and reservation. */
  reserve(attempt: AttemptInput, now: number): void {
    insertTtsAttempt(this.#db, attempt, now);
  }

  dispatch(id: string, now: number): boolean {
    const dispatch = () => {
      const result = this.#db.prepare(`UPDATE managed_tts_attempts AS a SET dispatched_at = ?
        WHERE id = ? AND status = 'pending' AND dispatched_at IS NULL AND lease_until > ?
          AND (work_key IS NULL OR EXISTS (SELECT 1 FROM tts_plan_work w
            WHERE w.work_key = a.work_key AND w.attempt_id = a.id AND w.state = 'reserved'))
        RETURNING work_key`).get(now, id, now);
      if (result?.work_key) {
        this.#db.prepare(`UPDATE tts_plan_work SET state = 'dispatched', updated_at = ?
          WHERE work_key = ? AND attempt_id = ? AND state = 'reserved'`).run(now, result.work_key, id);
      }
      return result !== undefined;
    };
    return this.#db.isTransaction ? dispatch() : withImmediateTransaction(this.#db, dispatch);
  }

  /** Release a reservation when the preflight check prevents the provider call. */
  release(id: string, now: number): void {
    const release = () => {
      const removed = this.#db.prepare(`DELETE FROM managed_tts_attempts WHERE id = ? AND dispatched_at IS NULL
        RETURNING work_key`).get(id);
      if (removed?.work_key) {
        this.#db.prepare(`UPDATE tts_plan_work SET state = 'ready', attempt_id = NULL, job_id = NULL, updated_at = ?
          WHERE work_key = ? AND attempt_id = ? AND state = 'reserved'`).run(now, removed.work_key, id);
      }
    };
    if (this.#db.isTransaction) release();
    else withImmediateTransaction(this.#db, release);
  }

  finish(id: string, status: Exclude<AttemptStatus, 'pending'>, error: TtsUsageAttempt['error'], now: number): void {
    finishTtsAttempt(this.#db, id, status, error, now);
  }

  hold(accountId: string, key: string, code: TtsFailure, now: number, retryAt: number | null): void {
    this.#db.prepare(`INSERT INTO managed_tts_holds (account_id, connection_key, code, blocked_at, retry_at, legacy_unscoped)
      VALUES (?, ?, ?, ?, ?, 0) ON CONFLICT(account_id, connection_key, code) DO UPDATE SET
      legacy_unscoped = 0,
      retry_at = CASE WHEN managed_tts_holds.retry_at IS NULL OR excluded.retry_at IS NULL THEN NULL
        ELSE MAX(managed_tts_holds.retry_at, excluded.retry_at) END,
      blocked_at = MAX(managed_tts_holds.blocked_at, excluded.blocked_at)`)
      .run(accountId, key, code, now, retryAt);
  }

  /** Caller holds a write transaction so the old hold and its timestamps move together. */
  bindLegacyQuotaHold(accountId: string, connectionKey: string, quotaHoldKey: string, now: number): void {
    const legacy = this.#db.prepare(`DELETE FROM managed_tts_holds
      WHERE account_id = ? AND connection_key = ? AND code = 'quota' AND legacy_unscoped = 1
        AND (retry_at IS NULL OR retry_at > ?)
      RETURNING blocked_at, retry_at`).get(accountId, connectionKey, now) as Pick<Hold, 'blocked_at' | 'retry_at'> | undefined;
    if (legacy) this.hold(accountId, quotaHoldKey, 'quota', legacy.blocked_at, legacy.retry_at);
  }

  recentLatency(accountId: string, voiceId: string, now: number): number | null {
    const row = this.#db.prepare(`SELECT AVG(latency_ms) AS latency FROM (
      SELECT latency_ms FROM managed_tts_attempts WHERE account_id = ? AND voice_id = ? AND status = 'succeeded'
        AND finished_at >= ? ORDER BY finished_at DESC LIMIT 10
    )`).get(accountId, voiceId, now - 24 * 60 * 60_000) as { latency: number | null };
    return row.latency;
  }

  snapshot(account: QuotaAccount, connectionKey: string, now: number,
    options: { readOnly?: boolean; quotaHoldKey?: string | null; recoverPaidQuotaHold?: boolean } = {}): AccountQuotaSnapshot {
    const snapshot: AccountQuotaSnapshot = {
      account_id: account.id, billing: account.billing, status: 'unknown', as_of: null, windows: [], balance: null, holds: [],
    };
    const raw = account.quotaFile ? readQuotaFile(account.quotaFile) : this.#officialQuota?.(account.id) ?? null;
    const asOf = quotaTime(raw?.as_of);
    const validUntil = quotaTime(raw?.valid_until);
    if (raw && asOf !== null && asOf <= now && (raw.valid_until === undefined || (validUntil !== null && validUntil > now))) {
      const windows = Array.isArray(raw.windows) ? raw.windows : [];
      const rows = this.#db.prepare(`SELECT requested_chars, status, dispatched_at, estimates_json FROM managed_tts_attempts
        WHERE account_id = ? AND (status = 'pending' OR (status IN ('succeeded', 'uncertain') AND finished_at >= ?))`)
        .all(account.id, asOf) as MeterRow[];
      for (const value of windows) {
        const window = normalizeWindow(value, asOf, now);
        if (!window) continue;
        if (window.unit !== 'percent') {
          const estimate = window.used ?? (window.used_percent === null || window.limit === null
            ? null : window.limit * (window.used_percent / 100));
          const meter = this.#meter(rows, window.unit, window.currency, quotaTime(window.starts_at));
          window.local_usage = meter.local;
          window.reserved_usage = meter.pending;
          window.usage_unknown = meter.unknown;
          if (window.unit === 'characters') {
            window.local_chars = meter.local;
            window.reserved_chars = meter.pending;
          }
          if (estimate !== null && window.limit !== null) {
            const used = window.unit === 'characters' || window.unit === 'requests' || window.unit === 'tokens'
              ? Math.ceil(estimate) : estimate;
            window.effective_used = used + meter.local + meter.pending;
            const effectivePercent = usagePercent(window.effective_used, window.limit);
            if (effectivePercent !== null) {
              window.used_percent = Math.min(100, Math.max(window.used_percent ?? 0, effectivePercent));
              window.exhausted ||= effectivePercent >= 100;
            }
          }
        }
        snapshot.windows.push(window);
      }
      snapshot.balance = normalizeBalance(raw.balance);
      if (snapshot.balance?.remaining != null) {
        const meter = this.#meter(rows, snapshot.balance.unit ?? 'currency', snapshot.balance.currency, null);
        snapshot.balance.effective_remaining = snapshot.balance.remaining - meter.local - meter.pending;
        snapshot.balance.usage_unknown = meter.unknown;
        if (snapshot.balance.effective_remaining <= 0) snapshot.balance.insufficient = true;
      }
      if (snapshot.windows.length || snapshot.balance !== null) {
        snapshot.status = 'known';
        snapshot.as_of = iso(asOf);
      }
    }
    const holds = this.#db.prepare(`SELECT connection_key, code, blocked_at, retry_at FROM managed_tts_holds
      WHERE account_id = ? AND connection_key IN (?, ?) AND (retry_at IS NULL OR retry_at > ?) ORDER BY code`)
      .all(account.id, connectionKey, options.quotaHoldKey ?? null, now) as (Hold & { connection_key: string })[];
    const hasRecovered = recovered(snapshot);
    // Fish S3 Pro can recover through its paid wallet or a trusted quota window.
    const paidQuotaRecovered = options.recoverPaidQuotaHold &&
      (hasRecovered || (snapshot.billing === 'plan' && recovered(snapshot, 'payg')));
    for (const hold of holds) {
      const scopeRecovered = hold.connection_key === connectionKey ? hasRecovered : paidQuotaRecovered;
      if (scopeRecovered && hold.code === 'quota' && asOf !== null && asOf > hold.blocked_at) {
        if (!options.readOnly) {
          this.#db.prepare(`DELETE FROM managed_tts_holds WHERE account_id = ? AND connection_key = ?
            AND code = 'quota' AND blocked_at = ?`).run(account.id, hold.connection_key, hold.blocked_at);
        }
      } else {
        snapshot.holds.push({ code: hold.code, retry_at: iso(hold.retry_at) });
      }
    }
    return snapshot;
  }

  #meter(rows: readonly MeterRow[], unit: SpeechUnit, currency: string | null, start: number | null): LocalMeter {
    const meter = { local: 0, pending: 0, unknown: false };
    for (const row of rows) {
      if (start !== null && row.dispatched_at !== null && row.dispatched_at < start) continue;
      const usage = row.estimates_json === null
        ? unit === 'characters' ? row.requested_chars : unit === 'requests' ? 1 : null
        : estimateAmount(JSON.parse(row.estimates_json) as Estimate[], unit, currency);
      if (usage === null) meter.unknown = true;
      else if (row.status === 'pending') meter.pending += usage;
      else meter.local += usage;
    }
    return meter;
  }
}
