import type { DatabaseSync } from 'node:sqlite';
import type { AiUsage } from './ai-provider.ts';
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
  db.exec(`CREATE TABLE IF NOT EXISTS ai_usage (
    account_id TEXT NOT NULL, model_id TEXT NOT NULL, month TEXT NOT NULL,
    input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
    total_tokens INTEGER NOT NULL DEFAULT 0, calls INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (account_id, model_id, month)
  )`);
}

export function recordAiUsage(db: DatabaseSync, accountId: string, modelId: string, usage: AiUsage) {
  const month = new Date().toISOString().slice(0, 7);
  db.prepare(`INSERT INTO ai_usage (account_id, model_id, month, input_tokens, output_tokens, total_tokens, calls)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(account_id, model_id, month) DO UPDATE SET
      input_tokens = input_tokens + excluded.input_tokens, output_tokens = output_tokens + excluded.output_tokens,
      total_tokens = total_tokens + excluded.total_tokens, calls = calls + excluded.calls`)
    .run(accountId, modelId, month, usage.input_tokens, usage.output_tokens, usage.total_tokens, usage.calls);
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
    ) GROUP BY account_id, model_id ORDER BY account_id, model_id`).all(month, month, `${month}-01`, month) as AiUsageRow[];
}
