import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { PlaybackQuality, QualityError } from '../src/tts/playback-quality.ts';

const USER = 'u1';
const BOOK = 'b1';

function fixture(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE users(id TEXT PRIMARY KEY);
    CREATE TABLE books(id TEXT PRIMARY KEY);
    INSERT INTO users VALUES('u1'),('u2');
    INSERT INTO books VALUES('b1'),('b2');`);
  const quality = new PlaybackQuality(db);
  t.after(() => { quality.close(); db.close(); });
  return { db, quality };
}

let eventCounter = 0;
function event(overrides: Record<string, unknown> = {}) {
  eventCounter++;
  return {
    event_id: randomUUID(), kind: 'start', offset_ms: 0, duration_ms: 0,
    ...overrides,
  };
}

function body(sessionId: string, overrides: Record<string, unknown> = {}) {
  return {
    quality_session_id: sessionId,
    generation: 1,
    batch_seq: 1,
    content_version: 3,
    chapter_ordinal: 2,
    mode: 'chapter',
    state: 'playing',
    rate: 1,
    source: 'shared',
    played_ms: 1000,
    observed_ms: 900,
    offset_ms: 2000,
    local_buffer_ms: 4000,
    min_buffer_ms: 2500,
    position_ms: 1200,
    hits: 1,
    misses: 0,
    dropped: 0,
    events: [],
    ...overrides,
  };
}

const status = (fn: () => unknown, code: number) => assert.throws(fn, (error: unknown) => {
  assert.ok(error instanceof QualityError);
  assert.equal(error.status, code);
  return true;
});

test('accepts only exact QualityBatch fields with strict UUID and range validation', t => {
  const { quality } = fixture(t);
  const id = randomUUID();
  const valid = body(id, { events: [event({ kind: 'first_audio', offset_ms: 100, duration_ms: 500 })] });
  quality.accept(USER, BOOK, 3, valid);
  assert.ok(quality);

  const invalid: Array<[unknown, number]> = [
    [body('not-a-uuid'), 400],
    [body(id, { quality_session_id: id, extra: 1 }), 400],
    [body(id, { monotonic_ms: 1000 }), 400],
    [body(randomUUID(), { generation: 0 }), 400],
    [body(randomUUID(), { batch_seq: 0 }), 400],
    [body(randomUUID(), { mode: 'whole' }), 400],
    [body(randomUUID(), { state: 'lost' }), 400],
    [body(randomUUID(), { source: 'cache' }), 400],
    [body(randomUUID(), { rate: 10 }), 400],
    [body(randomUUID(), { played_ms: 3000, offset_ms: 2000 }), 400],
    [body(randomUUID(), { observed_ms: 1001, played_ms: 1000 }), 400],
    [body(randomUUID(), { local_buffer_ms: 100, min_buffer_ms: 200 }), 400],
    [body(randomUUID(), { hits: -1 }), 400],
    [body(randomUUID(), { events: [event({ event_id: 'bad' })] }), 400],
    [body(randomUUID(), { events: [event({ kind: 'wait' })] }), 400],
    [body(randomUUID(), { events: [event({ reason: 'made_up' })] }), 400],
    [body(randomUUID(), { events: [event({ delivery_id: 'token' })] }), 400],
    [body(randomUUID(), { events: [event({ evidence: { raw: 'error' } })] }), 400],
    [body(randomUUID(), { events: [event({ offset_ms: 3000 })] }), 400],
    [body(randomUUID(), { events: [event({ kind: 'end', offset_ms: 1900, duration_ms: 200 })] }), 400],
    [body(randomUUID(), { events: Array.from({ length: 33 }, () => event()) }), 400],
    [body(id, { content_version: 2 }), 409],
  ];
  for (const [value, code] of invalid) status(() => quality.accept(USER, BOOK, 3, value), code);
  status(() => quality.accept(USER, BOOK, 3, null), 400);
  const huge = body(randomUUID(), { events: [event({ reason: 'network', planned_ms: 0 })] });
  status(() => quality.accept(USER, BOOK, 3, { ...huge, padding: 'x'.repeat(17_000) }), 413);
});

test('stores diagnostics as observed metadata without adding stalls or interruptions', t => {
  const { db, quality } = fixture(t);
  const kinds = ['web_audio_fallback', 'background', 'foreground', 'system_interruption', 'clock_stall',
    'media_state_desync', 'prefetch_failure', 'inventory_recovery'];
  const events = kinds.map((kind, index) => event({ kind, offset_ms: index * 100 }));
  quality.accept(USER, BOOK, 3, body(randomUUID(), { events }));
  quality.drain();
  const rows = db.prepare('SELECT kind, confidence FROM playback_quality_events ORDER BY offset_ms').all();
  assert.deepEqual(rows.map(row => row.kind), kinds);
  assert.ok(rows.every(row => row.confidence === 'observed'));
  const stats = db.prepare('SELECT SUM(stalls) AS stalls, SUM(interruptions) AS interruptions FROM playback_quality_daily').get();
  assert.equal(stats?.stalls, 0);
  assert.equal(stats?.interruptions, 0);
  for (const extra of [{ reason: 'system' }, { delivery_id: randomUUID() }, { duration_ms: 10 }, { message: 'raw error' }]) {
    status(() => quality.accept(USER, BOOK, 3, body(randomUUID(), {
      events: [event({ kind: 'system_interruption', ...extra })],
    })), 400);
  }
});

test('checks session ownership and content version before accepting a batch', t => {
  const { quality, db } = fixture(t);
  const id = randomUUID();
  quality.accept(USER, BOOK, 3, body(id));
  status(() => quality.accept('u2', BOOK, 3, body(id, { batch_seq: 2 })), 404);
  status(() => quality.accept(USER, 'b2', 3, body(id, { batch_seq: 2 })), 404);
  status(() => quality.accept(USER, BOOK, 4, body(id, { batch_seq: 2, content_version: 4 })), 409);
  quality.drain();
  status(() => quality.accept('u2', BOOK, 3, body(id, { batch_seq: 2 })), 404);
  status(() => quality.accept(USER, BOOK, 4, body(id, { batch_seq: 2, content_version: 4 })), 409);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM playback_quality_batches').get()?.n, 1);
});

test('duplicate batches are idempotent and processed payload is released', t => {
  const { quality, db } = fixture(t);
  const id = randomUUID();
  const batch = body(id);
  quality.accept(USER, BOOK, 3, batch);
  quality.accept(USER, BOOK, 3, batch);
  quality.drain();
  const row = db.prepare('SELECT state,payload FROM playback_quality_batches').get() as { state: string; payload: string | null };
  assert.equal(row.state, 'processed');
  assert.equal(row.payload, null);
  const session = db.prepare('SELECT * FROM playback_quality_sessions WHERE id=?').get(id) as Record<string, unknown>;
  assert.equal(session.played_ms, 1000);
  assert.equal(session.batch_count, 1);
  assert.equal(session.hits, 1);
  quality.drain();
  assert.equal(db.prepare('SELECT played_ms FROM playback_quality_sessions WHERE id=?').get(id)?.played_ms, 1000);
});

test('out-of-order batches fill statistics without regressing live state and track gaps', t => {
  const { quality, db } = fixture(t);
  const id = randomUUID();
  quality.accept(USER, BOOK, 3, body(id, {
    batch_seq: 2, generation: 1, offset_ms: 2000, played_ms: 800, observed_ms: 700,
    chapter_ordinal: 4, state: 'playing', source: 'live', rate: 1.5,
    position_ms: 9000, local_buffer_ms: 1200, min_buffer_ms: 800, hits: 0, misses: 2,
  }));
  quality.drain();
  let session = db.prepare('SELECT * FROM playback_quality_sessions WHERE id=?').get(id) as Record<string, unknown>;
  assert.equal(session.missing_batches, 1);
  assert.equal(session.chapter_ordinal, 4);
  assert.equal(session.source, 'live');
  assert.equal(session.position_ms, 9000);

  quality.accept(USER, BOOK, 3, body(id, {
    batch_seq: 1, generation: 1, offset_ms: 1000, played_ms: 1000, observed_ms: 900,
    chapter_ordinal: 2, state: 'starting', source: 'unknown', rate: 1,
    position_ms: 100, local_buffer_ms: 5000, min_buffer_ms: 5000, hits: 1, misses: 0,
    events: [event({ kind: 'first_audio', offset_ms: 100, duration_ms: 700 })],
  }));
  quality.drain();
  session = db.prepare('SELECT * FROM playback_quality_sessions WHERE id=?').get(id) as Record<string, unknown>;
  assert.equal(session.played_ms, 1800);
  assert.equal(session.observed_ms, 1600);
  assert.equal(session.chapter_ordinal, 4);
  assert.equal(session.state, 'playing');
  assert.equal(session.last_batch_seq, 2);
  assert.equal(session.missing_batches, 0);
  assert.equal(session.max_batch_seq, 2);
  assert.equal(session.first_audio_ms, 700);
  assert.equal(session.position_ms, 9000);
  assert.equal(session.local_buffer_ms, 1200);
  assert.equal(session.min_buffer_ms, 800);
  assert.equal(session.hits, 1);
  assert.equal(session.misses, 2);
  assert.equal(session.first_audio_ms, 700);
  const eventCount = db.prepare('SELECT COUNT(*) AS n FROM playback_quality_events WHERE session_id=?').get(id)?.n;
  assert.equal(eventCount, 1);
});

test('events are globally deduplicated and daily summaries aggregate counts, durations and histograms', t => {
  const { quality, db } = fixture(t);
  const id = randomUUID();
  const firstAudio = event({ kind: 'first_audio', offset_ms: 100, duration_ms: 750 });
  const stall = event({ kind: 'stall', offset_ms: 500, duration_ms: 600, reason: 'network', recovered: true, local_buffer_ms: 0 });
  const handover = event({ kind: 'handover', offset_ms: 1200, duration_ms: 220, planned_ms: 50 });
  const chapter = event({ kind: 'chapter_change', offset_ms: 1500, duration_ms: 400 });
  const end = event({ kind: 'end', offset_ms: 2000, duration_ms: 0, reason: 'completed' });
  quality.accept(USER, BOOK, 3, body(id, {
    batch_seq: 1, offset_ms: 2000, played_ms: 1500, observed_ms: 1400,
    hits: 2, misses: 1, dropped: 1,
    events: [firstAudio, stall, handover, chapter, end],
  }));
  quality.drain();
  const session = db.prepare('SELECT * FROM playback_quality_sessions WHERE id=?').get(id) as Record<string, unknown>;
  assert.equal(session.first_audio_ms, 750);
  assert.equal(session.stalls, 1);
  assert.equal(session.waiting_ms, 600);
  assert.equal(session.reason, 'completed');
  assert.equal(session.state, 'playing');

  // Same event_id in another batch is ignored; another first_audio does not double count.
  quality.accept(USER, BOOK, 3, body(id, {
    batch_seq: 2, offset_ms: 4000, played_ms: 1000, observed_ms: 1000,
    hits: 0, misses: 0, dropped: 0,
    events: [stall, event({ kind: 'first_audio', offset_ms: 2100, duration_ms: 999 })],
  }));
  quality.drain();
  const after = db.prepare('SELECT * FROM playback_quality_sessions WHERE id=?').get(id) as Record<string, unknown>;
  assert.equal(after.stalls, 1);
  assert.equal(after.waiting_ms, 600);
  assert.equal(after.first_audio_ms, 750);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM playback_quality_events WHERE event_id=?').get(stall.event_id)?.n, 1);

  const day = new Date(Date.now()).toISOString().slice(0, 10);
  const daily = db.prepare('SELECT * FROM playback_quality_daily WHERE day=? AND mode=? AND source=?')
    .get(day, 'chapter', 'shared') as Record<string, unknown>;
  assert.equal(daily.played_ms, 2500);
  assert.equal(daily.observed_ms, 2400);
  assert.equal(daily.stalls, 1);
  assert.equal(daily.waiting_ms, 600);
  assert.equal(daily.hits, 2);
  assert.equal(daily.misses, 1);
  assert.equal(daily.dropped, 1);
  assert.equal(daily.first_audio_count, 1);
  assert.equal(daily.first_audio_sum_ms, 750);
  assert.equal(daily.first_audio_max_ms, 750);
  assert.equal(daily.handover_count, 1);
  assert.equal(daily.handover_max_ms, 220);
  assert.equal(daily.chapter_change_count, 1);
  assert.equal(daily.chapter_change_max_ms, 400);
  const firstHist = JSON.parse(String(daily.first_audio_histogram_json)) as number[];
  assert.equal(firstHist[1], 1);
  const handoffHist = JSON.parse(String(daily.handover_histogram_json)) as number[];
  assert.equal(handoffHist[1], 1);
  const reason = db.prepare("SELECT reason FROM playback_quality_events WHERE event_id=?").get(end.event_id) as { reason: string };
  assert.equal(reason.reason, 'completed');
});

test('natural transitions use the 500ms threshold and global batch sequence survives chapter changes', t => {
  const { db, quality } = fixture(t);
  const id = randomUUID();
  quality.accept(USER, BOOK, 3, body(id, { batch_seq: 1, events: [] }));
  quality.accept(USER, BOOK, 3, body(id, { batch_seq: 2, generation: 2, chapter_ordinal: 2, offset_ms: 6000,
    events: [event({ kind: 'chapter_change', offset_ms: 1500, duration_ms: 500 }),
      event({ kind: 'handover', offset_ms: 2500, duration_ms: 499 }),
      event({ kind: 'handover', offset_ms: 3300, duration_ms: 750 })] }));
  quality.drain();
  const row = db.prepare('SELECT missing_batches,stalls,waiting_ms FROM playback_quality_sessions WHERE id=?').get(id)!;
  assert.equal(row.missing_batches, 0);
  assert.equal(row.stalls, 2);
  assert.equal(row.waiting_ms, 1250);
});

test('played and observed time split across UTC midnight while counts stay on the start day', t => {
  const { quality, db } = fixture(t);
  const now = Date.UTC(2026, 0, 2, 0, 0, 10);
  t.mock.method(Date, 'now', () => now);
  const id = randomUUID();
  quality.accept(USER, BOOK, 3, body(id, {
    offset_ms: 60_000, played_ms: 60_000, observed_ms: 40_000, hits: 1, misses: 0, dropped: 0,
  }));
  quality.drain();
  const rows = db.prepare(`SELECT * FROM playback_quality_daily WHERE mode='chapter' AND source='shared'
    ORDER BY day`).all() as Array<Record<string, unknown>>;
  assert.equal(rows.length, 2);
  assert.equal(rows[0]?.day, '2026-01-01');
  assert.equal(rows[0]?.played_ms, 50_000);
  assert.equal(rows[0]?.observed_ms, 30_000);
  assert.equal(rows[1]?.observed_ms, 10_000);
  assert.equal(rows[0]?.hits, 1);
  assert.equal(rows[1]?.day, '2026-01-02');
  assert.equal(rows[1]?.played_ms, 10_000);
  assert.equal(rows[1]?.hits, 0);
  assert.equal(Number(rows[0]?.played_ms) + Number(rows[1]?.played_ms), 60_000);
  const session = db.prepare('SELECT started_at FROM playback_quality_sessions WHERE id=?').get(id) as { started_at: number };
  assert.equal(session.started_at, now - 60_000);
});

test('expired pending batches record gaps, retention prunes old rows, and deletes cascade', t => {
  const { quality, db } = fixture(t);
  const now = Date.UTC(2026, 0, 10);
  t.mock.method(Date, 'now', () => now);
  const id = randomUUID();
  quality.accept(USER, BOOK, 3, body(id, { batch_seq: 1 }));
  quality.drain();
  quality.accept(USER, BOOK, 3, body(id, { batch_seq: 2 }));
  db.prepare("UPDATE playback_quality_batches SET received_at=? WHERE batch_seq=2").run(now - 25 * 3_600_000);
  quality.drain();
  const expired = db.prepare('SELECT state,payload FROM playback_quality_batches WHERE batch_seq=2').get() as {
    state: string; payload: string | null;
  };
  assert.equal(expired.state, 'expired');
  assert.equal(expired.payload, null);
  const session = db.prepare('SELECT expired_batches,missing_batches FROM playback_quality_sessions WHERE id=?').get(id) as {
    expired_batches: number; missing_batches: number;
  };
  assert.equal(session.expired_batches, 1);
  assert.equal(session.missing_batches, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM playback_quality_events WHERE session_id=? AND kind='gap'").get(id)?.n, 1);

  const other = randomUUID();
  quality.accept(USER, BOOK, 3, body(other, { batch_seq: 1 }));
  quality.drain();
  db.prepare('UPDATE playback_quality_sessions SET updated_at=? WHERE id=?').run(now - 31 * 86_400_000, other);
  db.prepare('UPDATE playback_quality_events SET at=? WHERE session_id=?').run(now - 20 * 86_400_000, other);
  db.prepare("INSERT INTO playback_quality_daily(day,mode,source,updated_at) VALUES('2025-01-01','chapter','shared',?)").run(now);
  quality.drain();
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM playback_quality_sessions WHERE id=?').get(other)?.n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM playback_quality_events WHERE session_id=?').get(other)?.n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM playback_quality_daily WHERE day='2025-01-01'").get()?.n, 0);

  const cascade = randomUUID();
  quality.accept(USER, BOOK, 3, body(cascade));
  quality.drain();
  db.prepare("DELETE FROM books WHERE id='b1'").run();
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM playback_quality_sessions WHERE id=?').get(cascade)?.n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM playback_quality_events WHERE session_id=?').get(cascade)?.n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM playback_quality_batches WHERE session_id=?').get(cascade)?.n, 0);
  db.prepare("INSERT INTO books VALUES('b1')").run();
});

test('a broken session does not block other sessions and is isolated after retries', t => {
  const { quality, db } = fixture(t);
  const bad = randomUUID();
  const good = randomUUID();
  db.exec(`CREATE TRIGGER fail_quality_events BEFORE INSERT ON playback_quality_events
    WHEN NEW.session_id = '${bad}' BEGIN SELECT RAISE(ABORT, 'boom'); END;`);
  quality.accept(USER, 'b1', 3, body(bad, { batch_seq: 1, events: [event()] }));
  quality.accept(USER, 'b1', 3, body(good, { batch_seq: 1 }));
  assert.doesNotThrow(() => quality.drain());
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM playback_quality_sessions WHERE id=?').get(good)?.n, 1);
  let row = db.prepare('SELECT state,attempts,payload FROM playback_quality_batches WHERE session_id=?').get(bad) as {
    state: string; attempts: number; payload: string | null;
  };
  assert.equal(row.state, 'pending');
  assert.equal(row.attempts, 1);
  assert.notEqual(row.payload, null);
  quality.drain();
  quality.drain();
  row = db.prepare('SELECT state,attempts,payload FROM playback_quality_batches WHERE session_id=?').get(bad) as {
    state: string; attempts: number; payload: string | null;
  };
  assert.equal(row.state, 'failed');
  assert.equal(row.payload, null);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM playback_quality_sessions WHERE id=?').get(good)?.n, 1);
});

test('background start drains on its own, close stops timers, and users are rate limited', async t => {
  const { quality, db } = fixture(t);
  const id = randomUUID();
  quality.start();
  quality.accept(USER, BOOK, 3, body(id));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM playback_quality_sessions WHERE id=?').get(id)?.n, 1);
  quality.close();
  quality.accept(USER, BOOK, 3, body(id, { batch_seq: 2, offset_ms: 4000 }));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(db.prepare('SELECT state FROM playback_quality_batches WHERE batch_seq=2').get()?.state, 'pending');
  quality.drain();
  assert.equal(db.prepare('SELECT state FROM playback_quality_batches WHERE batch_seq=2').get()?.state, 'processed');

  const limited = fixture(t);
  let throttled = false;
  for (let seq = 1; seq <= 121; seq++) {
    const session = randomUUID();
    try {
      limited.quality.accept(USER, BOOK, 3, body(session, { batch_seq: 1 }));
    } catch (error) {
      assert.ok(error instanceof QualityError);
      assert.equal(error.status, 429);
      assert.equal(error.code, 'rate_limited');
      throttled = true;
      break;
    }
  }
  assert.ok(throttled);
});
