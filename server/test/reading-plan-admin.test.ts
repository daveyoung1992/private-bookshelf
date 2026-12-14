import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { createBook } from '../src/admin.ts';
import { auth, jsonBody, startTestServer } from './helpers.ts';
import { buildSineWav } from '../src/tts/wav.ts';

const adminKey = ['PBS_ADMIN', 'PASSWORD'].join('_');

test('plan-only publication fences old diffs, permits rollback, and preserves chapter authorization', async (t) => {
  const app = await startTestServer({ [adminKey]: 'local-review-fixture' });
  t.after(() => app.close());
  const token = await app.login('admin', 'local-review-fixture');
  const book = createBook(app.db, {
    title: 'Review',
    language: 'zh-CN',
    chapters: [{ title: '章', text: '曾牛曾经来过。' }],
  });
  const path = `/api/admin/tts/books/${book.id}/reading-plan`;
  const current = async () =>
    (await app.request(`${path}?chapter_ordinal=1`, auth(token))).json() as Promise<Record<string, any>>;
  const send = (tail: string, body: object) =>
    app.request(`${path}/${tail}`, auth(token, jsonBody(body, { method: tail === 'annotations' ? 'PUT' : 'POST' })));
  const { content_version, content_hash, analysis_revision_id, cast_revision_id, dictionary_revision_id } =
    await current();
  const base = { content_version, content_hash, analysis_revision_id, cast_revision_id, dictionary_revision_id };
  const prepare = async (draft_id: string | null) => {
    const response = await send('diff', { ...base, draft_id, start: 1, end: 1, purpose: 'migrate' });
    assert.equal(response.status, 200);
    return ((await response.json()) as { diff_id: string }).diff_id;
  };
  const apply = (diff_id: string, request_id = randomUUID()) => send('apply', { diff_id, request_id, confirm: true });
  assert.equal((await apply(await prepare(null))).status, 200);
  const initial = await current();
  const stale = await prepare(null);
  const op = {
    scope: 'occurrence',
    op: 'set',
    source: 'text',
    chapter_ordinal: 1,
    start: 0,
    end: 1,
    original: '曾',
    pinyin: ['zeng1'],
    replacement: '增',
  };
  const save = () => send('annotations', { ...base, expected_draft_id: null, operations: [op] });
  const saved = await save();
  assert.equal(saved.status, 200);
  assert.equal((await save()).status, 409);
  assert.equal((await apply(stale)).status, 409);
  const id = await prepare(((await saved.json()) as { draft_id: string }).draft_id);
  const command = randomUUID();
  assert.equal((await apply(id, command)).status, 200);
  const updated = await current();
  assert.equal(updated.generation, initial.generation + 1);
  assert.equal(updated.rollback.plan_revision_id, initial.plan_revision_id);
  assert.equal((await apply(id, command)).status, 200);
  assert.equal((await current()).generation, updated.generation);
  assert.equal((await apply(stale, command)).status, 409);
  const rollback = {
    ...base,
    ...updated.rollback,
    expected_generation: updated.generation,
    chapter_ordinal: 1,
    request_id: randomUUID(),
    confirm: true,
  };
  assert.equal((await send('rollback', rollback)).status, 200);
  assert.equal((await send('rollback', { ...rollback, request_id: randomUUID() })).status, 409);
  assert.equal((await current()).plan_revision_id, initial.plan_revision_id);
  assert.equal(app.db.prepare('SELECT count(*) n FROM managed_tts_attempts').get()?.n, 0);
  assert.deepEqual(app.db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('reading-only job reports progress, previews one annotated anchor and never edits source', async (t) => {
  const spoken: string[] = [];
  let aiCalls = 0;
  const upstream = createServer(async (req, res) => {
    const parts: Buffer[] = [];
    for await (const part of req) parts.push(part as Buffer);
    if (req.url === '/v1/chat/completions') {
      aiCalls++;
      const reading = {
        breaks: [],
        pronunciations: [
          { source: 'text', passage: 1, quote: '曾', occurrence: 1, pinyin: ['zeng1'], replacement: null },
        ],
      };
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ reading }) } }] }));
    } else {
      spoken.push(JSON.parse(Buffer.concat(parts).toString('utf8')).text);
      res
        .writeHead(200, { 'content-type': 'audio/wav' })
        .end(buildSineWav({ sampleRate: 24000, durationMs: 100, frequencyHz: 440 }));
    }
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => new Promise<void>((resolve) => upstream.close(() => resolve())));
  const url = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
  const app = await startTestServer({
    [adminKey]: 'local-review-supplement',
    PBS_AI_ACCOUNTS: JSON.stringify([
      {
        id: 'local',
        label: 'Local',
        local: true,
        base_url: `${url}/v1`,
        models: [{ id: 'model', label: 'Model', structured: true }],
      },
    ]),
    PBS_TTS_ACCOUNTS: JSON.stringify([
      {
        id: 'speech',
        label: 'Speech',
        provider: 'qwen',
        base_url: url,
        local: true,
        voices: [{ id: 'reader', provider_voice_id: 'sample', label: 'Reader', language: 'zh-CN', gender: 'neutral' }],
      },
    ]),
  });
  t.after(() => app.close());
  const token = await app.login('admin', 'local-review-supplement');
  const text = '曾牛曾经来过。';
  const book = createBook(app.db, { title: '朗读补分析', language: 'zh-CN', chapters: [{ title: '第一章', text }] });
  const path = `/api/admin/tts/books/${book.id}/reading-plan`;
  const get = async (url: string) => (await app.request(url, auth(token))).json() as Promise<Record<string, any>>;
  const post = (tail: string, body: object) => app.request(`${path}/${tail}`, auth(token, jsonBody(body)));
  await app.request(
    '/api/admin/ai/settings',
    auth(token, jsonBody({ account_id: 'local', model_id: 'model' }, { method: 'PUT' })),
  );
  const { content_version, content_hash, analysis_revision_id, cast_revision_id, dictionary_revision_id } =
    await get(path);
  const base = { content_version, content_hash, analysis_revision_id, cast_revision_id, dictionary_revision_id };
  const request = { ...base, start: 1, end: 1, request_id: randomUUID() };
  const job = await post('analyze', request);
  assert.equal(job.status, 202, await job.clone().text());
  const { job_id } = (await job.json()) as { job_id: string };
  assert.deepEqual(await (await post('analyze', request)).json(), { job_id });
  for (let i = 0; i < 100; i++) {
    if ((await get(`${path}/jobs/${job_id}`)).status === 'ready') break;
    await delay(20);
  }
  const record = await get(`${path}/jobs/${job_id}`);
  assert.equal(record.status, 'ready', JSON.stringify(record));
  assert.equal(aiCalls, 1);
  const tasks = await get('/api/admin/tasks?category=ai');
  assert.ok(
    tasks.tasks.some(
      (r: { job_id: string; operation: string }) => r.job_id === job_id && r.operation === 'reading_analysis',
    ),
  );
  const page = await get(path);
  const part = page.parts.find((p: { source: string }) => p.source === 'text');
  assert.equal(part.text, text);
  assert.deepEqual(part.pronunciations[0].pinyin, ['zeng1']);
  const preview = { ...base, chapter_ordinal: 1, draft_id: null, position: part.position, voice_id: 'reader' };
  assert.equal((await post('audition', { ...preview, text: 'injected' })).status, 400);
  const result = await post('audition', preview);
  assert.equal(result.status, 200);
  await result.arrayBuffer();
  assert.deepEqual(spoken, ['增牛曾经来过。']);
  assert.equal(app.db.prepare('SELECT text FROM chapters WHERE book_id=?').get(book.id)?.text, text);
  assert.equal(app.db.prepare('SELECT count(*) n FROM shared_audio_segments').get()?.n, 0);
  assert.equal(app.db.prepare('SELECT count(*) n FROM ai_analysis_jobs').get()?.n, 0);
});
