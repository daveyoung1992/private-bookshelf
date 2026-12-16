import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { PlaybackQuality, QualityError } from '../src/tts/playback-quality.ts';
import { QualityDeliveries } from '../src/tts/quality-deliveries.ts';
import { qualityReport } from '../src/tts/quality-reports.ts';

const DAY = 86_400_000;
const T1 = Date.UTC(2025, 4, 10, 12, 0, 0);
const T2 = Date.UTC(2025, 4, 11, 12, 0, 0);
const T3 = Date.UTC(2025, 4, 12, 12, 0, 0);

type Row = Record<string, unknown>;

function makeDb(options: { deliveries?: boolean } = {}): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL,
      display_name TEXT NOT NULL
    );
    CREATE TABLE books (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL
    );
    CREATE TABLE chapters (
      book_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      title TEXT NOT NULL,
      PRIMARY KEY (book_id, ordinal)
    );
  `);
  db.prepare('INSERT INTO users VALUES (?,?,?)').run('u1', 'alice', 'Alice Display');
  db.prepare('INSERT INTO users VALUES (?,?,?)').run('u2', 'bob', 'Bob Display');
  db.prepare('INSERT INTO books VALUES (?,?)').run('b1', '第一本书');
  db.prepare('INSERT INTO books VALUES (?,?)').run('b2', '第二本书');
  db.prepare('INSERT INTO chapters VALUES (?,?,?)').run('b1', 1, '第一章');
  db.prepare('INSERT INTO chapters VALUES (?,?,?)').run('b1', 2, '第二章');
  db.prepare('INSERT INTO chapters VALUES (?,?,?)').run('b2', 1, '另一章');
  new PlaybackQuality(db);
  if (options.deliveries !== false) new QualityDeliveries(db);
  return db;
}

function insertSession(db: DatabaseSync, overrides: Row = {}): Row {
  const row: Row = {
    id: 'session-1',
    user_id: 'u1',
    book_id: 'b1',
    content_version: 1,
    chapter_ordinal: 1,
    mode: 'chapter',
    source: 'shared',
    state: 'ended',
    rate: 1,
    started_at: T1,
    updated_at: T1 + 60_000,
    created_at: T1,
    played_ms: 1000,
    observed_ms: 900,
    first_audio_ms: 300,
    stalls: 1,
    waiting_ms: 200,
    dropped: 0,
    hits: 2,
    misses: 1,
    position_ms: 5000,
    local_buffer_ms: 400,
    min_buffer_ms: 100,
    reason: 'completed',
    last_delivery_id: null,
    last_offset_ms: 60_000,
    last_generation: 1,
    last_batch_seq: 1,
    max_batch_seq: 1,
    batch_count: 1,
    bytes_received: 200,
    missing_batches: 0,
    expired_batches: 0,
    failed_batches: 0,
    reason_offset_ms: -1,
    buffer_samples_json: '[]',
    sequence_json: '[]',
    ...overrides,
  };
  const columns = Object.keys(row);
  db.prepare(
    `INSERT INTO playback_quality_sessions (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`,
  ).run(...columns.map((column) => row[column] as never));
  return row;
}

function insertEvent(db: DatabaseSync, overrides: Row = {}): Row {
  const row: Row = {
    event_id: 'event-1',
    session_id: 'session-1',
    user_id: 'u1',
    book_id: 'b1',
    kind: 'stall',
    offset_ms: 1000,
    duration_ms: 600,
    reason: 'network',
    delivery_id: null,
    recovered: 1,
    local_buffer_ms: 250,
    request_ms: 100,
    decode_ms: null,
    planned_ms: null,
    at: T1 + 1000,
    chapter_ordinal: 1,
    mode: 'chapter',
    source: 'shared',
    generation: 1,
    batch_seq: 1,
    confidence: 'observed',
    created_at: T1 + 1500,
    ...overrides,
  };
  const columns = Object.keys(row);
  db.prepare(
    `INSERT INTO playback_quality_events (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`,
  ).run(...columns.map((column) => row[column] as never));
  return row;
}

function insertDaily(db: DatabaseSync, overrides: Row = {}): Row {
  const row: Row = {
    day: '2025-05-10',
    mode: 'chapter',
    source: 'shared',
    batches: 1,
    bytes: 100,
    played_ms: 0,
    observed_ms: 0,
    stalls: 0,
    waiting_ms: 0,
    hits: 0,
    misses: 0,
    dropped: 0,
    interruptions: 0,
    first_audio_count: 0,
    first_audio_sum_ms: 0,
    first_audio_max_ms: 0,
    first_audio_histogram_json: '[0,0,0,0,0,0,0,0]',
    handover_count: 0,
    handover_sum_ms: 0,
    handover_max_ms: 0,
    handover_histogram_json: '[0,0,0,0,0,0]',
    chapter_change_count: 0,
    chapter_change_sum_ms: 0,
    chapter_change_max_ms: 0,
    chapter_change_histogram_json: '[0,0,0,0,0,0]',
    updated_at: T1 + 5000,
    ...overrides,
  };
  const columns = Object.keys(row);
  db.prepare(
    `INSERT INTO playback_quality_daily (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`,
  ).run(...columns.map((column) => row[column] as never));
  return row;
}

function insertBatch(db: DatabaseSync, overrides: Row = {}): void {
  const row: Row = {
    user_id: 'u1',
    book_id: 'b1',
    session_id: 'session-1',
    generation: 1,
    batch_seq: 1,
    content_version: 1,
    received_at: T1,
    state: 'pending',
    payload: null,
    bytes: 10,
    ...overrides,
  };
  const columns = Object.keys(row);
  db.prepare(
    `INSERT INTO playback_quality_batches (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`,
  ).run(...columns.map((column) => row[column] as never));
}

function insertDelivery(db: DatabaseSync, overrides: Row = {}): Row {
  const row: Row = {
    id: 'delivery-1',
    user_id: 'u1',
    book_id: 'b1',
    chapter_ordinal: 1,
    created_at: T1,
    server_ms: 40,
    queue_ms: 15,
    synthesis_ms: 300,
    server_buffer_ms: 900,
    attempt_ids: '["attempt-a","attempt-b"]',
    account_id: 'acc-1',
    source: 'shared',
    ...overrides,
  };
  const columns = Object.keys(row);
  db.prepare(
    `INSERT INTO playback_quality_deliveries (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`,
  ).run(...columns.map((column) => row[column] as never));
  return row;
}

function report(db: DatabaseSync, section: string, id?: string, params: Record<string, string> = {}) {
  return qualityReport(db, section, id, new URLSearchParams(params)) as Row;
}

function expectQualityError(fn: () => unknown, status: number, code?: string): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof QualityError);
    assert.equal(error.status, status);
    if (code !== undefined) assert.equal(error.code, code);
    return true;
  });
}

test('overview aggregates daily stats, merges histograms and reports meta', () => {
  const db = makeDb();
  insertSession(db, { id: 's-old', updated_at: T3 + 60_000, started_at: T2, state: 'ended' });
  insertBatch(db, { session_id: 's-a', generation: 1, batch_seq: 1, state: 'pending' });
  insertBatch(db, { session_id: 's-b', generation: 1, batch_seq: 1, state: 'pending' });
  insertBatch(db, { session_id: 's-c', generation: 1, batch_seq: 1, state: 'processed' });
  insertDaily(db, {
    day: '2025-05-10',
    mode: 'chapter',
    source: 'shared',
    played_ms: 1000,
    observed_ms: 800,
    stalls: 2,
    waiting_ms: 300,
    hits: 3,
    misses: 1,
    dropped: 1,
    interruptions: 1,
    first_audio_count: 2,
    first_audio_sum_ms: 2250,
    first_audio_max_ms: 1700,
    first_audio_histogram_json: '[0,1,1,0,0,0,0,0]',
    handover_count: 1,
    handover_sum_ms: 325,
    handover_max_ms: 400,
    handover_histogram_json: '[0,1,0,0,0,0]',
    chapter_change_count: 1,
    chapter_change_sum_ms: 2000,
    chapter_change_max_ms: 2200,
    chapter_change_histogram_json: '[0,0,0,1,0,0]',
    updated_at: T1 + 10_000,
  });
  insertDaily(db, {
    day: '2025-05-11',
    mode: 'cast',
    source: 'live',
    played_ms: 500,
    observed_ms: 500,
    stalls: 1,
    waiting_ms: 100,
    hits: 0,
    misses: 2,
    dropped: 2,
    interruptions: 0,
    first_audio_count: 1,
    first_audio_sum_ms: 300,
    first_audio_max_ms: 300,
    first_audio_histogram_json: '[1,0,0,0,0,0,0,0]',
    updated_at: T2 + 20_000,
  });
  insertDaily(db, {
    day: '2025-05-12',
    mode: 'pcm',
    source: 'unknown',
    played_ms: 9000,
    first_audio_count: 1,
    first_audio_histogram_json: '[1,0,0,0,0,0,0,0]',
    updated_at: T3,
  });

  const overview = report(db, 'overview', undefined, { from: '2025-05-10', to: '2025-05-11' });
  assert.equal(overview.as_of, new Date(T3 + 60_000).toISOString());
  assert.equal(overview.pending, 2);
  assert.deepEqual(overview.totals, {
    played_ms: 1500,
    observed_ms: 1300,
    stalls: 3,
    waiting_ms: 400,
    hits: 3,
    misses: 3,
    chapter_hits: 3,
    chapter_misses: 1,
    first_audio_count: 3,
    first_audio_p50_ms: 750,
    first_audio_p95_ms: 1500,
    first_audio_max_ms: 1700,
    handover_p95_ms: 325,
    chapter_change_p95_ms: 2000,
    interruptions: 1,
    dropped: 3,
  });
  assert.deepEqual((overview.sources as Row[]).map((row) => row.source), ['shared', 'live']);
  const shared = (overview.sources as Row[]).find((row) => row.source === 'shared')!;
  assert.equal(shared.played_ms, 1000);
  assert.equal(shared.first_audio_p50_ms, 750);
  assert.equal(shared.dropped, 1);
  assert.deepEqual((overview.days as Row[]).map((row) => row.day), ['2025-05-10', '2025-05-11']);
  assert.equal((overview.days as Row[])[1]!.played_ms, 500);

  const filtered = report(db, 'overview', undefined, {
    from: '2025-05-10',
    to: '2025-05-10',
    source: 'shared',
  });
  assert.equal((filtered.totals as Row).played_ms, 1000);
  assert.deepEqual((filtered.sources as Row[]).map((row) => row.source), ['shared']);
  assert.deepEqual((filtered.days as Row[]).map((row) => row.day), ['2025-05-10']);

  const future = report(db, 'overview', undefined, { from: '2030-01-01', to: '2030-01-01' });
  assert.equal(future.as_of, new Date(T3 + 60_000).toISOString());
  assert.equal((future.totals as Row).played_ms, 0);
  assert.equal((future.totals as Row).first_audio_p95_ms, null);
  assert.deepEqual(future.sources, []);
  assert.deepEqual(future.days, []);
});

test('sessions list joins metadata, filters, derives lost and paginates stably', () => {
  const db = makeDb();
  insertDelivery(db, { id: 'delivery-1', server_buffer_ms: 5600 });
  insertSession(db, {
    id: 'session-a',
    updated_at: T1 + 10_000,
    started_at: T1,
    state: 'ended',
    reason: 'completed',
    local_buffer_ms: 400,
    min_buffer_ms: 100,
    position_ms: 5000,
    last_delivery_id: 'delivery-1',
    played_ms: 300,
    dropped: 2,
  });
  insertSession(db, {
    id: 'session-b',
    updated_at: T1 + 10_000,
    started_at: T1,
    state: 'ended',
    reason: 'completed',
    book_id: 'b2',
    user_id: 'u2',
    chapter_ordinal: 1,
    mode: 'cast',
    source: 'live',
  });
  const staleAt = Date.now() - 300_000;
  insertSession(db, {
    id: 'session-c',
    updated_at: staleAt,
    started_at: T2,
    state: 'playing',
    source: 'unknown',
    reason: null,
  });

  const first = report(db, 'sessions', undefined, { from: '2025-05-10', to: '2025-05-10', limit: '1' });
  assert.equal(first.as_of, new Date(staleAt).toISOString());
  assert.equal(first.pending, 0);
  const firstSessions = first.sessions as Row[];
  assert.equal(firstSessions.length, 1);
  assert.equal(firstSessions[0]!.id, 'session-b');
  assert.equal(firstSessions[0]!.book_title, '第二本书');
  assert.equal(firstSessions[0]!.username, 'Bob Display');
  assert.equal(firstSessions[0]!.chapter_title, '另一章');
  assert.ok(typeof first.next_cursor === 'string');
  const second = report(db, 'sessions', undefined, {
    from: '2025-05-10',
    to: '2025-05-10',
    limit: '1',
    cursor: String(first.next_cursor),
  });
  const secondSessions = second.sessions as Row[];
  assert.equal(secondSessions.length, 1);
  assert.equal(secondSessions[0]!.id, 'session-a');
  assert.equal(secondSessions[0]!.book_title, '第一本书');
  assert.equal(secondSessions[0]!.username, 'Alice Display');
  assert.equal(secondSessions[0]!.chapter_title, '第一章');
  assert.equal(secondSessions[0]!.started_at, new Date(T1).toISOString());
  assert.equal(secondSessions[0]!.updated_at, new Date(T1 + 10_000).toISOString());
  assert.equal(secondSessions[0]!.server_buffer_ms, 600);
  assert.equal(secondSessions[0]!.min_buffer_ms, 100);
  assert.equal(secondSessions[0]!.position_ms, 5000);
  assert.equal(secondSessions[0]!.dropped, 2);
  assert.equal(second.next_cursor, null);

  const stale = report(db, 'sessions', undefined, { from: '2025-05-11', to: '2025-05-11' });
  assert.equal((stale.sessions as Row[])[0]!.state, 'lost');
  const lostFilter = report(db, 'sessions', undefined, { reason: 'lost' });
  assert.deepEqual((lostFilter.sessions as Row[]).map((row) => row.id), ['session-c']);
  const incomplete = report(db, 'sessions', undefined, { reason: 'incomplete' });
  assert.deepEqual((incomplete.sessions as Row[]).map((row) => row.id), ['session-a']);

  const byBook = report(db, 'sessions', undefined, { book_id: 'b2', user_id: 'u2', mode: 'cast', source: 'live' });
  assert.deepEqual((byBook.sessions as Row[]).map((row) => row.id), ['session-b']);
  const byReason = report(db, 'sessions', undefined, { reason: 'completed' });
  assert.deepEqual((byReason.sessions as Row[]).map((row) => row.id).sort(), ['session-a', 'session-b']);
});

test('live lists active sessions, exposes buffer and handles stale reports', () => {
  const db = makeDb();
  insertDelivery(db, { id: 'delivery-live', server_buffer_ms: 2034 });
  const now = Date.now();
  insertSession(db, {
    id: 'live-playing',
    state: 'playing',
    updated_at: now - 1000,
    started_at: now - 20_000,
    local_buffer_ms: 600,
    min_buffer_ms: 200,
    last_delivery_id: 'delivery-live',
    position_ms: 1234,
    played_ms: 300,
    rate: 2,
  });
  insertSession(db, {
    id: 'live-paused',
    state: 'paused',
    updated_at: now - 2000,
    started_at: now - 30_000,
  });
  insertSession(db, {
    id: 'live-stale',
    state: 'waiting',
    updated_at: now - 300_000,
    started_at: now - 400_000,
  });
  insertSession(db, {
    id: 'live-ended',
    state: 'ended',
    updated_at: now - 3000,
    started_at: now - 30_000,
  });
  insertSession(db, {
    id: 'live-error',
    state: 'error',
    updated_at: now - 3000,
    started_at: now - 30_000,
  });

  const live = report(db, 'live');
  const sessions = live.sessions as Row[];
  assert.deepEqual(
    sessions.map((row) => row.id),
    ['live-playing', 'live-paused', 'live-stale'],
  );
  const playing = sessions[0]!;
  assert.equal(playing.book_title, '第一本书');
  assert.equal(playing.username, 'Alice Display');
  assert.equal(playing.chapter_title, '第一章');
  assert.equal(playing.local_buffer_ms, 600);
  assert.equal(playing.min_buffer_ms, 200);
  assert.equal(playing.server_buffer_ms, 400);
  assert.equal(playing.position_ms, 1234);
  assert.equal(playing.state, 'playing');
  assert.equal(sessions[2]!.state, 'lost');
  assert.equal(live.pending, 0);
  assert.equal(typeof live.as_of, 'string');
  assert.equal(live.next_cursor, null);

  const paged = report(db, 'live', undefined, { limit: '2' });
  assert.equal((paged.sessions as Row[]).length, 2);
  assert.ok(typeof paged.next_cursor === 'string');
  const next = report(db, 'live', undefined, { limit: '2', cursor: String(paged.next_cursor) });
  assert.deepEqual((next.sessions as Row[]).map((row) => row.id), ['live-stale']);
  assert.equal(next.next_cursor, null);
});

test('session detail returns paginated timeline and matching delivery evidence', () => {
  const db = makeDb();
  insertSession(db, { id: 'detail-session', started_at: 1000, updated_at: 5000, state: 'ended' });
  insertDelivery(db, {
    id: 'delivery-match',
    user_id: 'u1',
    book_id: 'b1',
    chapter_ordinal: 1,
    server_ms: 40,
    queue_ms: 15,
    synthesis_ms: 300,
    attempt_ids: '["attempt-a","attempt-b"]',
    account_id: 'acc-1',
  });
  insertDelivery(db, {
    id: 'delivery-wrong-chapter',
    user_id: 'u1',
    book_id: 'b1',
    chapter_ordinal: 2,
    server_ms: 999,
    attempt_ids: '["wrong"]',
    account_id: 'wrong',
  });

  insertEvent(db, {
    event_id: 'event-a',
    session_id: 'detail-session',
    kind: 'start',
    offset_ms: 0,
    duration_ms: 0,
    reason: null,
    delivery_id: 'delivery-match',
    recovered: null,
    local_buffer_ms: 250,
    request_ms: 100,
    decode_ms: 20,
    planned_ms: 30,
    at: 1100,
    confidence: 'observed',
  });
  insertEvent(db, {
    event_id: 'event-b',
    session_id: 'detail-session',
    kind: 'stall',
    offset_ms: 1000,
    duration_ms: 600,
    at: 2100,
    reason: 'network',
    recovered: 1,
  });
  insertEvent(db, {
    event_id: 'event-c',
    session_id: 'detail-session',
    kind: 'end',
    offset_ms: 4000,
    duration_ms: 0,
    at: 5100,
    reason: 'completed',
    recovered: null,
    delivery_id: 'delivery-wrong-chapter',
    confidence: 'inferred',
  });

  const page1 = report(db, 'sessions', 'detail-session', { limit: '2' });
  assert.equal((page1.session as Row).id, 'detail-session');
  assert.equal((page1.as_of as string), new Date(5000).toISOString());
  const events1 = page1.events as Row[];
  assert.deepEqual(events1.map((event) => event.event_id), ['event-a', 'event-b']);
  const started = events1[0]!;
  assert.equal(started.at, new Date(1100).toISOString());
  assert.equal(started.offset_ms, 0);
  assert.equal(started.duration_ms, 0);
  assert.equal(started.local_buffer_ms, 250);
  assert.equal(started.request_ms, 100);
  assert.equal(started.decode_ms, 20);
  assert.equal(started.planned_ms, 30);
  assert.equal(started.confidence, 'observed');
  assert.equal(started.server_ms, 40);
  assert.equal(started.queue_ms, 15);
  assert.equal(started.synthesis_ms, 300);
  assert.deepEqual(started.attempt_ids, ['attempt-a', 'attempt-b']);
  assert.equal(started.account_id, 'acc-1');
  assert.ok(typeof page1.next_cursor === 'string');

  const page2 = report(db, 'sessions', 'detail-session', {
    limit: '2',
    cursor: String(page1.next_cursor),
  });
  const events2 = page2.events as Row[];
  assert.deepEqual(events2.map((event) => event.event_id), ['event-c']);
  assert.equal(page2.next_cursor, null);
  assert.equal(events2[0]!.server_ms, undefined);
  assert.equal(events2[0]!.queue_ms, undefined);
  assert.equal(events2[0]!.attempt_ids, undefined);
  assert.equal(events2[0]!.confidence, 'inferred');

  expectQualityError(() => report(db, 'sessions', 'missing-session'), 404, 'session_not_found');
});

test('incidents list/detail filter, paginate and enrich matching delivery only', () => {
  const db = makeDb();
  insertDelivery(db, {
    id: 'delivery-incident',
    user_id: 'u1',
    book_id: 'b1',
    chapter_ordinal: 1,
    server_ms: 55,
    queue_ms: 5,
    synthesis_ms: 420,
    attempt_ids: '["attempt-x"]',
    account_id: 'acc-x',
  });
  insertDelivery(db, {
    id: 'delivery-other-book',
    user_id: 'u1',
    book_id: 'b2',
    chapter_ordinal: 1,
    server_ms: 888,
    attempt_ids: '["wrong"]',
    account_id: 'wrong',
  });
  insertSession(db, { id: 'incident-session', book_id: 'b1', user_id: 'u1', chapter_ordinal: 1 });
  insertSession(db, { id: 'other-session', book_id: 'b2', user_id: 'u2', chapter_ordinal: 1, source: 'live', updated_at: T2 + 8000 });

  insertEvent(db, {
    event_id: 'event-early',
    session_id: 'incident-session',
    kind: 'handover',
    at: T1 + 1000,
    duration_ms: 300,
    reason: 'ready',
    recovered: 1,
    confidence: 'observed',
    source: 'shared',
  });
  insertEvent(db, {
    event_id: 'event-match',
    session_id: 'incident-session',
    kind: 'stall',
    at: T1 + 5000,
    duration_ms: 900,
    reason: 'network',
    delivery_id: 'delivery-incident',
    recovered: 0,
    confidence: 'inferred',
    source: 'shared',
  });
  insertEvent(db, {
    event_id: 'event-mismatch',
    session_id: 'incident-session',
    kind: 'stall',
    at: T2 + 5000,
    duration_ms: 1200,
    reason: 'provider',
    delivery_id: 'delivery-other-book',
    recovered: null,
    confidence: 'unknown',
    source: 'shared',
  });
  insertEvent(db, {
    event_id: 'event-other',
    session_id: 'other-session',
    user_id: 'u2',
    book_id: 'b2',
    kind: 'chapter_change',
    at: T2 + 8000,
    duration_ms: 700,
    reason: 'network',
    recovered: 1,
    source: 'live',
    mode: 'cast',
  });
  insertBatch(db, { session_id: 'q-batch', generation: 1, batch_seq: 1, state: 'pending' });

  const list = report(db, 'incidents', undefined, { from: '2025-05-10', to: '2025-05-11' });
  assert.equal(list.pending, 1);
  assert.equal(list.as_of, new Date(T2 + 8000).toISOString());
  const incidents = list.incidents as Row[];
  assert.deepEqual(
    incidents.map((incident) => incident.event_id),
    ['event-other', 'event-mismatch', 'event-match'],
  );
  const matched = incidents.find((incident) => incident.event_id === 'event-match')!;
  assert.equal(matched.book_title, '第一本书');
  assert.equal(matched.username, 'Alice Display');
  assert.equal(matched.at, new Date(T1 + 5000).toISOString());
  assert.equal(matched.offset_ms, 1000);
  assert.equal(matched.duration_ms, 900);
  assert.equal(matched.recovered, false);
  assert.equal(matched.confidence, 'inferred');
  assert.equal(matched.server_ms, 55);
  assert.equal(matched.queue_ms, 5);
  assert.equal(matched.synthesis_ms, 420);
  assert.deepEqual(matched.attempt_ids, ['attempt-x']);
  assert.equal(matched.account_id, 'acc-x');
  const mismatched = incidents.find((incident) => incident.event_id === 'event-mismatch')!;
  assert.equal(mismatched.server_ms, undefined);
  assert.equal(mismatched.attempt_ids, undefined);
  assert.equal(mismatched.account_id, undefined);
  assert.equal(mismatched.recovered, undefined);

  const filtered = report(db, 'incidents', undefined, {
    from: '2025-05-10',
    to: '2025-05-10',
    kind: 'stall',
    reason: 'network',
    recovered: 'false',
    min_ms: '800',
    source: 'shared',
    mode: 'chapter',
    book_id: 'b1',
    user_id: 'u1',
  });
  assert.deepEqual((filtered.incidents as Row[]).map((row) => row.event_id), ['event-match']);

  const firstPage = report(db, 'incidents', undefined, { limit: '1' });
  assert.equal((firstPage.incidents as Row[]).length, 1);
  assert.equal((firstPage.incidents as Row[])[0]!.event_id, 'event-other');
  assert.ok(typeof firstPage.next_cursor === 'string');
  const secondPage = report(db, 'incidents', undefined, {
    limit: '1',
    cursor: String(firstPage.next_cursor),
  });
  assert.equal((secondPage.incidents as Row[])[0]!.event_id, 'event-mismatch');

  const detail = report(db, 'incidents', 'event-match');
  assert.equal((detail.incident as Row).event_id, 'event-match');
  assert.equal((detail.incident as Row).server_ms, 55);
  assert.equal(detail.pending, 1);
  expectQualityError(() => report(db, 'incidents', 'missing-event'), 404, 'incident_not_found');
});

test('incidents keep meaningful anomalies while session timeline keeps every node', () => {
  const db = makeDb();
  insertSession(db, { id: 'timeline-session', started_at: T1, updated_at: T1 + 60_000, state: 'ended' });
  const cases: Array<[string, string, number, string, boolean]> = [
    ['stall-short', 'stall', 499, 'shared', false],
    ['stall-long', 'stall', 500, 'shared', true],
    ['handover-short', 'handover', 499, 'shared', false],
    ['handover-long', 'handover', 500, 'shared', true],
    ['chapter-long', 'chapter_change', 500, 'shared', true],
    ['interruption-zero', 'interruption', 0, 'shared', true],
    ['first-shared-short', 'first_audio', 1999, 'shared', false],
    ['first-shared-long', 'first_audio', 2000, 'shared', true],
    ['first-live-short', 'first_audio', 5999, 'live', false],
    ['first-live-long', 'first_audio', 6000, 'live', true],
    ['first-unknown-long', 'first_audio', 6000, 'unknown', true],
    ['diag-fallback', 'web_audio_fallback', 0, 'unknown', true],
    ['diag-interruption', 'system_interruption', 0, 'unknown', true],
    ['diag-clock', 'clock_stall', 0, 'unknown', true],
    ['diag-desync', 'media_state_desync', 0, 'unknown', true],
    ['diag-prefetch', 'prefetch_failure', 0, 'unknown', true],
    ['diag-background', 'background', 0, 'unknown', false],
    ['diag-foreground', 'foreground', 0, 'unknown', false],
    ['diag-inventory', 'inventory_recovery', 0, 'unknown', false],
  ];
  cases.forEach(([eventId, kind, duration, source], index) => {
    insertEvent(db, {
      event_id: eventId,
      session_id: 'timeline-session',
      kind,
      duration_ms: duration,
      source,
      at: T1 + 1000 + index,
      confidence: eventId.startsWith('diag-') ? 'observed' : 'unknown',
    });
  });

  const incidents = report(db, 'incidents', undefined, {});
  assert.deepEqual(
    (incidents.incidents as Row[]).map((incident) => incident.event_id).sort(),
    cases.filter(([, , , , included]) => included).map(([eventId]) => eventId).sort(),
  );

  const filtered = report(db, 'incidents', undefined, { kind: 'prefetch_failure' });
  const [diagnostic] = filtered.incidents as Row[];
  assert.equal(diagnostic?.event_id, 'diag-prefetch');
  assert.equal(diagnostic?.confidence, 'observed');
  assert.equal(diagnostic?.delivery_id, undefined);

  const timeline = report(db, 'sessions', 'timeline-session');
  assert.equal((timeline.events as Row[]).length, cases.length);
  assert.deepEqual(
    (timeline.events as Row[]).map((event) => event.event_id),
    cases.map(([eventId]) => eventId),
  );
});

test('missing delivery table degrades without breaking reports', () => {
  const db = makeDb({ deliveries: false });
  insertSession(db, {
    id: 'no-delivery-session',
    last_delivery_id: 'delivery-1',
    state: 'ended',
  });
  insertEvent(db, {
    event_id: 'no-delivery-event',
    session_id: 'no-delivery-session',
    delivery_id: 'delivery-1',
    kind: 'stall',
    at: T1,
  });
  insertDaily(db, { day: '2025-05-10', played_ms: 400, first_audio_count: 1, first_audio_histogram_json: '[1,0,0,0,0,0,0,0]' });

  const session = report(db, 'sessions', 'no-delivery-session', {});
  assert.equal((session.session as Row).server_buffer_ms, null);
  assert.equal((session.events as Row[])[0]!.server_ms, undefined);
  assert.equal((session.events as Row[])[0]!.attempt_ids, undefined);

  const incidents = report(db, 'incidents', undefined, {});
  assert.equal((incidents.incidents as Row[])[0]!.delivery_id, 'delivery-1');
  assert.equal((incidents.incidents as Row[])[0]!.server_ms, undefined);
  assert.equal((incidents.incidents as Row[])[0]!.account_id, undefined);

  const overview = report(db, 'overview', undefined, {});
  assert.equal((overview.totals as Row).played_ms, 400);
});

test('all quality tables missing returns empty read-only reports', () => {
  const db = new DatabaseSync(':memory:');
  const overview = report(db, 'overview', undefined, {});
  assert.deepEqual(overview, {
    as_of: null,
    pending: 0,
    totals: {
      played_ms: 0,
      observed_ms: 0,
      stalls: 0,
      waiting_ms: 0,
      hits: 0,
      misses: 0,
      chapter_hits: 0,
      chapter_misses: 0,
      first_audio_count: 0,
      first_audio_p50_ms: null,
      first_audio_p95_ms: null,
      first_audio_max_ms: null,
      handover_p95_ms: null,
      chapter_change_p95_ms: null,
      interruptions: 0,
      dropped: 0,
    },
    sources: [],
    days: [],
  });
  assert.deepEqual(report(db, 'live'), { as_of: null, pending: 0, sessions: [], next_cursor: null });
  assert.deepEqual(report(db, 'sessions'), { as_of: null, pending: 0, sessions: [], next_cursor: null });
  assert.deepEqual(report(db, 'incidents'), { as_of: null, pending: 0, incidents: [], next_cursor: null });
  expectQualityError(() => report(db, 'sessions', 's'), 404, 'session_not_found');
  expectQualityError(() => report(db, 'incidents', 'e'), 404, 'incident_not_found');
});

test('query validation rejects malformed filters, cursors and sections', () => {
  const db = makeDb();
  expectQualityError(() => report(db, 'unknown'), 404, 'not_found');
  expectQualityError(() => report(db, 'overview', 's1'), 404, 'not_found');
  expectQualityError(() => report(db, 'live', 's1'), 404, 'not_found');
  const badQueries: Array<Record<string, string>> = [
    { from: '2025-13-01' },
    { to: '2025-02-30' },
    { from: '2025-05-11', to: '2025-05-10' },
    { limit: '0' },
    { limit: '101' },
    { limit: 'abc' },
    { cursor: 'not-a-cursor!' },
    { cursor: Buffer.from('{"bad":true}').toString('base64url') },
    { source: 'inventory' },
    { mode: 'bogus' },
    { recovered: '1' },
    { min_ms: '-1' },
    { min_ms: '1.5' },
    { kind: 'bad kind' },
    { reason: 'bad reason' },
    { book_id: '' },
    { user_id: 'bad\u0000id' },
  ];
  for (const params of badQueries) {
    expectQualityError(() => report(db, 'sessions', undefined, params), 400, 'invalid_query');
  }
  expectQualityError(() => report(db, 'incidents', 'event-1', { cursor: 'bad!' }), 400, 'invalid_query');

  const sessionCursor = report(db, 'sessions', undefined, {});
  assert.equal(sessionCursor.next_cursor, null);
  const wrongShape = Buffer.from(JSON.stringify([1, 2])).toString('base64url');
  expectQualityError(() => report(db, 'sessions', undefined, { cursor: wrongShape }), 400, 'invalid_query');
  expectQualityError(() => report(db, 'incidents', undefined, { cursor: wrongShape }), 400, 'invalid_query');
});

test('all report queries are read-only and expose as_of/pending on every page', () => {
  const db = makeDb();
  insertSession(db, { id: 'read-only-session', state: 'ended' });
  insertEvent(db, { event_id: 'read-only-event', session_id: 'read-only-session' });
  insertDaily(db, { day: '2025-05-10', played_ms: 100 });
  insertBatch(db, { session_id: 'read-only-session', state: 'pending' });
  insertDelivery(db, { id: 'delivery-1' });

  const changes = () =>
    Number((db.prepare('SELECT total_changes() AS changes').get() as { changes: number }).changes);
  const before = changes();
  const responses = [
    report(db, 'overview', undefined, { from: '2025-05-10', to: '2025-05-10' }),
    report(db, 'live'),
    report(db, 'sessions', undefined, { from: '2025-05-10', to: '2025-05-10' }),
    report(db, 'sessions', 'read-only-session'),
    report(db, 'incidents', undefined, { from: '2025-05-10', to: '2025-05-10' }),
    report(db, 'incidents', 'read-only-event'),
  ];
  for (const response of responses) {
    assert.ok(Object.hasOwn(response, 'as_of'));
    assert.equal(response.pending, 1);
    assert.ok(Object.hasOwn(response, 'as_of'));
  }
  assert.equal(changes(), before);
  assert.equal(
    (db.prepare('SELECT COUNT(*) AS count FROM playback_quality_sessions').get() as { count: number }).count,
    1,
  );
  assert.equal(
    (db.prepare("SELECT COUNT(*) AS count FROM playback_quality_batches WHERE state='pending'").get() as {
      count: number;
    }).count,
    1,
  );
  assert.equal(
    (db.prepare("SELECT COUNT(DISTINCT name) AS count FROM sqlite_schema WHERE type='table' AND name LIKE 'playback_quality_%'").get() as {
      count: number;
    }).count,
    5,
  );
  void DAY;
});
