import type { DatabaseSync } from 'node:sqlite';
import { withImmediateTransaction } from '../db.ts';
import { AiProviderError, reportedAiTokens, type AiUsage } from './ai-provider.ts';
import type { AiSelection } from './ai-jobs.ts';

function usageValue(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

export function recordAnalysisUsage(db: DatabaseSync, jobId: string, chapterId: string,
  selection: AiSelection, usage: Partial<AiUsage>): void {
  const input = usageValue(usage.input_tokens);
  const output = usageValue(usage.output_tokens);
  db.prepare(`INSERT INTO ai_analysis_usage
    (job_id, chapter_id, account_id, model_id, at, input_tokens, output_tokens, total_tokens, calls)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(jobId, chapterId, selection.accountId, selection.modelId, new Date().toISOString(), input, output,
      usage.total_tokens === undefined ? input + output : usageValue(usage.total_tokens), usageValue(usage.calls ?? 1));
}

export type AiUsageRow = AiUsage & { account_id: string; model_id: string; month: string };

const coreSources = ['connection_test', 'voice_tag_classification', 'character_brief'] as const;
export const standaloneAiSources = [...coreSources, 'plugin'] as const;
export type PluginAiOrigin = { pluginId: string; operation: string };

function usageTransaction(db: DatabaseSync, work: () => void) {
  if (!db.isTransaction) return withImmediateTransaction(db, work);
  // A caller may catch a migration failure and continue its own transaction.
  db.exec('SAVEPOINT ai_usage_write');
  try {
    work();
    db.exec('RELEASE ai_usage_write');
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK TO ai_usage_write; RELEASE ai_usage_write');
    throw error;
  }
}

export function initAiUsage(db: DatabaseSync) {
  usageTransaction(db, () => initUsageTables(db));
}

function initUsageTables(db: DatabaseSync) {
  // SQLite cannot extend the existing source CHECK constraint in place.
  const columns = db.prepare('PRAGMA table_info(ai_usage_calls)').all();
  const tableSql = (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'ai_usage_calls'")
    .get() as { sql: string } | undefined)?.sql ?? '';
  const hasPluginColumns = columns.some(column => column.name === 'plugin_id');
  // Also rebuild tables created before a core source was added, so the
  // source CHECK accepts it; CREATE TABLE IF NOT EXISTS cannot widen it.
  const migrate = columns.length > 0 && (!hasPluginColumns || !tableSql.includes("'character_brief'"));
  if (migrate) db.exec('ALTER TABLE ai_usage_calls RENAME TO ai_usage_calls_old');
  db.exec(`CREATE TABLE IF NOT EXISTS ai_analysis_usage (
    id INTEGER PRIMARY KEY, job_id TEXT NOT NULL, chapter_id TEXT NOT NULL,
    account_id TEXT NOT NULL, model_id TEXT NOT NULL, at TEXT NOT NULL,
    input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL, total_tokens INTEGER NOT NULL, calls INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS ai_analysis_usage_account_at_idx ON ai_analysis_usage(account_id, at);
  CREATE TABLE IF NOT EXISTS ai_usage (
    account_id TEXT NOT NULL, model_id TEXT NOT NULL, month TEXT NOT NULL,
    input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
    total_tokens INTEGER NOT NULL DEFAULT 0, calls INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (account_id, model_id, month)
  );
  CREATE TABLE IF NOT EXISTS ai_usage_calls (
    id INTEGER PRIMARY KEY, account_id TEXT NOT NULL, model_id TEXT NOT NULL, at TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('${standaloneAiSources.join("', '")}')),
    plugin_id TEXT, operation TEXT,
    status TEXT NOT NULL CHECK (status IN ('succeeded', 'failed', 'canceled')), error TEXT,
    input_reported INTEGER NOT NULL, output_reported INTEGER NOT NULL, total_reported INTEGER NOT NULL,
    input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL, total_tokens INTEGER NOT NULL,
    CHECK ((source = 'plugin' AND plugin_id IS NOT NULL) OR
      (source <> 'plugin' AND plugin_id IS NULL AND operation IS NULL))
  );`);
  if (migrate) {
    const core = `source IN ('${coreSources.join("', '")}')`;
    const pluginId = hasPluginColumns
      ? `CASE WHEN ${core} THEN NULL WHEN source = 'plugin' THEN plugin_id ELSE replace(source, '_', '-') END`
      : `CASE WHEN ${core} THEN NULL ELSE replace(source, '_', '-') END`;
    const operation = hasPluginColumns
      ? `CASE WHEN source = 'plugin' THEN operation ELSE NULL END` : 'NULL';
    db.exec(`INSERT INTO ai_usage_calls
      (id, account_id, model_id, at, source, plugin_id, operation, status, error,
       input_reported, output_reported, total_reported, input_tokens, output_tokens, total_tokens)
      SELECT id, account_id, model_id, at, CASE WHEN ${core} THEN source ELSE 'plugin' END,
        ${pluginId}, ${operation}, status, error,
        input_reported, output_reported, total_reported, input_tokens, output_tokens, total_tokens
      FROM ai_usage_calls_old;
      DROP TABLE ai_usage_calls_old;`);
  }
  db.exec(`CREATE INDEX IF NOT EXISTS ai_usage_calls_at_idx ON ai_usage_calls(at);
    CREATE INDEX IF NOT EXISTS ai_usage_calls_account_at_idx ON ai_usage_calls(account_id, at);`);
}

/** Compatibility export for existing callers that only have a pre-aggregated usage value. */
export function recordAiUsage(db: DatabaseSync, accountId: string, modelId: string, usage: AiUsage,
  at = new Date().toISOString()): void {
  const month = at.slice(0, 7);
  db.prepare(`INSERT INTO ai_usage (account_id, model_id, month, input_tokens, output_tokens, total_tokens, calls)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(account_id, model_id, month) DO UPDATE SET
      input_tokens = input_tokens + excluded.input_tokens, output_tokens = output_tokens + excluded.output_tokens,
      total_tokens = total_tokens + excluded.total_tokens, calls = calls + excluded.calls`)
    .run(accountId, modelId, month, usage.input_tokens, usage.output_tokens, usage.total_tokens, usage.calls);
}

/** Standalone completions write one ledger row. The legacy monthly ledger remains readable. */
export async function trackAiUsage<T extends { usage: AiUsage }>(
  db: DatabaseSync, connection: { accountId: string; modelId: string }, origin: typeof coreSources[number] | PluginAiOrigin,
  run: (onAbortedRequest: (usage: AiUsage) => void) => Promise<T>,
): Promise<T> {
  const source = typeof origin === 'string' ? origin : 'plugin';
  const pluginId = typeof origin === 'string' ? null : origin.pluginId;
  const operation = typeof origin === 'string' ? null : origin.operation;
  let usage: AiUsage | undefined;
  let status = 'succeeded';
  let error: string | null = null;
  try {
    const result = await run((abortedUsage) => { usage = abortedUsage; });
    usage = result.usage;
    return result;
  } catch (failure) {
    if (failure instanceof AiProviderError) {
      status = 'failed';
      error = failure.code;
      usage = failure.usage;
    } else if (failure instanceof Error && failure.name === 'TimeoutError') {
      status = 'failed';
      error = 'timeout';
    } else {
      status = 'canceled';
    }
    throw failure;
  } finally {
    // Preflight cancellations have no usage. Provider errors may still include billed tokens.
    if (usage?.calls === 1) {
      const billed = usage;
      const reported = reportedAiTokens(billed);
      const at = new Date().toISOString();
      usageTransaction(db, () => {
        recordAiUsage(db, connection.accountId, connection.modelId, billed, at);
        db.prepare(`INSERT INTO ai_usage_calls
          (account_id, model_id, at, source, plugin_id, operation, status, error, input_reported, output_reported,
           total_reported, input_tokens, output_tokens, total_tokens) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(connection.accountId, connection.modelId, at, source, pluginId, operation, status, error,
            Number(reported?.input ?? (billed.input_tokens > 0)), Number(reported?.output ?? (billed.output_tokens > 0)),
            Number(reported?.total ?? (billed.total_tokens > 0)), billed.input_tokens, billed.output_tokens, billed.total_tokens);
      });
    }
  }
}

export function currentAiUsage(db: DatabaseSync): AiUsageRow[] {
  const month = new Date().toISOString().slice(0, 7);
  return db.prepare(`SELECT account_id, model_id, ? AS month, SUM(input_tokens) AS input_tokens,
      SUM(output_tokens) AS output_tokens, SUM(total_tokens) AS total_tokens, SUM(calls) AS calls
    FROM (
      SELECT account_id, model_id, input_tokens, output_tokens, total_tokens, calls FROM ai_usage WHERE month = ?
      UNION ALL
      SELECT account_id, model_id, input_tokens, output_tokens, total_tokens, calls FROM ai_analysis_usage
        WHERE at >= ? AND substr(at, 1, 7) = ?
      UNION ALL
      SELECT c.account_id, c.model_id, c.input_tokens, c.output_tokens, c.total_tokens, 1 AS calls FROM ai_usage_calls c
        WHERE c.at >= ? AND substr(c.at, 1, 7) = ?
          AND NOT EXISTS (SELECT 1 FROM ai_usage u WHERE u.account_id = c.account_id
            AND u.model_id = c.model_id AND u.month = substr(c.at, 1, 7))
    ) GROUP BY account_id, model_id ORDER BY account_id, model_id`)
    .all(month, month, `${month}-01`, month, `${month}-01`, month) as AiUsageRow[];
}
