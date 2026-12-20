import assert from 'node:assert/strict';
import { test } from 'node:test';
import { maxRetries, requestFailure, requestModel } from '../src/analysis/ai-job-runtime.ts';
import type { AiJobSettings, AiSelection } from '../src/analysis/ai-jobs.ts';
import { AiProviderError } from '../src/analysis/ai-provider.ts';
import { analysisModelStatus, nextModel } from '../src/analysis/model-pool.ts';

function fixture(ids = ['a', 'b', 'c', 'd', 'e']): AiJobSettings {
  const models = ids.map((model_id) => ({ account_id: 'shared', model_id, enabled: true }));
  return {
    getModels: () => models,
    getDefault: () => models[0],
    resolveModel: (accountId, modelId) => ({ baseUrl: 'https://example.invalid', modelId,
      connectionKey: accountId, structured: true }),
  };
}

test('slow failures reach the fifth model even after earlier cooldowns expire', (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const settings = fixture();
  const history: AiSelection[] = [];
  for (const id of ['a', 'b', 'c', 'd']) {
    const target = requestModel(settings, history).selection;
    assert.equal(target.modelId, id);
    now += 45_000;
    const code = id === 'a' ? 'output_limit' : 'invalid_output';
    const retry = requestFailure({ code }, target, settings, history.length, 1_000, true, history);
    assert.deepEqual(retry, { status: 'queued', reason: code, retryCount: history.length + 1 });
    history.push(target);
  }
  assert.equal(requestModel(settings, history).selection.modelId, 'e');
  assert.equal(requestModel(settings, []).selection.modelId, 'a');
  assert.equal(requestModel(settings, history).selection.modelId, 'e');
  assert.equal(analysisModelStatus(settings)[0].active, true);
  history.length = 0;
  assert.equal(requestModel(settings, history).selection.modelId, 'a');
});

test('history respects account and config identity and rotates after every available model failed', () => {
  const settings = fixture(['a', 'b', 'a']);
  settings.getModels!()[2].account_id = 'other';
  const a = { accountId: 'shared', modelId: 'a' };
  const b = { ...a, modelId: 'b' };
  const other = { ...a, accountId: 'other' };
  assert.equal(requestModel(settings, [a, b]).selection.accountId, 'other');
  assert.equal(requestModel(settings, [{ ...a, configId: 'old' }]).selection.modelId, 'a');
  assert.equal(requestModel(settings, [a, b, other, a]).selection.modelId, 'b');
  settings.getModels!()[1].enabled = false;
  assert.equal(requestModel(settings, [a, b, other, a]).selection.accountId, 'other');
});

test('Retry-After protects siblings even if the only available alternative has already failed', (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const settings = fixture(['a', 'b', 'c']);
  settings.getModels!()[2].account_id = 'other';
  const history = [{ accountId: 'other', modelId: 'c' }];
  const target = requestModel(settings, history).selection;
  const due = new Date(now + 90_000).toISOString();
  requestFailure(new AiProviderError('unavailable', due), target, settings, 1, 1_000, true, history);
  history.push(target);
  now += 40_000;
  const fallback = requestModel(settings, history).selection;
  assert.equal(fallback.modelId, 'c');
  const wait = requestFailure({ code: 'output_limit' }, fallback, settings, 2, 30_000, true, history);
  assert.equal(wait.retryAt, due);
  assert.deepEqual(wait.retryTarget, { accountId: 'shared', modelId: undefined });
  assert.equal(nextModel(settings, history)?.cooldown?.until, Date.parse(due));
  now = Date.parse(due);
  assert.equal(requestModel(settings, history).selection.modelId, 'b');
});

test('output_limit respects model Retry-After and never increases the retry budget', (t) => {
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const settings = fixture(['a', 'b']);
  const target = requestModel(settings).selection;
  const retryAt = new Date(now + 75_000).toISOString();
  const error = { code: 'output_limit', retryAt };
  assert.equal(requestFailure(error, target, settings, 0, 1_000, true, []).retryCount, 1);
  assert.equal(analysisModelStatus(settings)[0].cooldown_until, retryAt);
  const sibling = requestModel(settings, [target]).selection;
  assert.equal(sibling.modelId, 'b');
  assert.deepEqual(requestFailure(error, sibling, settings, maxRetries, 1_000, true, [target]),
    { status: 'failed', reason: 'output_limit' });
});
