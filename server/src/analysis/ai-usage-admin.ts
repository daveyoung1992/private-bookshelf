import type { DatabaseSync } from 'node:sqlite';
import { AdminInputError } from '../admin.ts';
import type { AiUsage } from './ai-provider.ts';
import { standaloneAiSources } from './ai-usage.ts';

const sources = ['chapter_analysis', 'reading_supplement', 'analysis_unknown', ...standaloneAiSources] as const;
const statuses = ['unknown', 'succeeded', 'failed', 'canceled'] as const;

type UsageCall = {
  id: string;
  at: string;
  account_id: string;
  model_id: string;
  source: typeof sources[number];
  plugin_id: string | null;
  operation: string | null;
  status: typeof statuses[number];
  error: string | null;
  job_id: string | null;
  book_id: string | null;
  chapter_id: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  total_tokens: number | null;
  calls: number;
  granularity: 'call' | 'aggregate';
};

type ListRow = UsageCall & { ledger: 0 | 1; row_id: number };

// Usage belongs to the dispatching job, even when several targets reuse its result
// or a later job replaces the head. Deleted jobs retain their ledger and chapter IDs.
const ledger = `WITH usage AS (
  SELECT 0 AS ledger, a.id AS row_id, a.at, a.account_id, a.model_id, a.calls,
    CASE WHEN j.id IS NOT NULL THEN 'chapter_analysis' WHEN s.id IS NOT NULL THEN 'reading_supplement'
      ELSE 'analysis_unknown' END AS source,
    NULL AS plugin_id, NULL AS operation, 'unknown' AS status, NULL AS error,
    a.job_id, coalesce(j.book_id, s.book_id) AS book_id, a.chapter_id,
    a.input_tokens, a.output_tokens, a.total_tokens,
    a.input_tokens > 0 AS input_reported, a.output_tokens > 0 AS output_reported, a.total_tokens > 0 AS total_reported
  FROM ai_analysis_usage a
  LEFT JOIN ai_analysis_jobs j ON j.id = a.job_id
  LEFT JOIN tts_reading_jobs s ON s.id = a.job_id
  WHERE a.calls > 0
  UNION ALL
  SELECT 1, id, at, account_id, model_id, 1, source, plugin_id, operation, status, error, NULL, NULL, NULL,
    input_tokens, output_tokens, total_tokens, input_reported, output_reported, total_reported
  FROM ai_usage_calls
)`;

const callsProjection = `SELECT (CASE ledger WHEN 0 THEN 'analysis:' ELSE 'request:' END) || row_id AS id,
  ledger, row_id, at, account_id, model_id, source, plugin_id, operation, status, error, job_id, book_id, chapter_id,
  CASE WHEN input_reported THEN input_tokens END AS input_tokens,
  CASE WHEN output_reported THEN output_tokens END AS output_tokens,
  CASE WHEN total_reported THEN total_tokens END AS total_tokens,
  calls, CASE WHEN calls = 1 THEN 'call' ELSE 'aggregate' END AS granularity FROM usage`;

const sums = `coalesce(sum(input_tokens), 0) AS input_tokens, coalesce(sum(output_tokens), 0) AS output_tokens,
  coalesce(sum(total_tokens), 0) AS total_tokens, coalesce(sum(calls), 0) AS calls`;
const emptyUsage: AiUsage = { input_tokens: 0, output_tokens: 0, total_tokens: 0, calls: 0 };

function invalid(field: string): never {
  throw new AdminInputError(`invalid AI usage ${field}`);
}

function dateBoundary(raw: string | null, field: string): string | null {
  if (raw === null) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(raw)) invalid(field);
  const at = new Date(raw);
  if (!Number.isFinite(at.valueOf()) || at.toISOString().slice(0, 10) !== raw) invalid(field);
  return raw;
}

function readCursor(raw: string | null): [string, 0 | 1, number] | undefined {
  if (raw === null) return;
  if (!/^[A-Za-z0-9_-]{1,96}$/u.test(raw)) invalid('cursor');
  let decoded: unknown;
  try { decoded = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')); }
  catch { invalid('cursor'); }
  if (!Array.isArray(decoded) || decoded.length !== 3) invalid('cursor');
  const [at, table, id] = decoded;
  if (typeof at !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(at) ||
    (table !== 0 && table !== 1) || !Number.isSafeInteger(id) || id < 1) invalid('cursor');
  const time = new Date(at);
  if (!Number.isFinite(time.valueOf()) || time.toISOString() !== at) invalid('cursor');
  return [at, table, id];
}

function projectCall({ ledger: _ledger, row_id: _rowId, ...call }: ListRow): UsageCall {
  return { ...call };
}

export function readAiUsageCall(db: DatabaseSync, id: string): UsageCall | undefined {
  const parsed = /^(analysis|request):([1-9]\d*)$/u.exec(id);
  if (!parsed || !Number.isSafeInteger(Number(parsed[2]))) return;
  const row = db.prepare(`${ledger} ${callsProjection} WHERE ledger = ? AND row_id = ?`)
    .get(parsed[1] === 'analysis' ? 0 : 1, Number(parsed[2])) as ListRow | undefined;
  return row && projectCall(row);
}

export function listAiUsageCalls(db: DatabaseSync, params: URLSearchParams) {
  const rawLimit = params.get('limit') ?? '25';
  if (!/^(?:[1-9][0-9]?|100)$/u.test(rawLimit)) invalid('limit');
  const limit = Number(rawLimit);
  const cursor = readCursor(params.get('cursor'));
  const month = params.get('month');
  const from = dateBoundary(params.get('from'), 'from');
  const to = dateBoundary(params.get('to'), 'to');
  if (month !== null && (from !== null || to !== null || !/^\d{4}-(?:0[1-9]|1[0-2])$/u.test(month))) invalid('month');
  if (from !== null && to !== null && from >= to) invalid('date range');

  const predicates: string[] = [];
  const values: string[] = [];
  const monthlyPredicates: string[] = [];
  const monthlyValues: string[] = [];
  let includeMonthly = from === null && to === null;
  const fields = ['account_id', 'model_id', 'book_id', 'chapter_id', 'job_id', 'source', 'plugin_id', 'operation', 'status'] as const;
  for (const field of fields) {
    const value = params.get(field);
    if (value === null) continue;
    if (!value.trim() || value.length > 512 || /[\u0000-\u001f\u007f]/u.test(value) ||
        (field === 'source' && !sources.some((source) => source === value)) ||
        (field === 'status' && !statuses.some((status) => status === value))) invalid(field);
    predicates.push(`${field} = ?`);
    values.push(value);
    if (field === 'account_id' || field === 'model_id') {
      monthlyPredicates.push(`${field} = ?`);
      monthlyValues.push(value);
    } else includeMonthly = false;
  }
  const missingBook = params.get('book_id_missing');
  if (missingBook !== null) {
    if (missingBook !== '1' || params.has('book_id')) invalid('book_id_missing');
    predicates.push('book_id IS NULL');
    includeMonthly = false;
  }
  if (month !== null) {
    predicates.push('at >= ?', 'at < ?');
    values.push(`${month}-01`, `${month}-32`);
    monthlyPredicates.push('month = ?');
    monthlyValues.push(month);
  }
  if (from !== null) { predicates.push('at >= ?'); values.push(from); }
  if (to !== null) { predicates.push('at < ?'); values.push(to); }
  const where = predicates.length ? `WHERE ${predicates.join(' AND ')}` : '';
  const monthlyWhere = monthlyPredicates.length ? `WHERE ${monthlyPredicates.join(' AND ')}` : '';
  const afterCursor = cursor ? ' AND (at, ledger, row_id) < (?, ?, ?)' : '';
  const rows = db.prepare(`${ledger} ${callsProjection} ${where || 'WHERE 1'}${afterCursor}
    ORDER BY at DESC, ledger DESC, row_id DESC LIMIT ?`).all(...values, ...(cursor ?? []), limit + 1) as ListRow[];
  const more = rows.length > limit;
  if (more) rows.pop();
  const last = rows.at(-1);
  const totals = db.prepare(`${ledger} SELECT ledger, ${sums}
    FROM usage ${where} GROUP BY ledger`).all(...values) as Array<AiUsage & { ledger: 0 | 1 }>;
  const summary = { detailed: emptyUsage, analysis_batches: emptyUsage, monthly: emptyUsage };
  for (const { ledger: sourceLedger, ...usage } of totals) {
    summary[sourceLedger === 1 ? 'detailed' : 'analysis_batches'] = { ...usage };
  }
  if (includeMonthly) summary.monthly = { ...emptyUsage,
    ...(db.prepare(`SELECT ${sums} FROM ai_usage ${monthlyWhere}`).get(...monthlyValues) as AiUsage | undefined) };
  return {
    calls: rows.map(projectCall), summary,
    next_cursor: more && last ? Buffer.from(JSON.stringify([last.at, last.ledger, last.row_id])).toString('base64url') : null,
  };
}
