import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AiJobError, maxRetries, requestFailure, requestModel } from '../src/analysis/ai-job-runtime.ts';
import type { AiJobSettings } from '../src/analysis/ai-jobs.ts';
import { AiProviderError } from '../src/analysis/ai-provider.ts';
import { analysisModelStatus } from '../src/analysis/model-pool.ts';

function fixture(): AiJobSettings {
  const models = [
    { account_id: 'first', model_id: 'a', enabled: true },
    { account_id: 'first', model_id: 'b', enabled: true },
    { account_id: 'second', model_id: 'a', enabled: true },
  ];
  return {
    getModels: () => models,
    getDefault: () => models[0],
    checkBookAccess: () => true,
    resolveModel: (id, modelId) => ({ baseUrl: 'https://example.invalid', apiKey: 'private',
      modelId, connectionKey: id, structured: true }),
  };
}

test('a bad response cools one model and the original priority resumes when it recovers', (t) => {
  const settings = fixture();
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const first = requestModel(settings).selection;
  const failure = requestFailure(new AiProviderError('invalid_output'), first, settings, 0, 1_000, true);
  assert.equal(failure.status, 'queued');
  assert.equal(failure.retryAt, undefined);
  assert.equal(requestModel(settings).selection.modelId, 'b');
  const status = analysisModelStatus(settings);
  assert.deepEqual(status.map((m) => m.active), [false, true, false]);
  assert.equal(status[0].reason, 'invalid_output');
  assert.doesNotMatch(JSON.stringify(status), /private|example\.invalid|connectionKey/);
  now = Date.parse(status[0].cooldown_until!);
  assert.deepEqual(requestModel(settings).selection, first);
  assert.equal(analysisModelStatus(settings)[0].reason, null);
});

test('account authentication failures skip siblings and exhausted pools wait for the earliest recovery', () => {
  const settings = fixture();
  const first = requestModel(settings).selection;
  requestFailure(new AiProviderError('auth'), first, settings, 0, 1_000, true);
  const fallback = requestModel(settings).selection;
  assert.equal(fallback.accountId, 'second');
  const failure = requestFailure(new AiProviderError('timeout'), fallback, settings, 1, 60_000, true);
  assert.equal(failure.retryTarget?.accountId, 'first');
  assert.equal(failure.retryTarget?.modelId, undefined);
  assert.equal(failure.retryAt, analysisModelStatus(settings)[0].cooldown_until);
  assert.equal(analysisModelStatus(settings).some((m) => m.active), false);
  assert.throws(() => requestModel(settings), (error) => {
    const wait = requestFailure(error, fallback, settings, 0, 1_000, false);
    return wait.retryAt === failure.retryAt && wait.retryCount === undefined;
  });
});

test('unresolvable alternatives do not prolong the only usable model’s backoff', (t) => {
  const settings = fixture();
  const resolve = settings.resolveModel;
  settings.resolveModel = (id, model) => id === 'first' && model === 'a' ? resolve(id, model) : null;
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const target = requestModel(settings).selection;
  const failure = requestFailure(new AiProviderError('timeout'), target, settings, 0, 1_000, true);
  assert.equal(Date.parse(failure.retryAt!), now + 1_000);
});

test('account limits and exhausted pools never inherit the model-only cooldown extension', (t) => {
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const settings = fixture();
  const first = requestModel(settings).selection;
  const due = new Date(now + 4_000).toISOString();
  requestFailure(new AiProviderError('rate_limit', due), first, settings, 0, 1_000, true);
  assert.equal(analysisModelStatus(settings)[0].cooldown_until, due);
  const last = requestModel(settings).selection;
  const failure = requestFailure(new AiProviderError('timeout'), last, settings, 1, 1_000, true);
  assert.equal(failure.retryAt, new Date(now + 2_000).toISOString());
  assert.equal(failure.retryTarget?.accountId, 'second');
});

test('local guard errors never switch models and repeated failover cannot exceed the segment budget', () => {
  const settings = fixture();
  const target = requestModel(settings).selection;
  assert.deepEqual(requestFailure(new AiJobError('book_changed'), target, settings, 0, 1_000, true),
    { status: 'failed', reason: 'book_changed' });
  assert.deepEqual(requestModel(settings).selection, target);
  assert.equal(requestFailure(new AiProviderError('timeout'), target, settings, maxRetries, 1_000, true).status, 'failed');
});
