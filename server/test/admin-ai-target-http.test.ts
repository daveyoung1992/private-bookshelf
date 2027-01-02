import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createBook } from '../src/admin.ts';
import { auth, jsonBody, startTestServer } from './helpers.ts';
import { checkJson, operationBody } from './openapi.ts';

const jobs = '/api/admin/ai/jobs';

test('targeted HTTP analysis pins the directory, counts only requested chapters and preserves explicit whole-book writes', async t => {
  const pass = randomUUID();
  const base = 'http://127.0.0.1:55149/v1';
  const chapters: string[] = [];
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url: string | URL, init: RequestInit) => {
    if (String(url) !== `${base}/chat/completions`) return fetch(url, init);
    const prompt = JSON.parse(JSON.parse(String(init.body)).messages.at(-1).content);
    if (prompt.passages) chapters.push(prompt.title);
    const result = { characters: [], dialogue: [] };
    return Response.json({ choices: [{ message: { content: JSON.stringify(result) } }] });
  });
  const app = await startTestServer({ [['PBS_ADMIN', 'PASS' + 'WORD'].join('_')]: pass,
    PBS_AI_ACCOUNTS: JSON.stringify([{ id: 'local', label: 'Fixture', base_url: base, local: true,
      models: [{ id: 'fixture', label: 'Fixture', structured: true }] }]) });
  t.after(() => app.close());
  const admin = await app.login('admin', pass);
  const book = createBook(app.db, { title: '章节范围', chapters: Array.from({ length: 1000 }, (_, i) => ({ title: `第${i + 1}章`, text: '清晨。' })) });
  const book_id = book.id;
  const directory = await app.request(`/api/admin/tts/books/${book_id}/audio?page=1`, auth(admin));
  assert.equal(directory.status, 200);
  const { analysis_base } = await directory.json();
  assert.ok(analysis_base);
  const target = { book_id, analysis_base, ranges: [{ start: 500, end: 500 }] };
  const body = { target, mode: 'missing', request_id: randomUUID() };
  const post = async (input: unknown, status: number) => {
    const response = await app.request(jobs, auth(admin, jsonBody(input)));
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    checkJson('POST', jobs, result, status);
    return result;
  };
  const wait = async (id: string, status = 'ready') => {
    for (let i = 0; i < 300; i++) {
      const response = await app.request(`${jobs}/${id}?view=status`, auth(admin));
      const data = await response.json();
      assert.equal(response.status, 200);
      if (data.job.status === status) return data.job;
      assert.notEqual(data.job.status, 'failed', data.job.error);
      await delay(20);
    }
    assert.fail('analysis timed out');
  };
  const { validate } = operationBody('POST', jobs);
  for (const invalid of [{ ...body, book_id }, { ...body, analysis_base }, { book_id, ranges: target.ranges },
    { book_id, mode: 'missing' }, { book_id, request_id: body.request_id }, { book_id, analysis_base: null },
    { ...body, target: null }, { ...body, target: { ...target, start: 1 } }, { ...body, target: { ...target, analysis_base: ' ' } },
    { ...body, target: { book_id, ranges: target.ranges } }, { target }, { ...body, mode: 'all' }, { ...body, request_id: 'bad' },
    ...[undefined, [], [null], [{ start: 0, end: 1 }], [{ start: 1, end: 2.5 }], [{ start: 1, end: 1, extra: true }],
      [{ start: 1, end: 2 ** 53 }]].map(ranges => ({ ...body, target: { ...target, ranges } }))]) {
    assert.equal(validate!(JSON.parse(JSON.stringify(invalid))), false);
    await post(invalid, 400);
  }
  for (const range of [{ start: 5, end: 3 }, { start: 999, end: 1001 }]) {
    await post({ ...body, target: { ...target, ranges: [...target.ranges, range] } }, 400);
  }
  for (const stale of [{ book_id, analysis_base: '1:changed' }, { ...body, target: { ...target, analysis_base: '1:changed' } }]) {
    assert.equal((await post(stale, 409)).code, 'book_changed');
  }
  assert.equal(app.db.prepare('SELECT 1 FROM ai_analysis_jobs WHERE book_id=?').get(book_id), undefined);
  assert.equal(app.db.prepare("SELECT 1 FROM audit_log WHERE action='admin.ai.job.start'").get(), undefined);
  assert.equal((await app.request('/api/admin/ai/settings', auth(admin, jsonBody({ account_id: 'local', model_id: 'fixture' }, { method: 'PUT' })))).status, 200);
  checkJson('POST', jobs, body);
  const { job } = await post(body, 202);
  assert.equal(job.targeted, true);
  assert.equal(job.mode, 'missing');
  assert.deepEqual(job.ranges, target.ranges);
  assert.equal((await post(body, 202)).job.id, job.id);
  assert.equal((await post({ ...body, mode: 'rebuild' }, 409)).code, 'request_conflict');
  const done = await wait(job.id);
  assert.deepEqual([done.completedChapters, done.totalChapters, done.reusedChapters], [1, 1, 0]);
  const reused = (await post({ ...body, request_id: randomUUID() }, 202)).job;
  assert.notEqual(reused.id, job.id);
  assert.deepEqual([reused.status, reused.completedChapters, reused.reusedChapters], ['ready', 1, 1]);
  const rebuild = (await post({ ...body, mode: 'rebuild', request_id: randomUUID() }, 202)).job;
  assert.equal((await wait(rebuild.id)).reusedChapters, 0);
  assert.deepEqual(chapters, ['第500章', '第500章']);
  const inventory = await app.request(`/api/admin/books/${book_id}/analysis-inventory`, auth(admin));
  assert.deepEqual((await inventory.json()).ready, [500]);
  for (const table of ['tts_reprocess_jobs', 'audio_jobs', 'managed_tts_attempts']) {
    assert.equal(app.db.prepare(`SELECT count(*) n FROM ${table} WHERE book_id=?`).get(book_id)!.n, 0);
  }
  const legacy = createBook(app.db, { title: '旧全书接口', chapters: [{ title: '开篇', text: '清晨。' }] });
  checkJson('POST', jobs, { book_id: legacy.id });
  const whole = (await post({ book_id: legacy.id }, 202)).job;
  assert.equal(whole.targeted, false);
  assert.equal((await wait(whole.id)).totalChapters, 1);
  assert.equal(app.db.prepare("SELECT count(*) n FROM audit_log WHERE action='admin.ai.job.start' AND target=?").get(whole.id)!.n, 1);

  const published = await app.request(`${jobs}/${whole.id}/result`, auth(admin, jsonBody({ publish: true, patch: {} }, { method: 'PUT' })));
  assert.equal(published.status, 200);
  const { revision } = await published.json();
  const actionPath = `${jobs}/{jobId}/action`;
  for (const action of ['discard', 'adopt']) {
    const input = { target: { book_id: legacy.id, analysis_base: `${legacy.contentVersion}:${legacy.contentHash}`,
      ranges: [{ start: 1, end: 1 }] }, mode: 'rebuild', request_id: randomUUID() };
    const pending = await wait((await post(input, 202)).job.id, 'failed');
    assert.equal(pending.error, 'revision_conflict');
    assert.equal(pending.review.ordinal, 1);
    assert.equal(pending.review.revisionId, revision.id);
    const candidate = await app.request(`${jobs}/${pending.id}?view=page`, auth(admin));
    assert.equal(candidate.status, 200);
    assert.equal((await candidate.json()).chapters[0].ordinal, pending.review.ordinal);
    const history = await (await app.request(`/api/admin/tasks?view=history&book_id=${legacy.id}`, auth(admin))).json();
    checkJson('GET', '/api/admin/tasks', history, 200);
    assert.equal(history.tasks.find((task: { job_id: string }) => task.job_id === pending.id)?.reason, 'revision_conflict');
    const { resultId, revisionId } = pending.review;
    const decision = { action, resultId, revisionId };
    const url = `${jobs}/${pending.id}/action`;
    const send = (body: object) => app.request(url, auth(admin, jsonBody(body)));
    const { validate } = operationBody('POST', actionPath);
    for (const invalid of [{ action }, { ...decision, resultId: 0 }, { ...decision, resultId: 1.5 },
      { ...decision, revisionId: ' ' }, { ...decision, ordinal: 1 }]) {
      assert.equal(validate!(invalid), false);
      assert.equal((await send(invalid)).status, 400);
    }
    assert.equal((await send({ action: 'retry' })).status, 409);
    assert.equal((await send({ ...decision, resultId: resultId + 1 })).status, 409);
    assert.equal((await send({ ...decision, revisionId: randomUUID() })).status, 409);
    const before = chapters.length;
    checkJson('POST', actionPath, decision);
    const response = await send(decision);
    assert.equal(response.status, 200);
    const resolved = await response.json();
    checkJson('POST', actionPath, resolved, 200);
    assert.equal(resolved.job.status, action === 'adopt' ? 'ready' : 'canceled');
    assert.equal(resolved.job.review, undefined);
    assert.equal((await send(decision)).status, 409);
    assert.equal(chapters.length, before);
    assert.equal(app.db.prepare('SELECT count(*) n FROM audit_log WHERE action=? AND target=?').get(`admin.ai.job.${action}`, pending.id)!.n, 1);
  }
});
