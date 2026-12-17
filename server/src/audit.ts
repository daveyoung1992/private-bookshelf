import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

/**
 * Local audit trail (P4). Records metadata only: never book text, passwords,
 * tokens, provider keys or audio payloads. Stored in the same SQLite database
 * so a backup includes it automatically.
 */
export type AuditEntry = {
  at: string;
  actor_id: string | null;
  actor_username: string | null;
  action: string;
  target: string | null;
  outcome: "success" | "denied" | "failure";
  detail: string | null;
};

export type AuditCategory = 'account' | 'books' | 'ai' | 'tts' | 'system';
export type AuditPageEntry = AuditEntry & { id: string };
type AuditRow = AuditPageEntry & { rowid: number };

export const AUDIT_ACTIONS = {
  login: "auth.login",
  refresh: "auth.refresh",
  bookDenied: "book.denied",
  speak: "tts.speak",
  speakDenied: "tts.denied",
  castUpdate: "cast.update",
  analysisEnsure: "analysis.ensure",
  analysisRetry: "analysis.retry",
  usageRead: "usage.read",
  auditRead: "audit.read",
} as const;

/** Retention bound for the audit trail; see pruneAudit. */
export const AUDIT_KEEP = 10000;
// Pruning on every insert would tax the hot path; checking every N inserts
// keeps the table within AUDIT_KEEP + N rows even under a failure flood,
// with no separate scheduler required for the bound to hold.
const PRUNE_EVERY_INSERTS = 128;
const insertsSincePrune = new WeakMap<DatabaseSync, number>();

/** `detail` is a short, non-sensitive metadata string (<= 200 chars). */
export function recordAudit(
  db: DatabaseSync,
  entry: Pick<AuditEntry, "action" | "outcome"> & Partial<AuditEntry>,
): void {
  const detail = entry.detail ? entry.detail.slice(0, 200) : null;
  db.prepare(`INSERT INTO audit_log
    (id, at, actor_id, actor_username, action, target, outcome, detail)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(
      randomUUID(),
      entry.at ?? new Date().toISOString(),
      entry.actor_id ?? null,
      entry.actor_username ?? null,
      entry.action,
      entry.target ?? null,
      entry.outcome,
      detail,
    );
  const inserts = (insertsSincePrune.get(db) ?? 0) + 1;
  if (inserts >= PRUNE_EVERY_INSERTS) {
    insertsSincePrune.set(db, 0);
    pruneAudit(db);
  } else {
    insertsSincePrune.set(db, inserts);
  }
}

// Legacy denial and login records could hold arbitrary values supplied by a caller.
// Use the same projection for both display and search so redacted values are unsearchable.
const reportColumns = `at, actor_id,
  CASE WHEN action = 'auth.login' AND outcome = 'failure' AND actor_id IS NULL THEN NULL ELSE actor_username END AS actor_username,
  action,
  CASE WHEN action IN ('book.denied', 'tts.denied') AND NOT EXISTS (SELECT 1 FROM books WHERE id = audit_log.target)
    THEN NULL ELSE target END AS target,
  outcome,
  CASE WHEN action = 'usage.read' AND detail NOT GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]' THEN NULL ELSE detail END AS detail`;

export function auditReport(db: DatabaseSync, limit = 100): AuditEntry[] {
  const rows = db.prepare(`SELECT ${reportColumns} FROM audit_log ORDER BY at DESC, rowid DESC LIMIT ?`)
    .all(limit) as Array<Record<string, unknown>>;
  return rows.map((row) => ({
    at: String(row.at),
    actor_id: row.actor_id === null ? null : String(row.actor_id),
    actor_username: row.actor_username === null ? null : String(row.actor_username),
    action: String(row.action),
    target: row.target === null ? null : String(row.target),
    outcome: String(row.outcome) as AuditEntry["outcome"],
    detail: row.detail === null ? null : String(row.detail),
  }));
}

const categories = {
  account: ['auth.*', 'admin.user.*'],
  books: ['book.*', 'admin.book.*', 'admin.book_group.*', 'admin.category.*', 'admin.import.*', 'admin.epub.*', 'admin.cleanup_profile.*'],
  ai: ['analysis.*', 'admin.ai.*'],
  tts: ['tts.*', 'cast.*', 'admin.tts.*', 'usage.*'],
} as const;
const outcomes = ['success', 'denied', 'failure'];

export class AuditQueryError extends Error {}

function parseCursor(value: string | null): [string, number] | undefined {
  if (value === null) return undefined;
  if (value.length > 160 || !/^[a-zA-Z0-9_-]+$/u.test(value)) throw new AuditQueryError('invalid audit cursor');
  try {
    const decoded: unknown = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    if (Array.isArray(decoded) && decoded.length === 2 && typeof decoded[0] === 'string' && decoded[0].length <= 48 &&
        Number.isSafeInteger(decoded[1]) && decoded[1] > 0) return [decoded[0], decoded[1]];
  } catch { /* Bad cursor syntax and bad fields use the same response. */ }
  throw new AuditQueryError('invalid audit cursor');
}

function dateFilter(value: string | null): string | undefined {
  if (value === null) return undefined;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed) || new Date(parsed).toISOString() !== value) throw new AuditQueryError('invalid audit date');
  return value;
}

export function auditPage(db: DatabaseSync, params: URLSearchParams): { entries: AuditPageEntry[]; next_cursor: string | null } {
  const limitValue = params.get('limit');
  const limit = limitValue === null ? 50 : Number(limitValue);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new AuditQueryError('audit page limit must be between 1 and 100');
  const category = params.get('category');
  const outcome = params.get('outcome');
  const query = params.get('query')?.trim();
  const from = dateFilter(params.get('from'));
  const to = dateFilter(params.get('to'));
  const cursor = parseCursor(params.get('cursor'));
  if (from && to && from >= to) throw new AuditQueryError('invalid audit date range');
  if (category && category !== 'system' && !Object.hasOwn(categories, category)) throw new AuditQueryError('invalid audit category');
  if (outcome && !outcomes.includes(outcome)) throw new AuditQueryError('invalid audit outcome');
  if (query && (query.length > 120 || /[\u0000-\u001f\u007f]/u.test(query))) throw new AuditQueryError('invalid audit query');

  const predicates: string[] = [];
  const values: Array<string | number> = [];
  if (category) {
    const patterns = category === 'system' ? Object.values(categories).flat() : categories[category as keyof typeof categories];
    const match = patterns.map(() => 'action GLOB ?').join(' OR ');
    predicates.push(category === 'system' ? `NOT (${match})` : `(${match})`);
    values.push(...patterns);
  }
  if (outcome) { predicates.push('outcome = ?'); values.push(outcome); }
  if (query) {
    predicates.push('(instr(lower(actor_username), lower(?)) > 0 OR instr(lower(action), lower(?)) > 0 OR instr(lower(target), lower(?)) > 0)');
    values.push(query, query, query);
  }
  if (from) { predicates.push('at >= ?'); values.push(from); }
  if (to) { predicates.push('at < ?'); values.push(to); }
  if (cursor) { predicates.push('(at, rowid) < (?, ?)'); values.push(...cursor); }
  const where = predicates.length ? `WHERE ${predicates.join(' AND ')}` : '';
  const rows = db.prepare(`WITH report AS (SELECT rowid, id, ${reportColumns} FROM audit_log)
    SELECT * FROM report ${where} ORDER BY at DESC, rowid DESC LIMIT ?`).all(...values, limit + 1) as AuditRow[];
  const more = rows.length > limit;
  if (more) rows.pop();
  const last = rows.at(-1);
  return {
    entries: rows.map(({ rowid: _rowid, ...entry }) => entry),
    next_cursor: more && last ? Buffer.from(JSON.stringify([last.at, last.rowid])).toString('base64url') : null,
  };
}

/** Bounded retention for local deployments; never deletes anything else. */
export function pruneAudit(db: DatabaseSync, keep = AUDIT_KEEP): number {
  const result = db.prepare(`DELETE FROM audit_log WHERE id IN (
    SELECT id FROM audit_log ORDER BY at DESC, rowid DESC LIMIT -1 OFFSET ?
  )`).run(keep);
  return Number(result.changes);
}
