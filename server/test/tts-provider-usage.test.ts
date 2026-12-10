import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { collectTtsUsage } from '../src/provider-usage/tts-sources.ts';
import { UsageFetchError } from '../src/provider-usage/transport.ts';
import type { ProviderUsageReading } from '../src/provider-usage/types.ts';

const apiKey = 'billing-test-credential';
const fish = { provider: 'fish', apiKey, model: 's3-pro-free' } as const;
const speechify = { provider: 'speechify', apiKey, model: 'simba-3.5' } as const;
const FISH_WALLET = 'https://api.fish.audio/wallet/self/api-credit?check_free_credit=true';
const FISH_PACKAGE = 'https://api.fish.audio/wallet/self/package';
const SPEECHIFY_BALANCE = 'https://api.speechify.ai/v1/workspaces/current/balance';
const SPEECHIFY_USAGE = 'https://api.speechify.ai/v1/workspaces/current/usage?group_by=model';
const SPEECHIFY_ENTITLEMENTS = 'https://api.speechify.ai/v1/workspaces/current/entitlements';

type ResponseFactory = (signal: AbortSignal) => Response;

function mockGet(t: TestContext, routes: Record<string, ResponseFactory>) {
  return t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'error');
    assert.equal(options.body, undefined);
    assert.equal(new Headers(options.headers).get('authorization'), `Bearer ${apiKey}`);
    assert.equal(new Headers(options.headers).get('accept'), 'application/json');
    assert.ok(options.signal instanceof AbortSignal);
    assert.ok(Object.hasOwn(routes, url), `unexpected billing URL ${url}`);
    return routes[url]!(options.signal);
  });
}

function metrics(reading: ProviderUsageReading) {
  return Object.fromEntries((reading.metrics ?? []).map((metric) => [metric.id, metric.value]));
}

test('Fish returns wallet and package credits without routing on a zero wallet for s3-pro-free', async (t) => {
  const mock = mockGet(t, {
    [FISH_WALLET]: () => Response.json({ credit: 0, balance_status: 'low', has_free_credit: false }),
    [FISH_PACKAGE]: () => Response.json({ total: 100, balance: 25, billing_period: 'monthly', current_period_end: '2099-06-01T01:00:00.123456+01:00' }),
  });
  const reading = await collectTtsUsage(fish);
  assert.equal(mock.mock.callCount(), 2);
  assert.equal(reading.status, 'known');
  assert.ok(Number.isFinite(Date.parse(reading.as_of!)));
  assert.deepEqual(reading.balance, { currency: 'USD', remaining: 0 });
  assert.deepEqual(reading.windows, [{ period: 'month', unit: 'credits', used: 75, limit: 100, reset_at: '2099-06-01T00:00:00.123Z' }]);
  assert.deepEqual(metrics(reading), { balance_status: 'low', free_credit: '否', package_balance: 25 });
  assert.equal(reading.routing, undefined);
});

test('the paid Fish S3 Pro model can use the wallet, with a free credit keeping zero USD display-only', async (t) => {
  let freeCredit = false;
  const mock = mockGet(t, {
    [FISH_WALLET]: () => Response.json({ credit: 0, has_free_credit: freeCredit }),
    [FISH_PACKAGE]: () => Response.json({ total: 0, balance: 0 }),
  });
  const paid = { ...fish, model: 's3-pro' };
  assert.deepEqual((await collectTtsUsage(paid)).routing, { balance: { currency: 'USD', remaining: 0 } });
  freeCredit = true;
  assert.equal((await collectTtsUsage(paid)).routing, undefined);
  freeCredit = false;
  assert.equal((await collectTtsUsage({ ...fish, model: 'other-model' })).routing, undefined);
  assert.equal(mock.mock.callCount(), 6);
});

test('Speechify returns workspace USD, per-model characters and costs, and current entitlements', async (t) => {
  const current = { tts_concurrency: 2, tts_requests_per_second: 1.5 };
  const mock = mockGet(t, {
    [SPEECHIFY_BALANCE]: () => Response.json({ available_usd: 0, held_usd: 0, monthly_spend: 0.25, monthly_budget: 5 }),
    [SPEECHIFY_USAGE]: () => Response.json({ total_cost_usd: 0.25, groups: [
      { value: 'simba-3.5', product: 'tts', unit: 'characters', quantity: 100, cost_usd: 0.25 },
      { value: 'simba-2', product: 'tts', unit: 'characters', quantity: 0, cost_usd: 0 },
      { value: 'speech-to-text', product: 'stt', unit: 'seconds', quantity: 3, cost_usd: 0 },
    ] }),
    [SPEECHIFY_ENTITLEMENTS]: () => Response.json({ current, catalog: { free: current } }),
  });
  const reading = await collectTtsUsage(speechify);
  assert.equal(mock.mock.callCount(), 3);
  assert.equal(reading.status, 'known');
  assert.deepEqual(reading.balance, { currency: 'USD', remaining: 0 });
  assert.equal(reading.routing, undefined);
  assert.deepEqual(metrics(reading), {
    held_usd: 0, monthly_spend: 0.25, monthly_budget: 5, usage_total_usd: 0.25,
    'chars_simba-3.5': 100, 'usd_simba-3.5': 0.25, 'chars_simba-2': 0, 'usd_simba-2': 0,
    tts_concurrency: 2, tts_rps: 1.5, plan: 'free',
  });
  assert.deepEqual(reading.metrics?.filter(({ id }) => id === 'usd_simba-3.5' || id === 'chars_simba-3.5'), [
    { id: 'chars_simba-3.5', label: '字符 · simba-3.5', value: 100, unit: 'characters', period: 'month' },
    { id: 'usd_simba-3.5', label: '费用 · simba-3.5', value: 0.25, currency: 'USD', period: 'month' },
  ]);
});

test('a bad endpoint or malformed field returns partial data and drops reflected credentials', async (t) => {
  let canceled = false;
  const mock = mockGet(t, {
    [SPEECHIFY_BALANCE]: () => new Response(new ReadableStream({
      start(stream) { stream.enqueue(new TextEncoder().encode(apiKey)); },
      cancel() { canceled = true; },
    }), { status: 403 }),
    [SPEECHIFY_USAGE]: () => Response.json({ total_cost_usd: 0, groups: [
      { value: apiKey, product: 'tts', unit: 'characters', quantity: 100, cost_usd: 0.25 },
      { value: 'simba-3.5', product: 'tts', unit: 'characters', quantity: 123, cost_usd: 'upstream error text' },
    ] }),
    [SPEECHIFY_ENTITLEMENTS]: () => Response.json({ current: { tts_concurrency: 5 } }),
  });
  const reading = await collectTtsUsage(speechify);
  assert.equal(mock.mock.callCount(), 3);
  assert.equal(canceled, true);
  assert.equal(reading.status, 'partial');
  assert.deepEqual(metrics(reading), { usage_total_usd: 0, 'chars_simba-3.5': 123, tts_concurrency: 5 });
  assert.equal(reading.balance, undefined);
  assert.doesNotMatch(JSON.stringify(reading), /billing-test-credential|upstream error text/u);
});

test('all failing endpoints throw only a stable error code, and blank credentials make no requests', async (t) => {
  const mock = mockGet(t, {
    [FISH_WALLET]: () => new Response(apiKey, { status: 429 }),
    [FISH_PACKAGE]: () => { throw new Error(`redirect failed: ${apiKey}`); },
  });
  await assert.rejects(collectTtsUsage(fish), { name: 'Error', message: 'rate_limit', code: 'rate_limit' });
  await assert.rejects(collectTtsUsage({ ...fish, apiKey: '  ' }), { message: 'auth', code: 'auth' });
  assert.equal(mock.mock.callCount(), 2);
});

test('successful HTTP responses with oversized or unrecognized bodies fail when no data can be read', async (t) => {
  let canceled = false;
  const mock = mockGet(t, {
    [FISH_WALLET]: () => new Response(new ReadableStream({
      start(stream) { stream.enqueue(new Uint8Array(512 * 1024 + 1)); },
      cancel() { canceled = true; },
    })),
    [FISH_PACKAGE]: () => Response.json({ error: apiKey }),
  });
  await assert.rejects(collectTtsUsage(fish), (error: unknown) =>
    error instanceof UsageFetchError && error.message === 'invalid_response' && error.code === 'invalid_response');
  assert.equal(mock.mock.callCount(), 2);
  assert.equal(canceled, true);
});

test('a deadline during reading preserves a completed section and caller aborts are sanitized', { timeout: 2000 }, async (t) => {
  const deadline = new AbortController();
  const readingBody = Promise.withResolvers<void>();
  t.mock.method(AbortSignal, 'timeout', () => deadline.signal);
  const mock = mockGet(t, {
    [FISH_WALLET]: () => Response.json({ credit: 10 }),
    [FISH_PACKAGE]: (signal) => new Response(new ReadableStream({
      start(stream) { signal.addEventListener('abort', () => stream.error(signal.reason), { once: true }); },
      pull() { readingBody.resolve(); },
    })),
  });
  const pending = collectTtsUsage(fish);
  await readingBody.promise;
  deadline.abort(new DOMException(apiKey, 'TimeoutError'));
  const reading = await pending;
  assert.equal(reading.status, 'partial');
  assert.deepEqual(reading.balance, { currency: 'USD', remaining: 10 });
  await assert.rejects(collectTtsUsage(fish, AbortSignal.abort(new Error(apiKey))), { message: 'unavailable', code: 'unavailable' });
  assert.equal(mock.mock.callCount(), 2);
});
