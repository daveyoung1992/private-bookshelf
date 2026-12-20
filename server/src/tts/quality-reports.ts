import type { DatabaseSync } from 'node:sqlite';
import {
  isPlaybackDiagnostic,
  PLAYBACK_INCIDENT_PREDICATE,
  PLAYBACK_QUALITY_FIRST_AUDIO_BOUNDS_MS,
  PLAYBACK_QUALITY_HANDOFF_BOUNDS_MS,
  QualityError,
} from './playback-quality.ts';

const DAY_MS = 86_400_000;
const DEFAULT_LIMIT = 50;
const LOST_AFTER_MS = 120_000;
const MODES = new Set(['chapter', 'cast', 'single', 'pcm', 'web_audio']);
const TERMINAL_STATES = ['ended', 'completed', 'stopped', 'closed', 'error', 'failed', 'lost'];

type QualityMode = 'chapter' | 'cast' | 'single' | 'pcm' | 'web_audio';
type QualityState = 'starting' | 'playing' | 'waiting' | 'paused' | 'ended' | 'error';
type QualitySource = 'shared' | 'live' | 'unknown';
type Row = Record<string, unknown>;

type QualityStats = {
  played_ms: number;
  observed_ms: number;
  stalls: number;
  waiting_ms: number;
  hits: number;
  misses: number;
  chapter_hits: number;
  chapter_misses: number;
  first_audio_count: number;
  first_audio_p50_ms: number | null;
  first_audio_p95_ms: number | null;
  first_audio_max_ms: number | null;
  handover_p95_ms: number | null;
  chapter_change_p95_ms: number | null;
  interruptions: number;
  dropped: number;
};

type QualitySession = {
  id: string;
  book_id: string;
  book_title: string;
  username: string;
  user_id: string;
  chapter_ordinal: number;
  chapter_title: string;
  mode: QualityMode;
  source: QualitySource;
  state: QualityState | 'lost';
  rate: number;
  started_at: string;
  updated_at: string;
  played_ms: number;
  observed_ms: number;
  first_audio_ms: number | null;
  stalls: number;
  waiting_ms: number;
  dropped: number;
  reason: string | null;
  position_ms: number | null;
  local_buffer_ms: number | null;
  server_buffer_ms: number | null;
  min_buffer_ms: number | null;
};

type QualityIncident = {
  event_id: string;
  kind: string;
  offset_ms: number;
  duration_ms: number;
  reason?: string;
  delivery_id?: string;
  recovered?: boolean;
  local_buffer_ms?: number;
  request_ms?: number;
  decode_ms?: number;
  planned_ms?: number;
  session_id: string;
  chapter_ordinal: number;
  chapter_title: string;
  book_id: string;
  book_title: string;
  username: string;
  at: string;
  reviewed_at: string | null;
  mode: QualityMode;
  source: QualitySource;
  confidence: 'observed' | 'inferred' | 'unknown';
  server_ms?: number;
  queue_ms?: number;
  synthesis_ms?: number;
  attempt_ids?: string[];
  account_id?: string;
};

type QueryInput = {
  fromMs?: number;
  toMs?: number;
  toExclusive?: number;
  fromDay?: string;
  toDay?: string;
  source?: QualitySource;
  bookId?: string;
  userId?: string;
  mode?: QualityMode;
  reason?: string;
  kind?: string;
  recovered?: boolean;
  minMs?: number;
  limit: number;
  cursorRaw?: string;
};

type Context = {
  db: DatabaseSync;
  now: number;
  sessions: boolean;
  events: boolean;
  daily: boolean;
  batches: boolean;
  books: boolean;
  bookContentVersion: boolean;
  chapters: boolean;
  users: { expr: string } | null;
  delivery: { columns: Set<string> } | null;
};

type StatsAccumulator = {
  played_ms: number;
  observed_ms: number;
  stalls: number;
  waiting_ms: number;
  hits: number;
  misses: number;
  chapter_hits: number;
  chapter_misses: number;
  dropped: number;
  interruptions: number;
  first_audio_count: number;
  first_audio_max_ms: number;
  first_audio_hist: number[];
  handover_max_ms: number;
  handover_hist: number[];
  chapter_change_max_ms: number;
  chapter_change_hist: number[];
};

const invalid = (): never => {
  throw new QualityError('invalid_query', 400);
};

const text = (value: unknown, fallback = ''): string =>
  value === null || value === undefined ? fallback : String(value);

const numberOrNull = (value: unknown): number | null => {
  if (value === null || value === undefined || typeof value === 'boolean') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

const integer = (value: unknown, fallback = 0): number => {
  const parsed = numberOrNull(value);
  return parsed === null ? fallback : Math.trunc(parsed);
};

const nonnegative = (value: unknown, fallback = 0): number => Math.max(0, integer(value, fallback));

const iso = (value: unknown): string => {
  const parsed = numberOrNull(value);
  return parsed === null ? new Date(0).toISOString() : new Date(parsed).toISOString();
};

function hasTable(db: DatabaseSync, name: string): boolean {
  return Boolean(
    db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?")
      .get(name),
  );
}

function tableColumns(db: DatabaseSync, name: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${name})`).all() as Row[];
  return new Set(rows.map((row) => text(row.name)));
}

function createContext(db: DatabaseSync, now: number): Context {
  const books = hasTable(db, 'books');
  const chapters = hasTable(db, 'chapters');
  const users = hasTable(db, 'users');
  const bookColumns = books ? tableColumns(db, 'books') : new Set<string>();
  const chapterColumns = chapters ? tableColumns(db, 'chapters') : new Set<string>();
  const userColumns = users ? tableColumns(db, 'users') : new Set<string>();
  let userExpr: string | null = null;
  if (userColumns.has('id') && (userColumns.has('display_name') || userColumns.has('username'))) {
    const names: string[] = [];
    if (userColumns.has('display_name')) names.push("NULLIF(u.display_name,'')");
    if (userColumns.has('username')) names.push('u.username');
    userExpr = `COALESCE(${names.join(', ')}, '')`;
  }
  const deliveries = hasTable(db, 'playback_quality_deliveries');
  const deliveryColumns = deliveries ? tableColumns(db, 'playback_quality_deliveries') : new Set<string>();
  const deliveryUsable =
    deliveries &&
    ['id', 'user_id', 'book_id', 'chapter_ordinal'].every((column) => deliveryColumns.has(column));
  return {
    db,
    now,
    sessions: hasTable(db, 'playback_quality_sessions'),
    events: hasTable(db, 'playback_quality_events'),
    daily: hasTable(db, 'playback_quality_daily'),
    batches: hasTable(db, 'playback_quality_batches'),
    books: bookColumns.has('id') && bookColumns.has('title'),
    bookContentVersion: bookColumns.has('content_version'),
    chapters:
      chapterColumns.has('book_id') && chapterColumns.has('ordinal') && chapterColumns.has('title'),
    users: userExpr === null ? null : { expr: userExpr },
    delivery: deliveryUsable ? { columns: deliveryColumns } : null,
  };
}

function parseDay(raw: string): { ms: number; day: string } {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(raw)) invalid();
  const ms = Date.parse(`${raw}T00:00:00.000Z`);
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== raw) invalid();
  return { ms, day: raw };
}

function parseQuery(query: URLSearchParams): QueryInput {
  const input: QueryInput = { limit: DEFAULT_LIMIT };
  const fromRaw = query.get('from');
  const toRaw = query.get('to');
  if (fromRaw !== null) {
    const from = parseDay(fromRaw);
    input.fromMs = from.ms;
    input.fromDay = from.day;
  }
  if (toRaw !== null) {
    const to = parseDay(toRaw);
    input.toMs = to.ms;
    input.toDay = to.day;
    input.toExclusive = to.ms + DAY_MS;
  }
  if (input.fromMs !== undefined && input.toMs !== undefined && input.fromMs > input.toMs) invalid();

  const sourceRaw = query.get('source');
  if (sourceRaw !== null) {
    if (sourceRaw === 'shared' || sourceRaw === 'live' || sourceRaw === 'unknown') {
      input.source = sourceRaw;
    } else {
      invalid();
    }
  }
  for (const [name, key] of [
    ['book_id', 'bookId'],
    ['user_id', 'userId'],
  ] as const) {
    const value = query.get(name);
    if (value === null) continue;
    if (!value || value.length > 200 || /[\u0000-\u001f\u007f]/u.test(value)) invalid();
    input[key] = value;
  }
  const modeRaw = query.get('mode');
  if (modeRaw !== null) {
    if (!MODES.has(modeRaw)) invalid();
    input.mode = modeRaw as QualityMode;
  }
  const reasonRaw = query.get('reason');
  if (reasonRaw !== null) {
    if (!/^[A-Za-z][A-Za-z0-9_.:-]{0,127}$/u.test(reasonRaw)) invalid();
    input.reason = reasonRaw.toLowerCase();
  }
  const kindRaw = query.get('kind');
  if (kindRaw !== null) {
    if (!/^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/u.test(kindRaw)) invalid();
    input.kind = kindRaw.toLowerCase();
  }
  const recoveredRaw = query.get('recovered');
  if (recoveredRaw !== null) {
    if (recoveredRaw !== 'true' && recoveredRaw !== 'false') invalid();
    input.recovered = recoveredRaw === 'true';
  }
  const minRaw = query.get('min_ms');
  if (minRaw !== null) {
    if (!/^(?:0|[1-9][0-9]*)$/u.test(minRaw)) invalid();
    const min = Number(minRaw);
    if (!Number.isSafeInteger(min)) invalid();
    input.minMs = min;
  }
  const limitRaw = query.get('limit');
  if (limitRaw !== null) {
    if (!/^(?:[1-9][0-9]?|100)$/u.test(limitRaw)) invalid();
    input.limit = Number(limitRaw);
  }
  const cursorRaw = query.get('cursor');
  if (cursorRaw !== null) {
    if (!cursorRaw || cursorRaw.length > 320 || !/^[A-Za-z0-9_-]+$/u.test(cursorRaw)) invalid();
    input.cursorRaw = cursorRaw;
  }
  return input;
}

function decodeCursor(raw: string): unknown {
  try {
    return JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    invalid();
  }
}

function encodeCursor(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

function decodeRowCursor(raw: string): { at: number; id: string } {
  const decoded = decodeCursor(raw);
  if (
    !Array.isArray(decoded) ||
    decoded.length !== 2 ||
    !Number.isSafeInteger(decoded[0]) ||
    decoded[0] < 0 ||
    typeof decoded[1] !== 'string' ||
    !decoded[1] ||
    decoded[1].length > 200 ||
    /[\u0000-\u001f\u007f]/u.test(decoded[1])
  ) {
    return invalid();
  }
  return { at: decoded[0], id: decoded[1] };
}

function mapSource(value: unknown): QualitySource {
  const raw = text(value).toLowerCase();
  if (raw === 'inventory' || raw === 'shared') return 'shared';
  if (raw === 'synthesis' || raw === 'live') return 'live';
  return 'unknown';
}

function sourcePredicate(expression: string, source: QualitySource): string {
  if (source === 'shared') return `${expression} IN ('inventory','shared')`;
  if (source === 'live') return `${expression} IN ('synthesis','live')`;
  return `(${expression} IS NULL OR ${expression} IN ('', 'unknown'))`;
}

function parseHistogram(value: unknown, length: number): number[] {
  const counts = Array<number>(length).fill(0);
  if (typeof value !== 'string' || !value) return counts;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return counts;
    for (let index = 0; index < length; index++) {
      const count = parsed[index];
      if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) {
        counts[index] = count;
      }
    }
  } catch {
    /* Malformed historical histograms contribute no samples. */
  }
  return counts;
}

function addHistogram(target: number[], source: number[]): void {
  for (let index = 0; index < target.length; index++) target[index] += source[index] ?? 0;
}

function histogramTotal(counts: readonly number[]): number {
  return counts.reduce((sum, count) => sum + count, 0);
}

/** Nearest-rank percentile from merged duration buckets; each bucket contributes its midpoint. */
function histogramPercentile(
  counts: readonly number[],
  bounds: readonly number[],
  quantile: number,
  observedMax: number | null,
): number | null {
  const total = histogramTotal(counts);
  if (total === 0) return null;
  const rank = Math.max(1, Math.ceil(total * quantile));
  let cumulative = 0;
  for (let index = 0; index < counts.length; index++) {
    cumulative += counts[index] ?? 0;
    if (cumulative < rank) continue;
    const lower = index === 0 ? 0 : (bounds[index - 1] ?? 0);
    if (index >= bounds.length) {
      return Math.round(observedMax !== null && observedMax >= lower ? observedMax : lower);
    }
    const upper = bounds[index] ?? lower;
    const midpoint = Math.round((lower + upper) / 2);
    return observedMax === null ? midpoint : Math.min(observedMax, midpoint);
  }
  return null;
}

function statsAccumulator(): StatsAccumulator {
  return {
    played_ms: 0,
    observed_ms: 0,
    stalls: 0,
    waiting_ms: 0,
    hits: 0,
    misses: 0,
    chapter_hits: 0,
    chapter_misses: 0,
    dropped: 0,
    interruptions: 0,
    first_audio_count: 0,
    first_audio_max_ms: 0,
    first_audio_hist: Array<number>(PLAYBACK_QUALITY_FIRST_AUDIO_BOUNDS_MS.length + 1).fill(0),
    handover_max_ms: 0,
    handover_hist: Array<number>(PLAYBACK_QUALITY_HANDOFF_BOUNDS_MS.length + 1).fill(0),
    chapter_change_max_ms: 0,
    chapter_change_hist: Array<number>(PLAYBACK_QUALITY_HANDOFF_BOUNDS_MS.length + 1).fill(0),
  };
}

function addDailyRow(acc: StatsAccumulator, row: Row): void {
  acc.played_ms += nonnegative(row.played_ms);
  acc.observed_ms += nonnegative(row.observed_ms);
  acc.stalls += nonnegative(row.stalls);
  acc.waiting_ms += nonnegative(row.waiting_ms);
  acc.hits += nonnegative(row.hits);
  acc.misses += nonnegative(row.misses);
  if (row.mode === 'chapter') {
    acc.chapter_hits += nonnegative(row.hits);
    acc.chapter_misses += nonnegative(row.misses);
  }
  acc.dropped += nonnegative(row.dropped);
  acc.interruptions += nonnegative(row.interruptions);
  const firstAudioCount = nonnegative(row.first_audio_count);
  acc.first_audio_count += firstAudioCount;
  if (firstAudioCount > 0) {
    acc.first_audio_max_ms = Math.max(acc.first_audio_max_ms, nonnegative(row.first_audio_max_ms));
  }
  addHistogram(
    acc.first_audio_hist,
    parseHistogram(row.first_audio_histogram_json, PLAYBACK_QUALITY_FIRST_AUDIO_BOUNDS_MS.length + 1),
  );
  acc.handover_max_ms = Math.max(acc.handover_max_ms, nonnegative(row.handover_max_ms));
  addHistogram(
    acc.handover_hist,
    parseHistogram(row.handover_histogram_json, PLAYBACK_QUALITY_HANDOFF_BOUNDS_MS.length + 1),
  );
  acc.chapter_change_max_ms = Math.max(acc.chapter_change_max_ms, nonnegative(row.chapter_change_max_ms));
  addHistogram(
    acc.chapter_change_hist,
    parseHistogram(row.chapter_change_histogram_json, PLAYBACK_QUALITY_HANDOFF_BOUNDS_MS.length + 1),
  );
}

function finishStats(acc: StatsAccumulator): QualityStats {
  return {
    played_ms: acc.played_ms,
    observed_ms: acc.observed_ms,
    stalls: acc.stalls,
    waiting_ms: acc.waiting_ms,
    hits: acc.hits,
    misses: acc.misses,
    chapter_hits: acc.chapter_hits,
    chapter_misses: acc.chapter_misses,
    first_audio_count: acc.first_audio_count,
    first_audio_p50_ms:
      acc.first_audio_count > 0
        ? histogramPercentile(
            acc.first_audio_hist,
            PLAYBACK_QUALITY_FIRST_AUDIO_BOUNDS_MS,
            0.5,
            acc.first_audio_max_ms,
          )
        : null,
    first_audio_p95_ms:
      acc.first_audio_count > 0
        ? histogramPercentile(
            acc.first_audio_hist,
            PLAYBACK_QUALITY_FIRST_AUDIO_BOUNDS_MS,
            0.95,
            acc.first_audio_max_ms,
          )
        : null,
    first_audio_max_ms: acc.first_audio_count > 0 ? acc.first_audio_max_ms : null,
    handover_p95_ms:
      histogramTotal(acc.handover_hist) > 0
        ? histogramPercentile(
            acc.handover_hist,
            PLAYBACK_QUALITY_HANDOFF_BOUNDS_MS,
            0.95,
            acc.handover_max_ms,
          )
        : null,
    chapter_change_p95_ms:
      histogramTotal(acc.chapter_change_hist) > 0
        ? histogramPercentile(
            acc.chapter_change_hist,
            PLAYBACK_QUALITY_HANDOFF_BOUNDS_MS,
            0.95,
            acc.chapter_change_max_ms,
          )
        : null,
    interruptions: acc.interruptions,
    dropped: acc.dropped,
  };
}

function reportMeta(ctx: Context): { as_of: string | null; pending: number } {
  let latest: number | null = null;
  const consider = (value: unknown) => {
    const parsed = numberOrNull(value);
    if (parsed !== null) latest = latest === null ? parsed : Math.max(latest, parsed);
  };
  if (ctx.sessions) {
    const row = ctx.db
      .prepare('SELECT MAX(updated_at) AS latest FROM playback_quality_sessions')
      .get() as Row | undefined;
    consider(row?.latest);
  }
  if (ctx.daily) {
    const row = ctx.db
      .prepare('SELECT MAX(updated_at) AS latest FROM playback_quality_daily')
      .get() as Row | undefined;
    consider(row?.latest);
  }
  let pending = 0;
  if (ctx.batches) {
    const row = ctx.db
      .prepare("SELECT COUNT(*) AS count FROM playback_quality_batches WHERE state='pending'")
      .get() as Row | undefined;
    pending = nonnegative(row?.count);
  }
  return {
    as_of: latest === null ? null : new Date(latest).toISOString(),
    pending,
  };
}

function deliveryField(ctx: Context, column: string, alias: string): string {
  return ctx.delivery && ctx.delivery.columns.has(column) ? `${alias}.${column}` : 'NULL';
}

function sessionSelect(ctx: Context): string {
  const parts = [
    's.*',
    ctx.books ? "COALESCE(b.title,'') AS book_title" : "'' AS book_title",
    ctx.users ? `${ctx.users.expr} AS username` : "'' AS username",
    ctx.chapters ? "COALESCE(c.title,'') AS chapter_title" : "'' AS chapter_title",
    ctx.delivery && ctx.delivery.columns.has('server_buffer_ms')
      ? 'sd.server_buffer_ms AS delivery_server_buffer_ms'
      : 'NULL AS delivery_server_buffer_ms',
  ];
  return parts.join(', ');
}

function sessionFrom(ctx: Context): string {
  let sql = ' FROM playback_quality_sessions s';
  if (ctx.books) sql += ' LEFT JOIN books b ON b.id = s.book_id';
  if (ctx.users) sql += ' LEFT JOIN users u ON u.id = s.user_id';
  if (ctx.chapters) {
    sql += ' LEFT JOIN chapters c ON c.book_id = s.book_id AND c.ordinal = s.chapter_ordinal';
    if (ctx.bookContentVersion) sql += ' AND b.content_version = s.content_version';
  }
  if (ctx.delivery) {
    sql +=
      ' LEFT JOIN playback_quality_deliveries sd ON sd.id = s.last_delivery_id' +
      ' AND sd.user_id = s.user_id AND sd.book_id = s.book_id AND sd.chapter_ordinal = s.chapter_ordinal';
  }
  return sql;
}

function eventSelect(ctx: Context): string {
  const parts = [
    'e.*',
    ctx.books ? "COALESCE(b.title,'') AS book_title" : "'' AS book_title",
    ctx.users ? `${ctx.users.expr} AS username` : "'' AS username",
    ctx.chapters ? "COALESCE(c.title,'') AS chapter_title" : "'' AS chapter_title",
  ];
  if (ctx.delivery) {
    parts.push('d.id AS delivery_matched_id');
    parts.push(`${deliveryField(ctx, 'server_ms', 'd')} AS delivery_server_ms`);
    parts.push(`${deliveryField(ctx, 'queue_ms', 'd')} AS delivery_queue_ms`);
    parts.push(`${deliveryField(ctx, 'synthesis_ms', 'd')} AS delivery_synthesis_ms`);
    parts.push(`${deliveryField(ctx, 'attempt_ids', 'd')} AS delivery_attempt_ids`);
    parts.push(`${deliveryField(ctx, 'account_id', 'd')} AS delivery_account_id`);
  } else {
    parts.push(
      'NULL AS delivery_matched_id',
      'NULL AS delivery_server_ms',
      'NULL AS delivery_queue_ms',
      'NULL AS delivery_synthesis_ms',
      'NULL AS delivery_attempt_ids',
      'NULL AS delivery_account_id',
    );
  }
  return parts.join(', ');
}

function eventFrom(ctx: Context): string {
  let sql = ' FROM playback_quality_events e';
  if (ctx.books) sql += ' LEFT JOIN books b ON b.id = e.book_id';
  if (ctx.users) sql += ' LEFT JOIN users u ON u.id = e.user_id';
  if (ctx.chapters) {
    sql += ' LEFT JOIN chapters c ON c.book_id = e.book_id AND c.ordinal = e.chapter_ordinal';
    if (ctx.bookContentVersion) {
      sql += ` AND EXISTS (SELECT 1 FROM playback_quality_sessions qs
        WHERE qs.id=e.session_id AND qs.content_version=b.content_version)`;
    }
  }
  if (ctx.delivery) {
    sql +=
      ' LEFT JOIN playback_quality_deliveries d ON d.id = e.delivery_id' +
      ' AND d.user_id = e.user_id AND d.book_id = e.book_id AND d.chapter_ordinal = e.chapter_ordinal';
  }
  return sql;
}

function sessionLostCondition(now: number): { sql: string; value: number } {
  return {
    sql: `(LOWER(COALESCE(s.state,'')) IN ('starting','playing','waiting') AND s.updated_at < ?)`,
    value: now - LOST_AFTER_MS,
  };
}

function mapSessionState(row: Row, updatedAt: number, now: number): QualityState | 'lost' {
  const raw = text(row.state).toLowerCase();
  const ended = integer(row.ended) === 1;
  if (raw === 'lost') return 'lost';
  if (raw === 'error' || raw === 'failed') return 'error';
  if (ended || raw === 'ended' || raw === 'completed' || raw === 'stopped' || raw === 'closed') {
    return 'ended';
  }
  if (raw === 'paused') return 'paused';
  if (raw === 'playing' || raw === 'waiting' || raw === 'starting') {
    return now - updatedAt > LOST_AFTER_MS ? 'lost' : raw;
  }
  return now - updatedAt > LOST_AFTER_MS ? 'lost' : 'starting';
}

function remainingServerBuffer(row: Row): number | null {
  const raw = numberOrNull(row.delivery_server_buffer_ms);
  if (raw === null) return null;
  const position = numberOrNull(row.position_ms);
  const rate = numberOrNull(row.rate);
  if (position === null || position < 0 || rate === null || !(rate > 0)) return null;
  // The snapshot starts at the beginning of this media item. Session totals include prior chapters.
  return Math.max(0, Math.round((raw - position) / rate));
}

function mapSessionRow(row: Row, now: number): QualitySession {
  const updatedAt = numberOrNull(row.updated_at) ?? 0;
  return {
    id: text(row.id),
    book_id: text(row.book_id),
    book_title: text(row.book_title),
    username: text(row.username),
    user_id: text(row.user_id),
    chapter_ordinal: integer(row.chapter_ordinal),
    chapter_title: text(row.chapter_title),
    mode: (text(row.mode, 'unknown').toLowerCase() || 'unknown') as QualityMode,
    source: mapSource(row.source),
    state: mapSessionState(row, updatedAt, now),
    rate: numberOrNull(row.rate) ?? 1,
    started_at: iso(row.started_at),
    updated_at: iso(updatedAt),
    played_ms: nonnegative(row.played_ms),
    observed_ms: nonnegative(row.observed_ms),
    first_audio_ms: numberOrNull(row.first_audio_ms),
    stalls: nonnegative(row.stalls),
    waiting_ms: nonnegative(row.waiting_ms),
    dropped: nonnegative(row.dropped) + nonnegative(row.missing_batches) + nonnegative(row.failed_batches),
    reason: row.reason === null || row.reason === undefined ? null : text(row.reason),
    position_ms: numberOrNull(row.position_ms),
    local_buffer_ms: numberOrNull(row.local_buffer_ms),
    server_buffer_ms: remainingServerBuffer(row),
    min_buffer_ms: numberOrNull(row.min_buffer_ms),
  };
}

function parseAttemptIds(value: unknown): string[] | undefined {
  if (typeof value !== 'string' || !value) return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed) || !parsed.every((entry) => typeof entry === 'string')) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

function mapIncidentRow(row: Row): QualityIncident {
  const deliveryMatched = row.delivery_matched_id !== null && row.delivery_matched_id !== undefined;
  const incident: QualityIncident = {
    event_id: text(row.event_id),
    kind: text(row.kind),
    offset_ms: nonnegative(row.offset_ms),
    duration_ms: nonnegative(row.duration_ms),
    session_id: text(row.session_id),
    chapter_ordinal: integer(row.chapter_ordinal),
    chapter_title: text(row.chapter_title),
    book_id: text(row.book_id),
    book_title: text(row.book_title),
    username: text(row.username),
    at: iso(row.at),
    reviewed_at: row.reviewed_at == null ? null : iso(row.reviewed_at),
    mode: (text(row.mode, 'unknown').toLowerCase() || 'unknown') as QualityMode,
    source: mapSource(row.source),
    confidence:
      row.confidence === 'observed' && (deliveryMatched || isPlaybackDiagnostic(row.kind))
        ? 'observed' : row.confidence === 'inferred' ? 'inferred' : 'unknown',
  };
  if (row.reason !== null && row.reason !== undefined) incident.reason = text(row.reason);
  if (row.delivery_id !== null && row.delivery_id !== undefined) {
    incident.delivery_id = text(row.delivery_id);
  }
  if (row.recovered !== null && row.recovered !== undefined) {
    incident.recovered =
      typeof row.recovered === 'boolean' ? row.recovered : Number(row.recovered) !== 0;
  }
  const localBuffer = numberOrNull(row.local_buffer_ms);
  if (localBuffer !== null) incident.local_buffer_ms = localBuffer;
  const requestMs = numberOrNull(row.request_ms);
  if (requestMs !== null) incident.request_ms = requestMs;
  const decodeMs = numberOrNull(row.decode_ms);
  if (decodeMs !== null) incident.decode_ms = decodeMs;
  const plannedMs = numberOrNull(row.planned_ms);
  if (plannedMs !== null) incident.planned_ms = plannedMs;
  if (deliveryMatched) {
    const serverMs = numberOrNull(row.delivery_server_ms);
    if (serverMs !== null) incident.server_ms = serverMs;
    const queueMs = numberOrNull(row.delivery_queue_ms);
    if (queueMs !== null) incident.queue_ms = queueMs;
    const synthesisMs = numberOrNull(row.delivery_synthesis_ms);
    if (synthesisMs !== null) incident.synthesis_ms = synthesisMs;
    const attemptIds = parseAttemptIds(row.delivery_attempt_ids);
    if (attemptIds !== undefined) incident.attempt_ids = attemptIds;
    const accountId = text(row.delivery_account_id);
    if (accountId) incident.account_id = accountId;
  }
  return incident;
}

function sessionReasonPredicate(
  reason: string,
  now: number,
): { sql: string; values: Array<string | number> } {
  if (reason === 'lost') {
    const lost = sessionLostCondition(now);
    return {
      sql: `(LOWER(COALESCE(s.reason,''))='lost' OR ${lost.sql})`,
      values: [lost.value],
    };
  }
  if (reason === 'incomplete') {
    return {
      sql:
        `(LOWER(COALESCE(s.reason,''))='incomplete' OR COALESCE(s.dropped,0)>0` +
        ` OR COALESCE(s.missing_batches,0)>0 OR COALESCE(s.failed_batches,0)>0)`,
      values: [],
    };
  }
  return { sql: `LOWER(COALESCE(s.reason,'')) = ?`, values: [reason] };
}

function querySessionsList(
  ctx: Context,
  query: QueryInput,
): { sessions: QualitySession[]; next_cursor: string | null } {
  if (!ctx.sessions) return { sessions: [], next_cursor: null };
  const predicates: string[] = [];
  const values: Array<string | number> = [];
  if (query.fromMs !== undefined) {
    predicates.push('s.started_at >= ?');
    values.push(query.fromMs);
  }
  if (query.toExclusive !== undefined) {
    predicates.push('s.started_at < ?');
    values.push(query.toExclusive);
  }
  if (query.bookId !== undefined) {
    predicates.push('s.book_id = ?');
    values.push(query.bookId);
  }
  if (query.userId !== undefined) {
    predicates.push('s.user_id = ?');
    values.push(query.userId);
  }
  if (query.mode !== undefined) {
    predicates.push('s.mode = ?');
    values.push(query.mode);
  }
  if (query.source !== undefined) predicates.push(sourcePredicate('s.source', query.source));
  if (query.reason !== undefined) {
    const reason = sessionReasonPredicate(query.reason, ctx.now);
    predicates.push(reason.sql);
    values.push(...reason.values);
  }
  if (query.cursorRaw !== undefined) {
    const cursor = decodeRowCursor(query.cursorRaw);
    predicates.push('(s.updated_at, s.id) < (?, ?)');
    values.push(cursor.at, cursor.id);
  }
  const where = predicates.length ? ` WHERE ${predicates.join(' AND ')}` : '';
  const rows = ctx.db
    .prepare(
      `SELECT ${sessionSelect(ctx)}${sessionFrom(ctx)}${where}` +
        ' ORDER BY s.updated_at DESC, s.id DESC LIMIT ?',
    )
    .all(...values, query.limit + 1) as Row[];
  const more = rows.length > query.limit;
  if (more) rows.pop();
  const last = rows.at(-1);
  return {
    sessions: rows.map((row) => mapSessionRow(row, ctx.now)),
    next_cursor:
      more && last ? encodeCursor([numberOrNull(last.updated_at) ?? 0, text(last.id)]) : null,
  };
}

function queryLive(
  ctx: Context,
  query: QueryInput,
): { sessions: QualitySession[]; next_cursor: string | null } {
  if (!ctx.sessions) return { sessions: [], next_cursor: null };
  const predicates = [
    `LOWER(COALESCE(s.state,'')) NOT IN (${TERMINAL_STATES.map(() => '?').join(',')})`,
  ];
  // Keep stale telemetry in history without filling the live view with weeks of abandoned tabs.
  predicates.push('s.updated_at >= ?');
  const values: Array<string | number> = [...TERMINAL_STATES, ctx.now - 30 * 60_000];
  if (query.fromMs !== undefined) {
    predicates.push('s.updated_at >= ?');
    values.push(query.fromMs);
  }
  if (query.toExclusive !== undefined) {
    predicates.push('s.updated_at < ?');
    values.push(query.toExclusive);
  }
  if (query.bookId !== undefined) {
    predicates.push('s.book_id = ?');
    values.push(query.bookId);
  }
  if (query.userId !== undefined) {
    predicates.push('s.user_id = ?');
    values.push(query.userId);
  }
  if (query.mode !== undefined) {
    predicates.push('s.mode = ?');
    values.push(query.mode);
  }
  if (query.source !== undefined) predicates.push(sourcePredicate('s.source', query.source));
  if (query.cursorRaw !== undefined) {
    const cursor = decodeRowCursor(query.cursorRaw);
    predicates.push('(s.updated_at, s.id) < (?, ?)');
    values.push(cursor.at, cursor.id);
  }
  const rows = ctx.db
    .prepare(
      `SELECT ${sessionSelect(ctx)}${sessionFrom(ctx)}` +
        ` WHERE ${predicates.join(' AND ')} ORDER BY s.updated_at DESC, s.id DESC LIMIT ?`,
    )
    .all(...values, query.limit + 1) as Row[];
  const more = rows.length > query.limit;
  if (more) rows.pop();
  const last = rows.at(-1);
  return {
    sessions: rows.map((row) => mapSessionRow(row, ctx.now)),
    next_cursor:
      more && last ? encodeCursor([numberOrNull(last.updated_at) ?? 0, text(last.id)]) : null,
  };
}

function queryDailyRows(ctx: Context, query: QueryInput): Row[] {
  if (!ctx.daily) return [];
  const predicates: string[] = [];
  const values: string[] = [];
  if (query.fromDay !== undefined) {
    predicates.push('day >= ?');
    values.push(query.fromDay);
  }
  if (query.toDay !== undefined) {
    predicates.push('day <= ?');
    values.push(query.toDay);
  }
  if (query.mode !== undefined) {
    predicates.push('mode = ?');
    values.push(query.mode);
  }
  if (query.source !== undefined) predicates.push(sourcePredicate('source', query.source));
  const where = predicates.length ? ` WHERE ${predicates.join(' AND ')}` : '';
  return ctx.db
    .prepare(`SELECT * FROM playback_quality_daily${where} ORDER BY day ASC`)
    .all(...values) as Row[];
}

function overviewReport(
  ctx: Context,
  query: QueryInput,
  meta: { as_of: string | null; pending: number },
): unknown {
  const total = statsAccumulator();
  const days = new Map<string, StatsAccumulator>();
  const sources = new Map<QualitySource, StatsAccumulator>();
  for (const row of queryDailyRows(ctx, query)) {
    const day = text(row.day);
    if (!day) continue;
    const source = mapSource(row.source);
    addDailyRow(total, row);
    let dayAcc = days.get(day);
    if (!dayAcc) {
      dayAcc = statsAccumulator();
      days.set(day, dayAcc);
    }
    addDailyRow(dayAcc, row);
    let sourceAcc = sources.get(source);
    if (!sourceAcc) {
      sourceAcc = statsAccumulator();
      sources.set(source, sourceAcc);
    }
    addDailyRow(sourceAcc, row);
  }
  const sourceOrder: QualitySource[] = ['shared', 'live', 'unknown'];
  return {
    ...meta,
    totals: finishStats(total),
    sources: sourceOrder
      .filter((source) => sources.has(source))
      .map((source) => ({ source, ...finishStats(sources.get(source)!) })),
    days: [...days.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([day, acc]) => ({ day, ...finishStats(acc) })),
  };
}

function eventPredicates(
  ctx: Context,
  query: QueryInput,
): { sql: string[]; values: Array<string | number> } {
  const predicates: string[] = [];
  const values: Array<string | number> = [];
  if (query.fromMs !== undefined) {
    predicates.push('e.at >= ?');
    values.push(query.fromMs);
  }
  if (query.toExclusive !== undefined) {
    predicates.push('e.at < ?');
    values.push(query.toExclusive);
  }
  if (query.bookId !== undefined) {
    predicates.push('e.book_id = ?');
    values.push(query.bookId);
  }
  if (query.userId !== undefined) {
    predicates.push('e.user_id = ?');
    values.push(query.userId);
  }
  if (query.mode !== undefined) {
    predicates.push('e.mode = ?');
    values.push(query.mode);
  }
  if (query.kind !== undefined) {
    predicates.push("LOWER(COALESCE(e.kind,'')) = ?");
    values.push(query.kind);
  }
  if (query.reason !== undefined) {
    predicates.push("LOWER(COALESCE(e.reason,'')) = ?");
    values.push(query.reason);
  }
  if (query.recovered !== undefined) {
    predicates.push('e.recovered = ?');
    values.push(query.recovered ? 1 : 0);
  }
  if (query.minMs !== undefined && query.minMs > 0) {
    predicates.push('e.duration_ms >= ?');
    values.push(query.minMs);
  }
  if (query.source !== undefined) {
    predicates.push(sourcePredicate('e.source', query.source));
  }
  return { sql: predicates, values };
}

function queryIncidents(
  ctx: Context,
  query: QueryInput,
): { incidents: QualityIncident[]; next_cursor: string | null } {
  if (!ctx.events) return { incidents: [], next_cursor: null };
  const { sql, values } = eventPredicates(ctx, query);
  sql.push(PLAYBACK_INCIDENT_PREDICATE);
  if (query.cursorRaw !== undefined) {
    const cursor = decodeRowCursor(query.cursorRaw);
    sql.push('(e.at, e.event_id) < (?, ?)');
    values.push(cursor.at, cursor.id);
  }
  const where = sql.length ? ` WHERE ${sql.join(' AND ')}` : '';
  const rows = ctx.db
    .prepare(
      `SELECT ${eventSelect(ctx)}${eventFrom(ctx)}${where}` +
        ' ORDER BY e.at DESC, e.event_id DESC LIMIT ?',
    )
    .all(...values, query.limit + 1) as Row[];
  const more = rows.length > query.limit;
  if (more) rows.pop();
  const last = rows.at(-1);
  return {
    incidents: rows.map(mapIncidentRow),
    next_cursor:
      more && last ? encodeCursor([numberOrNull(last.at) ?? 0, text(last.event_id)]) : null,
  };
}

function queryIncidentDetail(ctx: Context, id: string): QualityIncident {
  if (!ctx.events) throw new QualityError('incident_not_found', 404);
  const row = ctx.db
    .prepare(`SELECT ${eventSelect(ctx)}${eventFrom(ctx)} WHERE e.event_id = ?`)
    .get(id) as Row | undefined;
  if (!row) throw new QualityError('incident_not_found', 404);
  return mapIncidentRow(row);
}

function querySessionDetail(
  ctx: Context,
  id: string,
  query: QueryInput,
): {
  session: QualitySession;
  events: QualityIncident[];
  next_cursor: string | null;
} {
  if (!ctx.sessions) throw new QualityError('session_not_found', 404);
  const row = ctx.db
    .prepare(`SELECT ${sessionSelect(ctx)}${sessionFrom(ctx)} WHERE s.id = ?`)
    .get(id) as Row | undefined;
  if (!row) throw new QualityError('session_not_found', 404);
  if (!ctx.events) return { session: mapSessionRow(row, ctx.now), events: [], next_cursor: null };
  const predicates = ['e.session_id = ?'];
  const values: Array<string | number> = [id];
  if (query.cursorRaw !== undefined) {
    const cursor = decodeRowCursor(query.cursorRaw);
    predicates.push('(e.at, e.event_id) > (?, ?)');
    values.push(cursor.at, cursor.id);
  }
  const rows = ctx.db
    .prepare(
      `SELECT ${eventSelect(ctx)}${eventFrom(ctx)} WHERE ${predicates.join(' AND ')}` +
        ' ORDER BY e.at ASC, e.event_id ASC LIMIT ?',
    )
    .all(...values, query.limit + 1) as Row[];
  const more = rows.length > query.limit;
  if (more) rows.pop();
  const last = rows.at(-1);
  return {
    session: mapSessionRow(row, ctx.now),
    events: rows.map(mapIncidentRow),
    next_cursor:
      more && last ? encodeCursor([numberOrNull(last.at) ?? 0, text(last.event_id)]) : null,
  };
}

export function qualityReport(
  db: DatabaseSync,
  section: string,
  id: string | undefined,
  query: URLSearchParams,
): unknown {
  const ctx = createContext(db, Date.now());
  const input = parseQuery(query);
  const meta = reportMeta(ctx);

  if (section === 'overview') {
    if (id !== undefined) throw new QualityError('not_found', 404);
    return overviewReport(ctx, input, meta);
  }
  if (section === 'live') {
    if (id !== undefined) throw new QualityError('not_found', 404);
    const page = queryLive(ctx, input);
    return { ...meta, sessions: page.sessions, next_cursor: page.next_cursor };
  }
  if (section === 'sessions') {
    if (id === undefined) {
      const page = querySessionsList(ctx, input);
      return { ...meta, sessions: page.sessions, next_cursor: page.next_cursor };
    }
    const detail = querySessionDetail(ctx, id, input);
    return {
      ...meta,
      session: detail.session,
      events: detail.events,
      next_cursor: detail.next_cursor,
    };
  }
  if (section === 'incidents') {
    if (id === undefined) {
      const page = queryIncidents(ctx, input);
      return { ...meta, incidents: page.incidents, next_cursor: page.next_cursor };
    }
    if (input.cursorRaw !== undefined) decodeRowCursor(input.cursorRaw);
    const incident = queryIncidentDetail(ctx, id);
    return { ...meta, incident };
  }
  throw new QualityError('not_found', 404);
}
