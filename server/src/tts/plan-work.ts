import type { DatabaseSync } from 'node:sqlite';
import { withImmediateTransaction } from '../db.ts';
import { recoverExpiredTtsAttempts } from './tts-quota.ts';

export type ManagedTtsRoutingErrorCode = 'voice_not_found' | 'unsupported_format' | 'no_candidate' |
  'voice_storage_disabled' | 'capacity' | 'speech_too_long' | 'pronunciation_unsupported' |
  'quota' | 'rate_limit' | 'dispatch_limit';

export class ManagedTtsRoutingError extends Error {
  readonly code: ManagedTtsRoutingErrorCode;
  readonly retryAt?: string;

  constructor(code: ManagedTtsRoutingErrorCode, retryAt?: string) {
    super(code);
    this.code = code;
    if (retryAt !== undefined) this.retryAt = retryAt;
  }
}

/** Live work keeps its own ledger key for commit tracking. */
export function liveWorkKey(segmentKey: string): string {
  return `live:${segmentKey}`;
}

type WorkTarget = { workKey: string; bookId: string; jobId?: string };
type WorkAttempt = { workKey: string; attemptId: string };
export type TtsPlanWork = {
  work_key: string;
  book_id: string;
  manifest_id: string | null;
  attempt_id: string | null;
  job_id: string | null;
  state: 'ready' | 'reserved' | 'dispatched' | 'awaiting_commit' | 'completed';
  committed_hash: string | null;
  updated_at: number;
};

export function getTtsPlanWork(db: DatabaseSync, workKey: string): TtsPlanWork | null {
  return (db.prepare('SELECT * FROM tts_plan_work WHERE work_key = ?').get(workKey) as TtsPlanWork | undefined) ?? null;
}

/** Both ledger keys represent the same clip. Check under the reservation transaction. */
export function getActiveSharedTtsPlanWork(db: DatabaseSync, segmentKey: string, bookId: string): TtsPlanWork | null {
  return (db.prepare(`SELECT * FROM tts_plan_work WHERE work_key IN (?, ?) AND book_id = ?
    AND state IN ('reserved', 'dispatched', 'awaiting_commit') LIMIT 1`)
    .get(segmentKey, liveWorkKey(segmentKey), bookId) as TtsPlanWork | undefined) ?? null;
}

/** Caller has checked for a usable object under its shared-audio lease. */
export function assertTtsPlanWorkDispatchable(db: DatabaseSync, target: WorkTarget, now = Date.now()): void {
  recoverTtsPlanWork(db, now);
  checkTtsPlanWorkDispatchable(db, target);
}

/** Call under the same write transaction as attempt reservation, after recovery. */
export function checkTtsPlanWorkDispatchable(db: DatabaseSync, target: WorkTarget): void {
  const work = getTtsPlanWork(db, target.workKey);
  if (!work) return;
  if (work.book_id !== target.bookId || (work.state !== 'ready' && work.state !== 'completed')) {
    throw new ManagedTtsRoutingError('capacity');
  }
}

export function reserveTtsPlanWork(db: DatabaseSync, target: WorkTarget, attemptId: string, now: number): void {
  db.prepare(`INSERT INTO tts_plan_work (work_key, book_id, attempt_id, job_id, state, updated_at)
    VALUES (?, ?, ?, ?, 'reserved', ?)
    ON CONFLICT(work_key) DO UPDATE SET attempt_id = excluded.attempt_id, job_id = excluded.job_id,
      state = excluded.state, updated_at = excluded.updated_at, committed_hash = NULL, manifest_id = NULL`)
    .run(target.workKey, target.bookId, attemptId, target.jobId ?? null, now);
}

/** Joins the caller's object/manifest write transaction. A false result invalidates that commit. */
export function commitTtsPlanWork(db: DatabaseSync, input: WorkAttempt & { committedHash: string; manifestId?: string }, now = Date.now()): boolean {
  const commit = () => {
    const work = getTtsPlanWork(db, input.workKey);
    if (work?.attempt_id !== input.attemptId) return false;
    if (work.state === 'completed') return work.committed_hash === input.committedHash;
    if (work.state !== 'awaiting_commit' || !input.committedHash) return false;
    db.prepare(`UPDATE managed_tts_attempts SET committed_hash = ? WHERE id = ?`).run(input.committedHash, input.attemptId);
    db.prepare(`UPDATE tts_plan_work SET state = 'completed', committed_hash = ?, manifest_id = ?, updated_at = ?
      WHERE work_key = ? AND attempt_id = ?`).run(input.committedHash, input.manifestId ?? null, now, input.workKey, input.attemptId);
    return true;
  };
  return db.isTransaction ? commit() : withImmediateTransaction(db, commit);
}

/** A confirmed write failure leaves the successful charge intact. */
export function failTtsPlanWorkCommit(db: DatabaseSync, input: WorkAttempt, now = Date.now()): boolean {
  return db.prepare(`UPDATE tts_plan_work SET state = 'ready', job_id = NULL, updated_at = ?
    WHERE work_key = ? AND attempt_id = ? AND state = 'awaiting_commit'`).run(now, input.workKey, input.attemptId).changes === 1;
}

/** Startup and lease recovery. Job and object reconciliation use the same rows in their own transaction. */
export function recoverTtsPlanWork(db: DatabaseSync, now = Date.now()): void {
  recoverExpiredTtsAttempts(db, now);
}

/** Internal hook after attempt recovery, inside the ledger write transaction. */
export function recoverTtsPlanWorkStates(db: DatabaseSync, now: number): void {
  db.prepare(`UPDATE tts_plan_work AS w SET state = 'ready', attempt_id = NULL, job_id = NULL, updated_at = ?
    WHERE state = 'reserved' AND NOT EXISTS (SELECT 1 FROM managed_tts_attempts a WHERE a.id = w.attempt_id)`).run(now);
  db.prepare(`UPDATE tts_plan_work AS w SET state = 'ready', job_id = NULL, updated_at = ?
    WHERE state IN ('dispatched', 'awaiting_commit') AND (
      NOT EXISTS (SELECT 1 FROM managed_tts_attempts a WHERE a.id = w.attempt_id)
      OR EXISTS (SELECT 1 FROM managed_tts_attempts a WHERE a.id = w.attempt_id
        AND (a.status = 'uncertain' OR (a.status = 'succeeded' AND a.lease_until <= ?))))`).run(now, now);
}
