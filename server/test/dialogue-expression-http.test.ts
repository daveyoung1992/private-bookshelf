import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createBook } from '../src/admin.ts';
import { buildSineWav } from '../src/tts/wav.ts';
import { auth, jsonBody, startTestServer } from './helpers.ts';

const quote = '灯灭了！';
const text = `“${quote}”小宁压低声音。`;
const target = { source: 'text', passage: 1, occurrence: 1, quote };
const analysis = {
  characters: [{ name: '小宁', evidence: [{ passage: 1, quote: '小宁' }] }],
  dialogue: [{ ...target, character_name: '小宁' }],
  reading: { breaks: [], pronunciations: [], expressions: [{ ...target, expression: { volume: 'soft', emotion: 'excited' },
    evidence: [{ ...target, region: 'text', quote: '压低声音' }] }] },
};

test('post-dialogue evidence reaches audition, fixed live and stored cast parts, but never changes the source', async t => {
  const calls: string[] = [];
  const wav = buildSineWav({ sampleRate: 24000, durationMs: 150, frequencyHz: 440 });
  const originalFetch = globalThis.fetch;
  const aiHost = 'http://127.0.0.1:55037';
  t.mock.method(globalThis, 'fetch', async (url: string | URL, options: RequestInit) => {
    if (String(url) === `${aiHost}/v1/chat/completions`) {
      return Response.json({ choices: [{ message: { content: JSON.stringify(analysis) } }] });
    }
    if (String(url) === 'https://api.fish.audio/v1/tts') {
      calls.push(JSON.parse(String(options.body)).text);
      return new Response(Uint8Array.from(wav), { headers: { 'Content-Type': 'audio/wav' } });
    }
    assert.equal(new URL(url).hostname, '127.0.0.1');
    return originalFetch(url, options);
  });
  const pass = randomUUID();
  const app = await startTestServer({
    [['PBS_ADMIN', 'PASS' + 'WORD'].join('_')]: pass,
    PBS_AUDIO_MIN_FREE_BYTES: '0', PBS_AUDIO_MAX_BYTES: '16777216',
    PBS_AI_ACCOUNTS: JSON.stringify([{ id: 'local', label: 'Fixture', local: true, base_url: `${aiHost}/v1`,
      models: [{ id: 'model', label: 'Local', structured: true }] }]),
    TTS_FIXTURE_KEY: randomUUID(),
    PBS_TTS_ACCOUNTS: JSON.stringify([{ id: 'fish', label: 'Fish', provider: 'fish', local: false,
      api_key_env: 'TTS_FIXTURE_KEY', allow_storage: true, voices: ['narrator', 'dialogue'].map(id => ({
        id, label: id, language: 'zh-CN', gender: 'female', provider_voice_id: id,
      })) }]),
  });
  t.after(() => app.close());
  const token = await app.login('admin', pass);
  const book = createBook(app.db, { title: '表达测试', language: 'zh-CN', chapters: [{ title: '灯', text }] });
  const call = (url: string, data?: unknown, method = 'POST') => app.request(url,
    auth(token, data ? jsonBody(data, { method }) : {}));
  const json = async (url: string, data?: unknown, method?: string) => {
    const res = await call(url, data, method);
    const result = await res.json() as Record<string, any>;
    assert.ok(res.ok, `${url} ${res.status} ${JSON.stringify(result)}`);
    return result;
  };
  await json('/api/admin/ai/settings', { account_id: 'local', model_id: 'model' }, 'PUT');
  const { job } = await json('/api/admin/ai/jobs', { book_id: book.id });
  const jobPath = `/api/admin/ai/jobs/${job.id}`;
  for (let i = 0; i < 200; i++) {
    const state = (await json(jobPath)).job;
    if (state.status === 'ready') break;
    assert.notEqual(state.status, 'failed', state.error);
    await delay(10);
  }
  const { revision } = await json(`${jobPath}/result`, { publish: true, patch: {} }, 'PUT');
  const character_id = app.bookCast.getAdmin(book.id).characters[0]!.id;
  const cast = app.bookCast.saveDraft(book.id, { analysis_revision_id: revision.id, content_version: 1,
    narration_voice_id: 'narrator', fallback: 'sentence', assignments: [{ character_id, voice_id: 'dialogue' }] }, { publish: true });
  const path = `/api/admin/tts/books/${book.id}/reading-plan`;
  const page = await json(path);
  const part = page.parts.find((p: { character_id: string }) => p.character_id === character_id);
  assert.deepEqual(part.expression, { volume: 'soft', emotion: 'excited' });
  assert.deepEqual(part.expressionEvidenceText, ['压低声音']);
  const { content_version, content_hash, analysis_revision_id, cast_revision_id, dictionary_revision_id } = page;
  const base = { content_version, content_hash, analysis_revision_id, cast_revision_id, dictionary_revision_id };
  assert.match(page.review_digest, /^[a-f0-9]{64}$/);
  const audition = { ...base, review_digest: page.review_digest, draft_id: null, chapter_ordinal: 1, position: part.position, voice_id: 'dialogue' };
  assert.equal((await call(`${path}/audition`, { ...audition, review_digest: 'old' })).status, 409);
  assert.equal(calls.length, 0);
  for (const natural of [true, false]) {
    const res = await call(`${path}/audition`, { ...audition, natural });
    assert.equal(res.status, 200);
    assert.deepEqual(JSON.parse(res.headers.get('x-pbs-expression')!), natural ? {} : { volume: 'soft' });
    assert.equal(res.headers.get('x-pbs-expression-reason'), natural ? null : 'quiet_priority');
    await res.arrayBuffer();
  }
  assert.equal(calls[0], part.text);
  assert.ok(calls[1]!.includes('<soft>') && calls[1]!.includes('灯灭了。'));
  assert.ok(!calls[1]!.includes('！') && part.text.includes(quote));
  const api = `/api/books/${book.id}/book-cast`;
  const scope = { content_version, playback_id: randomUUID(), chapter_ordinal: 1, source: 'text', start: 0, end: text.length };
  const plan = await json(`${api}/plan`, { ...scope, plan_protocol: 1 });
  const { plan_revision_id, manifest_id } = plan;
  const anchor = { ...scope, start: part.start, end: part.end, cast_revision_id: cast.cast_revision_id,
    plan_revision_id, manifest_id, sentence_start: part.start, rate: 1 };
  for (const expected of ['live', 'shared']) {
    const res = await call(`${api}/speak`, anchor);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-pbs-audio-source'), expected);
    await res.arrayBuffer();
  }
  assert.equal(calls[2], calls[1]);
  assert.equal(calls.length, 3);
  const operation = { op: 'set', scope: 'expression', source: 'text', chapter_ordinal: 1,
    start: part.start, end: part.end, original: part.text, expression: {} };
  const save = (op: object, expected_draft_id: string | null = null) => json(`${path}/annotations`,
    { ...base, expected_draft_id, operations: [op] }, 'PUT');
  for (const invalid of [
    { ...operation, expression: { delivery: '[shouting]' } },
    { ...operation, expression: { instruction: 'bad' } },
    { ...operation, original: '不是原文' },
    { ...operation, source: 'heading' },
    { ...operation, start: 0, end: text.length, original: text },
  ]) {
    const rejected = await call(`${path}/annotations`, { ...base, expected_draft_id: null, operations: [invalid] }, 'PUT');
    assert.equal(rejected.status, 400);
  }
  assert.equal((await call(`${path}/audition`, { ...audition, natural: 'yes' })).status, 400);
  const { draft_id } = await save(operation);
  assert.equal((await call(`${path}/audition`, audition)).status, 409);
  const manual = (await json(path)).parts[part.position];
  assert.equal(manual.expressionOrigin, 'manual');
  assert.deepEqual(manual.expression ?? {}, {});
  await save({ ...operation, op: 'remove' }, draft_id);
  assert.deepEqual((await json(path)).parts[part.position].expression, part.expression);
  assert.equal(app.db.prepare('SELECT text FROM chapters WHERE book_id=?').get(book.id)?.text, text);
  assert.equal(calls.length, 3);
  const single = { ...scope, content_version: `v1:${book.contentHash}`, playback_id: randomUUID(),
    voice_id: 'dialogue', mode: 'buffered' };
  const singlePlan = await json(`/api/books/${book.id}/speech-plan`, single);
  const res = await call('/api/tts/speak', {
    book_id: book.id, content_version: single.content_version, voice_id: single.voice_id,
    chapter_ordinal: 1, source: 'text', start: part.start, end: part.end,
    playback_id: single.playback_id, plan_revision_id: singlePlan.plan_revision_id, rate: 1,
  });
  assert.equal(res.status, 200);
  await res.arrayBuffer();
  assert.equal(calls.at(-1), part.text, 'single-voice reading must not apply cast expression');
});
