import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { AiProviderError } from '../src/analysis/ai-provider.ts';
import {
  currentAiUsage, initAiUsage, recordAiUsage, recordAnalysisUsage, trackAiUsage,
} from '../src/analysis/ai-usage.ts';
import { listAiUsageCalls, readAiUsageCall } from '../src/analysis/ai-usage-admin.ts';

function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE ai_analysis_jobs (id TEXT PRIMARY KEY, book_id TEXT);
    CREATE TABLE tts_reading_jobs (id TEXT PRIMARY KEY, book_id TEXT);
  `);
  initAiUsage(db);
  return db;
}

test('AI usage keeps analysis rows and standalone calls separate without inventing detail', async () => {
  using db = fixture();
  db.prepare('INSERT INTO ai_analysis_jobs VALUES (?, ?)').run('job-1', 'book-1');
  recordAnalysisUsage(db, 'job-1', 'chapter-1', { accountId: 'account-1', modelId: 'model-1', configId: 'config-1' },
    { input_tokens: 12, output_tokens: 8, total_tokens: 20, calls: 1 });
  await trackAiUsage(db, { accountId: 'account-1', modelId: 'model-1' }, 'connection_test', async () => ({
    usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5, calls: 1 },
  }));
  recordAiUsage(db, 'account-1', 'model-1', { input_tokens: 100, output_tokens: 50, total_tokens: 150, calls: 1 });

  const page = listAiUsageCalls(db, new URLSearchParams('limit=1'));
  assert.equal(page.calls.length, 1);
  assert.ok(page.next_cursor);
  assert.equal(page.summary.detailed.calls, 1);
  assert.equal(page.summary.analysis_batches.calls, 1);
  assert.deepEqual(page.summary.monthly, { input_tokens: 103, output_tokens: 52, total_tokens: 155, calls: 2 });

  const next = listAiUsageCalls(db, new URLSearchParams(`limit=1&cursor=${page.next_cursor}`));
  assert.equal(next.calls.length, 1);
  const analysis = next.calls[0];
  assert.equal(analysis.source, 'chapter_analysis');
  for (const row of [analysis, page.calls[0]]) assert.deepEqual([row.plugin_id, row.operation], [null, null]);
  assert.equal(analysis.book_id, 'book-1');
  assert.equal(analysis.granularity, 'call');
  assert.deepEqual(readAiUsageCall(db, analysis.id), analysis);

  const total = currentAiUsage(db).find((row) => row.account_id === 'account-1');
  assert.deepEqual(total && {
    input_tokens: total.input_tokens, output_tokens: total.output_tokens,
    total_tokens: total.total_tokens, calls: total.calls,
  }, { input_tokens: 115, output_tokens: 60, total_tokens: 175, calls: 3 });
});

test('shared chapter results do not transfer historical charges or count zero-call reuse as a request', () => {
  using db = fixture();
  db.exec(`INSERT INTO ai_analysis_jobs VALUES ('producer','book'),('reuse','book'),('replacement','book')`);
  const model = { accountId: 'account', modelId: 'model', configId: 'config' };
  for (const [job, calls] of [['producer', 1], ['producer', 1], ['reuse', 0], ['replacement', 1]] as const) {
    recordAnalysisUsage(db, job, 'shared', model, { input_tokens: calls * 10, output_tokens: calls, calls });
  }
  const page = listAiUsageCalls(db, new URLSearchParams('book_id=book&chapter_id=shared'));
  assert.deepEqual(page.calls.map(row => row.job_id).sort(), ['producer', 'producer', 'replacement']);
  assert.equal(page.summary.analysis_batches.calls, 3);
  assert.equal(page.summary.analysis_batches.total_tokens, 33);
  assert.deepEqual(listAiUsageCalls(db, new URLSearchParams('job_id=reuse')).calls, []);
  db.exec("DELETE FROM ai_analysis_jobs WHERE id='producer'");
  const history = listAiUsageCalls(db, new URLSearchParams('job_id=producer'));
  assert.deepEqual(history.calls.map(row => [row.source, row.book_id, row.chapter_id]),
    [['analysis_unknown', null, 'shared'], ['analysis_unknown', null, 'shared']]);
  assert.equal(history.summary.analysis_batches.calls, 2);
});

test('failed provider calls keep the reported tokens and status in the detail ledger', async () => {
  using db = fixture();
  await assert.rejects(trackAiUsage(db, { accountId: 'account-2', modelId: 'model-2' }, 'connection_test', async () => {
    throw new AiProviderError('quota', undefined, { input_tokens: 7, output_tokens: 0, total_tokens: 7, calls: 1 });
  }), { code: 'quota' });
  const [call] = listAiUsageCalls(db, new URLSearchParams()).calls;
  assert.equal(call.status, 'failed');
  assert.equal(call.error, 'quota');
  assert.equal(call.total_tokens, 7);
  assert.equal(call.granularity, 'call');
});

test('a failed detail insert cannot leave a partial monthly charge', async () => {
  using db = fixture();
  db.exec(`CREATE TRIGGER fail_detail BEFORE INSERT ON ai_usage_calls
    BEGIN SELECT RAISE(ABORT, 'detail failed'); END`);
  await assert.rejects(trackAiUsage(db, { accountId: 'a', modelId: 'm' },
    { pluginId: 'sample-alpha', operation: 'POST translate' }, async () => ({
      usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3, calls: 1 },
    })), /detail failed/);
  assert.deepEqual(currentAiUsage(db), []);
  assert.deepEqual(listAiUsageCalls(db, new URLSearchParams()).calls, []);
});

function legacyUsage(db: DatabaseSync) {
  db.exec(`CREATE TABLE ai_usage_calls (
    id INTEGER PRIMARY KEY, account_id TEXT NOT NULL, model_id TEXT NOT NULL, at TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('connection_test', 'voice_tag_classification', 'sample_old_plugin')),
    status TEXT NOT NULL, error TEXT, input_reported INTEGER, output_reported INTEGER, total_reported INTEGER,
    input_tokens INTEGER, output_tokens INTEGER, total_tokens INTEGER);
    CREATE INDEX ai_usage_calls_at_idx ON ai_usage_calls(at);
    INSERT INTO ai_usage_calls VALUES
      (6, 'a', 'm', '2025-01-01T00:00:00.000Z', 'connection_test', 'succeeded', NULL, 1, 1, 1, 1, 3, 4),
      (8, 'a', 'm', '2025-01-02T00:00:00.000Z', 'voice_tag_classification', 'canceled', NULL, 0, 0, 0, 0, 0, 0),
      (9, 'a', 'm', '2025-01-03T00:00:00.000Z', 'sample_old_plugin', 'failed', 'quota', 1, 1, 0, 7, 0, 7)`);
}

test('migration preserves standalone history and monthly usage across restarts without a plugin registry', () => {
  using db = new DatabaseSync(':memory:');
  legacyUsage(db);
  db.exec(`CREATE TABLE ai_analysis_jobs (id TEXT PRIMARY KEY, book_id TEXT);
    CREATE TABLE tts_reading_jobs (id TEXT PRIMARY KEY, book_id TEXT);
    CREATE TABLE ai_usage (account_id TEXT, model_id TEXT, month TEXT, input_tokens INTEGER,
      output_tokens INTEGER, total_tokens INTEGER, calls INTEGER, PRIMARY KEY (account_id, model_id, month));
    INSERT INTO ai_usage VALUES ('a', 'm', '2025-01', 8, 3, 11, 3)`);
  initAiUsage(db);
  initAiUsage(db);
  const page = listAiUsageCalls(db, new URLSearchParams('month=2025-01'));
  assert.deepEqual(page.summary.detailed, { input_tokens: 8, output_tokens: 3, total_tokens: 11, calls: 3 });
  assert.deepEqual(page.summary.monthly, page.summary.detailed);
  assert.deepEqual(page.calls.map(call => [call.id, call.source, call.plugin_id, call.operation]), [
    ['request:9', 'plugin', 'sample-old-plugin', null],
    ['request:8', 'voice_tag_classification', null, null],
    ['request:6', 'connection_test', null, null],
  ]);
  const [legacy] = listAiUsageCalls(db, new URLSearchParams('source=plugin&plugin_id=sample-old-plugin')).calls;
  assert.deepEqual(readAiUsageCall(db, 'request:9'), legacy);
  assert.deepEqual([legacy.at, legacy.account_id, legacy.model_id, legacy.status, legacy.error,
    legacy.input_tokens, legacy.output_tokens, legacy.total_tokens], ['2025-01-03T00:00:00.000Z', 'a', 'm', 'failed', 'quota', 7, 0, null]);
  for (const query of ['plugin_id=', 'operation=%20', 'source=sample_old_plugin']) {
    assert.throws(() => listAiUsageCalls(db, new URLSearchParams(query)), /invalid AI usage/);
  }
});

test('a failed usage migration rolls back schema and records even inside a caller transaction', () => {
  for (const nested of [false, true]) {
    using db = new DatabaseSync(':memory:');
    legacyUsage(db);
    db.exec("UPDATE ai_usage_calls SET status = 'invalid' WHERE id = 9");
    const rows = () => db.prepare('SELECT * FROM ai_usage_calls ORDER BY id').all();
    const before = rows();
    if (nested) db.exec('BEGIN IMMEDIATE');
    assert.throws(() => initAiUsage(db), /CHECK constraint failed/);
    assert.equal(db.isTransaction, nested);
    if (nested) db.exec('COMMIT');
    assert.deepEqual(rows(), before);
    assert.equal(db.prepare("SELECT count(*) AS n FROM pragma_index_list('ai_usage_calls')").get()?.n, 1);
    db.exec("UPDATE ai_usage_calls SET status = 'failed' WHERE id = 9");
    initAiUsage(db);
    assert.equal(rows().length, before.length);
  }
});

test('upgrading a plugin-era usage table accepts character_brief calls', async () => {
  using db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE ai_usage_calls (
    id INTEGER PRIMARY KEY, account_id TEXT NOT NULL, model_id TEXT NOT NULL, at TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('connection_test', 'voice_tag_classification', 'plugin')),
    plugin_id TEXT, operation TEXT,
    status TEXT NOT NULL CHECK (status IN ('succeeded', 'failed', 'canceled')), error TEXT,
    input_reported INTEGER NOT NULL, output_reported INTEGER NOT NULL, total_reported INTEGER NOT NULL,
    input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL, total_tokens INTEGER NOT NULL,
    CHECK ((source = 'plugin' AND plugin_id IS NOT NULL) OR
      (source <> 'plugin' AND plugin_id IS NULL AND operation IS NULL)));
    INSERT INTO ai_usage_calls VALUES
      (3, 'a', 'm', '2025-01-01T00:00:00.000Z', 'plugin', 'sample', 'op', 'succeeded', NULL, 1, 1, 1, 1, 2, 3)`);
  initAiUsage(db);
  initAiUsage(db);
  await trackAiUsage(db, { accountId: 'a', modelId: 'm' }, 'character_brief', async () => ({
    usage: { input_tokens: 11, output_tokens: 2, total_tokens: 13, calls: 1 },
  }));
  const rows = db.prepare('SELECT id, source, plugin_id, operation FROM ai_usage_calls ORDER BY id').all();
  assert.deepEqual(rows.map((row) => ({ ...row })), [
    { id: 3, source: 'plugin', plugin_id: 'sample', operation: 'op' },
    { id: 4, source: 'character_brief', plugin_id: null, operation: null },
  ]);
});
