import type { DatabaseSync } from 'node:sqlite';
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

export function initAiUsage(db: DatabaseSync) {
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
    source TEXT NOT NULL CHECK (source IN ('connection_test', 'voice_tag_classification')),
    status TEXT NOT NULL CHECK (status IN ('succeeded', 'failed', 'canceled')), error TEXT,
    input_reported INTEGER NOT NULL, output_reported INTEGER NOT NULL, total_reported INTEGER NOT NULL,
    input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL, total_tokens INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS ai_usage_calls_at_idx ON ai_usage_calls(at);
  CREATE INDEX IF NOT EXISTS ai_usage_calls_account_at_idx ON ai_usage_calls(account_id, at);`);
}

export const standaloneAiSources = ['connection_test', 'voice_tag_classification'] as const;

/** Compatibility export for existing callers that only have a pre-aggregated usage value. */
export function recordAiUsage(db: DatabaseSync, accountId: string, modelId: string, usage: AiUsage): void {
  const month = new Date().toISOString().slice(0, 7);
  db.prepare(`INSERT INTO ai_usage (account_id, model_id, month, input_tokens, output_tokens, total_tokens, calls)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(account_id, model_id, month) DO UPDATE SET
      input_tokens = input_tokens + excluded.input_tokens, output_tokens = output_tokens + excluded.output_tokens,
      total_tokens = total_tokens + excluded.total_tokens, calls = calls + excluded.calls`)
    .run(accountId, modelId, month, usage.input_tokens, usage.output_tokens, usage.total_tokens, usage.calls);
}

/** Standalone completions write one ledger row. The legacy monthly ledger remains readable. */
export async function trackAiUsage<T extends { usage: AiUsage }>(
  db: DatabaseSync, connection: { accountId: string; modelId: string }, source: typeof standaloneAiSources[number],
  run: (onAbortedRequest: (usage: AiUsage) => void) => Promise<T>,
): Promise<T> {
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
      recordAiUsage(db, connection.accountId, connection.modelId, usage);
      const reported = reportedAiTokens(usage);
      db.prepare(`INSERT INTO ai_usage_calls
        (account_id, model_id, at, source, status, error, input_reported, output_reported, total_reported,
          input_tokens, output_tokens, total_tokens) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(connection.accountId, connection.modelId, new Date().toISOString(), source, status, error,
          Number(reported?.input ?? (usage.input_tokens > 0)), Number(reported?.output ?? (usage.output_tokens > 0)),
          Number(reported?.total ?? (usage.total_tokens > 0)), usage.input_tokens, usage.output_tokens, usage.total_tokens);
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
