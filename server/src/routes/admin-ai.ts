import { AiSettingsNotFoundError } from '../analysis/ai-settings.ts';
import { analysisModelStatus } from '../analysis/model-pool.ts';
import { AiProviderError, testAiConnection } from '../analysis/ai-provider.ts';
import { currentAiUsage, trackAiUsage } from '../analysis/ai-usage.ts';
import { listAiUsageCalls, readAiUsageCall } from '../analysis/ai-usage-admin.ts';
import { recordAudit } from '../audit.ts';
import { AiModelCatalogError } from '../analysis/ai-model-catalog.ts';
import type { Ctx } from './context.ts';
import { HttpError, json, objectBody, decodePathSegment, responseSignal } from './io.ts';
import { requireAdmin, refreshAdmin } from './access.ts';

function hasOnly(value: unknown, keys: string[]): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(key => keys.includes(key));
}

function analysisBook(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || value.length > 100) throw new HttpError(400, 'invalid book_id');
  return value;
}

function analysisBase(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || value.length > 160) throw new HttpError(400, 'invalid analysis base');
  return value;
}

function startAnalysis({ aiJobs }: Ctx, adminId: string, body: Record<string, unknown>) {
  // Only the explicit, closed legacy shape may start whole-book work.
  if (Object.hasOwn(body, 'book_id')) {
    if (!hasOnly(body, ['book_id', 'analysis_base'])) throw new HttpError(400, 'invalid whole-book request');
    return aiJobs.start(analysisBook(body.book_id), adminId,
      body.analysis_base === undefined ? undefined : analysisBase(body.analysis_base));
  }
  const { target, mode, request_id } = body;
  if (!hasOnly(body, ['target', 'mode', 'request_id']) || !hasOnly(target, ['book_id', 'analysis_base', 'ranges']) ||
      (mode !== 'missing' && mode !== 'rebuild') || typeof request_id !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(request_id)) {
    throw new HttpError(400, 'invalid analysis request');
  }
  if (!Array.isArray(target.ranges) || !target.ranges.length) throw new HttpError(400, 'missing analysis ranges');
  const ranges = target.ranges.map((range: unknown) => {
    if (!hasOnly(range, ['start', 'end'])) throw new HttpError(400, 'invalid analysis range');
    const { start, end } = range;
    if (typeof start !== 'number' || !Number.isSafeInteger(start) || start < 1 ||
        typeof end !== 'number' || !Number.isSafeInteger(end) || end < start) throw new HttpError(400, 'invalid analysis range');
    return { start, end };
  });
  // Directory bounds and the confirmed base must be checked together in the creation transaction.
  return aiJobs.startTarget(analysisBook(target.book_id), adminId, {
    analysis_base: analysisBase(target.analysis_base), ranges, mode, request_id,
  });
}

export async function routeAiAdmin(ctx: Ctx, method: string, path: string) {
  const admin = requireAdmin(ctx);
  const { aiSettings, aiJobs, db, res } = ctx;
  const parts = path.split('/').map((part) => decodePathSegment(part));
  const [section, id, action, target] = parts;
  function audit(operation: string, resource?: string, outcome: 'success' | 'failure' = 'success') {
    recordAudit(db, { actor_id: admin.id, actor_username: admin.username,
      action: `admin.ai.${operation}`, target: resource, outcome });
  }
  const verifyAdmin = () => refreshAdmin(ctx);
  if (section === 'catalog' && parts.length === 1 && method === 'GET') {
    const accounts = await aiSettings.catalog(responseSignal(res));
    verifyAdmin();
    json(res, 200, { accounts });
    return;
  }
  if (section === 'usage' && id === 'calls' && !action && method === 'GET') {
    json(res, 200, listAiUsageCalls(db, ctx.url.searchParams));
    return;
  }
  if (section === 'usage' && id === 'calls' && action && parts.length === 3 && method === 'GET') {
    const call = readAiUsageCall(db, action);
    if (!call) throw new HttpError(404, 'AI usage call not found');
    json(res, 200, { call });
    return;
  }
  if (section === 'accounts' && !id && method === 'GET') {
    const usage = currentAiUsage(db);
    json(res, 200, { accounts: aiSettings.getAccounts().map((account) => ({
      ...account, usage: { ...account.usage, recorded: usage.filter((row) => row.account_id === account.id),
        official: ctx.providerUsage.snapshot('ai', account.id) },
    })) });
    return;
  }
  if (section === 'accounts' && !id && parts.length === 1 && method === 'POST') {
    const config = aiSettings.createAccount(objectBody(ctx));
    aiJobs.modelSelectionChanged();
    audit('account.create', config.id);
    json(res, 201, { config });
    return;
  }
  if (section === 'accounts' && id && action === 'config' && parts.length === 3 && (method === 'GET' || method === 'PUT')) {
    const config = method === 'GET' ? aiSettings.accountConfig(id) : aiSettings.saveAccountConfig(id, objectBody(ctx));
    if (method === 'PUT') {
      aiJobs.modelSelectionChanged();
      audit('account.config', id);
    }
    json(res, 200, { config });
    return;
  }
  if (section === 'accounts' && id && action === 'available-models' && parts.length === 3 && method === 'GET') {
    const models = await aiSettings.availableModels(id, responseSignal(res));
    verifyAdmin();
    json(res, 200, { models });
    return;
  }
  if (section === 'accounts' && id && action === 'models' && parts.length === 3 && method === 'POST') {
    const model = aiSettings.createModel(id, objectBody(ctx));
    aiJobs.modelSelectionChanged();
    audit('model.create', id);
    json(res, 201, { model });
    return;
  }
  if (section === 'accounts' && id && action === 'models' && target && parts.length === 5 && parts[4] === 'config' && method === 'PUT') {
    const model = aiSettings.saveModelConfig(id, target, objectBody(ctx));
    aiJobs.modelSelectionChanged();
    audit('model.config', id);
    json(res, 200, { model });
    return;
  }
  if (section === 'accounts' && id && !action && method === 'PUT') {
    const account = aiSettings.updateAccount(id, objectBody(ctx));
    aiJobs.modelSelectionChanged();
    audit('account.update', id);
    json(res, 200, { account });
    return;
  }
  if (section === 'accounts' && id && action === 'models' && target && parts.length === 4 && method === 'PUT') {
    const model = aiSettings.updateModel(id, target, objectBody(ctx));
    aiJobs.modelSelectionChanged();
    audit('model.update', id);
    json(res, 200, { model });
    return;
  }
  if (section === 'accounts' && id && action === 'test' && parts.length === 3 && method === 'POST') {
    const account = aiSettings.getAccounts().find((item) => item.id === id);
    if (!account) throw new AiSettingsNotFoundError('AI account not found');
    if (!account.enabled) throw new HttpError(409, 'AI account disabled');
    const selection = aiSettings.getModels().find((model) => model.account_id === id && model.enabled);
    const connection = selection ? aiSettings.resolveModel(id, selection.model_id) : null;
    const connectionKey = aiSettings.accountConnectionKey(id);
    const signal = responseSignal(res);
    const started = Date.now();
    try {
      if (connection) {
        await trackAiUsage(db, connection, 'connection_test', (onAbortedRequest) =>
          testAiConnection(connection, signal, onAbortedRequest));
      } else {
        await aiSettings.availableModels(id, signal);
      }
      verifyAdmin();
      const status = aiSettings.persistTest(id, 'ok', connectionKey);
      audit('account.test', id);
      json(res, 200, { result: { ...status, latency_ms: Date.now() - started } });
    } catch (error) {
      if (!(error instanceof AiProviderError || error instanceof AiModelCatalogError)) throw error;
      verifyAdmin();
      const status = aiSettings.persistTest(id, 'failed', connectionKey);
      audit('account.test', id, 'failure');
      json(res, 200, { result: { ...status, reason: error.code } });
    }
    return;
  }
  if (section === 'settings' && !id && (method === 'GET' || method === 'PUT')) {
    if (method === 'PUT') {
      const changed = await aiSettings.selectCatalogModels(ctx.body, responseSignal(res), verifyAdmin);
      if (changed) aiJobs.modelSelectionChanged();
      audit('settings.update', aiSettings.getDefault()?.account_id);
    }
    json(res, 200, { selection: aiSettings.getDefault(), models: analysisModelStatus(aiSettings) });
    return;
  }
  if (section === 'books' && id && action === 'policy' && parts.length === 3 && (method === 'GET' || method === 'PUT')) {
    const policy = method === 'GET' ? aiSettings.getBookPolicy(id) : aiSettings.setBookPolicy(id, objectBody(ctx));
    if (method === 'PUT') audit('book.policy', id);
    json(res, 200, { policy });
    return;
  }
  if (section === 'jobs' && !id && method === 'GET') {
    json(res, 200, { jobs: aiJobs.list(ctx.url.searchParams.get('book_id') ?? undefined) });
    return;
  }
  if (section === 'jobs' && !id && method === 'POST') {
    const job = startAnalysis(ctx, admin.id, objectBody(ctx));
    audit('job.start', job.id);
    json(res, 202, { job });
    return;
  }
  if (section === 'jobs' && id && !action && method === 'GET') {
    const view = ctx.url.searchParams.get('view');
    if (view !== null && view !== 'status' && view !== 'page' && view !== 'review') throw new HttpError(400, 'invalid view');
    const page = Number(ctx.url.searchParams.get('page') ?? '0');
    if (view === 'page' && (!Number.isSafeInteger(page) || page < 0)) throw new HttpError(400, 'invalid page');
    const detail = view === 'status' ? aiJobs.adminStatus(id) : view === 'page'
      ? aiJobs.adminResult(id, { page, characterId: ctx.url.searchParams.get('character') ?? undefined })
      : view === 'review' ? aiJobs.adminResult(id) : aiJobs.result(id);
    if (!detail) throw new HttpError(404, 'analysis job not found');
    json(res, 200, detail);
    return;
  }
  if (section === 'jobs' && id && action === 'action' && parts.length === 3 && method === 'POST') {
    const body = objectBody(ctx);
    const { action: requested, resultId, revisionId } = body;
    let job;
    if (requested === 'adopt' || requested === 'discard') {
      if (!hasOnly(body, ['action', 'resultId', 'revisionId']) || typeof resultId !== 'number' ||
          !Number.isSafeInteger(resultId) || resultId < 1 || typeof revisionId !== 'string' || !revisionId.trim() || revisionId.length > 200) {
        throw new HttpError(400, 'invalid review action');
      }
      job = aiJobs.resolveReview(id, admin.id, requested, resultId, revisionId);
    } else {
      if (!hasOnly(body, ['action']) || (requested !== 'pause' && requested !== 'resume' && requested !== 'cancel' && requested !== 'retry')) {
        throw new HttpError(400, 'invalid job action');
      }
      job = aiJobs.action(id, requested);
    }
    if (!job) throw new HttpError(404, 'analysis job not found');
    audit(`job.${requested}`, id);
    json(res, 200, { job });
    return;
  }
  if (section === 'jobs' && id && action === 'result' && parts.length === 3 && method === 'PUT') {
    const revision = aiJobs.saveRevision(id, { ...objectBody(ctx), userId: admin.id });
    if (!revision) throw new HttpError(404, 'analysis job not found');
    audit(revision.published ? 'result.publish' : 'result.save', id);
    json(res, 200, { revision });
    return;
  }
  throw new HttpError(404, 'not found');
}
