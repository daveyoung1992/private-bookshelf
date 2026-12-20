import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { recordAudit } from '../audit.ts';
import { withImmediateTransaction } from '../db.ts';
import type { User } from '../types.ts';

/** Duration histograms in daily rows use `[count below bound0, ..., count >= last bound]`. */
export const PLAYBACK_QUALITY_FIRST_AUDIO_BOUNDS_MS = [500, 1000, 2000, 4000, 6000, 10000, 30000] as const;
export const PLAYBACK_QUALITY_HANDOFF_BOUNDS_MS = [150, 500, 1000, 3000, 10000] as const;

const MAX_BATCH_BYTES = 16 * 1024;
const MAX_EVENTS = 32;
const MAX_BATCH_MS = 24 * 60 * 60_000;
const MAX_OFFSET_MS = 30 * 24 * 60 * 60_000;
const MAX_COUNT = 1_000_000;
const MAX_SEQ = 1_000_000;
const MAX_BUFFER_SAMPLES = 32;
const PENDING_TTL_MS = 24 * 60 * 60_000;
const SESSION_TTL_MS = 30 * 24 * 60 * 60_000;
const EVENT_TTL_MS = 14 * 24 * 60 * 60_000;
const DAILY_TTL_DAYS = 180;
const RATE_WINDOW_MS = 60_000;
const RATE_LIMIT = 120;
const MAX_ATTEMPTS = 3;
const DRAIN_BATCH = 64;
const DRAIN_BUDGET_NS = 40_000_000n;
const DAY_MS = 86_400_000;

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu;
const MODES = ['chapter', 'cast', 'single', 'pcm', 'web_audio'] as const;
const STATES = ['starting', 'playing', 'waiting', 'paused', 'ended', 'error'] as const;
const SOURCES = ['shared', 'live', 'unknown'] as const;
export const PLAYBACK_DIAGNOSTIC_INCIDENT_KINDS = [
  'web_audio_fallback', 'system_interruption', 'clock_stall', 'media_state_desync', 'prefetch_failure',
] as const;
/** Normal first audio and short handovers stay in the timeline. */
export const PLAYBACK_INCIDENT_PREDICATE = `(
  (LOWER(COALESCE(e.kind,'')) IN ('stall','handover','chapter_change') AND COALESCE(e.duration_ms,0) >= 500)
  OR LOWER(COALESCE(e.kind,'')) IN ('interruption',${PLAYBACK_DIAGNOSTIC_INCIDENT_KINDS.map(kind => `'${kind}'`).join(',')})
  OR (
    LOWER(COALESCE(e.kind,'')) = 'first_audio'
    AND COALESCE(e.duration_ms,0) >= CASE
      WHEN LOWER(COALESCE(e.source,'unknown')) IN ('shared','inventory') THEN 2000
      ELSE 6000
    END
  )
)`;

const DIAGNOSTIC_KINDS = [
  ...PLAYBACK_DIAGNOSTIC_INCIDENT_KINDS, 'background', 'foreground', 'inventory_recovery',
] as const;
export function isPlaybackDiagnostic(kind: unknown) {
  return oneOf(DIAGNOSTIC_KINDS, kind);
}

const KINDS = ['start', 'first_audio', 'resume', 'pause', 'seek', 'handover', 'chapter_change', 'stall',
  'interruption', 'end', 'gap', 'buffer_low', ...DIAGNOSTIC_KINDS] as const;
const REASONS = ['network', 'decode', 'provider', 'capacity', 'empty', 'system', 'auth', 'unknown', 'user',
  'completed', 'canceled', 'ready', 'timeout', 'quota', 'slow_start'] as const;

type Mode = typeof MODES[number];
type State = typeof STATES[number];
type Source = typeof SOURCES[number];
type Kind = typeof KINDS[number];
type Reason = typeof REASONS[number];

export class QualityError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(code: string, status = 400) {
    super(code);
    this.name = 'QualityError';
    this.code = code;
    this.status = status;
  }
}

type QualityEvent = {
  event_id: string;
  kind: Kind;
  offset_ms: number;
  duration_ms: number;
  reason: Reason | null;
  delivery_id: string | null;
  recovered: boolean | null;
  local_buffer_ms: number | null;
  request_ms: number | null;
  decode_ms: number | null;
  planned_ms: number | null;
};

type QualityBatch = {
  quality_session_id: string;
  generation: number;
  batch_seq: number;
  content_version: number;
  chapter_ordinal: number;
  mode: Mode;
  state: State;
  rate: number;
  source: Source;
  played_ms: number;
  observed_ms: number;
  offset_ms: number;
  local_buffer_ms: number | null;
  min_buffer_ms: number | null;
  position_ms: number | null;
  hits: number;
  misses: number;
  dropped: number;
  events: QualityEvent[];
};

type BatchRow = {
  id: number; user_id: string; book_id: string; session_id: string; generation: number;
  batch_seq: number; content_version: number; received_at: number; processed_at: number | null;
  state: string; payload: string | null; bytes: number; attempts: number; last_error: string | null;
};

type SessionRow = {
  id: string; user_id: string; book_id: string; content_version: number; chapter_ordinal: number;
  mode: string; source: string; state: string; rate: number; started_at: number; updated_at: number;
  created_at: number; played_ms: number; observed_ms: number; first_audio_ms: number | null;
  stalls: number; waiting_ms: number; dropped: number; hits: number; misses: number;
  position_ms: number | null; local_buffer_ms: number | null; min_buffer_ms: number | null;
  reason: string | null; last_delivery_id: string | null; last_offset_ms: number;
  last_generation: number; last_batch_seq: number; max_batch_seq: number;
  batch_count: number; bytes_received: number; missing_batches: number; expired_batches: number;
  failed_batches: number; reason_offset_ms: number; buffer_samples_json: string; sequence_json: string;
};

type DailyRow = {
  day: string; mode: string; source: string; batches: number; bytes: number;
  played_ms: number; observed_ms: number; stalls: number; waiting_ms: number;
  hits: number; misses: number; dropped: number; interruptions: number;
  first_audio_count: number; first_audio_sum_ms: number; first_audio_max_ms: number;
  first_audio_histogram_json: string;
  handover_count: number; handover_sum_ms: number; handover_max_ms: number;
  handover_histogram_json: string;
  chapter_change_count: number; chapter_change_sum_ms: number; chapter_change_max_ms: number;
  chapter_change_histogram_json: string;
  updated_at: number;
};

type SeqState = { g: string; r: Array<[number, number]> };

const BATCH_KEYS = new Set([
  'quality_session_id', 'generation', 'batch_seq', 'content_version', 'chapter_ordinal', 'mode', 'state',
  'rate', 'source', 'played_ms', 'observed_ms', 'offset_ms', 'local_buffer_ms', 'min_buffer_ms',
  'position_ms', 'hits', 'misses', 'dropped', 'events',
]);
const EVENT_KEYS = new Set([
  'event_id', 'kind', 'offset_ms', 'duration_ms', 'reason', 'delivery_id', 'recovered',
  'local_buffer_ms', 'request_ms', 'decode_ms', 'planned_ms',
]);
const BATCH_REQUIRED = [
  'quality_session_id', 'generation', 'batch_seq', 'content_version', 'chapter_ordinal', 'mode', 'state',
  'rate', 'source', 'played_ms', 'observed_ms', 'offset_ms', 'hits', 'misses', 'dropped', 'events',
] as const;
const EVENT_REQUIRED = ['event_id', 'kind', 'offset_ms', 'duration_ms'] as const;

function invalid(): never { throw new QualityError('invalid_batch', 400); }
const present = (obj: Record<string, unknown>, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(obj, key) && obj[key] !== undefined;
const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const int = (value: unknown, max: number, min = 0): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
const uuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);
const oneOf = <T extends readonly string[]>(values: T, value: unknown): value is T[number] =>
  typeof value === 'string' && (values as readonly string[]).includes(value);

function normalizeEvent(value: unknown, batchOffset: number, seen: Set<string>): QualityEvent {
  if (!object(value)) invalid();
  for (const key of Object.keys(value)) if (!EVENT_KEYS.has(key)) invalid();
  for (const key of EVENT_REQUIRED) if (!present(value, key)) invalid();
  if (!uuid(value.event_id)) invalid();
  const eventId = value.event_id.toLowerCase();
  if (seen.has(eventId)) invalid();
  seen.add(eventId);
  if (!oneOf(KINDS, value.kind)) invalid();
  if (!int(value.offset_ms, batchOffset)) invalid();
  if (!int(value.duration_ms, MAX_OFFSET_MS)) invalid();
  if (value.offset_ms + value.duration_ms > batchOffset + 1) invalid();
  if (isPlaybackDiagnostic(value.kind) &&
      (Object.keys(value).length !== EVENT_REQUIRED.length || value.duration_ms !== 0)) invalid();
  let reason: Reason | null = null;
  if (present(value, 'reason')) {
    if (!oneOf(REASONS, value.reason)) invalid();
    reason = value.reason;
  }
  let deliveryId: string | null = null;
  if (present(value, 'delivery_id')) {
    if (!uuid(value.delivery_id)) invalid();
    deliveryId = value.delivery_id.toLowerCase();
  }
  let recovered: boolean | null = null;
  if (present(value, 'recovered')) {
    if (typeof value.recovered !== 'boolean') invalid();
    recovered = value.recovered;
  }
  const optional = (key: 'local_buffer_ms' | 'request_ms' | 'decode_ms' | 'planned_ms', max: number) => {
    if (!present(value, key)) return null;
    if (!int(value[key], max)) invalid();
    return value[key] as number;
  };
  return {
    event_id: eventId, kind: value.kind, offset_ms: value.offset_ms, duration_ms: value.duration_ms,
    reason, delivery_id: deliveryId, recovered,
    local_buffer_ms: optional('local_buffer_ms', MAX_OFFSET_MS),
    request_ms: optional('request_ms', MAX_BATCH_MS),
    decode_ms: optional('decode_ms', MAX_BATCH_MS),
    planned_ms: optional('planned_ms', MAX_BATCH_MS),
  };
}

function normalizeBatch(body: unknown, contentVersion: number): QualityBatch {
  if (!object(body)) invalid();
  let raw: string;
  try {
    raw = JSON.stringify(body);
  } catch {
    invalid();
  }
  if (typeof raw !== 'string') invalid();
  if (Buffer.byteLength(raw, 'utf8') > MAX_BATCH_BYTES) throw new QualityError('payload_too_large', 413);
  for (const key of Object.keys(body)) if (!BATCH_KEYS.has(key)) invalid();
  for (const key of BATCH_REQUIRED) if (!present(body, key)) invalid();

  if (!uuid(body.quality_session_id)) invalid();
  if (!int(body.generation, MAX_SEQ, 1) || !int(body.batch_seq, MAX_SEQ, 1)) invalid();
  if (!int(body.content_version, 1_000_000_000, 1)) invalid();
  if (body.content_version !== contentVersion) throw new QualityError('content_version_mismatch', 409);
  if (!int(body.chapter_ordinal, 1_000_000_000, 1)) invalid();
  if (!oneOf(MODES, body.mode) || !oneOf(STATES, body.state) || !oneOf(SOURCES, body.source)) invalid();
  if (typeof body.rate !== 'number' || !Number.isFinite(body.rate) || body.rate < 0.25 || body.rate > 5) invalid();
  if (!int(body.offset_ms, MAX_OFFSET_MS)) invalid();
  if (!int(body.played_ms, MAX_BATCH_MS) || body.played_ms > body.offset_ms) invalid();
  if (!int(body.observed_ms, MAX_BATCH_MS) || body.observed_ms > body.played_ms) invalid();
  if (!int(body.hits, MAX_COUNT) || !int(body.misses, MAX_COUNT) || !int(body.dropped, MAX_COUNT)) invalid();

  const optionalInt = (key: 'local_buffer_ms' | 'min_buffer_ms' | 'position_ms', max: number): number | null => {
    if (!present(body, key)) return null;
    if (!int(body[key], max)) invalid();
    return body[key] as number;
  };
  const localBuffer = optionalInt('local_buffer_ms', MAX_OFFSET_MS);
  const minBuffer = optionalInt('min_buffer_ms', MAX_OFFSET_MS);
  if (localBuffer !== null && minBuffer !== null && minBuffer > localBuffer) invalid();
  const position = optionalInt('position_ms', 1_000_000_000_000_000);

  if (!Array.isArray(body.events) || body.events.length > MAX_EVENTS) invalid();
  const seen = new Set<string>();
  const events = body.events.map((event) => normalizeEvent(event, body.offset_ms as number, seen));

  const normalized: QualityBatch = {
    quality_session_id: body.quality_session_id.toLowerCase(),
    generation: body.generation, batch_seq: body.batch_seq, content_version: body.content_version,
    chapter_ordinal: body.chapter_ordinal, mode: body.mode, state: body.state, rate: body.rate,
    source: body.source, played_ms: body.played_ms, observed_ms: body.observed_ms,
    offset_ms: body.offset_ms, local_buffer_ms: localBuffer, min_buffer_ms: minBuffer,
    position_ms: position, hits: body.hits, misses: body.misses, dropped: body.dropped, events,
  };
  const bytes = Buffer.byteLength(JSON.stringify(normalized), 'utf8');
  if (bytes > MAX_BATCH_BYTES) throw new QualityError('payload_too_large', 413);
  return normalized;
}

function parseSeqState(json: unknown): SeqState[] {
  if (typeof json !== 'string') return [];
  try {
    const parsed = JSON.parse(json);
    if (!Array.isArray(parsed)) return [];
    const states: SeqState[] = [];
    for (const item of parsed) {
      if (!object(item) || typeof item.g !== 'string' || !Array.isArray(item.r)) continue;
      const ranges: Array<[number, number]> = [];
      for (const pair of item.r) {
        if (Array.isArray(pair) && pair.length === 2 && int(pair[0], MAX_SEQ, 1) &&
            int(pair[1], MAX_SEQ, 1) && pair[0] <= pair[1]) ranges.push([pair[0], pair[1]]);
      }
      states.push({ g: item.g, r: ranges });
    }
    return states;
  } catch {
    return [];
  }
}

function addSequence(states: SeqState[], seq: number): void {
  // The Reader keeps one monotonic batch sequence across chapter and media generations.
  const key = 'session';
  let state = states.find((item) => item.g === key);
  if (!state) { state = { g: key, r: [] }; states.push(state); }
  let start = seq;
  let end = seq;
  const kept: Array<[number, number]> = [];
  for (const [a, b] of state.r) {
    if (b < start - 1) kept.push([a, b]);
    else if (a > end + 1) kept.push([a, b]);
    else { start = Math.min(start, a); end = Math.max(end, b); }
  }
  kept.push([start, end]);
  kept.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  state.r = kept;
}

function seqMissing(states: SeqState[]): number {
  let missing = 0;
  for (const state of states) {
    let max = 0;
    let seen = 0;
    for (const [a, b] of state.r) {
      max = Math.max(max, b);
      seen += b - a + 1;
    }
    missing += Math.max(0, max - seen);
  }
  return missing;
}

function maxSequence(states: SeqState[]): number {
  let max = 0;
  for (const state of states) for (const [, b] of state.r) max = Math.max(max, b);
  return max;
}

function minNullable(current: number | null, value: number | null): number | null {
  if (value === null) return current;
  return current === null ? value : Math.min(current, value);
}

function emptyHistogram(bounds: readonly number[]): string {
  return JSON.stringify(Array(bounds.length + 1).fill(0));
}

function addHistogram(json: string, value: number, bounds: readonly number[]): string {
  let counts: number[] = [];
  try {
    const parsed = JSON.parse(json);
    if (Array.isArray(parsed)) counts = parsed.map((n) => Number.isSafeInteger(n) && n >= 0 ? n : 0);
  } catch { /* replaced below */ }
  if (counts.length !== bounds.length + 1) counts = Array(bounds.length + 1).fill(0);
  let index = 0;
  while (index < bounds.length && value >= bounds[index]!) index++;
  counts[index] = (counts[index] ?? 0) + 1;
  return JSON.stringify(counts);
}

function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function splitByDay(endMs: number, durationMs: number): Array<{ day: string; ms: number }> {
  if (durationMs <= 0) return [];
  const end = Math.max(0, endMs);
  let cursor = Math.max(0, end - durationMs);
  const out: Array<{ day: string; ms: number }> = [];
  while (cursor < end) {
    const dayStart = Math.floor(cursor / DAY_MS) * DAY_MS;
    const chunkEnd = Math.min(end, dayStart + DAY_MS);
    out.push({ day: utcDay(cursor), ms: chunkEnd - cursor });
    cursor = chunkEnd;
  }
  return out;
}

function defaultDaily(day: string, mode: string, source: string, now: number): DailyRow {
  return {
    day, mode, source, batches: 0, bytes: 0, played_ms: 0, observed_ms: 0, stalls: 0, waiting_ms: 0,
    hits: 0, misses: 0, dropped: 0, interruptions: 0,
    first_audio_count: 0, first_audio_sum_ms: 0, first_audio_max_ms: 0,
    first_audio_histogram_json: emptyHistogram(PLAYBACK_QUALITY_FIRST_AUDIO_BOUNDS_MS),
    handover_count: 0, handover_sum_ms: 0, handover_max_ms: 0,
    handover_histogram_json: emptyHistogram(PLAYBACK_QUALITY_HANDOFF_BOUNDS_MS),
    chapter_change_count: 0, chapter_change_sum_ms: 0, chapter_change_max_ms: 0,
    chapter_change_histogram_json: emptyHistogram(PLAYBACK_QUALITY_HANDOFF_BOUNDS_MS),
    updated_at: now,
  };
}

function eventConfidence(event: QualityEvent): 'observed' | 'inferred' | 'unknown' {
  if (isPlaybackDiagnostic(event.kind) || event.delivery_id) return 'observed';
  if (event.local_buffer_ms !== null || event.request_ms !== null || event.decode_ms !== null ||
      event.planned_ms !== null) return 'inferred';
  return 'unknown';
}

/**
 * Independent playback-quality inbox and analyzer.
 * Tables: playback_quality_batches (inbox/dedupe), playback_quality_sessions (id = quality_session_id UUID),
 * playback_quality_events (event_id globally unique), playback_quality_daily (UTC day x mode x source).
 * All timestamps are epoch milliseconds; only playback_quality_daily.day is a UTC YYYY-MM-DD key.
 */
export class PlaybackQuality {
  private readonly db: DatabaseSync;
  private timer?: ReturnType<typeof setInterval>;
  private wakeTimer?: ReturnType<typeof setTimeout>;
  private started = false;
  private closed = false;
  private readonly rate = new Map<string, number[]>();
  private rateSweepAt = 0;
  private nextMaintenance = 0;

  constructor(db: DatabaseSync) {
    this.db = db;
    const hasUsers = Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='users'").get());
    const hasBooks = Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='books'").get());
    const userFk = hasUsers ? ' REFERENCES users(id) ON DELETE CASCADE' : '';
    const bookFk = hasBooks ? ' REFERENCES books(id) ON DELETE CASCADE' : '';
    db.exec(`
      CREATE TABLE IF NOT EXISTS playback_quality_batches (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL${userFk},
        book_id TEXT NOT NULL${bookFk},
        session_id TEXT NOT NULL,
        generation INTEGER NOT NULL,
        batch_seq INTEGER NOT NULL,
        content_version INTEGER NOT NULL,
        received_at INTEGER NOT NULL,
        processed_at INTEGER,
        state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','processed','expired','failed')),
        payload TEXT,
        bytes INTEGER NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        UNIQUE(user_id, book_id, session_id, generation, batch_seq)
      );
      CREATE INDEX IF NOT EXISTS playback_quality_batches_pending
        ON playback_quality_batches(state, received_at, id);
      CREATE INDEX IF NOT EXISTS playback_quality_batches_session
        ON playback_quality_batches(session_id);

      CREATE TABLE IF NOT EXISTS playback_quality_sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL${userFk},
        book_id TEXT NOT NULL${bookFk},
        content_version INTEGER NOT NULL,
        chapter_ordinal INTEGER NOT NULL,
        mode TEXT NOT NULL,
        source TEXT NOT NULL,
        state TEXT NOT NULL,
        rate REAL NOT NULL,
        started_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        played_ms INTEGER NOT NULL DEFAULT 0,
        observed_ms INTEGER NOT NULL DEFAULT 0,
        first_audio_ms INTEGER,
        stalls INTEGER NOT NULL DEFAULT 0,
        waiting_ms INTEGER NOT NULL DEFAULT 0,
        dropped INTEGER NOT NULL DEFAULT 0,
        hits INTEGER NOT NULL DEFAULT 0,
        misses INTEGER NOT NULL DEFAULT 0,
        position_ms INTEGER,
        local_buffer_ms INTEGER,
        min_buffer_ms INTEGER,
        reason TEXT,
        last_delivery_id TEXT,
        last_offset_ms INTEGER NOT NULL DEFAULT 0,
        last_generation INTEGER NOT NULL DEFAULT 0,
        last_batch_seq INTEGER NOT NULL DEFAULT 0,
        max_batch_seq INTEGER NOT NULL DEFAULT 0,
        batch_count INTEGER NOT NULL DEFAULT 0,
        bytes_received INTEGER NOT NULL DEFAULT 0,
        missing_batches INTEGER NOT NULL DEFAULT 0,
        expired_batches INTEGER NOT NULL DEFAULT 0,
        failed_batches INTEGER NOT NULL DEFAULT 0,
        reason_offset_ms INTEGER NOT NULL DEFAULT -1,
        buffer_samples_json TEXT NOT NULL DEFAULT '[]',
        sequence_json TEXT NOT NULL DEFAULT '[]'
      );
      CREATE INDEX IF NOT EXISTS playback_quality_sessions_recent
        ON playback_quality_sessions(updated_at);
      CREATE INDEX IF NOT EXISTS playback_quality_sessions_book
        ON playback_quality_sessions(book_id, updated_at);
      CREATE INDEX IF NOT EXISTS playback_quality_sessions_user
        ON playback_quality_sessions(user_id, updated_at);

      CREATE TABLE IF NOT EXISTS playback_quality_events (
        event_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES playback_quality_sessions(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL${userFk},
        book_id TEXT NOT NULL${bookFk},
        kind TEXT NOT NULL,
        offset_ms INTEGER NOT NULL,
        duration_ms INTEGER NOT NULL,
        reason TEXT,
        delivery_id TEXT,
        recovered INTEGER,
        local_buffer_ms INTEGER,
        request_ms INTEGER,
        decode_ms INTEGER,
        planned_ms INTEGER,
        at INTEGER NOT NULL,
        chapter_ordinal INTEGER NOT NULL,
        mode TEXT NOT NULL,
        source TEXT NOT NULL,
        generation INTEGER NOT NULL,
        batch_seq INTEGER NOT NULL,
        confidence TEXT NOT NULL DEFAULT 'unknown',
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS playback_quality_events_session
        ON playback_quality_events(session_id, at, event_id);
      CREATE INDEX IF NOT EXISTS playback_quality_events_book
        ON playback_quality_events(book_id, at);
      CREATE INDEX IF NOT EXISTS playback_quality_events_kind
        ON playback_quality_events(kind, at);
      CREATE INDEX IF NOT EXISTS playback_quality_events_reason
        ON playback_quality_events(reason, at);
      CREATE INDEX IF NOT EXISTS playback_quality_events_delivery
        ON playback_quality_events(delivery_id);
      CREATE INDEX IF NOT EXISTS playback_quality_events_time
        ON playback_quality_events(at, event_id);
      CREATE INDEX IF NOT EXISTS playback_quality_events_created
        ON playback_quality_events(created_at);

      CREATE TABLE IF NOT EXISTS playback_quality_daily (
        day TEXT NOT NULL,
        mode TEXT NOT NULL,
        source TEXT NOT NULL,
        batches INTEGER NOT NULL DEFAULT 0,
        bytes INTEGER NOT NULL DEFAULT 0,
        played_ms INTEGER NOT NULL DEFAULT 0,
        observed_ms INTEGER NOT NULL DEFAULT 0,
        stalls INTEGER NOT NULL DEFAULT 0,
        waiting_ms INTEGER NOT NULL DEFAULT 0,
        hits INTEGER NOT NULL DEFAULT 0,
        misses INTEGER NOT NULL DEFAULT 0,
        dropped INTEGER NOT NULL DEFAULT 0,
        interruptions INTEGER NOT NULL DEFAULT 0,
        first_audio_count INTEGER NOT NULL DEFAULT 0,
        first_audio_sum_ms INTEGER NOT NULL DEFAULT 0,
        first_audio_max_ms INTEGER NOT NULL DEFAULT 0,
        first_audio_histogram_json TEXT NOT NULL DEFAULT '[0,0,0,0,0,0,0,0]',
        handover_count INTEGER NOT NULL DEFAULT 0,
        handover_sum_ms INTEGER NOT NULL DEFAULT 0,
        handover_max_ms INTEGER NOT NULL DEFAULT 0,
        handover_histogram_json TEXT NOT NULL DEFAULT '[0,0,0,0,0,0]',
        chapter_change_count INTEGER NOT NULL DEFAULT 0,
        chapter_change_sum_ms INTEGER NOT NULL DEFAULT 0,
        chapter_change_max_ms INTEGER NOT NULL DEFAULT 0,
        chapter_change_histogram_json TEXT NOT NULL DEFAULT '[0,0,0,0,0,0]',
        updated_at INTEGER NOT NULL,
        PRIMARY KEY(day, mode, source)
      );
      CREATE INDEX IF NOT EXISTS playback_quality_daily_day ON playback_quality_daily(day);
    `);
    withImmediateTransaction(db, () => {
      if (!db.prepare("SELECT 1 FROM pragma_table_info('playback_quality_events') WHERE name='reviewed_at'").get()) {
        db.exec('ALTER TABLE playback_quality_events ADD COLUMN reviewed_at INTEGER');
      }
    });
  }

  markIncidentReviewed(id: string, admin: Pick<User, 'id' | 'username'>): { reviewed_at: string } {
    return withImmediateTransaction(this.db, () => {
      const incident = this.db.prepare(`SELECT reviewed_at FROM playback_quality_events e
        WHERE e.event_id = ? AND ${PLAYBACK_INCIDENT_PREDICATE}`).get(id) as
        { reviewed_at: number | null } | undefined;
      if (!incident) throw new QualityError('incident_not_found', 404);
      if (incident.reviewed_at !== null) return { reviewed_at: new Date(incident.reviewed_at).toISOString() };

      const now = Date.now();
      this.db.prepare('UPDATE playback_quality_events SET reviewed_at = ? WHERE event_id = ?').run(now, id);
      recordAudit(this.db, { actor_id: admin.id, actor_username: admin.username,
        action: 'admin.playback_quality.incident.review', target: id, outcome: 'success' });
      return { reviewed_at: new Date(now).toISOString() };
    });
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.closed = false;
    this.drain();
    this.timer = setInterval(() => this.drain(), 5_000);
    this.timer.unref();
  }

  close(): void {
    this.closed = true;
    this.started = false;
    if (this.timer) { clearInterval(this.timer); this.timer = undefined; }
    if (this.wakeTimer) { clearTimeout(this.wakeTimer); this.wakeTimer = undefined; }
  }

  accept(userId: string, bookId: string, contentVersion: number, body: unknown): void {
    if (typeof userId !== 'string' || !userId || typeof bookId !== 'string' || !bookId ||
        !int(contentVersion, 1_000_000_000, 1)) invalid();
    const batch = normalizeBatch(body, contentVersion);
    const now = Date.now();
    this.checkRate(userId, now);
    const serialized = JSON.stringify(batch);
    const bytes = Buffer.byteLength(serialized, 'utf8');
    this.transaction(() => {
      const existing = this.db.prepare('SELECT user_id,book_id,content_version FROM playback_quality_sessions WHERE id=?')
        .get(batch.quality_session_id) ?? this.db.prepare(
          'SELECT user_id,book_id,content_version FROM playback_quality_batches WHERE session_id=? LIMIT 1')
        .get(batch.quality_session_id);
      if (existing) {
        if (String(existing.user_id) !== userId || String(existing.book_id) !== bookId) {
          throw new QualityError('session_not_found', 404);
        }
        if (Number(existing.content_version) !== contentVersion) throw new QualityError('session_conflict', 409);
      }
      const duplicate = this.db.prepare(`SELECT 1 FROM playback_quality_batches
        WHERE user_id=? AND book_id=? AND session_id=? AND generation=? AND batch_seq=?`)
        .get(userId, bookId, batch.quality_session_id, batch.generation, batch.batch_seq);
      if (duplicate) return;
      this.db.prepare(`INSERT INTO playback_quality_batches
        (user_id,book_id,session_id,generation,batch_seq,content_version,received_at,state,payload,bytes)
        VALUES(?,?,?,?,?,?,?,'pending',?,?)`)
        .run(userId, bookId, batch.quality_session_id, batch.generation, batch.batch_seq,
          contentVersion, now, serialized, bytes);
    });
    this.wake(0);
  }

  drain(): void {
    const startedNs = process.hrtime.bigint();
    try {
      if (!this.started || Date.now() >= this.nextMaintenance) {
        this.maintain(Date.now());
        this.nextMaintenance = Date.now() + 60_000;
      }
      const cutoff = Date.now() - PENDING_TTL_MS;
      const rows = this.db.prepare(`SELECT id FROM playback_quality_batches
        WHERE state='pending' AND received_at > ? ORDER BY id LIMIT ?`).all(cutoff, DRAIN_BATCH) as Array<{ id: number }>;
      const failedSessions = new Set<string>();
      let errors = 0;
      let processed = 0;
      for (const { id } of rows) {
        if (processed > 0 && process.hrtime.bigint() - startedNs > DRAIN_BUDGET_NS) break;
        const meta = this.db.prepare('SELECT session_id,user_id,book_id FROM playback_quality_batches WHERE id=? AND state=\'pending\'')
          .get(id) as { session_id: string; user_id: string; book_id: string } | undefined;
        if (!meta) continue;
        const key = `${meta.user_id}\u0000${meta.book_id}\u0000${meta.session_id}`;
        if (failedSessions.has(key)) continue;
        const outcome = this.processBatch(id);
        if (outcome === 'processed' || outcome === 'expired') processed++;
        else if (outcome === 'error') { errors++; failedSessions.add(key); }
      }
      if (this.started && !this.closed) {
        const remaining = this.db.prepare(`SELECT 1 FROM playback_quality_batches
          WHERE state='pending' AND received_at > ? LIMIT 1`).get(Date.now() - PENDING_TTL_MS);
        if (remaining || errors) this.wake(errors ? 1_000 : 0);
      }
    } catch {
      if (this.started && !this.closed) this.wake(1_000);
    }
  }

  private transaction<T>(work: () => T): T {
    if (this.db.isTransaction) return work();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (failure) {
      try { this.db.exec('ROLLBACK'); } catch { /* keep original failure */ }
      throw failure;
    }
  }

  private checkRate(userId: string, now: number): void {
    if (now >= this.rateSweepAt) {
      this.rateSweepAt = now + RATE_WINDOW_MS;
      for (const [key, stamps] of this.rate) {
        const keep = stamps.filter((stamp) => stamp > now - RATE_WINDOW_MS);
        if (keep.length) this.rate.set(key, keep);
        else this.rate.delete(key);
      }
    }
    const stamps = (this.rate.get(userId) ?? []).filter((stamp) => stamp > now - RATE_WINDOW_MS);
    if (stamps.length >= RATE_LIMIT) {
      this.rate.set(userId, stamps);
      throw new QualityError('rate_limited', 429);
    }
    stamps.push(now);
    this.rate.set(userId, stamps);
  }

  private wake(delay: number): void {
    if (!this.started || this.closed) return;
    if (this.wakeTimer) {
      if (delay > 0) return;
      clearTimeout(this.wakeTimer);
      this.wakeTimer = undefined;
    }
    this.wakeTimer = setTimeout(() => {
      this.wakeTimer = undefined;
      this.drain();
    }, delay);
    this.wakeTimer.unref();
  }

  private processBatch(id: number): 'processed' | 'expired' | 'error' | 'skip' {
    try {
      return this.transaction(() => {
        const row = this.db.prepare('SELECT * FROM playback_quality_batches WHERE id=? AND state=\'pending\'')
          .get(id) as BatchRow | undefined;
        if (!row) return 'skip' as const;
        const now = Date.now();
        if (Number(row.received_at) <= now - PENDING_TTL_MS) {
          this.expireBatchRow(row, now);
          return 'expired' as const;
        }
        let batch: QualityBatch;
        try {
          const parsed: unknown = JSON.parse(String(row.payload));
          if (!object(parsed) || typeof parsed.quality_session_id !== 'string' || !Array.isArray(parsed.events)) invalid();
          batch = parsed as unknown as QualityBatch;
        } catch {
          throw new QualityError('invalid_batch', 400);
        }
        this.applyBatch(row, batch, now);
        this.db.prepare(`UPDATE playback_quality_batches
          SET state='processed', processed_at=?, payload=NULL, last_error=NULL WHERE id=? AND state='pending'`)
          .run(now, id);
        return 'processed' as const;
      });
    } catch (failure) {
      this.recordFailure(id, failure);
      return 'error';
    }
  }

  private recordFailure(id: number, failure: unknown): void {
    try {
      const row = this.db.prepare('SELECT * FROM playback_quality_batches WHERE id=? AND state=\'pending\'')
        .get(id) as BatchRow | undefined;
      if (!row) return;
      const code = failure instanceof QualityError ? failure.code : 'analysis_failed';
      const attempts = Number(row.attempts) + 1;
      const now = Date.now();
      if (failure instanceof QualityError || attempts >= MAX_ATTEMPTS) {
        this.transaction(() => {
          this.db.prepare(`UPDATE playback_quality_batches
            SET state='failed', processed_at=?, payload=NULL, attempts=?, last_error=? WHERE id=? AND state='pending'`)
            .run(now, attempts, code, id);
          const session = this.db.prepare('SELECT id FROM playback_quality_sessions WHERE id=? AND user_id=? AND book_id=?')
            .get(row.session_id, row.user_id, row.book_id);
          if (session) {
            this.db.prepare('UPDATE playback_quality_sessions SET failed_batches=failed_batches+1 WHERE id=?')
              .run(row.session_id);
          }
        });
      } else {
        this.db.prepare(`UPDATE playback_quality_batches SET attempts=?, last_error=? WHERE id=? AND state='pending'`)
          .run(attempts, code, id);
      }
    } catch { /* a broken batch must not stop other batches */ }
  }

  private expireBatchRow(row: BatchRow, now: number): void {
    const changed = this.db.prepare(`UPDATE playback_quality_batches
      SET state='expired', processed_at=?, payload=NULL, last_error='expired' WHERE id=? AND state='pending'`)
      .run(now, row.id).changes;
    if (!changed) return;
    const session = this.db.prepare('SELECT * FROM playback_quality_sessions WHERE id=?')
      .get(row.session_id) as SessionRow | undefined;
    if (!session || session.user_id !== row.user_id || session.book_id !== row.book_id) return;
    const states = parseSeqState(session.sequence_json);
    addSequence(states, Number(row.batch_seq));
    const expired = Number(session.expired_batches) + 1;
    const missing = seqMissing(states) + expired;
    this.db.prepare(`UPDATE playback_quality_sessions
      SET expired_batches=?, missing_batches=?, max_batch_seq=?, sequence_json=? WHERE id=?`)
      .run(expired, missing, Math.max(Number(session.max_batch_seq), maxSequence(states)),
        JSON.stringify(states), session.id);
    const eventAt = Math.min(now, Number(row.received_at));
    const offset = Math.max(0, eventAt - Number(session.started_at));
    this.db.prepare(`INSERT OR IGNORE INTO playback_quality_events
      (event_id,session_id,user_id,book_id,kind,offset_ms,duration_ms,reason,delivery_id,recovered,
       local_buffer_ms,request_ms,decode_ms,planned_ms,at,chapter_ordinal,mode,source,generation,batch_seq,
       confidence,created_at)
      VALUES(?,?,?,?,'gap',?,0,'timeout',NULL,NULL,NULL,NULL,NULL,NULL,?,?,?,?,?,?,'unknown',?)`)
      .run(randomUUID(), session.id, session.user_id, session.book_id, offset, eventAt,
        session.chapter_ordinal, session.mode, session.source, row.generation, row.batch_seq, now);
  }

  private emptySession(id: string, userId: string, bookId: string, contentVersion: number,
    chapterOrdinal: number, mode: string, source: string, state: string, rate: number,
    startedAt: number, receivedAt: number): SessionRow {
    return {
      id, user_id: userId, book_id: bookId, content_version: contentVersion, chapter_ordinal: chapterOrdinal,
      mode, source, state, rate, started_at: startedAt, updated_at: receivedAt, created_at: receivedAt,
      played_ms: 0, observed_ms: 0, first_audio_ms: null, stalls: 0, waiting_ms: 0, dropped: 0, hits: 0,
      misses: 0, position_ms: null, local_buffer_ms: null, min_buffer_ms: null, reason: null,
      last_delivery_id: null, last_offset_ms: 0, last_generation: 0, last_batch_seq: 0, max_batch_seq: 0,
      batch_count: 0, bytes_received: 0, missing_batches: 0, expired_batches: 0, failed_batches: 0,
      reason_offset_ms: -1, buffer_samples_json: '[]', sequence_json: '[]',
    };
  }

  private saveSession(session: SessionRow): void {
    this.db.prepare(`INSERT INTO playback_quality_sessions (
      id,user_id,book_id,content_version,chapter_ordinal,mode,source,state,rate,started_at,updated_at,created_at,
      played_ms,observed_ms,first_audio_ms,stalls,waiting_ms,dropped,hits,misses,position_ms,local_buffer_ms,
      min_buffer_ms,reason,last_delivery_id,last_offset_ms,last_generation,last_batch_seq,max_batch_seq,
      batch_count,bytes_received,missing_batches,expired_batches,failed_batches,reason_offset_ms,
      buffer_samples_json,sequence_json
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET
      content_version=excluded.content_version, chapter_ordinal=excluded.chapter_ordinal, mode=excluded.mode,
      source=excluded.source, state=excluded.state, rate=excluded.rate, started_at=excluded.started_at,
      updated_at=excluded.updated_at, played_ms=excluded.played_ms, observed_ms=excluded.observed_ms,
      first_audio_ms=excluded.first_audio_ms, stalls=excluded.stalls, waiting_ms=excluded.waiting_ms,
      dropped=excluded.dropped, hits=excluded.hits, misses=excluded.misses, position_ms=excluded.position_ms,
      local_buffer_ms=excluded.local_buffer_ms, min_buffer_ms=excluded.min_buffer_ms, reason=excluded.reason,
      last_delivery_id=excluded.last_delivery_id, last_offset_ms=excluded.last_offset_ms,
      last_generation=excluded.last_generation, last_batch_seq=excluded.last_batch_seq,
      max_batch_seq=excluded.max_batch_seq, batch_count=excluded.batch_count,
      bytes_received=excluded.bytes_received, missing_batches=excluded.missing_batches,
      expired_batches=excluded.expired_batches, failed_batches=excluded.failed_batches,
      reason_offset_ms=excluded.reason_offset_ms, buffer_samples_json=excluded.buffer_samples_json,
      sequence_json=excluded.sequence_json`)
      .run(session.id, session.user_id, session.book_id, session.content_version, session.chapter_ordinal,
        session.mode, session.source, session.state, session.rate, session.started_at, session.updated_at,
        session.created_at, session.played_ms, session.observed_ms, session.first_audio_ms, session.stalls,
        session.waiting_ms, session.dropped, session.hits, session.misses, session.position_ms,
        session.local_buffer_ms, session.min_buffer_ms, session.reason, session.last_delivery_id,
        session.last_offset_ms, session.last_generation, session.last_batch_seq, session.max_batch_seq,
        session.batch_count, session.bytes_received, session.missing_batches, session.expired_batches,
        session.failed_batches, session.reason_offset_ms, session.buffer_samples_json, session.sequence_json);
  }

  private loadDaily(day: string, mode: string, source: string, now: number): DailyRow {
    const row = this.db.prepare('SELECT * FROM playback_quality_daily WHERE day=? AND mode=? AND source=?')
      .get(day, mode, source) as DailyRow | undefined;
    return row ? { ...row } : defaultDaily(day, mode, source, now);
  }

  private saveDaily(row: DailyRow): void {
    this.db.prepare(`INSERT INTO playback_quality_daily (
      day,mode,source,batches,bytes,played_ms,observed_ms,stalls,waiting_ms,hits,misses,dropped,interruptions,
      first_audio_count,first_audio_sum_ms,first_audio_max_ms,first_audio_histogram_json,
      handover_count,handover_sum_ms,handover_max_ms,handover_histogram_json,
      chapter_change_count,chapter_change_sum_ms,chapter_change_max_ms,chapter_change_histogram_json,updated_at
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(day,mode,source) DO UPDATE SET
      batches=excluded.batches, bytes=excluded.bytes, played_ms=excluded.played_ms,
      observed_ms=excluded.observed_ms, stalls=excluded.stalls, waiting_ms=excluded.waiting_ms,
      hits=excluded.hits, misses=excluded.misses, dropped=excluded.dropped,
      interruptions=excluded.interruptions, first_audio_count=excluded.first_audio_count,
      first_audio_sum_ms=excluded.first_audio_sum_ms, first_audio_max_ms=excluded.first_audio_max_ms,
      first_audio_histogram_json=excluded.first_audio_histogram_json,
      handover_count=excluded.handover_count, handover_sum_ms=excluded.handover_sum_ms,
      handover_max_ms=excluded.handover_max_ms, handover_histogram_json=excluded.handover_histogram_json,
      chapter_change_count=excluded.chapter_change_count, chapter_change_sum_ms=excluded.chapter_change_sum_ms,
      chapter_change_max_ms=excluded.chapter_change_max_ms,
      chapter_change_histogram_json=excluded.chapter_change_histogram_json, updated_at=excluded.updated_at`)
      .run(row.day, row.mode, row.source, row.batches, row.bytes, row.played_ms, row.observed_ms,
        row.stalls, row.waiting_ms, row.hits, row.misses, row.dropped, row.interruptions,
        row.first_audio_count, row.first_audio_sum_ms, row.first_audio_max_ms, row.first_audio_histogram_json,
        row.handover_count, row.handover_sum_ms, row.handover_max_ms, row.handover_histogram_json,
        row.chapter_change_count, row.chapter_change_sum_ms, row.chapter_change_max_ms,
        row.chapter_change_histogram_json, row.updated_at);
  }

  private applyBatch(row: BatchRow, batch: QualityBatch, now: number): void {
    const sessionId = row.session_id;
    if (batch.quality_session_id !== sessionId) invalid();
    const existing = this.db.prepare('SELECT * FROM playback_quality_sessions WHERE id=?')
      .get(sessionId) as SessionRow | undefined;
    if (existing && (existing.user_id !== row.user_id || existing.book_id !== row.book_id)) {
      throw new QualityError('session_not_found', 404);
    }
    if (existing && Number(existing.content_version) !== Number(row.content_version)) {
      throw new QualityError('session_conflict', 409);
    }
    const receivedAt = Number(row.received_at);
    const generation = Number(row.generation);
    const seq = Number(row.batch_seq);
    const offset = Number(batch.offset_ms);
    const created = !existing;
    const anchor = existing ? Number(existing.started_at) : Math.max(0, receivedAt - offset);
    const batchEnd = Math.min(now, Math.max(0, anchor + offset));
    const live = created || offset > Number(existing!.last_offset_ms) ||
      (offset === Number(existing!.last_offset_ms) && (generation > Number(existing!.last_generation) ||
        (generation === Number(existing!.last_generation) && seq > Number(existing!.last_batch_seq))));

    const session = existing ? { ...existing } : this.emptySession(
      sessionId, row.user_id, row.book_id, Number(row.content_version), batch.chapter_ordinal,
      batch.mode, batch.source, batch.state, Number(batch.rate), anchor, receivedAt);
    const states = existing ? parseSeqState(existing.sequence_json) : [];
    addSequence(states, seq);
    session.sequence_json = JSON.stringify(states);
    session.max_batch_seq = Math.max(Number(session.max_batch_seq), maxSequence(states), seq);
    session.missing_batches = seqMissing(states) + Number(session.expired_batches);
    session.batch_count = Number(session.batch_count) + 1;
    session.bytes_received = Number(session.bytes_received) + Number(row.bytes);
    session.played_ms = Number(session.played_ms) + Number(batch.played_ms);
    session.observed_ms = Number(session.observed_ms) + Number(batch.observed_ms);
    session.hits = Number(session.hits) + Number(batch.hits);
    session.misses = Number(session.misses) + Number(batch.misses);
    session.dropped = Number(session.dropped) + Number(batch.dropped);

    const minSample = batch.min_buffer_ms ?? batch.local_buffer_ms;
    session.min_buffer_ms = minNullable(session.min_buffer_ms, minSample);
    if (batch.local_buffer_ms !== null || batch.min_buffer_ms !== null) {
      let samples: Array<Record<string, unknown>> = [];
      try {
        const parsed = JSON.parse(session.buffer_samples_json);
        if (Array.isArray(parsed)) samples = parsed.filter(object);
      } catch { samples = []; }
      samples.push({ at: batchEnd, local_buffer_ms: batch.local_buffer_ms, min_buffer_ms: batch.min_buffer_ms });
      if (samples.length > MAX_BUFFER_SAMPLES) samples = samples.slice(-MAX_BUFFER_SAMPLES);
      session.buffer_samples_json = JSON.stringify(samples);
    }

    if (live) {
      session.chapter_ordinal = batch.chapter_ordinal;
      session.mode = batch.mode;
      session.source = batch.source;
      session.state = batch.state;
      session.rate = Number(batch.rate);
      session.updated_at = Math.max(Number(session.updated_at), receivedAt);
      session.last_offset_ms = offset;
      session.last_generation = generation;
      session.last_batch_seq = seq;
      session.position_ms = batch.position_ms;
      session.local_buffer_ms = batch.local_buffer_ms;
      const delivery = [...batch.events].reverse().find((event) => event.delivery_id !== null)?.delivery_id ?? null;
      if (delivery !== null || existing?.chapter_ordinal !== batch.chapter_ordinal ||
        existing?.last_generation !== generation) session.last_delivery_id = delivery;
    }
    // The session row must exist before events insert with a foreign key.
    this.saveSession(session);

    const daily = new Map<string, DailyRow>();
    const getDaily = (day: string, mode: string, source: string): DailyRow => {
      const key = `${day}\u0000${mode}\u0000${source}`;
      let item = daily.get(key);
      if (!item) {
        item = this.loadDaily(day, mode, source, now);
        daily.set(key, item);
      }
      return item;
    };

    let firstAudioSeen = session.first_audio_ms !== null;
    let sessionChanged = false;
    for (const event of batch.events) {
      const eventAt = Math.min(now, Math.max(0, anchor + event.offset_ms));
      const result = this.db.prepare(`INSERT OR IGNORE INTO playback_quality_events
        (event_id,session_id,user_id,book_id,kind,offset_ms,duration_ms,reason,delivery_id,recovered,
         local_buffer_ms,request_ms,decode_ms,planned_ms,at,chapter_ordinal,mode,source,generation,batch_seq,
         confidence,created_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(event.event_id, sessionId, row.user_id, row.book_id, event.kind, event.offset_ms, event.duration_ms,
          event.reason, event.delivery_id, event.recovered === null ? null : event.recovered ? 1 : 0,
          event.local_buffer_ms, event.request_ms, event.decode_ms, event.planned_ms, eventAt,
          batch.chapter_ordinal, batch.mode, batch.source, generation, seq, eventConfidence(event), now).changes;
      if (!result) continue;

      const dayRow = getDaily(utcDay(eventAt), batch.mode, batch.source);
      dayRow.updated_at = now;
      if (event.kind === 'first_audio') {
        if (!firstAudioSeen) {
          firstAudioSeen = true;
          session.first_audio_ms = event.duration_ms;
          sessionChanged = true;
          dayRow.first_audio_count += 1;
          dayRow.first_audio_sum_ms += event.duration_ms;
          dayRow.first_audio_max_ms = Math.max(dayRow.first_audio_max_ms, event.duration_ms);
          dayRow.first_audio_histogram_json = addHistogram(dayRow.first_audio_histogram_json,
            event.duration_ms, PLAYBACK_QUALITY_FIRST_AUDIO_BOUNDS_MS);
        }
      }
      if ((event.kind === 'stall' || event.kind === 'handover' || event.kind === 'chapter_change') && event.duration_ms >= 500) {
        session.stalls = Number(session.stalls) + 1;
        session.waiting_ms = Number(session.waiting_ms) + event.duration_ms;
        sessionChanged = true;
        dayRow.stalls += 1;
        for (const part of splitByDay(eventAt + event.duration_ms, event.duration_ms)) {
          const rowPart = getDaily(part.day, batch.mode, batch.source);
          rowPart.waiting_ms += part.ms;
          rowPart.updated_at = now;
        }
      }
      if (event.kind === 'handover') {
        dayRow.handover_count += 1;
        dayRow.handover_sum_ms += event.duration_ms;
        dayRow.handover_max_ms = Math.max(dayRow.handover_max_ms, event.duration_ms);
        dayRow.handover_histogram_json = addHistogram(dayRow.handover_histogram_json,
          event.duration_ms, PLAYBACK_QUALITY_HANDOFF_BOUNDS_MS);
      } else if (event.kind === 'chapter_change') {
        dayRow.chapter_change_count += 1;
        dayRow.chapter_change_sum_ms += event.duration_ms;
        dayRow.chapter_change_max_ms = Math.max(dayRow.chapter_change_max_ms, event.duration_ms);
        dayRow.chapter_change_histogram_json = addHistogram(dayRow.chapter_change_histogram_json,
          event.duration_ms, PLAYBACK_QUALITY_HANDOFF_BOUNDS_MS);
      } else if (event.kind === 'interruption' && !event.recovered) {
        dayRow.interruptions += 1;
      }
      if ((event.kind === 'end' || event.kind === 'interruption') && event.reason !== null &&
          event.offset_ms >= Number(session.reason_offset_ms)) {
        session.reason = event.reason;
        session.reason_offset_ms = event.offset_ms;
        sessionChanged = true;
      }
    }
    if (sessionChanged) this.saveSession(session);

    const mode = batch.mode;
    const source = batch.source;
    const startDay = utcDay(Math.max(0, batchEnd - Number(batch.played_ms)));
    const base = getDaily(startDay, mode, source);
    base.batches += 1;
    base.bytes += Number(row.bytes);
    base.hits += Number(batch.hits);
    base.misses += Number(batch.misses);
    base.dropped += Number(batch.dropped);
    base.updated_at = now;
    for (const part of splitByDay(batchEnd, Number(batch.played_ms))) {
      const dayRow = getDaily(part.day, mode, source);
      dayRow.played_ms += part.ms;
      dayRow.updated_at = now;
    }
    for (const part of splitByDay(batchEnd, Number(batch.observed_ms))) {
      const dayRow = getDaily(part.day, mode, source);
      dayRow.observed_ms += part.ms;
      dayRow.updated_at = now;
    }
    for (const item of daily.values()) this.saveDaily(item);
  }

  private maintain(now: number): void {
    try {
      const expired = this.db.prepare(`SELECT * FROM playback_quality_batches
        WHERE state='pending' AND received_at <= ? ORDER BY received_at LIMIT 32`)
        .all(now - PENDING_TTL_MS) as BatchRow[];
      for (const row of expired) {
        try { this.transaction(() => this.expireBatchRow(row, now)); } catch { /* isolate one batch */ }
      }
    } catch { /* best effort */ }

    try {
      const cutoff = now - EVENT_TTL_MS;
      this.db.prepare(`DELETE FROM playback_quality_events WHERE event_id IN
        (SELECT event_id FROM playback_quality_events WHERE at < ? ORDER BY at LIMIT 500)`).run(cutoff);
    } catch { /* best effort */ }

    try {
      const cutoff = now - SESSION_TTL_MS;
      const old = this.db.prepare(`SELECT s.id FROM playback_quality_sessions s WHERE s.updated_at < ?
        AND NOT EXISTS (SELECT 1 FROM playback_quality_batches b WHERE b.session_id=s.id AND b.state='pending')
        LIMIT 20`).all(cutoff) as Array<{ id: string }>;
      for (const { id } of old) {
        try {
          this.transaction(() => {
            this.db.prepare('DELETE FROM playback_quality_events WHERE session_id=?').run(id);
            this.db.prepare('DELETE FROM playback_quality_batches WHERE session_id=?').run(id);
            this.db.prepare('DELETE FROM playback_quality_sessions WHERE id=?').run(id);
          });
        } catch { /* isolate one session */ }
      }
    } catch { /* best effort */ }

    try {
      this.db.prepare(`DELETE FROM playback_quality_batches WHERE id IN (
        SELECT id FROM playback_quality_batches WHERE state <> 'pending' AND received_at < ?
        AND session_id NOT IN (SELECT id FROM playback_quality_sessions) LIMIT 500)`).run(now - SESSION_TTL_MS);
    } catch { /* best effort */ }

    try {
      this.db.prepare('DELETE FROM playback_quality_daily WHERE day < ?')
        .run(utcDay(now - DAILY_TTL_DAYS * DAY_MS));
    } catch { /* best effort */ }
  }
}
