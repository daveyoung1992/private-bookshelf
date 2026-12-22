import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { AiProviderError, AiRequestDeferred, completeAiJson, deferAiAccount } from '../src/analysis/ai-provider.ts';
import { AiSettings } from '../src/analysis/ai-settings.ts';
import { canStreamAi, streamAi } from '../src/analysis/ai-stream.ts';
import { currentAiUsage, initAiUsage } from '../src/analysis/ai-usage.ts';
import { listAiUsageCalls, readAiUsageCall } from '../src/analysis/ai-usage-admin.ts';
import { nextModel } from '../src/analysis/model-pool.ts';

const origin = { pluginId: 'sample-alpha', operation: 'POST translate' };
const messages = [{ role: 'user', content: '测试问题' }];
const headers = { 'content-type': 'text/event-stream; charset=utf-8' };
const done = 'data: [DONE]\n\n';
const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
const delta = (content: unknown) => frame({ choices: [{ index: 0, delta: { content } }] });
const usage = frame({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } });
const ignore = async () => {};
let serial = 0;

function fixture(db: DatabaseSync) {
  initAiUsage(db);
  db.exec(`CREATE TABLE ai_analysis_jobs (id TEXT PRIMARY KEY, book_id TEXT);
    CREATE TABLE tts_reading_jobs (id TEXT PRIMARY KEY, book_id TEXT)`);
  const account = `stream-${++serial}`;
  const fallback = `${account}-other`;
  const env = { MOCK_KEY: 'fake-credential', PBS_AI_ACCOUNTS: JSON.stringify([account, fallback].map(id => ({
    id, label: id, local: false, base_url: 'https://fixture.invalid/v1/', api_key_env: 'MOCK_KEY',
    models: [{ id: 'private-model', label: 'test', structured: true }],
  }))) };
  const settings = new AiSettings(db, env);
  const selection = { account_id: account, model_id: 'private-model' };
  settings.setDefault(selection);
  const run = (onDelta: (text: string) => Promise<void> = ignore, signal = new AbortController().signal) =>
    streamAi(db, settings, messages, signal, onDelta, origin);
  const calls = () => listAiUsageCalls(db, new URLSearchParams('source=plugin')).calls;
  return { account, fallback, env, selection, settings, run, calls };
}

test('streaming checks enabled selections, credentials and dispatch-time changes before billing', async t => {
  using db = new DatabaseSync(':memory:');
  const { account, env, settings, selection, run, calls } = fixture(db);
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected request'); });
  settings.setDefault(null);
  assert.equal(canStreamAi(settings), false);
  settings.setDefault(selection);
  settings.updateModel(account, selection.model_id, { enabled: false });
  assert.equal(canStreamAi(settings), false);
  settings.updateModel(account, selection.model_id, { enabled: true });
  env.MOCK_KEY = '';
  assert.equal(canStreamAi(settings), false);
  await assert.rejects(run(), { code: 'unavailable' });
  env.MOCK_KEY = 'rotated';
  assert.equal(canStreamAi(settings), true);
  await assert.rejects(run(ignore, AbortSignal.abort()), { name: 'AbortError' });
  await assert.rejects(streamAi(db, settings, messages, new AbortController().signal, ignore,
    { ...origin, operation: '' }), { code: 'invalid_request' });
  deferAiAccount(account, Date.now() + 30);
  const pending = run();
  settings.updateAccount(account, { enabled: false });
  await assert.rejects(pending, { code: 'unavailable' });
  assert.equal(canStreamAi(settings), false);
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(calls(), []);
});

test('beforeSend rechecks access after the account queue and preserves an ACL denial without billing', async t => {
  using db = new DatabaseSync(':memory:');
  const { account, settings, calls } = fixture(db);
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(delta('ok') + done, { headers }));
  const denied = new Error('access revoked');
  let allowed = true;
  const check = t.mock.fn(() => { if (!allowed) throw denied; });
  deferAiAccount(account, Date.now() + 30);
  const pending = streamAi(db, settings, messages, new AbortController().signal, ignore, origin, check);
  assert.equal(check.mock.callCount(), 0);
  allowed = false;
  await assert.rejects(pending, error => error === denied);
  assert.equal(check.mock.callCount(), 1);
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(nextModel(settings)?.cooldown, undefined);
  assert.deepEqual(calls(), []);
  assert.deepEqual(currentAiUsage(db), []);
});

test('SSE delivers only text before EOF, awaits writes and bills the final usage once', { timeout: 3000 }, async t => {
  using db = new DatabaseSync(':memory:');
  const { run, calls, account } = fixture(db);
  const cancel = t.mock.fn();
  let source!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({ start(controller) { source = controller; }, cancel });
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(stream, { headers }));
  const first = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const chunks: string[] = [];
  const pending = run(async text => {
    chunks.push(text);
    first.resolve();
    await release.promise;
  });
  const prefix = ': heartbeat\r\n\r\n' + frame({ model: 'private-model', choices: [{ delta: {
    role: 'assistant', reasoning_content: 'internal', tool_calls: ['ignored'],
  } }] }) + 'data:{"choices":\r\ndata: [{"delta":{"content":"灯🪔"}}]}\r\n\r\n';
  for (const byte of Buffer.from(prefix)) source.enqueue(Uint8Array.of(byte));
  await first.promise;
  source.enqueue(Buffer.from(delta('亮了') + frame({ choices: [{ delta: {}, finish_reason: 'stop' }] }) + usage + done));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(chunks, ['灯🪔']);
  release.resolve();
  assert.equal(await pending, undefined);
  assert.deepEqual(chunks, ['灯🪔', '亮了']);
  assert.equal(cancel.mock.callCount(), 1);
  assert.equal(fetch.mock.callCount(), 1);
  const [url, options] = fetch.mock.calls[0].arguments;
  assert.equal(url, 'https://fixture.invalid/v1/chat/completions');
  assert.ok(options);
  assert.equal(options.method, 'POST');
  assert.equal(options.redirect, 'error');
  assert.equal(new Headers(options.headers).get('authorization'), 'Bearer fake-credential');
  const body = JSON.parse(String(options.body));
  assert.deepEqual(body.messages, messages);
  assert.equal(body.model, 'private-model');
  assert.equal(body.stream, true);
  assert.deepEqual(body.stream_options, { include_usage: true });
  assert.ok(body.max_tokens > 0 && body.max_tokens <= 4096);
  assert.equal(body.response_format, undefined);
  assert.equal(calls().length, 1);
  assert.equal(calls()[0].status, 'succeeded');
  assert.deepEqual(currentAiUsage(db).map(row => ({ ...row })), [{ account_id: account, model_id: 'private-model', month: new Date().toISOString().slice(0, 7),
    input_tokens: 10, output_tokens: 2, total_tokens: 12, calls: 1 }]);
});

test('Retry-After and failed usage are shared with JSON requests without automatic failover', async t => {
  using db = new DatabaseSync(':memory:');
  const { run, settings, account, fallback, calls } = fixture(db);
  await settings.selectCatalogModels({ models: [account, fallback].map(account_id => ({
    account_id, model_id: 'private-model', enabled: true,
  })) });
  const connection = nextModel(settings)!.model;
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ error: { message: 'private-model' },
    usage: { input_tokens: 7, output_tokens: 0 } }, { status: 429, headers: { 'retry-after': '60' } }));
  await assert.rejects(run(), { code: 'rate_limit', message: 'rate_limit' });
  assert.equal(nextModel(settings)?.selection.accountId, fallback);
  await assert.rejects(completeAiJson(connection, [], new AbortController().signal, { deferIfThrottled: true }),
    (error: unknown) => error instanceof AiRequestDeferred && error.retryAt > Date.now() + 50_000);
  assert.equal(fetch.mock.callCount(), 1);
  const [row] = calls();
  assert.deepEqual([row.account_id, row.status, row.error, row.input_tokens, row.output_tokens, row.total_tokens],
    [account, 'failed', 'rate_limit', 7, 0, null]);
});

test('incomplete, invalid, failed and excessive answers are never marked successful or replayed', async t => {
  let body: string | Uint8Array<ArrayBuffer>;
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(body, { headers }));
  for (const [payload, code] of [
    [done, 'invalid_output'], [delta('partial'), 'invalid_output'], [delta({}), 'invalid_output'],
    ['data: private-model\n\n', 'invalid_output'], [Uint8Array.of(0xff), 'invalid_output'],
    [delta('partial') + frame({ choices: [{}] }) + done, 'invalid_output'],
    [delta('partial') + frame({ error: { message: 'private-model' } }) + done, 'unavailable'],
    ['event: error\n' + usage + done, 'unavailable'],
    [delta('partial') + frame({ choices: [{ finish_reason: 'length' }] }) + usage + done, 'output_limit'],
    [delta('书'.repeat(5000)) + delta('书'.repeat(5000)) + done, 'output_limit'],
    ['data: ' + 'x'.repeat(70_000), 'output_limit'], [': heartbeat\n\n'.repeat(170_000), 'output_limit'],
  ] as const) {
    using db = new DatabaseSync(':memory:');
    const { run, calls } = fixture(db);
    body = payload;
    const chunks: string[] = [];
    fetch.mock.resetCalls();
    await assert.rejects(run(async text => { chunks.push(text); }), (error: unknown) => {
      assert.ok(error instanceof AiProviderError);
      assert.equal(error.message, code);
      assert.doesNotMatch(JSON.stringify(error), /private-model|fixture\.invalid|fake-credential/u);
      return true;
    });
    assert.ok(Buffer.byteLength(chunks.join('')) <= 16 * 1024);
    assert.equal(fetch.mock.callCount(), 1);
    assert.equal(calls().length, 1);
    const [row] = calls();
    assert.deepEqual([row.status, row.error, row.total_tokens], ['failed', code,
      typeof payload === 'string' && payload.includes(usage) ? 12 : null]);
  }
});

test('abort interrupts blocked writes, cancels the response and preserves reported usage', { timeout: 3000 }, async t => {
  using db = new DatabaseSync(':memory:');
  const { run, settings, calls } = fixture(db);
  const controller = new AbortController();
  const cancel = t.mock.fn();
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
    start(c) { c.enqueue(Buffer.from(usage + delta('first') + delta('second') + done)); }, cancel,
  }), { headers }));
  const write = t.mock.fn(async () => {
    controller.abort();
    await new Promise(() => {});
  });
  await assert.rejects(run(write, controller.signal), { name: 'AbortError' });
  assert.equal(write.mock.callCount(), 1);
  assert.equal(cancel.mock.callCount(), 1);
  assert.equal(nextModel(settings)?.cooldown, undefined);
  assert.deepEqual(calls().map(row => [row.status, row.total_tokens]), [['canceled', 12]]);
});

test('a downstream failure stops delivery without cooling the model', async t => {
  using db = new DatabaseSync(':memory:');
  const { run, calls, settings } = fixture(db);
  t.mock.method(globalThis, 'fetch', async () => new Response(delta('first') + delta('second') + done, { headers }));
  const write = t.mock.fn(async () => { throw new Error('access revoked'); });
  await assert.rejects(run(write), /access revoked/u);
  assert.equal(write.mock.callCount(), 1);
  assert.equal(nextModel(settings)?.cooldown, undefined);
  assert.deepEqual(calls().map(row => [row.status, row.total_tokens]), [['canceled', null]]);
});

test('the response deadline cancels a stalled stream and records a single timeout', async t => {
  using db = new DatabaseSync(':memory:');
  const { run, calls } = fixture(db);
  const deadline = new AbortController();
  t.mock.method(AbortSignal, 'timeout', () => deadline.signal);
  const cancel = t.mock.fn();
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
    pull() { deadline.abort(new DOMException('expired', 'TimeoutError')); }, cancel,
  }, { highWaterMark: 0 }), { headers }));
  await assert.rejects(run(), { code: 'timeout' });
  assert.equal(cancel.mock.callCount(), 1);
  assert.deepEqual(calls().map(row => [row.status, row.error]), [['failed', 'timeout']]);
});

test('two plugins sharing an account are billed by host origin, including filtered totals and details', async t => {
  using db = new DatabaseSync(':memory:');
  const { settings, run, calls } = fixture(db);
  const other = { pluginId: 'sample-beta', operation: 'POST summarize' };
  const forged = frame({ ...other, plugin_id: other.pluginId, source: 'connection_test', choices: [{ delta: { content: 'ok' } }] });
  t.mock.method(globalThis, 'fetch', async () => new Response(forged + usage + done, { headers }));
  await run();
  await streamAi(db, settings, messages, new AbortController().signal, ignore, other);
  initAiUsage(db);
  assert.equal(calls().length, 2);
  assert.equal(currentAiUsage(db)[0].total_tokens, 24);
  for (const { pluginId, operation } of [origin, other]) {
    const page = listAiUsageCalls(db, new URLSearchParams({ plugin_id: pluginId }));
    assert.equal(page.calls.length, 1);
    const [call] = page.calls;
    assert.deepEqual([call.source, call.plugin_id, call.operation], ['plugin', pluginId, operation]);
    assert.deepEqual(readAiUsageCall(db, call.id), call);
    assert.deepEqual(listAiUsageCalls(db, new URLSearchParams({ operation })), page);
    assert.equal(page.summary.detailed.total_tokens, 12);
    assert.equal(page.summary.monthly.calls, 0);
  }
  assert.deepEqual(listAiUsageCalls(db, new URLSearchParams({ plugin_id: origin.pluginId, operation: other.operation })).calls, []);
});

test('upgrading a core-only usage table preserves IDs and indexes and accepts plugin calls', async t => {
  using db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE ai_usage_calls (
    id INTEGER PRIMARY KEY, account_id TEXT NOT NULL, model_id TEXT NOT NULL, at TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('connection_test', 'voice_tag_classification')),
    status TEXT NOT NULL, error TEXT, input_reported INTEGER, output_reported INTEGER, total_reported INTEGER,
    input_tokens INTEGER, output_tokens INTEGER, total_tokens INTEGER);
    CREATE INDEX ai_usage_calls_at_idx ON ai_usage_calls(at);
    INSERT INTO ai_usage_calls VALUES (42, 'old', 'model', '2024-01-01', 'connection_test', 'failed', 'auth', 1, 0, 0, 2, 0, 2);
    BEGIN IMMEDIATE`);
  initAiUsage(db);
  db.exec('COMMIT');
  const { run, calls } = fixture(db);
  t.mock.method(globalThis, 'fetch', async () => new Response(delta('ok') + done, { headers }));
  await run();
  assert.equal(calls()[0].id, 'request:43');
  assert.equal(calls()[0].total_tokens, null);
  assert.equal(db.prepare('SELECT input_tokens FROM ai_usage_calls WHERE id=42').get()?.input_tokens, 2);
  assert.equal(db.prepare("SELECT count(*) AS n FROM pragma_index_list('ai_usage_calls')").get()?.n, 2);
});
