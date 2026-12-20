import type { DatabaseSync } from 'node:sqlite';
import { AiRequestDeferred, deferAiAccount, type AiConnection } from './ai-provider.ts';
import type { AiJobSettings, AiSelection, AiJobStatus, AiJobAction } from './ai-jobs.ts';
import { coolModel, nextModel, type ModelHistory, type RequestModel } from './model-pool.ts';
import type { BookVersion } from './reading-hints.ts';

export const maxRetries = 10;

// The retry budget and model order belong to the unfinished chunk, including after restart.
export function initRetryHistory(db: DatabaseSync, table: 'ai_analysis_jobs' | 'tts_reading_jobs') {
  if (!db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name='retry_history'`).get()) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN retry_history TEXT NOT NULL DEFAULT '[]'`);
  }
}

export function retryHistory(row: { retry_count: number; retry_history: string }): AiSelection[] {
  return row.retry_count > 0 ? JSON.parse(row.retry_history) : [];
}

export function rememberFailure(db: DatabaseSync, table: 'ai_analysis_jobs' | 'tts_reading_jobs', id: string,
  history: ModelHistory, attempt: AiSelection) {
  const { accountId, modelId, configId } = attempt;
  db.prepare(`UPDATE ${table} SET retry_history=? WHERE id=?`)
    .run(JSON.stringify([...history, { accountId, modelId, configId }].slice(-maxRetries)), id);
}
export const leaseDuration = 30_000;
export const modelPollInterval = 1_000;

export class AiJobError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, status = 409) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

export class AiJobModelChanged extends Error {}

export function requestModel(settings: AiJobSettings, history?: ModelHistory): RequestModel {
  const current = nextModel(settings, history);
  if (!current) throw new AiJobError(settings.getDefault() ? 'model_unavailable' : 'not_configured');
  if (current.cooldown) throw new ModelsCooling(current);
  return current;
}

class ModelsCooling extends Error {
  readonly candidate: RequestModel;
  constructor(candidate: RequestModel) {
    super('model_unavailable');
    this.candidate = candidate;
  }
}

export function sameModel(left: AiSelection, right: AiSelection): boolean {
  return left.accountId === right.accountId && left.modelId === right.modelId;
}

export function assertRequestModel(planned: RequestModel, current: RequestModel, connection: AiConnection): void {
  if (!sameModel(planned.selection, current.selection) || planned.selection.configId !== current.selection.configId
    || connection.baseUrl !== current.model.baseUrl || connection.apiKey !== current.model.apiKey
    || connection.modelId !== current.model.modelId || connection.accountId !== current.model.accountId) {
    throw new AiJobModelChanged();
  }
}

export const transitions: Record<AiJobAction, { from: AiJobStatus[]; to: AiJobStatus }> = {
  pause: { from: ['queued', 'running', 'waiting_quota'], to: 'paused' },
  resume: { from: ['paused', 'waiting_quota'], to: 'queued' },
  cancel: { from: ['queued', 'running', 'paused', 'waiting_quota', 'failed'], to: 'canceled' },
  retry: { from: ['failed', 'waiting_quota'], to: 'queued' },
};

export const activeStatuses = "'queued', 'running', 'paused', 'waiting_quota'";
export function activeJob(alias: string): string {
  return `(${alias}.status IN (${activeStatuses}) OR (${alias}.owner IS NOT NULL AND ${alias}.lease_until > unixepoch('subsec') * 1000))`;
}

export function competingJob(table: 'ai_analysis_jobs' | 'tts_reading_jobs', bookAlias: string): string {
  return `EXISTS (SELECT 1 FROM ${table} other WHERE other.book_id = ${bookAlias}.book_id
    AND other.content_version = ${bookAlias}.content_version AND other.content_hash = ${bookAlias}.content_hash
    AND ${activeJob('other')})`;
}

export function assertNoActiveJob(db: DatabaseSync, table: 'ai_analysis_jobs' | 'tts_reading_jobs', book: BookVersion, except = '') {
  if (db.prepare(`SELECT 1 FROM ${table} j WHERE j.book_id = ? AND j.content_version = ? AND j.content_hash = ?
    AND j.id <> ? AND ${activeJob('j')} LIMIT 1`).get(book.book_id, book.content_version, book.content_hash, except)) {
    throw new AiJobError('active_job_exists');
  }
}

const knownReasons = new Set([
  'book_not_found', 'book_changed', 'book_not_authorized', 'model_not_authorized', 'model_unavailable',
  'config_changed', 'configuration_changed', 'account_disabled', 'model_disabled', 'external_transfer_denied',
  'book_ai_disabled', 'not_configured', 'quota_exceeded', 'insufficient_quota', 'rate_limited',
  'timeout', 'provider_unavailable', 'provider_error', 'invalid_response', 'invalid_output', 'output_limit',
  'invalid_credentials', 'unauthorized', 'unsupported_model', 'network_error', 'invalid_request',
  'auth', 'quota', 'rate_limit', 'unavailable', 'chapter_too_large', 'revision_conflict',
]);
const quotaReasons = new Set(['quota', 'rate_limit', 'quota_exceeded', 'insufficient_quota', 'rate_limited']);
const transientReasons = new Set([...quotaReasons, 'timeout', 'provider_unavailable', 'unavailable', 'network_error', 'invalid_output', 'output_limit']);

type RetryTarget = { accountId: string; modelId?: string };
type Failure = { status: AiJobStatus; reason?: string; retryAt?: string; retryCount?: number; retryTarget?: RetryTarget };

function waitForModel({ cooldown, selection }: RequestModel): Failure {
  const { until, reason, accountWide } = cooldown!;
  return { status: quotaReasons.has(reason) ? 'waiting_quota' : 'queued', reason,
    retryAt: new Date(until).toISOString(),
    retryTarget: { accountId: selection.accountId, modelId: accountWide ? undefined : selection.modelId } };
}

const accountErrors = new Set([...quotaReasons, 'auth', 'invalid_credentials', 'unauthorized']);
const modelErrors = new Set([...transientReasons, ...accountErrors, 'unsupported_model', 'invalid_request', 'invalid_response']);

export function requestFailure(error: unknown, target: AiSelection, settings: AiJobSettings,
  retryCount: number, base: number, attempted: boolean, history?: ModelHistory): Failure {
  if (error instanceof ModelsCooling) return waitForModel(error.candidate);
  if (error instanceof AiJobModelChanged) return { status: 'queued' };
  if (error instanceof AiRequestDeferred) {
    return { status: 'queued', retryAt: new Date(error.retryAt).toISOString(), retryTarget: { accountId: target.accountId } };
  }
  const code = (error as { code?: unknown } | null)?.code;
  const reason = typeof code === 'string' && knownReasons.has(code) ? code : 'provider_error';
  if (error instanceof AiJobError && (reason === 'not_configured' || reason === 'model_unavailable')) {
    return { status: 'queued', reason };
  }
  if (!attempted && quotaReasons.has(reason)) {
    // A local quota guard is a wait, not a failed upstream request.
    return { status: 'waiting_quota', reason, retryAt: new Date(Date.now() + Math.max(base, 1000)).toISOString(),
      retryTarget: { accountId: target.accountId } };
  }
  if (!attempted || !modelErrors.has(reason)) return { status: 'failed', reason };
  const raw = (error as { retryAt?: unknown } | null)?.retryAt;
  const time = typeof raw === 'string' ? Date.parse(raw) : typeof raw === 'number' ? raw : NaN;
  const delay = Math.min(base * 2 ** retryCount, 5 * 60_000);
  const due = Math.max(Date.now() + delay, Number.isFinite(time) && time <= 8.64e15 ? time : 0);
  const quota = quotaReasons.has(reason);
  const accountWide = accountErrors.has(reason) || (Number.isFinite(time) && ['timeout', 'unavailable'].includes(reason));
  if (quota) deferAiAccount(target.accountId, due);
  if (settings.getModels) coolModel(settings, target, { until: due, reason, accountWide });
  // Switching does not reset the segment budget, even when a previous cooldown has expired.
  if (retryCount >= maxRetries) return { status: 'failed', reason };
  const next = nextModel(settings, history && [...history, target]);
  if (next && !next.cooldown && !sameModel(target, next.selection) && (!quota || target.accountId !== next.selection.accountId)) {
    // A segment with its own history needs no extra shared cooldown to keep its fallback selected.
    if (!history && !accountWide && settings.getModels) {
      coolModel(settings, target, { until: Date.now() + 30_000, reason, accountWide });
    }
    return { status: 'queued', reason, retryCount: retryCount + 1 };
  }
  if (next?.cooldown) return { ...waitForModel(next), retryCount: retryCount + 1 };
  if (!transientReasons.has(reason)) return { status: 'failed', reason };
  return { status: quota ? 'waiting_quota' : 'queued', reason, retryAt: new Date(due).toISOString(),
    retryCount: retryCount + 1, retryTarget: { accountId: target.accountId, modelId: quota ? undefined : target.modelId } };
}
