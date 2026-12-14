import type { DatabaseSync } from 'node:sqlite';
import { AiRequestDeferred, deferAiAccount, type AiConnection } from './ai-provider.ts';
import type { AiJobSettings, AiSelection, AiJobStatus, AiJobAction } from './ai-jobs.ts';
import type { BookVersion } from './reading-hints.ts';

export const maxRetries = 10;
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

export type RequestModel = { model: AiConnection; selection: AiSelection };
export function defaultModel(settings: AiJobSettings, selected = settings.getDefault()): RequestModel | null {
  if (!selected) return null;
  const { account_id: accountId, model_id: modelId } = selected;
  const connection = settings.resolveModel(accountId, modelId);
  if (!connection?.structured) return null;
  return {
    selection: { accountId, modelId, configId: connection.connectionKey },
    model: { baseUrl: connection.baseUrl, apiKey: connection.apiKey, modelId: connection.modelId, accountId },
  };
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
  'timeout', 'provider_unavailable', 'provider_error', 'invalid_response', 'invalid_output',
  'invalid_credentials', 'unauthorized', 'unsupported_model', 'network_error', 'invalid_request',
  'auth', 'quota', 'rate_limit', 'unavailable', 'chapter_too_large', 'revision_conflict',
]);
const quotaReasons = new Set(['quota', 'rate_limit', 'quota_exceeded', 'insufficient_quota', 'rate_limited']);
const transientReasons = new Set([...quotaReasons, 'timeout', 'provider_unavailable', 'unavailable', 'network_error', 'invalid_output']);

type RetryTarget = { accountId: string; modelId?: string };
type Failure = { status: AiJobStatus; reason?: string; retryAt?: string; retryCount?: number; retryTarget?: RetryTarget };

export function requestFailure(error: unknown, target: AiSelection, current: ReturnType<AiJobSettings['getDefault']>,
  retryCount: number, base: number, attempted: boolean): Failure {
  if (error instanceof AiJobModelChanged) return { status: 'queued' };
  if (error instanceof AiRequestDeferred) {
    return { status: 'queued', retryAt: new Date(error.retryAt).toISOString(), retryTarget: { accountId: target.accountId } };
  }
  const code = (error as { code?: unknown } | null)?.code;
  const reason = typeof code === 'string' && knownReasons.has(code) ? code : 'provider_error';
  if (error instanceof AiJobError && (reason === 'not_configured' || reason === 'model_unavailable')) {
    return { status: 'queued', reason };
  }
  const switched = attempted && (target.accountId !== current?.account_id || target.modelId !== current?.model_id);
  if ((!transientReasons.has(reason) && (error instanceof AiJobError || !switched)) || retryCount >= maxRetries) {
    return { status: 'failed', reason };
  }
  const raw = (error as { retryAt?: unknown } | null)?.retryAt;
  const time = typeof raw === 'string' ? Date.parse(raw) : typeof raw === 'number' ? raw : NaN;
  const delay = Math.min(base * 2 ** retryCount, 5 * 60_000);
  const due = Math.max(Date.now() + delay, Number.isFinite(time) && time <= 8.64e15 ? time : 0);
  const quota = quotaReasons.has(reason);
  if (quota) deferAiAccount(target.accountId, due);
  return { status: quota ? 'waiting_quota' : 'queued', reason, retryAt: new Date(due).toISOString(),
    retryCount: retryCount + 1, retryTarget: { accountId: target.accountId, modelId: quota ? undefined : target.modelId } };
}
