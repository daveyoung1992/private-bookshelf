import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { AiJobs, type AiJobSettings, type AiJobStatus } from '../src/analysis/ai-jobs.ts';
import { analyzeChapter } from '../src/analysis/ai-provider.ts';
import { loadConfig } from '../src/config.ts';
import { createDatabase, listBooks } from '../src/db.ts';

type Model = { account_id: string; model_id: string; enabled: boolean };
type RequestSegment = { model: string; passage: number; title: string; signal: AbortSignal };

function model(account_id: string, model_id: string, enabled = true): Model {
  return { account_id, model_id, enabled };
}

function success(withOpeningLine = false) {
  const dialogue = withOpeningLine ? [{ passage: 1, quote: '开章。', character_name: null }] : [];
  return Response.json({
    choices: [{ message: { content: JSON.stringify({ characters: [], dialogue }) }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 },
  });
}

function rateLimited() {
  return Response.json({ usage: { prompt_tokens: 3 } }, { status: 429, headers: { 'retry-after': '90' } });
}

function fixture(t: TestContext, models: Model[], respond: (request: RequestSegment) => Response | Promise<Response>) {
  const db = createDatabase(loadConfig({ PBS_DB_PATH: ':memory:', PBS_DEMO_MODE: '1' }));
  const book = listBooks(db).find(({ ageMin }) => ageMin === null)!;
  const settings: AiJobSettings = {
    getModels: () => models,
    getDefault: () => models.find(({ enabled }) => enabled) ?? null,
    checkBookAccess: () => true,
    resolveModel: (accountId, modelId) => models.some(({ account_id, model_id, enabled }) =>
      enabled && account_id === accountId && model_id === modelId)
      ? { baseUrl: `https://${accountId}.invalid/v1`, modelId, structured: true, connectionKey: accountId }
      : null,
  };
  db.prepare('UPDATE chapters SET title = ?, text = ? WHERE book_id = ? AND ordinal = ?')
    .run('opening', '开章。' + '甲'.repeat(2_124), book.id, 1);
  db.prepare('UPDATE chapters SET title = ?, text = ? WHERE book_id = ? AND ordinal = ?')
    .run('closing', '终章。', book.id, 2);

  const requests: Array<[string, string, number]> = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const { model, messages } = JSON.parse(String(init.body));
    const { title, passages } = JSON.parse(messages[1].content);
    const passage = passages[0].id;
    requests.push([model, title, passage]);
    return respond({ model, title, passage, signal: init.signal! });
  });
  const jobs = new AiJobs(db, settings, { analyzeChapter, minStartIntervalMs: 0, retryBaseDelayMs: 60_000 });
  t.after(() => { jobs.close(); db.close(); });
  return { jobs, requests, start: () => jobs.start(book.id, 'admin') };
}

async function waitFor(jobs: AiJobs, id: string, status: AiJobStatus) {
  for (let attempt = 0; attempt < 400; attempt++) {
    const job = jobs.get(id);
    if (job?.status === status) return job;
    if (job && ['ready', 'failed', 'canceled'].includes(job.status)) break;
    await delay(5);
  }
  assert.fail(`expected ${status}, got ${JSON.stringify(jobs.get(id))}`);
}

function usage(calls: number, input = 8 * calls, output = 2 * calls) {
  return { input_tokens: input, output_tokens: output, total_tokens: input + output, calls };
}

const since = '2000-01-01T00:00:00.000Z';

test('reordering enabled models changes the next segment of the same job', { timeout: 5_000 }, async (t) => {
  const disabled = model('reorder-disabled', 'disabled', false);
  const primary = model('reorder-primary', 'primary');
  const backup = model('reorder-backup', 'backup');
  const models = [disabled, primary, backup];
  const entered = Promise.withResolvers<AbortSignal>();
  const release = Promise.withResolvers<void>();
  const { jobs, requests, start } = fixture(t, models, async ({ title, passage, signal }) => {
    if (title === 'opening' && passage === 1) {
      entered.resolve(signal);
      await release.promise;
      return success(true);
    }
    return success();
  });
  t.after(() => release.resolve());

  const job = start();
  assert.equal(job.modelId, 'primary');
  const signal = await entered.promise;
  models.splice(0, models.length, disabled, backup, primary);
  jobs.modelSelectionChanged();
  assert.equal(jobs.get(job.id)?.modelId, 'primary');
  assert.equal(jobs.get(job.id)?.completedChapters, 0);
  assert.equal(signal.aborted, false);
  release.resolve();

  const ready = await waitFor(jobs, job.id, 'ready');
  assert.equal(ready.completedChapters, 2);
  assert.equal(ready.accountId, 'reorder-backup');
  assert.equal(ready.modelId, 'backup');
  assert.deepEqual(requests, [
    ['primary', 'opening', 1], ['backup', 'opening', 3], ['backup', 'opening', 5], ['backup', 'closing', 1],
  ]);
  assert.deepEqual(jobs.result(job.id)?.candidate.dialogue.map(({ quote }) => quote), ['开章。']);
  assert.deepEqual(jobs.usage('reorder-primary', since, 'primary'), usage(1));
  assert.deepEqual(jobs.usage('reorder-backup', since, 'backup'), usage(3));
  assert.deepEqual(jobs.usage('reorder-disabled', since), usage(0));
});

test('a provider fault automatically falls back at the first unfinished segment', async (t) => {
  const models = [model('fault-primary', 'primary'), model('fault-backup', 'backup')];
  const { jobs, requests, start } = fixture(t, models, ({ model, title, passage }) => {
    if (model === 'primary' && title === 'opening' && passage === 3) {
      return Response.json({ usage: { prompt_tokens: 5 } }, { status: 503 });
    }
    return success(title === 'opening' && passage === 1);
  });

  const job = start();
  const ready = await waitFor(jobs, job.id, 'ready');
  assert.equal(ready.completedChapters, 2);
  assert.equal(ready.retryCount, 0);
  assert.deepEqual(requests, [
    ['primary', 'opening', 1], ['primary', 'opening', 3], ['backup', 'opening', 3],
    ['backup', 'opening', 5], ['backup', 'closing', 1],
  ]);
  assert.deepEqual(jobs.result(job.id)?.candidate.dialogue.map(({ quote }) => quote), ['开章。']);
  assert.deepEqual(jobs.usage('fault-primary', since, 'primary'), usage(2, 13, 2));
  assert.deepEqual(jobs.usage('fault-backup', since, 'backup'), usage(3));
});

test('an account rate limit skips another enabled model on that account', async (t) => {
  const models = [model('limit-shared', 'primary'), model('limit-shared', 'sibling'), model('limit-free', 'backup')];
  const { jobs, requests, start } = fixture(t, models, ({ model }) => model === 'primary' ? rateLimited() : success());

  const job = start();
  const ready = await waitFor(jobs, job.id, 'ready');
  assert.equal(ready.completedChapters, 2);
  assert.equal(ready.modelId, 'backup');
  assert.deepEqual(requests, [
    ['primary', 'opening', 1], ['backup', 'opening', 1], ['backup', 'opening', 3],
    ['backup', 'opening', 5], ['backup', 'closing', 1],
  ]);
  assert.deepEqual(jobs.usage('limit-shared', since, 'primary'), usage(1, 3, 0));
  assert.deepEqual(jobs.usage('limit-shared', since, 'sibling'), usage(0));
  assert.deepEqual(jobs.usage('limit-shared', since), usage(1, 3, 0));
  assert.deepEqual(jobs.usage('limit-free', since, 'backup'), usage(4));
});

test('a job waiting for all accounts wakes when a lower-priority model is enabled', async (t) => {
  const recovery = model('wait-recovery', 'recovery', false);
  const models = [model('wait-primary', 'primary'), model('wait-backup', 'backup'), recovery];
  const { jobs, requests, start } = fixture(t, models, ({ model, title, passage }) => {
    if (title === 'closing' && model !== 'recovery') return rateLimited();
    return success(title === 'opening' && passage === 1);
  });

  const job = start();
  const waiting = await waitFor(jobs, job.id, 'waiting_quota');
  assert.equal(waiting.completedChapters, 1);
  assert.ok(Date.parse(waiting.retryAt!) > Date.now());
  assert.deepEqual(requests, [
    ['primary', 'opening', 1], ['primary', 'opening', 3], ['primary', 'opening', 5],
    ['primary', 'closing', 1], ['backup', 'closing', 1],
  ]);
  assert.equal(jobs.result(job.id)?.chapters.length, 1);
  assert.deepEqual(jobs.usage('wait-primary', since, 'primary'), usage(4, 27, 6));
  assert.deepEqual(jobs.usage('wait-backup', since, 'backup'), usage(1, 3, 0));
  assert.deepEqual(jobs.usage('wait-recovery', since, 'recovery'), usage(0));

  recovery.enabled = true;
  jobs.modelSelectionChanged();
  const ready = await waitFor(jobs, job.id, 'ready');
  assert.equal(ready.completedChapters, 2);
  assert.equal(ready.modelId, 'recovery');
  assert.equal(ready.retryAt, null);
  assert.deepEqual(requests.slice(5), [['recovery', 'closing', 1]]);
  assert.deepEqual(jobs.result(job.id)?.candidate.dialogue.map(({ quote }) => quote), ['开章。']);
  assert.deepEqual(jobs.usage('wait-primary', since, 'primary'), usage(4, 27, 6));
  assert.deepEqual(jobs.usage('wait-backup', since, 'backup'), usage(1, 3, 0));
  assert.deepEqual(jobs.usage('wait-recovery', since, 'recovery'), usage(1));
});
