import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  ManagedTtsRoutingError, commitTtsPlanWork, failTtsPlanWorkCommit, getActiveSharedTtsPlanWork, getTtsPlanWork,
  liveWorkKey, recoverTtsPlanWork, reserveTtsPlanWork,
} from '../src/tts/plan-work.ts';

const START = Date.parse('2026-04-03T10:00:00Z');

function fixture(t: test.TestContext) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE managed_tts_attempts (id TEXT PRIMARY KEY, status TEXT, lease_until INTEGER,
      dispatched_at INTEGER, error TEXT, finished_at INTEGER, committed_hash TEXT, work_key TEXT);
    CREATE TABLE tts_plan_work (work_key TEXT PRIMARY KEY, book_id TEXT NOT NULL, manifest_id TEXT, attempt_id TEXT,
      job_id TEXT, state TEXT NOT NULL, committed_hash TEXT, updated_at INTEGER NOT NULL);`);
  return db;
}

function completeAttempt(db: DatabaseSync, attemptId: string, now = START) {
  db.prepare(`INSERT INTO managed_tts_attempts
    (id, status, lease_until, dispatched_at, finished_at)
    VALUES (?, 'succeeded', ?, ?, ?)`)
    .run(attemptId, now + 60_000, now, now);
}

test('routing errors expose optional retry times for quota, rate limit and dispatch limit', () => {
  const retry = '2026-04-03T11:00:00.000Z';
  for (const code of ['quota', 'rate_limit', 'dispatch_limit'] as const) {
    const error = new ManagedTtsRoutingError(code, retry);
    assert.equal(error.code, code);
    assert.equal(error.message, code);
    assert.equal(error.retryAt, retry);
  }
  assert.equal(new ManagedTtsRoutingError('quota').retryAt, undefined);
  assert.equal(new ManagedTtsRoutingError('no_candidate').retryAt, undefined);
});

test('shared dispatch sees either in-flight row until commit and ignores other clips and replacements', (t) => {
  const db = fixture(t);
  const active = () => getActiveSharedTtsPlanWork(db, 'segment', 'book');
  for (const workKey of ['segment', liveWorkKey('segment')]) {
    const attemptId = `attempt:${workKey}`;
    reserveTtsPlanWork(db, { workKey, bookId: 'book' }, attemptId, START);
    assert.equal(active()?.attempt_id, attemptId);
    assert.equal(getActiveSharedTtsPlanWork(db, 'segment', 'other-book'), null);
    assert.equal(getActiveSharedTtsPlanWork(db, 'other-segment', 'book'), null);
    db.prepare("UPDATE tts_plan_work SET state = 'dispatched' WHERE work_key = ?").run(workKey);
    assert.equal(active()?.state, 'dispatched');
    completeAttempt(db, attemptId);
    db.prepare("UPDATE tts_plan_work SET state = 'awaiting_commit' WHERE work_key = ?").run(workKey);
    assert.equal(active()?.state, 'awaiting_commit');
    assert.equal(commitTtsPlanWork(db, { workKey, attemptId, committedHash: 'hash' }), true);
    assert.equal(active(), null);
  }
  reserveTtsPlanWork(db, { workKey: 'replacement:segment', bookId: 'book' }, 'replacement', START);
  assert.equal(active(), null);
});

test('independent ledger rows fence stale commits during recovery', (t) => {
  const db = fixture(t);
  const backgroundKey = 'segment';
  const foregroundKey = liveWorkKey(backgroundKey);
  assert.equal(foregroundKey, `live:${backgroundKey}`);

  reserveTtsPlanWork(db, { workKey: backgroundKey, bookId: 'book' }, 'background-attempt', START);
  reserveTtsPlanWork(db, { workKey: foregroundKey, bookId: 'book' }, 'foreground-attempt', START);
  db.prepare("UPDATE tts_plan_work SET state = 'awaiting_commit' WHERE work_key IN (?, ?)")
    .run(backgroundKey, foregroundKey);
  completeAttempt(db, 'background-attempt');
  completeAttempt(db, 'foreground-attempt');

  assert.equal(commitTtsPlanWork(db, { workKey: foregroundKey, attemptId: 'foreground-attempt',
    committedHash: 'foreground-hash', manifestId: 'manifest' }), true);
  assert.equal(getTtsPlanWork(db, foregroundKey)?.state, 'completed');
  assert.equal(getTtsPlanWork(db, foregroundKey)?.committed_hash, 'foreground-hash');
  assert.equal(getTtsPlanWork(db, foregroundKey)?.manifest_id, 'manifest');
  assert.equal(getTtsPlanWork(db, backgroundKey)?.state, 'awaiting_commit');
  assert.equal(getTtsPlanWork(db, backgroundKey)?.attempt_id, 'background-attempt');
  assert.equal(getTtsPlanWork(db, backgroundKey)?.committed_hash, null);

  assert.equal(failTtsPlanWorkCommit(db, { workKey: backgroundKey, attemptId: 'background-attempt' }, START + 1), true);
  assert.equal(getTtsPlanWork(db, backgroundKey)?.state, 'ready');
  assert.equal(getTtsPlanWork(db, foregroundKey)?.state, 'completed');

  // A stale foreground attempt cannot settle or roll back a newer foreground attempt.
  reserveTtsPlanWork(db, { workKey: foregroundKey, bookId: 'book' }, 'foreground-next', START + 2);
  assert.equal(failTtsPlanWorkCommit(db, { workKey: foregroundKey, attemptId: 'foreground-attempt' }, START + 3), false);
  assert.equal(commitTtsPlanWork(db, { workKey: foregroundKey, attemptId: 'foreground-attempt', committedHash: 'stale' }), false);
  assert.equal(getTtsPlanWork(db, foregroundKey)?.attempt_id, 'foreground-next');
  assert.equal(getTtsPlanWork(db, foregroundKey)?.state, 'reserved');
});

test('recovery applies the same lease rules to foreground work rows without touching completed commits', (t) => {
  const db = fixture(t);
  const backgroundKey = 'segment';
  const foregroundKey = liveWorkKey(backgroundKey);
  reserveTtsPlanWork(db, { workKey: backgroundKey, bookId: 'book' }, 'background-attempt', START);
  reserveTtsPlanWork(db, { workKey: foregroundKey, bookId: 'book' }, 'foreground-attempt', START);
  db.prepare("UPDATE tts_plan_work SET state = 'dispatched' WHERE work_key IN (?, ?)")
    .run(backgroundKey, foregroundKey);
  for (const id of ['background-attempt', 'foreground-attempt']) completeAttempt(db, id);
  db.prepare("UPDATE managed_tts_attempts SET status = 'pending', finished_at = NULL, committed_hash = NULL WHERE id IN (?, ?)")
    .run('background-attempt', 'foreground-attempt');
  recoverTtsPlanWork(db, START + 6 * 60_000);
  assert.equal(getTtsPlanWork(db, backgroundKey)?.state, 'ready');
  assert.equal(getTtsPlanWork(db, foregroundKey)?.state, 'ready');
  assert.equal(db.prepare("SELECT status FROM managed_tts_attempts WHERE id = 'foreground-attempt'").get()?.status, 'uncertain');
});
