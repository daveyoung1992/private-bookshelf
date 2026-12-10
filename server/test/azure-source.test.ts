import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { collectAzureUsage, validAzureResourceId } from '../src/provider-usage/azure-source.ts';
import { UsageFetchError } from '../src/provider-usage/transport.ts';

const tenant = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const client = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const subscription = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const resource = `/subscriptions/${subscription}/resourceGroups/Speech.RG(1)/providers/Microsoft.CognitiveServices/accounts/reader-speech`;
const credential = ['mock', 'client+secret&value=only'].join('-');
const accessToken = ['mock', 'bearer', 'value'].join('.');
const config = { tenant_id: tenant, client_id: client, client_secret: credential, resource_id: resource };
const observedAt = '2026-12-31T23:04:05.000Z';
const collectionTime = '2026-12-31T23:04:05.678Z';
const monthStart = '2026-12-01T00:00:00.000Z';
const nextMonth = '2027-01-01T00:00:00.000Z';
const definition = {
  name: { value: 'SynthesizedCharacters' }, unit: 'Count', primaryAggregationType: 'Total',
};

function metricResponse(data: object[], overrides = {}, timespan = `${monthStart}/${observedAt}`) {
  return Response.json({ timespan, value: [{ ...definition, errorCode: 'Success', timeseries: [{ data }], ...overrides }] });
}

function mockAzure(t: TestContext, definitions: object[], metrics?: Response | (() => Response)) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(collectionTime) });
  const requests: Array<{ url: URL; init: RequestInit }> = [];
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    requests.push({ url: new URL(input), init });
    if (requests.length === 1) return Response.json({ access_token: accessToken });
    if (requests.length === 2) return Response.json({ value: definitions });
    if (requests.length === 3 && metrics) return typeof metrics === 'function' ? metrics() : metrics;
    throw new Error('unexpected request');
  });
  return requests;
}

const invalidResponse = { name: 'Error', message: 'invalid_response', code: 'invalid_response' };

test('Azure reads the documented Speech meter for the current UTC month from fixed hosts', async (t) => {
  const requests = mockAzure(t, [
    { ...definition, name: { value: 'ProcessedCharacters', localizedValue: 'Synthesized Characters' } },
    { ...definition, primaryAggregationType: 'Average', supportedAggregationTypes: ['Total'] },
  ], metricResponse([{ timeStamp: monthStart, total: 123_456 }]));
  const reading = await collectAzureUsage({ ...config, monthly_limit: 500_000 });
  assert.equal(requests.length, 3);
  const [oauth, definitions, metrics] = requests;
  assert.equal(oauth.url.href, `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`);
  assert.equal(oauth.init.method, 'POST');
  assert.equal(new Headers(oauth.init.headers).get('content-type'), 'application/x-www-form-urlencoded');
  assert.deepEqual(Object.fromEntries(oauth.init.body as URLSearchParams), {
    grant_type: 'client_credentials', client_id: client, client_secret: credential,
    scope: 'https://management.azure.com/.default',
  });
  for (const { url, init } of [definitions, metrics]) {
    assert.equal(url.origin, 'https://management.azure.com');
    assert.equal(url.searchParams.get('api-version'), '2023-10-01');
    assert.equal(url.searchParams.get('metricnamespace'), 'Microsoft.CognitiveServices/accounts');
    assert.equal(new Headers(init.headers).get('authorization'), `Bearer ${accessToken}`);
    assert.equal(init.body, undefined);
  }
  assert.ok(requests.every(({ init }) => init.redirect === 'error' && init.signal instanceof AbortSignal));
  assert.equal(definitions.url.pathname, `${resource}/providers/Microsoft.Insights/metricDefinitions`);
  assert.equal(metrics.url.pathname, `${resource}/providers/Microsoft.Insights/metrics`);
  assert.equal(metrics.url.searchParams.get('metricnames'), 'SynthesizedCharacters');
  assert.equal(metrics.url.searchParams.get('interval'), 'FULL');
  assert.equal(metrics.url.searchParams.get('aggregation'), 'Total');
  assert.equal(metrics.url.searchParams.get('AutoAdjustTimegrain'), 'false');
  assert.equal(metrics.url.searchParams.get('timespan'), `${monthStart}/${observedAt}`);
  assert.equal(metrics.url.searchParams.has('$filter'), false);
  assert.equal(reading.status, 'known');
  assert.equal(reading.as_of, observedAt);
  assert.deepEqual(reading.windows, [{
    period: 'month', unit: 'characters', starts_at: monthStart, reset_at: nextMonth, used: 123_456, limit: 500_000,
  }]);
  assert.deepEqual(reading.routing, { windows: reading.windows });
  assert.match(JSON.stringify(reading.metrics), /延迟/);
  assert.equal(reading.balance, undefined);
  assert.ok(reading.metrics?.every((item) => item.currency === undefined));
  for (const sensitive of [credential, accessToken, subscription, resource]) {
    assert.ok(!JSON.stringify(reading).includes(sensitive));
  }
});

test('Azure validates account resource IDs and rejects unsafe configuration before any request', async (t) => {
  assert.equal(validAzureResourceId(resource), true);
  assert.equal(validAzureResourceId(resource.toUpperCase()), true);
  assert.equal(validAzureResourceId(resource.replace('Speech.RG(1)', '朗读组(1)')), true);
  for (const invalid of [
    '', `https://management.azure.com${resource}`, `/${resource}`, `${resource}/`, `${resource}\n`, `${resource}?x=y`,
    `${resource}/providers/other`, resource.replace('Microsoft.CognitiveServices', 'Microsoft.Storage'),
    resource.replace(subscription, 'not-a-guid'), resource.replace('Speech.RG(1)', '..'),
    resource.replace('Speech.RG(1)', 'a%2Fb'), resource.replace('Speech.RG(1)', 'a\\b'),
    resource.replace('reader-speech', '-reader'), resource.replace('reader-speech', 'reader_1'),
  ]) assert.equal(validAzureResourceId(invalid), false, invalid);
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected request'); });
  for (const invalid of [
    { ...config, resource_id: `${resource}#other` }, { ...config, tenant_id: '..' },
    { ...config, tenant_id: 'host.test/extra' }, { ...config, client_id: 'bad' },
    { ...config, client_secret: ' ' }, { ...config, monthly_limit: -1 }, { ...config, monthly_limit: 1.5 },
  ]) await assert.rejects(collectAzureUsage(invalid), invalidResponse);
  assert.equal(fetch.mock.callCount(), 0);
});

test('Azure skips metrics when no compatible Speech character definition is listed', async (t) => {
  const requests = mockAzure(t, [
    { ...definition, name: { value: 'ProcessedCharacters' } },
    { ...definition, name: { value: 'TotalCalls' } },
    { ...definition, name: { value: 'BilledCharacters' } },
    { ...definition, unit: 'Seconds' },
    { ...definition, primaryAggregationType: 'Average', supportedAggregationTypes: ['Average'] },
  ]);
  const reading = await collectAzureUsage({ ...config, tenant_id: 'example.onmicrosoft.com', monthly_limit: 500_000 });
  assert.equal(requests.length, 2);
  assert.equal(requests[0].url.pathname, '/example.onmicrosoft.com/oauth2/v2.0/token');
  assert.equal(reading.status, 'partial');
  assert.equal(reading.windows, undefined);
  assert.equal(reading.routing, undefined);
});

test('Azure distinguishes empty sampling from a reported zero and requires a limit for routing', async (t) => {
  await t.test('null total', async (t) => {
    mockAzure(t, [definition], metricResponse([{ timeStamp: monthStart, total: null }]));
    const reading = await collectAzureUsage({ ...config, monthly_limit: 500_000 });
    assert.equal(reading.status, 'partial');
    assert.equal(reading.windows, undefined);
    assert.equal(reading.routing, undefined);
  });
  await t.test('no points', async (t) => {
    mockAzure(t, [definition], metricResponse([]));
    const reading = await collectAzureUsage(config);
    assert.equal(reading.status, 'partial');
    assert.equal(reading.windows, undefined);
  });
  await t.test('explicit zero', async (t) => {
    mockAzure(t, [definition], metricResponse([{ timeStamp: monthStart, total: 0 }]));
    const reading = await collectAzureUsage(config);
    assert.equal(reading.status, 'known');
    assert.equal(reading.windows?.[0].used, 0);
    assert.equal(reading.windows?.[0].limit, undefined);
    assert.equal(reading.routing, undefined);
  });
});

test('Azure refuses totals from the wrong month, metric or aggregation shape', async (t) => {
  const current = { timeStamp: monthStart, total: 50 };
  for (const [name, response] of Object.entries({
    'prior month': metricResponse([{ ...current, timeStamp: '2026-11-30T23:59:59Z' }]),
    'clipped timespan': metricResponse([current], {}, `2026-12-02T00:00:00Z/${observedAt}`),
    'untrusted name': metricResponse([current], { name: { value: accessToken } }),
    'multiple points': metricResponse([current, current]),
    'dimension series': metricResponse([], { timeseries: [{ metadatavalues: [{ value: 'a' }], data: [current] }] }),
    'unsafe integer': metricResponse([{ ...current, total: 1e20 }]),
    'string total': metricResponse([{ ...current, total: '50' }]),
  })) {
    await t.test(name, async (t) => {
      mockAzure(t, [definition], response);
      await assert.rejects(collectAzureUsage(config), invalidResponse);
    });
  }
});

test('Azure drops the old result if the UTC month turns over during collection', async (t) => {
  mockAzure(t, [definition], () => {
    t.mock.timers.setTime(Date.parse(nextMonth));
    return metricResponse([{ timeStamp: monthStart, total: 50 }]);
  });
  const reading = await collectAzureUsage({ ...config, monthly_limit: 500_000 });
  assert.equal(reading.status, 'partial');
  assert.equal(reading.as_of, nextMonth);
  assert.equal(reading.windows, undefined);
  assert.equal(reading.routing, undefined);
});

test('Azure uses shared transport protections and returns sanitized errors', async (t) => {
  await t.test('redirect, authorization and throttling responses', async (t) => {
    const fetch = t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
      assert.equal(init.redirect, 'error');
      return new Response(`${credential} ${accessToken}`, {
        status: [307, 401, 429][fetch.mock.callCount()], headers: { location: 'https://other.example/' },
      });
    });
    for (const code of ['unavailable', 'auth', 'rate_limit']) {
      await assert.rejects(collectAzureUsage(config), { message: code, code });
    }
    assert.equal(fetch.mock.callCount(), 3);
  });
  await t.test('oversized body and malformed JSON', async (t) => {
    const fetch = t.mock.method(globalThis, 'fetch', async () => new Response([
      'x'.repeat(600 * 1024), `${credential} ${accessToken}`,
    ][fetch.mock.callCount()]));
    for (let i = 0; i < 2; i++) await assert.rejects(collectAzureUsage(config), invalidResponse);
    assert.equal(fetch.mock.callCount(), 2);
  });
  await t.test('timeout', async (t) => {
    const timeout = new AbortController();
    const timeoutMock = t.mock.method(AbortSignal, 'timeout', () => timeout.signal);
    t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new Error(credential)), { once: true });
    }));
    const pending = collectAzureUsage(config);
    timeout.abort();
    await assert.rejects(pending, { message: 'unavailable', code: 'unavailable' });
    assert.equal(timeoutMock.mock.calls[0].arguments[0], 12_000);
  });
  await t.test('caller cancellation', async (t) => {
    const controller = new AbortController();
    t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
    }));
    const pending = collectAzureUsage(config, controller.signal);
    controller.abort();
    await assert.rejects(pending, { name: 'AbortError' });
  });
  await t.test('invalid bearer token at OAuth boundary', async (t) => {
    const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ access_token: `${accessToken}\n` }));
    await assert.rejects(collectAzureUsage(config), UsageFetchError);
    assert.equal(fetch.mock.callCount(), 1);
  });
});
