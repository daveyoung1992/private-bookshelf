import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { withImmediateTransaction } from '../db.ts';
import type { TtsFailure } from './provider.ts';

export type TtsBilling = 'auto' | 'plan' | 'payg';

type WindowPeriod = '1h' | '5h' | 'day' | 'week' | 'month' | 'other';
type UsageUnit = 'characters' | 'seconds' | 'credits' | 'requests' | 'tokens' | 'percent';
export const TTS_ATTEMPT_STATUSES = ['pending', 'succeeded', 'rejected', 'uncertain'] as const;
export type AttemptStatus = typeof TTS_ATTEMPT_STATUSES[number];
export type TtsReconciliationOutcome = 'charged' | 'not_charged';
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
    unit: UsageUnit;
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
  unit: UsageUnit;
  starts_at: string | null;
  reset_at: string | null;
  used: number | null;
  limit: number | null;
  used_percent: number | null;
  exhausted: boolean | null;
  local_chars: number | null;
  reserved_chars: number | null;
  effective_used: number | null;
};

type NormalizedBalance = {
  currency: string | null;
  unit: Exclude<UsageUnit, 'percent'> | null;
  remaining: number | null;
  insufficient: boolean | null;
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
  requested_chars: number;
  status: AttemptStatus;
  error: TtsFailure | 'canceled' | null;
  started_at: string;
  finished_at: string | null;
  reconciliation: { outcome: TtsReconciliationOutcome; reconciled_at: string; actor_id: string } | null;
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
};

export function insertTtsAttempt(db: DatabaseSync, attempt: AttemptInput, now: number, dispatched = false): void {
  db.prepare(`INSERT INTO managed_tts_attempts
    (id, account_id, voice_id, group_id, book_id, provider, user_id, requested_chars, started_at, lease_until, dispatched_at, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`)
    .run(attempt.id, attempt.accountId, attempt.voiceId, attempt.groupId, attempt.bookId, attempt.provider,
      attempt.userId, attempt.chars, now, now + TTS_RESERVATION_MS, dispatched ? now : null);
}

/** Reclaim unsent reservations and retain potentially billable attempts after a crash. */
export function recoverExpiredTtsAttempts(db: DatabaseSync, now: number): void {
  db.prepare(`DELETE FROM managed_tts_attempts
    WHERE status = 'pending' AND lease_until <= ? AND dispatched_at IS NULL`).run(now);
  db.prepare(`UPDATE managed_tts_attempts SET status = 'uncertain', error = 'timeout', finished_at = lease_until
    WHERE status = 'pending' AND lease_until <= ? AND dispatched_at IS NOT NULL`).run(now);
}

export function finishTtsAttempt(db: DatabaseSync, id: string, status: Exclude<AttemptStatus, 'pending'>,
  error: TtsUsageAttempt['error'], now: number,
): void {
  db.prepare(`UPDATE managed_tts_attempts SET status = ?, error = ?, finished_at = ?, latency_ms = MAX(1, ? - started_at)
    WHERE id = ? AND dispatched_at IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM tts_attempt_reconciliations WHERE attempt_id = ?)`).run(status, error, now, now, id, id);
}

type QuotaAccount = { id: string; billing: TtsBilling; quotaFile?: string };
type Hold = { code: TtsFailure; blocked_at: number; retry_at: number | null };

type LocalMeter = { local: number; pending: number };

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
    || typeof raw.unit !== 'string' || !UNITS.includes(raw.unit)) return null;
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
  const exhausted = raw.exhausted === true || (usedPercent !== null && usedPercent >= 100)
    ? true : raw.exhausted === false || usedPercent !== null ? false : null;
  return {
    period: raw.period as WindowPeriod,
    unit: raw.unit as UsageUnit,
    starts_at: iso(start),
    reset_at: iso(reset),
    used,
    limit,
    used_percent: usedPercent === null ? null : Math.min(100, usedPercent),
    exhausted,
    local_chars: null,
    reserved_chars: null,
    effective_used: null,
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
  return insufficient === null ? null : { currency, unit, remaining, insufficient };
}

export function quotaAllows(snapshot: AccountQuotaSnapshot, chars: number): boolean {
  const balance = snapshot.balance;
  return snapshot.holds.length === 0 && balance?.insufficient !== true
    && !(balance?.unit === 'characters' && balance.remaining !== null && balance.remaining < chars)
    && snapshot.windows.every((window) => window.exhausted !== true
      && (window.effective_used === null || window.limit === null || chars <= window.limit - window.effective_used));
}

function recovered(snapshot: AccountQuotaSnapshot): boolean {
  if (!quotaAllows(snapshot, 1)) return false;
  const windowAvailable = snapshot.windows.some((window) => window.exhausted === false);
  const balanceAvailable = snapshot.balance?.insufficient === false;
  if (snapshot.billing === 'plan') return windowAvailable;
  if (snapshot.billing === 'payg') return balanceAvailable;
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
        PRIMARY KEY (account_id, connection_key, code)
      );
    `);
    withImmediateTransaction(db, () => {
      const columns = db.prepare('PRAGMA table_info(managed_tts_attempts)').all();
      if (!columns.some(({ name }) => name === 'book_id')) db.exec('ALTER TABLE managed_tts_attempts ADD COLUMN book_id TEXT');
      if (!columns.some(({ name }) => name === 'provider')) db.exec('ALTER TABLE managed_tts_attempts ADD COLUMN provider TEXT');
      if (!columns.some(({ name }) => name === 'dispatched_at')) {
        db.exec('ALTER TABLE managed_tts_attempts ADD COLUMN dispatched_at INTEGER');
        // Legacy rows carry no dispatch marker. Preserve their original timestamp and conservative metering.
        db.exec('UPDATE managed_tts_attempts SET dispatched_at = started_at');
      }
      db.exec(`
        CREATE INDEX IF NOT EXISTS tts_attempts_dispatch_idx ON managed_tts_attempts(dispatched_at);
        CREATE INDEX IF NOT EXISTS tts_attempts_book_idx ON managed_tts_attempts(book_id, dispatched_at);
        CREATE INDEX IF NOT EXISTS tts_attempts_provider_idx ON managed_tts_attempts(provider, dispatched_at);
        CREATE TABLE IF NOT EXISTS tts_attempt_reconciliations (
          attempt_id TEXT PRIMARY KEY REFERENCES managed_tts_attempts(id),
          outcome TEXT NOT NULL CHECK (outcome IN ('charged', 'not_charged')),
          reconciled_at INTEGER NOT NULL,
          actor_id TEXT NOT NULL
        );
      `);
    });
  }

  recoverExpired(now: number): void {
    recoverExpiredTtsAttempts(this.#db, now);
  }

  inFlight(accountId: string): number {
    const row = this.#db.prepare(`SELECT COUNT(*) AS count FROM managed_tts_attempts
      WHERE account_id = ? AND status = 'pending'`).get(accountId) as { count: number };
    return row.count;
  }

  /** Caller holds a write transaction covering the eligibility check and reservation. */
  reserve(attempt: AttemptInput, now: number): void {
    insertTtsAttempt(this.#db, attempt, now);
  }

  dispatch(id: string, now: number): boolean {
    const result = this.#db.prepare(`UPDATE managed_tts_attempts SET dispatched_at = ?
      WHERE id = ? AND status = 'pending' AND dispatched_at IS NULL AND lease_until > ?`).run(now, id, now);
    return result.changes === 1;
  }

  /** Release a reservation when the preflight check prevents the provider call. */
  release(id: string): void {
    this.#db.prepare('DELETE FROM managed_tts_attempts WHERE id = ? AND dispatched_at IS NULL').run(id);
  }

  finish(id: string, status: Exclude<AttemptStatus, 'pending'>, error: TtsUsageAttempt['error'], now: number): void {
    finishTtsAttempt(this.#db, id, status, error, now);
  }

  hold(accountId: string, key: string, code: TtsFailure, now: number, retryAt: number | null): void {
    this.#db.prepare(`INSERT INTO managed_tts_holds (account_id, connection_key, code, blocked_at, retry_at)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT(account_id, connection_key, code) DO UPDATE SET
      retry_at = CASE WHEN managed_tts_holds.retry_at IS NULL OR excluded.retry_at IS NULL THEN NULL
        ELSE MAX(managed_tts_holds.retry_at, excluded.retry_at) END,
      blocked_at = MAX(managed_tts_holds.blocked_at, excluded.blocked_at)`)
      .run(accountId, key, code, now, retryAt);
  }

  recentLatency(accountId: string, voiceId: string, now: number): number | null {
    const row = this.#db.prepare(`SELECT AVG(latency_ms) AS latency FROM (
      SELECT latency_ms FROM managed_tts_attempts WHERE account_id = ? AND voice_id = ? AND status = 'succeeded'
        AND finished_at >= ? ORDER BY finished_at DESC LIMIT 10
    )`).get(accountId, voiceId, now - 24 * 60 * 60_000) as { latency: number | null };
    return row.latency;
  }

  snapshot(account: QuotaAccount, connectionKey: string, now: number): AccountQuotaSnapshot {
    const snapshot: AccountQuotaSnapshot = {
      account_id: account.id, billing: account.billing, status: 'unknown', as_of: null, windows: [], balance: null, holds: [],
    };
    const raw = account.quotaFile ? readQuotaFile(account.quotaFile) : this.#officialQuota?.(account.id) ?? null;
    const asOf = quotaTime(raw?.as_of);
    const validUntil = quotaTime(raw?.valid_until);
    if (raw && asOf !== null && asOf <= now && (raw.valid_until === undefined || (validUntil !== null && validUntil > now))) {
      const windows = Array.isArray(raw.windows) ? raw.windows : [];
      let local: LocalMeter | undefined;
      for (const value of windows) {
        const window = normalizeWindow(value, asOf, now);
        if (!window) continue;
        if (window.unit === 'characters' && window.limit !== null) {
          const estimate = window.used ?? (window.used_percent === null ? null : window.limit * (window.used_percent / 100));
          if (estimate !== null) {
            local ??= this.#meter(account.id, asOf);
            window.local_chars = local.local;
            window.reserved_chars = local.pending;
            window.effective_used = Math.ceil(estimate) + local.local + local.pending;
            const effectivePercent = usagePercent(window.effective_used, window.limit) ?? 0;
            window.used_percent = Math.min(100, Math.max(window.used_percent ?? 0, effectivePercent));
            window.exhausted ||= window.effective_used >= window.limit;
          }
        }
        snapshot.windows.push(window);
      }
      snapshot.balance = normalizeBalance(raw.balance);
      if (snapshot.windows.length || snapshot.balance !== null) {
        snapshot.status = 'known';
        snapshot.as_of = iso(asOf);
      }
    }
    const holds = this.#db.prepare(`SELECT code, blocked_at, retry_at FROM managed_tts_holds
      WHERE account_id = ? AND connection_key = ? AND (retry_at IS NULL OR retry_at > ?) ORDER BY code`)
      .all(account.id, connectionKey, now) as Hold[];
    const hasRecovered = recovered(snapshot);
    for (const hold of holds) {
      if (hold.code === 'quota' && asOf !== null && asOf > hold.blocked_at && hasRecovered) {
        this.#db.prepare(`DELETE FROM managed_tts_holds WHERE account_id = ? AND connection_key = ?
          AND code = 'quota' AND blocked_at = ?`).run(account.id, connectionKey, hold.blocked_at);
      } else {
        snapshot.holds.push({ code: hold.code, retry_at: iso(hold.retry_at) });
      }
    }
    return snapshot;
  }

  #meter(accountId: string, asOf: number): LocalMeter {
    const local = this.#db.prepare(`SELECT COALESCE(SUM(requested_chars), 0) AS chars FROM managed_tts_attempts
      WHERE account_id = ? AND status IN ('succeeded', 'uncertain') AND finished_at >= ?`)
      .get(accountId, asOf) as { chars: number };
    const pending = this.#db.prepare(`SELECT COALESCE(SUM(requested_chars), 0) AS chars FROM managed_tts_attempts
      WHERE account_id = ? AND status = 'pending'`).get(accountId) as { chars: number };
    return { local: local.chars, pending: pending.chars };
  }
}
