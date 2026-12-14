import type { DatabaseSync } from 'node:sqlite';
import { withImmediateTransaction } from '../db.ts';
import { recoverExpiredTtsAttempts } from './tts-quota.ts';

export class ManagedTtsRoutingError extends Error {
  readonly code: 'voice_not_found' | 'unsupported_format' | 'no_candidate' | 'voice_storage_disabled' |
    'capacity' | 'speech_too_long' | 'pronunciation_unsupported' | 'reconciliation_required';

  constructor(code: ManagedTtsRoutingError['code']) {
    super(code);
    this.code = code;
  }
}

type WorkTarget = { workKey: string; bookId: string; jobId?: string };
type WorkAttempt = { workKey: string; attemptId: string };
export type TtsPlanWork = {
  work_key: string;
  book_id: string;
  manifest_id: string | null;
  attempt_id: string | null;
  job_id: string | null;
  retry_job_id: string | null;
  state: 'ready' | 'reserved' | 'dispatched' | 'awaiting_commit' | 'reconciliation_required' | 'completed';
  committed_hash: string | null;
  updated_at: number;
};

export function getTtsPlanWork(db: DatabaseSync, workKey: string): TtsPlanWork | null {
  return (db.prepare('SELECT * FROM tts_plan_work WHERE work_key = ?').get(workKey) as TtsPlanWork | undefined) ?? null;
}

export function getTtsPlanWorkForAttempt(db: DatabaseSync, attemptId: string): TtsPlanWork | null {
  return (db.prepare('SELECT * FROM tts_plan_work WHERE attempt_id = ?').get(attemptId) as TtsPlanWork | undefined) ?? null;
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
  if (work.book_id !== target.bookId || work.state === 'reconciliation_required') {
    throw new ManagedTtsRoutingError('reconciliation_required');
  }
  if (work.state === 'completed') return; // A collected object can be filled by a new attempt.
  if (work.state !== 'ready' || (work.retry_job_id !== null && work.retry_job_id !== target.jobId)) {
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
  return db.prepare(`UPDATE tts_plan_work SET state = 'reconciliation_required', updated_at = ?
    WHERE work_key = ? AND attempt_id = ? AND state = 'awaiting_commit'`).run(now, input.workKey, input.attemptId).changes === 1;
}

/** Startup and lease recovery. Job and object reconciliation use the same rows in their own transaction. */
export function recoverTtsPlanWork(db: DatabaseSync, now = Date.now()): void {
  recoverExpiredTtsAttempts(db, now);
}

/** Internal hook after attempt recovery, inside the ledger write transaction. */
export function recoverTtsPlanWorkStates(db: DatabaseSync, now: number): void {
  db.prepare(`UPDATE tts_plan_work AS w SET state = 'ready', attempt_id = NULL, job_id = retry_job_id, updated_at = ?
    WHERE state = 'reserved' AND NOT EXISTS (SELECT 1 FROM managed_tts_attempts a WHERE a.id = w.attempt_id)`).run(now);
  db.prepare(`UPDATE tts_plan_work AS w SET state = 'reconciliation_required', updated_at = ?
    WHERE state IN ('dispatched', 'awaiting_commit') AND (
      NOT EXISTS (SELECT 1 FROM managed_tts_attempts a WHERE a.id = w.attempt_id)
      OR EXISTS (SELECT 1 FROM managed_tts_attempts a WHERE a.id = w.attempt_id
        AND (a.status = 'uncertain' OR (a.status = 'succeeded' AND a.lease_until <= ?))))`).run(now, now);
  db.prepare(`UPDATE tts_plan_work AS w SET state = 'ready', updated_at = ?
    WHERE state = 'reconciliation_required' AND job_id IS NULL AND EXISTS (
      SELECT 1 FROM tts_attempt_reconciliations r WHERE r.attempt_id = w.attempt_id AND r.outcome = 'not_charged')`).run(now);
}

export function releaseUnchargedForegroundWork(db: DatabaseSync, attemptId: string, now: number): void {
  db.prepare(`UPDATE tts_plan_work SET state = 'ready', updated_at = ?
    WHERE attempt_id = ? AND state = 'reconciliation_required' AND job_id IS NULL`).run(now, attemptId);
}

/** Admin retry of the original frozen job, after confirming no usable object exists. */
export function releaseNotChargedTtsPlanWork(db: DatabaseSync, input: WorkAttempt & { bookId: string; jobId: string }, now = Date.now()): boolean {
  return db.prepare(`UPDATE tts_plan_work SET state = 'ready', retry_job_id = job_id, updated_at = ?
    WHERE work_key = ? AND book_id = ? AND attempt_id = ? AND job_id = ? AND state = 'reconciliation_required'
      AND committed_hash IS NULL AND EXISTS (SELECT 1 FROM tts_attempt_reconciliations r
        WHERE r.attempt_id = tts_plan_work.attempt_id AND r.outcome = 'not_charged')`)
    .run(now, input.workKey, input.bookId, input.attemptId, input.jobId).changes === 1;
}

/** The admin caller checks the current target and actual object under the write transaction.
 * enqueue must be synchronous, join this transaction and return the resumed or new job ID.
 */
export function approveTtsPlanRedispatch(db: DatabaseSync, input: WorkAttempt & { bookId: string; actorId: string },
  enqueue: (work: TtsPlanWork) => string, now = Date.now(),
): string {
  const approve = () => {
    const work = getTtsPlanWork(db, input.workKey);
    const eligible = db.prepare(`SELECT 1 FROM managed_tts_attempts a
      LEFT JOIN tts_attempt_reconciliations r ON r.attempt_id = a.id
      WHERE a.id = ? AND a.work_key = ? AND a.book_id = ? AND a.committed_hash IS NULL
        AND (a.status = 'succeeded' OR (a.status = 'uncertain' AND r.outcome = 'charged'))`)
      .get(input.attemptId, input.workKey, input.bookId);
    if (!eligible || work?.attempt_id !== input.attemptId || work.book_id !== input.bookId ||
        work.state !== 'reconciliation_required' || work.committed_hash !== null ||
        db.prepare('SELECT 1 FROM tts_plan_redispatches WHERE attempt_id = ?').get(input.attemptId)) {
      throw new ManagedTtsRoutingError('reconciliation_required');
    }
    // Unlock before enqueue so a synchronous retry action can validate the original job.
    db.prepare(`UPDATE tts_plan_work SET state = 'ready', updated_at = ? WHERE work_key = ? AND attempt_id = ?`)
      .run(now, input.workKey, input.attemptId);
    const jobId = enqueue(work);
    if (typeof jobId !== 'string' || !jobId) throw new Error('TTS redispatch requires a job ID');
    db.prepare(`INSERT INTO tts_plan_redispatches (attempt_id, book_id, work_key, actor_id, job_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?)`).run(input.attemptId, input.bookId, input.workKey, input.actorId, jobId, now);
    db.prepare(`UPDATE tts_plan_work SET job_id = ?, retry_job_id = ? WHERE work_key = ? AND attempt_id = ?`)
      .run(jobId, jobId, input.workKey, input.attemptId);
    return jobId;
  };
  if (!db.isTransaction) return withImmediateTransaction(db, approve);
  db.exec('SAVEPOINT tts_plan_redispatch');
  try {
    const jobId = approve();
    db.exec('RELEASE tts_plan_redispatch');
    return jobId;
  } catch (error) {
    db.exec('ROLLBACK TO tts_plan_redispatch; RELEASE tts_plan_redispatch');
    throw error;
  }
}
