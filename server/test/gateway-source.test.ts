import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { collectGatewayUsage } from '../src/provider-usage/gateway-source.ts';

const base = 'https://gateway.example/v1/';
const credential = 'fixture-credential';
const quotas = 'quotas?kept=1';
const usage = 'usage?period=24h';
const daily = 'usage?period=today';

function mockGateway(t: TestContext, replies: Record<string, Response>) {
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    requests.push(url);
    assert.equal(init.method, 'GET');
    assert.equal(init.redirect, 'error');
    assert.equal(new Headers(init.headers).get('authorization'), `Bearer ${credential}`);
    const path = url.replace('https://gateway.example/v1/gateway/', '');
    assert.ok(Object.hasOwn(replies, path));
    return replies[path];
  });
  return requests;
}

test('separate anonymized account windows and gateway-only cost', async (t) => {
  const secret = 'fixture-private-value';
  const card = { providerAccount: secret, ref: secret, user: secret, provider: secret };
  const requests = mockGateway(t, {
    [quotas]: Response.json({ data: [
      { ...card, windows: [{ name: '5 hours', remaining: 80 }, { name: 'Weekly', used: 45 }] },
      { ...card, windows: [{ name: secret, used: 73, resetsAt: '2099-01-01T00:00:00.123456789Z' }] },
    ] }),
    [usage]: Response.json({ period: '24h', calls: 5, cost: 1.23, unpriced: 0, accounts: [card] }),
  });
  const result = await collectGatewayUsage(base, credential);
  assert.equal(requests.length, 2);
  assert.equal(result.status, 'known');
  assert.equal(result.routing, undefined);
  assert.deepEqual(result.windows?.map(w => [w.label, w.period, w.used_percent]), [
    ['账号 1 · 5 小时窗口 1', '5h', 20], ['账号 1 · 周窗口 2', 'week', 45], ['账号 2 · 其他窗口 1', 'other', 73],
  ]);
  assert.equal(result.windows?.[2]?.reset_at, '2099-01-01T00:00:00.123Z');
  assert.deepEqual(result.metrics?.find(m => m.id === 'spend'), {
    id: 'spend', label: '用量网关近 24 小时已定价请求估算费用', value: 1.23, currency: 'USD', period: 'day',
  });
  assert.match(String(result.metrics?.find(m => m.id === 'scope')?.value), /全局账号池/);
  for (const sensitive of [secret, credential, 'providerAccount']) assert.ok(!JSON.stringify(result).includes(sensitive));
});

test('expired and non-percentage readings stay unknown when usage permission is denied', async (t) => {
  const windows = [{ resetsAt: '2000-01-01T00:00:00Z' }, { notReadSince: '2000-01-01T00:00:00Z' },
    { resetsAt: 'malformed' }, { text: true }, { balance: 12 }, { unlimited: true }].map(w => ({ ...w, used: 0, remaining: 100 }));
  mockGateway(t, { [quotas]: Response.json({ data: [{ windows }] }), [usage]: new Response(null, { status: 403 }) });
  const result = await collectGatewayUsage(base, credential);
  assert.equal(result.windows?.length, windows.length);
  assert.ok(result.windows.every(w => w.used_percent === undefined && w.exhausted === undefined));
  assert.equal(result.status, 'partial');
  assert.ok(!result.metrics?.some(m => m.currency));
});

test('30d fallback is discarded and today is explicitly labeled even if quota is unavailable', async (t) => {
  mockGateway(t, { [quotas]: new Response(null, { status: 401 }), [usage]: Response.json({ period: '30d', cost: 54321 }),
    [daily]: Response.json({ period: 'today', calls: 6, cost: 1.2, unpriced: 2 }) });
  const result = await collectGatewayUsage(base, credential);
  assert.equal(result.status, 'partial');
  assert.deepEqual(result.windows, []);
  const cost = result.metrics?.find(m => m.currency);
  assert.equal(cost?.value, 1.2);
  assert.match(cost!.label, /用量网关今日已定价/);
});

test('unpriced calls with a zero subtotal produce no amount', async (t) => {
  mockGateway(t, { [quotas]: Response.json({ data: [] }), [usage]: Response.json({ period: '24h', calls: 4, cost: 0, unpriced: 4 }) });
  const result = await collectGatewayUsage(base, credential);
  assert.equal(result.status, 'partial');
  assert.ok(!result.metrics?.some(m => m.currency));
  assert.equal(result.metrics?.find(m => m.id === 'calls')?.value, 4);
});

test('both denied propagates a sanitized error and abort prevents network reads', async (t) => {
  const requests = mockGateway(t, { [quotas]: new Response(null, { status: 403 }), [usage]: new Response(null, { status: 403 }) });
  await assert.rejects(collectGatewayUsage(base, credential), { code: 'auth' });
  await assert.rejects(collectGatewayUsage(base, credential, AbortSignal.abort()), { name: 'AbortError' });
  assert.equal(requests.length, 2);
});
