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
  recordAnalysisUsage(db, 'job-1', 'chapter-1', { accountId: 'account-1', modelId: 'model-1' },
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
  assert.equal(analysis.book_id, 'book-1');
  assert.equal(analysis.granularity, 'call');
  assert.deepEqual(readAiUsageCall(db, analysis.id), analysis);

  const total = currentAiUsage(db).find((row) => row.account_id === 'account-1');
  assert.deepEqual(total && {
    input_tokens: total.input_tokens, output_tokens: total.output_tokens,
    total_tokens: total.total_tokens, calls: total.calls,
  }, { input_tokens: 115, output_tokens: 60, total_tokens: 175, calls: 3 });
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
