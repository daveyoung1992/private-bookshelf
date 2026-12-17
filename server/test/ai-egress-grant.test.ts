import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { canRead } from '../src/acl.ts';
import { AiJobs, type AiChapterInput } from '../src/analysis/ai-jobs.ts';
import { AiSettings } from '../src/analysis/ai-settings.ts';
import { initAiUsage } from '../src/analysis/ai-usage.ts';
import { CastSuggestions } from '../src/analysis/cast-suggestions.ts';
import { loadConfig } from '../src/config.ts';
import { createDatabase, findUserByUsername, getBook, listBooks } from '../src/db.ts';
import type { BookCastAdminDto } from '../src/tts/book-cast.ts';

const external = (id: string) => ({
  id, label: id, local: false, base_url: `https://${id}.invalid/v1`,
  models: [{ id: 'model', label: 'Model', structured: true }],
});
const local = {
  id: 'local', label: 'local', local: true, base_url: 'http://127.0.0.1:11434/v1',
  models: [{ id: 'model', label: 'Model', structured: true }],
};

function fixture(accounts: unknown[], selections: Array<{ account_id: string; model_id: string }>) {
  const db = createDatabase(loadConfig({ PBS_DB_PATH: ':memory:', PBS_DEMO_MODE: '1' }));
  const book = listBooks(db).find((value) => value.ageMin === null)!;
  const settings = new AiSettings(db, { PBS_AI_ACCOUNTS: JSON.stringify(accounts) });
  settings.setDefault(selections[0]);
  // setDefault replaces the pool with one model; restore the full ordered pool.
  db.prepare('DELETE FROM ai_analysis_models').run();
  const insert = db.prepare('INSERT INTO ai_analysis_models (position, account_id, model_id, enabled) VALUES (?, ?, ?, 1)');
  selections.forEach((selection, i) => insert.run(i, selection.account_id, selection.model_id));
  const adminId = findUserByUsername(db, 'admin')!.id;
  return { db, book, settings, adminId };
}

async function waitFor(jobs: AiJobs, id: string, status: string) {
  for (let i = 0; i < 400; i++) {
    const job = jobs.get(id);
    if (job?.status === status) return job;
    await delay(5);
  }
  assert.fail(`expected ${status}, got ${JSON.stringify(jobs.get(id))}`);
}

const emptyChapter = async (input: AiChapterInput) => {
  input.beforeRequest();
  return { characters: [], dialogue: [] };
};

test('external analysis without a book grant sends nothing and waits for a grant', async (t) => {
  const { db, book, settings, adminId } = fixture([external('cloud')], [{ account_id: 'cloud', model_id: 'model' }]);
  let sent = 0;
  const jobs = new AiJobs(db, settings, {
    async analyzeChapter(input) { sent++; return emptyChapter(input); },
  });
  t.after(() => { jobs.close(); db.close(); });

  assert.deepEqual(settings.getBookPolicy(book.id).allowed_account_ids, []);
  assert.throws(() => jobs.start(book.id, adminId), { code: 'external_transfer_denied', status: 403 });
  const queued = jobs.enqueueAutomatic(book.id, adminId)!;
  assert.equal(queued.status, 'queued');
  assert.equal(queued.error, 'external_transfer_denied');
  await delay(30);
  assert.equal(sent, 0);
  assert.equal(jobs.get(queued.id)?.status, 'queued');

  settings.setBookPolicy(book.id, { allowed_account_ids: ['cloud'] });
  jobs.modelSelectionChanged();
  const ready = await waitFor(jobs, queued.id, 'ready');
  assert.equal(ready.accountId, 'cloud');
  assert.ok(sent > 0);
});

test('the model pool skips ungranted external accounts and uses the granted one', async (t) => {
  const { db, book, settings, adminId } = fixture(
    [external('first'), external('second')],
    [{ account_id: 'first', model_id: 'model' }, { account_id: 'second', model_id: 'model' }],
  );
  const used: string[] = [];
  const jobs = new AiJobs(db, settings, {
    async analyzeChapter(input) { used.push(input.model.accountId); return emptyChapter(input); },
  });
  t.after(() => { jobs.close(); db.close(); });
  settings.setBookPolicy(book.id, { allowed_account_ids: ['second'] });
  const ready = await waitFor(jobs, jobs.start(book.id, adminId).id, 'ready');
  assert.equal(ready.accountId, 'second');
  assert.ok(used.length > 0 && used.every((account) => account === 'second'));
});

test('a local account needs no book grant', async (t) => {
  const { db, book, settings, adminId } = fixture([local], [{ account_id: 'local', model_id: 'model' }]);
  const jobs = new AiJobs(db, settings, { analyzeChapter: emptyChapter });
  t.after(() => { jobs.close(); db.close(); });
  assert.equal((await waitFor(jobs, jobs.start(book.id, adminId).id, 'ready')).accountId, 'local');
});

test('revoking the grant mid-job fences the next request', async (t) => {
  const { db, book, settings, adminId } = fixture([external('cloud')], [{ account_id: 'cloud', model_id: 'model' }]);
  settings.setBookPolicy(book.id, { allowed_account_ids: ['cloud'] });
  let sent = 0;
  const jobs = new AiJobs(db, settings, {
    async analyzeChapter(input) {
      input.beforeRequest();
      sent++;
      settings.setBookPolicy(book.id, { allowed_account_ids: [] });
      input.beforeRequest();
      assert.fail('revoked grant must fence the next request');
    },
  });
  t.after(() => { jobs.close(); db.close(); });
  const failed = await waitFor(jobs, jobs.start(book.id, adminId).id, 'failed');
  assert.equal(failed.error, 'external_transfer_denied');
  assert.equal(sent, 1);
});

test('reading jobs refuse to start without a grant for an external account', async (t) => {
  const { db, book, settings, adminId } = fixture([external('cloud')], [{ account_id: 'cloud', model_id: 'model' }]);
  const jobs = new AiJobs(db, settings, { analyzeChapter: emptyChapter, autoStart: false });
  t.after(() => { jobs.close(); db.close(); });
  assert.throws(() => jobs.readingJobs.start(book.id, adminId, 1, 1),
    { code: 'external_transfer_denied', status: 403 });
});

test('cast suggestions stay on metadata until the book is granted to the external account', async (t) => {
  const { db, book, settings } = fixture([external('cloud')], [{ account_id: 'cloud', model_id: 'model' }]);
  initAiUsage(db);
  const suggestions = new CastSuggestions(db, settings);
  t.after(() => { suggestions.close(); db.close(); });
  const data = {
    book_id: book.id, content_version: 1, analysis_revision_id: 'revision', cast_revision_id: 'cast',
    ready: true, reason: null, analyzed_chapters: [1], chapter_results: [],
    characters: [{ id: 'role', name: 'Yan', gender: 'male', age: 'child', aliases: [], personality: [], evidence: [], confidence: null }],
    voice_options: [{ id: 'man', label: 'Man', kind: 'voice', language: 'zh-CN', gender: 'male' }],
    published: null,
  } as unknown as BookCastAdminDto;
  let fetched = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    fetched++;
    return Response.json({ choices: [{ message: { content: JSON.stringify({ assignments: [] }) } }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
  });

  const denied = suggestions.get(data, true);
  assert.equal(denied.source, 'metadata');
  assert.equal(denied.pending, false);
  await delay(20);
  assert.equal(fetched, 0);

  settings.setBookPolicy(book.id, { allowed_account_ids: ['cloud'] });
  const allowed = suggestions.get(data, true);
  assert.equal(allowed.pending, true);
  for (let i = 0; i < 100 && fetched === 0; i++) await delay(5);
  assert.equal(fetched, 1);
});

test('an AI egress grant does not widen reader ACL', (t) => {
  const { db, book, settings } = fixture([external('cloud')], [{ account_id: 'cloud', model_id: 'model' }]);
  t.after(() => db.close());
  settings.setBookPolicy(book.id, { allowed_account_ids: ['cloud'] });
  const guest = findUserByUsername(db, 'guest')!;
  assert.equal(canRead(guest, getBook(db, book.id)!), false);
});
