import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { AiSettings } from '../src/analysis/ai-settings.ts';
import { ProviderConfigStore } from '../src/provider-config-store.ts';
import { ProviderUsage } from '../src/provider-usage/service.ts';
import { ManagedTtsSettings } from '../src/tts/managed-settings.ts';
import { TtsQuota, quotaAllows } from '../src/tts/tts-quota.ts';

const sampleKey = ['fixture', 'usage', 'access'].join('-');
const aiEnv = { PBS_AI_ACCOUNTS: JSON.stringify([{
  id: 'analysis', label: 'Analysis', local: true, base_url: 'http://127.0.0.1:8123/v1',
  models: [{ id: 'fixture', label: 'Fixture', structured: true }],
}]) };

function fixture(config: NodeJS.ProcessEnv = aiEnv) {
  const db = new DatabaseSync(':memory:');
  const store = new ProviderConfigStore(db, ':memory:');
  const ai = new AiSettings(db, config, store);
  const tts = new ManagedTtsSettings(db, config, store);
  let current = Date.now();
  const now = () => current;
  const usage = new ProviderUsage(db, ':memory:', ai, tts, now);
  return { db, usage, ai, tts, now, advance: (ms: number) => { current += ms; },
    close: () => { usage.close(); db.close(); } };
}

test('shared usage read preserves multiple units, backoff and the last successful read after transport failure', async (t) => {
  const { usage, db, now, advance, close } = fixture();
  t.after(close);
  let ok = true;
  const fetch = t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    assert.equal(input, 'http://127.0.0.1:8123/usage');
    assert.equal(new Headers(init?.headers).get('authorization'), `Bearer ${sampleKey}`);
    assert.equal(init?.redirect, 'error');
    return ok ? Response.json({
      as_of: new Date(now()).toISOString(),
      windows: [{ period: '5h', unit: 'percent', used_percent: 37, reset_at: new Date(now() + 360_000).toISOString() },
        { period: 'week', unit: 'tokens', used: 10, limit: 42 }],
      balance: { currency: 'USD', remaining: 12.4 },
      spend: { currency: 'USD', amount: 0.71, period: 'month' },
      untrusted_metadata: sampleKey,
    }) : new Response(sampleKey, { status: 429 });
  });
  assert.deepEqual(usage.saveConfig('ai', 'analysis', { source: 'balance_url', url: 'http://127.0.0.1:8123/usage', credential: sampleKey }),
    { source: 'balance_url', url: 'http://127.0.0.1:8123/usage', credential_configured: true });
  assert.equal(usage.snapshot('ai', 'analysis').status, 'unavailable');
  assert.equal(fetch.mock.callCount(), 0);
  const [first, same] = await Promise.all([usage.refresh('ai', 'analysis', false), usage.refresh('ai', 'analysis')]);
  assert.deepEqual(first, same);
  assert.equal(first.status, 'known');
  assert.equal(first.windows[0].used_percent, 37);
  assert.equal(first.windows[1].limit, 42);
  assert.equal(first.metrics[0].value, 0.71);
  assert.doesNotMatch(JSON.stringify(first), new RegExp(sampleKey));
  await usage.refresh('ai', 'analysis');
  assert.equal(fetch.mock.callCount(), 1);
  advance(6 * 60_000 + 1);
  ok = false;
  const after = await usage.refresh('ai', 'analysis', false);
  assert.equal(after.status, 'stale');
  assert.equal(after.error, 'rate_limit');
  assert.equal(after.balance?.remaining, first.balance?.remaining);
  assert.equal(after.windows[0].used_percent, undefined);
  assert.ok(Date.parse(after.next_check_at!) > now());
  assert.doesNotMatch(String(db.prepare('SELECT snapshot_json FROM provider_usage_snapshots').get()?.snapshot_json), new RegExp(sampleKey));
  await usage.refresh('ai', 'analysis', false);
  assert.equal(fetch.mock.callCount(), 2);
  assert.throws(() => usage.saveConfig('ai', 'analysis', { source: 'balance_url', url: 'https://elsewhere.example/usage' }), /credential again/);
  for (const url of ['file:///etc/local', 'https://user@local.example/usage', 'https://local.example/usage?secret=x', 'http://169.254.169.254/']) {
    assert.throws(() => usage.saveConfig('ai', 'analysis', { source: 'balance_url', url, credential: null }), /balance URL/);
  }
});

test('Fish free balance cannot block synthesis, paid wallet influences route until it expires', async (t) => {
  const account = (id: string, model: string) => ({ id, label: id, provider: 'fish', local: false, model,
    api_key_env: 'LOCAL_TEST_FISH_CREDENTIAL', voices: [] });
  const { db, usage, tts, now, advance, close } = fixture({ ...aiEnv, LOCAL_TEST_FISH_CREDENTIAL: sampleKey,
    PBS_TTS_ACCOUNTS: JSON.stringify([account('free', 's3-pro-free'), account('paid', 's3-pro')]) });
  t.after(close);
  t.mock.method(globalThis, 'fetch', async (url: string) => url.includes('api-credit')
    ? Response.json({ credit: '0.0000', balance_status: 'low', has_free_credit: false })
    : Response.json({ total: 10, balance: 8, billing_period: 'monthly' }));
  await usage.refresh('tts', 'free');
  await usage.refresh('tts', 'paid');
  const meter = new TtsQuota(db, (id) => usage.quota(id));
  const [free, paid] = tts.listRoutingAccounts();
  assert.equal(usage.snapshot('tts', 'free').balance?.remaining, 0);
  assert.equal(quotaAllows(meter.snapshot(free, 'free-current', now()), 10), true);
  assert.equal(quotaAllows(meter.snapshot(paid, 'paid-current', now()), 10), false);
  advance(16 * 60_000);
  assert.equal(usage.snapshot('tts', 'paid').status, 'stale');
  assert.equal(quotaAllows(meter.snapshot(paid, 'paid-current', now()), 10), true);
});

test('private usage namespace stays server-side for existing accounts', async (t) => {
  const { db, usage, close } = fixture();
  t.after(close);
  const before = process.env.PBS_USAGE_NAMESPACE;
  t.after(() => {
    if (before === undefined) delete process.env.PBS_USAGE_NAMESPACE;
    else process.env.PBS_USAGE_NAMESPACE = before;
  });
  process.env.PBS_USAGE_NAMESPACE = 'custom';
  const store = new ProviderConfigStore(db, ':memory:', 'usage');
  store.set('ai', 'analysis', { source: 'custom', base_url: 'http://127.0.0.1:8123/v1' }, sampleKey);
  assert.deepEqual(usage.config('ai', 'analysis'), { source: 'gateway', credential_configured: true });
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    requests.push(url);
    return Response.json({ data: [] });
  });
  await usage.refresh('ai', 'analysis');
  assert.ok(requests.length > 0 && requests.every(url => url.startsWith('http://127.0.0.1:8123/v1/custom/')));
});

test('Gateway cannot send a dedicated key to a changed AI origin', async (t) => {
  const { usage, ai, close } = fixture();
  t.after(close);
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ data: [] }));
  usage.saveConfig('ai', 'analysis', { source: 'gateway', credential: sampleKey });
  ai.saveAccountConfig('analysis', { label: 'Other target', local: true, base_url: 'http://127.0.0.1:9876/v1' });
  assert.equal((await usage.refresh('ai', 'analysis')).status, 'not_configured');
  assert.equal(fetch.mock.callCount(), 0);
  assert.throws(() => usage.saveConfig('ai', 'analysis', { source: 'gateway' }), /credential again/);
});
