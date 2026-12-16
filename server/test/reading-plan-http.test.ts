import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { createBook, createUser, parseUserInput } from '../src/admin.ts';
import { ManagedTtsRouter, ManagedTtsRoutingError } from '../src/tts/managed-router.ts';
import { listTtsAttemptUsage } from '../src/tts/usage.ts';
import { buildSineWav } from '../src/tts/wav.ts';
import { auth, jsonBody, startTestServer } from './helpers.ts';

const passField = ['pass', 'word'].join('');
const adminKey = ['PBS_ADMIN', passField.toUpperCase()].join('_');
const sentence = '我看到你说的那个广告牌了。';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function json(response: Response, status = 200) {
  assert.equal(response.status, status, await response.clone().text());
  return response.json() as Promise<Record<string, any>>;
}

async function errorCode(response: Response, status: number, code: string) {
  const body = await json(response, status);
  assert.equal(body.code, code, JSON.stringify(body));
  return body;
}

async function waitUntil<T>(read: () => Promise<T>, ready: (value: T) => boolean): Promise<T> {
  for (let attempt = 0; attempt < 200; attempt++) {
    const value = await read();
    if (ready(value)) return value;
    await delay(15);
  }
  throw new Error('test job did not reach its expected state');
}

test('capabilities and single speech plans keep the n=235 sentence whole', async (t) => {
  const passphrase = 'local-reading-plan-single';
  const app = await startTestServer({ [adminKey]: passphrase });
  t.after(() => app.close());
  createUser(app.db, parseUserInput({ username: 'plan-reader', [passField]: passphrase, access_scope: 'all' }, true));
  const [admin, reader] = await Promise.all([app.login('admin', passphrase), app.login('plan-reader', passphrase)]);

  const sentenceAt235 = '甲'.repeat(234) + '。' + sentence;
  const supplementary = '𠀀'.repeat(121);
  const unreadable = '—— ……';
  const book = createBook(app.db, {
    title: 'Reading plan boundaries',
    language: 'zh-CN',
    chapters: [
      { title: '第一章', text: sentenceAt235 },
      { title: '第二章', text: supplementary },
      { title: '第三章', text: unreadable },
    ],
  });
  const version = `v${book.contentVersion ?? 1}:${book.contentHash}`;
  const playbackId = randomUUID();
  const plan = (body: Record<string, unknown>) =>
    app.request(`/api/books/${book.id}/speech-plan`, auth(reader, jsonBody(body)));
  const base = {
    content_version: version,
    playback_id: playbackId,
    chapter_ordinal: 1,
    source: 'text',
    voice_id: 'zh-female-1',
    mode: 'buffered',
  };

  const capabilities = await (await app.request('/api/capabilities')).json() as Record<string, any>;
  assert.equal(capabilities.capabilities.reading_plan_v1, true, 'GET /api/capabilities must advertise reading_plan_v1');
  assert.equal(capabilities.capabilities.anchor_speech, true, 'reading_plan_v1 must not remove anchor_speech');

  const first = await json(await plan({ ...base, start: 0, end: sentenceAt235.length }));
  assert.equal(first.content_version, version);
  assert.equal(first.chapter_ordinal, 1);
  assert.equal(first.source, 'text');
  assert.match(first.plan_revision_id, uuid);
  assert.equal(first.next_offset, null);
  assert.deepEqual(first.parts, [{ start: 0, end: 235 }, { start: 235, end: 248 }],
    'the sentence at n=235 must not be split at the old 240-unit provider limit');
  for (const part of first.parts) assert.deepEqual(Object.keys(part).sort(), ['end', 'start']);

  const continued = await json(await plan({ ...base, start: 235, end: sentenceAt235.length,
    plan_revision_id: first.plan_revision_id }));
  assert.equal(continued.plan_revision_id, first.plan_revision_id);
  assert.deepEqual(continued.parts, [{ start: 235, end: 248 }]);
  assert.equal(continued.next_offset, null);

  const expiryPlayback = randomUUID();
  const expiryPlan = await json(await plan({ ...base, playback_id: expiryPlayback, start: 0, end: sentenceAt235.length }));
  assert.equal(expiryPlan.plan_revision_id, first.plan_revision_id);

  assert.equal(supplementary.length, 242);
  assert.equal([...supplementary].length, 121);
  const wide = await json(await plan({ ...base, chapter_ordinal: 2, start: 0, end: supplementary.length }));
  assert.deepEqual(wide.parts, [{ start: 0, end: 242 }],
    '121 supplementary characters are 121 code points and must not be cut at 240 UTF-16 units');

  const empty = await json(await plan({ ...base, chapter_ordinal: 3, start: 0, end: unreadable.length }));
  assert.deepEqual(empty.parts, []);
  assert.equal(empty.next_offset, null);

  assert.equal((await plan({ ...base, start: 5, end: 5 })).status, 400);
  assert.equal((await plan({ ...base, start: 0, end: sentenceAt235.length + 1 })).status, 400);
  assert.equal((await plan({ ...base, start: 0, end: sentenceAt235.length, text: '客户端正文' })).status, 400);
  assert.equal((await plan({ ...base, start: 0, end: sentenceAt235.length, playback_id: 'not-a-uuid' })).status, 400);
  assert.equal((await plan({ ...base, start: 0, end: sentenceAt235.length, mode: 'stream' })).status, 400);

  await errorCode(await plan({ ...base, start: 235, end: sentenceAt235.length,
    plan_revision_id: randomUUID() }), 409, 'plan_changed');

  const staleVersion = await plan({ ...base, content_version: 'v99:stale', start: 0, end: sentenceAt235.length });
  assert.equal(staleVersion.status, 409);
  assert.equal((await staleVersion.json() as Record<string, any>).error, 'book content version changed');

  const replacement = '结尾也完整。';
  await json(await app.request(`/api/admin/books/${book.id}`, auth(admin, jsonBody({
    chapters: [{ title: '第一章', text: replacement }],
  }, { method: 'PUT' }))));
  const updated = app.db.prepare('SELECT content_hash, content_version FROM books WHERE id = ?')
    .get(book.id) as { content_hash: string; content_version: number };
  const updatedVersion = `v${updated.content_version}:${updated.content_hash}`;
  assert.notEqual(updatedVersion, version);

  const expired = await plan({ ...base, playback_id: expiryPlayback, content_version: updatedVersion,
    start: 0, end: replacement.length, plan_revision_id: expiryPlan.plan_revision_id });
  assert.equal(expired.status, 409);
  assert.equal((await expired.json() as Record<string, any>).code, 'plan_changed',
    'a revision bound before the content change must not be reused');
  const fresh = await json(await plan({ ...base, playback_id: randomUUID(), content_version: updatedVersion,
    start: 0, end: replacement.length }));
  assert.match(fresh.plan_revision_id, uuid);
  assert.notEqual(fresh.plan_revision_id, first.plan_revision_id);
  assert.deepEqual(fresh.parts, [{ start: 0, end: replacement.length }]);
});

test('single-voice plans bind to the reader and chapter and legacy speech still works', async (t) => {
  const passphrase = 'local-reading-plan-auth';
  const app = await startTestServer({ [adminKey]: passphrase });
  t.after(() => app.close());
  const users = ['plan-owner', 'plan-other', 'plan-blocked'].map((username, index) => createUser(app.db, parseUserInput({
    username,
    [passField]: passphrase,
    access_scope: index === 2 ? 'selected' : 'all',
  }, true)));
  const [owner, other, blocked] = await Promise.all(users.map(({ username }) => app.login(username, passphrase)));

  const book = createBook(app.db, {
    title: 'Single plan authorization',
    language: 'zh-CN',
    chapters: [{ title: '第一章', text: '甲。乙。' }, { title: '第二章', text: '丙。' }],
  });
  const version = `v${book.contentVersion ?? 1}:${book.contentHash}`;
  const plan = (token: string, body: Record<string, unknown>) =>
    app.request(`/api/books/${book.id}/speech-plan`, auth(token, jsonBody(body)));
  const base = {
    content_version: version,
    playback_id: randomUUID(),
    chapter_ordinal: 1,
    source: 'text',
    voice_id: 'zh-female-1',
    mode: 'buffered' as const,
  };
  const ownerPlan = await json(await plan(owner, { ...base, start: 0, end: 4 }));
  assert.match(ownerPlan.plan_revision_id, uuid);
  assert.deepEqual(ownerPlan.parts, [{ start: 0, end: 2 }, { start: 2, end: 4 }]);

  const borrowed = await plan(other, { ...base, playback_id: randomUUID(), chapter_ordinal: 1,
    start: 0, end: 4, plan_revision_id: ownerPlan.plan_revision_id });
  await errorCode(borrowed, 409, 'plan_changed');

  const wrongChapter = await plan(owner, { ...base, chapter_ordinal: 2, start: 0, end: 2,
    plan_revision_id: ownerPlan.plan_revision_id });
  await errorCode(wrongChapter, 409, 'plan_changed');

  assert.equal((await plan(blocked, { ...base, start: 0, end: 4 })).status, 404);

  const speak = (body: Record<string, unknown>) =>
    app.request('/api/tts/speak', auth(owner, jsonBody(body)));
  const anchor = {
    book_id: book.id,
    content_version: version,
    voice_id: 'zh-female-1',
    chapter_ordinal: 1,
    source: 'text',
    start: 0,
    end: 2,
    playback_id: base.playback_id,
    plan_revision_id: ownerPlan.plan_revision_id,
  };
  const audio = await speak(anchor);
  assert.equal(audio.status, 200);
  assert.equal(Buffer.from(await audio.arrayBuffer()).toString('ascii', 0, 4), 'RIFF');
  assert.equal(listTtsAttemptUsage(app.db).summary.requests, 1);

  await errorCode(await speak({ ...anchor, plan_revision_id: randomUUID() }), 409, 'plan_changed');
  assert.equal(listTtsAttemptUsage(app.db).summary.requests, 1, 'a rejected revision must not synthesize');
  await errorCode(await speak({ ...anchor, plan_revision_id: undefined }), 400, 'invalid_anchor');
  await errorCode(await speak({ ...anchor, playback_id: undefined }), 400, 'invalid_anchor');
  assert.equal((await speak({ ...anchor, text: '正文' })).status, 400);
  assert.equal(listTtsAttemptUsage(app.db).summary.requests, 1);

  const legacy = await app.request('/api/tts/speak', auth(owner, jsonBody({
    book_id: book.id, voice_id: 'zh-female-1', text: '旧正文',
  })));
  assert.equal(legacy.status, 200);
  await legacy.arrayBuffer();
  assert.equal(listTtsAttemptUsage(app.db).summary.requests, 2, 'legacy text speech must keep working');
});

test('cast plan_protocol:1 returns plan and manifest identities and rejects forged writes', { timeout: 15_000 }, async (t) => {
  const wave = buildSineWav({ sampleRate: 24_000, durationMs: 90, frequencyHz: 440 });
  const ttsCalls: Array<{ speaker: string; text: string }> = [];
  const upstream = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    if (request.url === '/v1/chat/completions') {
      response.writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ choices: [{ message: { content: '{"characters":[],"dialogue":[]}' } }] }));
      return;
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { speaker: string; text: string };
    ttsCalls.push({ speaker: body.speaker, text: body.text });
    response.writeHead(200, { 'content-type': 'audio/wav' }).end(wave);
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => new Promise<void>((resolve) => upstream.close(() => resolve())));
  const base = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;

  const passphrase = 'local-reading-plan-cast';
  const origin = 'http://127.0.0.1:3001';
  const app = await startTestServer({
    [adminKey]: passphrase,
    PBS_CORS_ORIGINS: origin,
    PBS_AUDIO_MAX_BYTES: '16777216',
    PBS_AUDIO_MIN_FREE_BYTES: '0',
    PBS_AI_ACCOUNTS: JSON.stringify([{ id: 'ai', label: 'Local AI', base_url: `${base}/v1`, local: true,
      models: [{ id: 'model', label: 'Local model', structured: true }] }]),
    PBS_TTS_ACCOUNTS: JSON.stringify([{ id: 'tts', label: 'Local TTS', base_url: base, local: true,
      provider: 'qwen', allow_storage: true, max_parallel: 2,
      voices: [{ id: 'narrator', label: 'Narrator', gender: 'neutral', language: 'zh-CN', provider_voice_id: 'fixture' }] }]),
  });
  t.after(() => app.close());
  for (const username of ['cast-reader', 'cast-other', 'cast-blocked']) {
    createUser(app.db, parseUserInput({
      username, [passField]: passphrase, access_scope: username === 'cast-blocked' ? 'selected' : 'all',
    }, true));
  }
  const [admin, reader, other, blocked] = await Promise.all(['admin', 'cast-reader', 'cast-other', 'cast-blocked']
    .map((username) => app.login(username, passphrase)));

  const book = createBook(app.db, { title: 'Cast plan', language: 'zh-CN', chapters: [{ title: '第一章', text: sentence }] });
  const version = `v${book.contentVersion ?? 1}:${book.contentHash}`;
  const post = (path: string, token: string, data: unknown, method = 'POST') =>
    app.request(path, auth(token, jsonBody(data, { method })));

  await json(await post('/api/admin/ai/settings', admin, { account_id: 'ai', model_id: 'model' }, 'PUT'));
  const { job } = await json(await post('/api/admin/ai/jobs', admin, { book_id: book.id }), 202);
  await waitUntil(
    async () => json(await app.request(`/api/admin/ai/jobs/${job.id}`, auth(admin))),
    (data) => data.job.status === 'ready',
  );
  const { revision } = await json(await post(`/api/admin/ai/jobs/${job.id}/result`, admin,
    { publish: true, patch: {} }, 'PUT'));

  // Publish directly so this test does not race an unrelated background generation job.
  const cast = app.bookCast.saveDraft(book.id, {
    content_version: 1,
    analysis_revision_id: revision.id,
    narration_voice_id: 'narrator',
    fallback: 'sentence',
  }, { publish: true });
  assert.equal(typeof cast.cast_revision_id, 'string');

  const singlePlayback = randomUUID();
  const singlePlan = await json(await post(`/api/books/${book.id}/speech-plan`, reader, {
    content_version: version, playback_id: singlePlayback, chapter_ordinal: 1, source: 'text',
    start: 0, end: sentence.length, voice_id: 'narrator', mode: 'buffered',
  }));
  assert.match(singlePlan.plan_revision_id, uuid);

  const planPath = `/api/books/${book.id}/book-cast/plan`;
  const speakPath = `/api/books/${book.id}/book-cast/speak`;
  const availablePath = `/api/books/${book.id}/book-cast/available-audio`;
  const available = (input: Record<string, unknown>, token = reader) => app.request(availablePath, auth(token, {
    headers: { origin, 'X-PBS-Cast-Range': encodeURIComponent(JSON.stringify(input)) },
  }));
  const playback = randomUUID();
  const scope = {
    content_version: 1,
    chapter_ordinal: 1,
    source: 'text',
    start: 0,
    end: sentence.length,
    playback_id: playback,
  };
  const first = await json(await post(planPath, reader, { ...scope, plan_protocol: 1 }));
  assert.equal(first.plan_protocol, 1);
  assert.equal(first.book_id, book.id);
  assert.equal(first.content_version, 1);
  assert.equal(first.chapter_ordinal, 1);
  assert.equal(first.source, 'text');
  assert.equal(first.cast_revision_id, cast.cast_revision_id);
  assert.equal(first.cacheable, true);
  assert.match(first.plan_revision_id, uuid);
  assert.match(first.manifest_id, uuid, 'a cacheable cast chapter must expose its manifest identity');
  assert.deepEqual(first.parts.map(({ start, end }: { start: number; end: number }) => [start, end]), [[0, sentence.length]]);
  assert.equal(first.next_offset, null);

  assert.equal((await post(planPath, reader, { ...scope, plan_protocol: 2 })).status, 400);
  assert.equal((await post(planPath, reader, { ...scope, plan_protocol: 1, playback_id: undefined })).status, 400);
  await errorCode(await post(planPath, reader, { ...scope, playback_id: randomUUID(), plan_protocol: 1,
    plan_revision_id: randomUUID() }), 409, 'plan_changed');

  const continued = await json(await post(planPath, reader, { ...scope, plan_protocol: 1,
    plan_revision_id: first.plan_revision_id, manifest_id: first.manifest_id }));
  assert.equal(continued.plan_revision_id, first.plan_revision_id);
  assert.equal(continued.manifest_id, first.manifest_id);

  const binding = {
    content_version: 1,
    chapter_ordinal: 1,
    source: 'text',
    cast_revision_id: cast.cast_revision_id,
    playback_id: playback,
    sentence_start: 0,
    rate: 1,
    plan_revision_id: first.plan_revision_id,
    manifest_id: first.manifest_id,
  };
  const speak = (body: Record<string, unknown>) => post(speakPath, reader, body);
  const audio = await speak({ ...binding, start: 0, end: sentence.length });
  assert.equal(audio.status, 200);
  assert.equal(audio.headers.get('x-pbs-audio-source'), 'live');
  assert.deepEqual(Buffer.from(await audio.arrayBuffer()), wave);
  assert.deepEqual(ttsCalls.map(({ text }) => text), [sentence]);

  const cached = await speak({ ...binding, start: 0, end: sentence.length });
  assert.equal(cached.status, 200);
  assert.equal(cached.headers.get('x-pbs-audio-source'), 'shared');
  await cached.arrayBuffer();
  assert.equal(ttsCalls.length, 1, 'a valid manifest entry must be reused');

  const halfText = sentence.slice(0, 6);
  const half = await speak({ ...binding, start: 0, end: halfText.length });
  assert.ok(half.status === 200 || half.status === 400,
    `a half sentence must be temporary or rejected, got ${half.status}`);
  if (half.status === 200) {
    assert.notEqual(half.headers.get('x-pbs-audio-source'), 'shared',
      'a temporary half sentence must not be served from the shared manifest');
    await half.arrayBuffer();
  }
  const canonical = await json(await post(planPath, reader, { ...scope, plan_protocol: 1,
    plan_revision_id: first.plan_revision_id, manifest_id: first.manifest_id }));
  assert.equal(canonical.plan_revision_id, first.plan_revision_id);
  assert.deepEqual(canonical.parts.map(({ start, end }: { start: number; end: number }) => [start, end]),
    [[0, sentence.length]], 'a half sentence must not rewrite the chapter plan');

  const stillCached = await speak({ ...binding, start: 0, end: sentence.length });
  assert.equal(stillCached.status, 200);
  assert.equal(stillCached.headers.get('x-pbs-audio-source'), 'shared');
  await stillCached.arrayBuffer();

  const halfAgain = await speak({ ...binding, start: 0, end: 6 });
  assert.ok(halfAgain.status === 200 || halfAgain.status === 400);
  if (halfAgain.status === 200) {
    assert.notEqual(halfAgain.headers.get('x-pbs-audio-source'), 'shared',
      'repeating a half sentence must not create a shared entry');
    await halfAgain.arrayBuffer();
  }
  assert.equal(ttsCalls.filter(({ text }) => text === sentence).length, 1,
    'the canonical sentence must still be synthesized exactly once');

  const escalated = await post(speakPath, other, { ...binding, start: 0, end: sentence.length });
  assert.ok(escalated.status === 403 || escalated.status === 404 || escalated.status === 409,
    `another reader must not borrow a cast session, got ${escalated.status}`);
  assert.equal((await post(speakPath, blocked, { ...binding, start: 0, end: sentence.length })).status, 404);

  const callsBeforeEscalation = ttsCalls.length;
  const crossMode = await post(speakPath, reader, {
    content_version: 1, chapter_ordinal: 1, source: 'text', start: 0, end: sentence.length,
    cast_revision_id: cast.cast_revision_id, playback_id: singlePlayback, sentence_start: 0, rate: 1,
    plan_revision_id: singlePlan.plan_revision_id, manifest_id: first.manifest_id,
  });
  assert.ok(crossMode.status === 400 || crossMode.status === 409,
    `a single-voice plan must not unlock a cast chapter, got ${crossMode.status}`);
  const crossSingle = await post('/api/tts/speak', reader, {
    book_id: book.id, content_version: version, voice_id: 'narrator', chapter_ordinal: 1, source: 'text',
    start: 0, end: sentence.length, playback_id: playback, plan_revision_id: first.plan_revision_id,
  });
  assert.ok(crossSingle.status === 400 || crossSingle.status === 409,
    `a cast plan must not be used as a single-voice authorization, got ${crossSingle.status}`);
  assert.equal(ttsCalls.length, callsBeforeEscalation, 'cross-mode plan reuse must not synthesize');

  // A plan_changed error may clear its binding, so prove rejection on a separate session.
  const secondPlayback = randomUUID();
  const second = await json(await post(planPath, reader, { ...scope, playback_id: secondPlayback, plan_protocol: 1 }));
  assert.equal(second.plan_revision_id, first.plan_revision_id);
  assert.equal(second.manifest_id, first.manifest_id);
  const callsBeforeForgery = ttsCalls.length;
  await errorCode(await available({ ...binding, playback_id: secondPlayback, start: 0, end: sentence.length,
    manifest_id: randomUUID() }), 409, 'plan_changed');
  await errorCode(await speak({ ...binding, playback_id: secondPlayback, start: 0, end: sentence.length,
    plan_revision_id: randomUUID() }), 409, 'plan_changed');
  await errorCode(await speak({ ...binding, playback_id: randomUUID(), start: 0, end: sentence.length }), 409, 'plan_changed');
  await errorCode(await speak({ ...binding, start: 0, end: sentence.length,
    cast_revision_id: randomUUID() }), 409, 'cast_changed');
  assert.equal(ttsCalls.length, callsBeforeForgery, 'forged plan identities must not synthesize');

  const legacyPlayback = randomUUID();
  const legacyPlan = await json(await post(planPath, reader, { ...scope, playback_id: legacyPlayback }));
  assert.equal('plan_protocol' in legacyPlan, false, 'legacy cast plans keep the old response fields');
  assert.equal('plan_revision_id' in legacyPlan, false);
  assert.equal('manifest_id' in legacyPlan, false);
  assert.deepEqual(legacyPlan.parts.map(({ start, end }: { start: number; end: number }) => [start, end]), [[0, sentence.length]]);

  const legacySpeak = await post(speakPath, reader, {
    content_version: 1, chapter_ordinal: 1, source: 'text', start: 0, end: sentence.length,
    cast_revision_id: cast.cast_revision_id, playback_id: legacyPlayback, sentence_start: 0, rate: 1,
  });
  assert.equal(legacySpeak.status, 200);
  await legacySpeak.arrayBuffer();
  assert.ok(ttsCalls.some(({ text }) => text === sentence), 'legacy cast speech must still reach synthesis');

  const heading = { ...binding, source: 'heading', start: 0, end: '第一章'.length };
  const preflight = await app.request(availablePath, {
    method: 'OPTIONS', headers: { origin, 'Access-Control-Request-Method': 'GET',
      'Access-Control-Request-Headers': 'authorization,x-pbs-cast-range' },
  });
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers.get('access-control-allow-headers') ?? '', /\bX-PBS-Cast-Range\b/i);
  const pausedProvider = t.mock.method(ManagedTtsRouter.prototype, 'speak', async () => {
    throw new ManagedTtsRoutingError('no_candidate', new Date(Date.now() + 4000).toISOString());
  }, { times: 1 });
  const unavailable = await app.request(speakPath, auth(reader, jsonBody(heading, { headers: { origin } })));
  await errorCode(unavailable, 503, 'no_candidate');
  assert.ok(Number(unavailable.headers.get('retry-after')) > 0);
  assert.match(unavailable.headers.get('access-control-expose-headers') ?? '', /\bRetry-After\b/i);
  assert.equal(pausedProvider.mock.callCount(), 1);

  const dispatchState = () => ['audio_jobs', 'audio_job_inventory_intents', 'tts_plan_work', 'managed_tts_attempts']
    .map((table) => app.db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()?.count);
  const beforeMiss = dispatchState();
  const providerCallsBeforeMiss = ttsCalls.length;
  const miss = await available(heading);
  assert.equal(miss.status, 204);
  assert.equal(await miss.text(), '');
  assert.equal(miss.headers.get('cache-control'), 'no-store');
  assert.equal(miss.headers.get('x-pbs-delivery-id'), null);
  assert.equal(ttsCalls.length, providerCallsBeforeMiss);
  assert.deepEqual(dispatchState(), beforeMiss);
  await errorCode(await available({ ...heading, manifest_id: undefined }), 400, 'invalid_anchor');
  await errorCode(await available({ ...heading, plan_revision_id: undefined }), 400, 'invalid_anchor');
  await errorCode(await available({ ...heading, text: '不能发送正文' }), 400, 'invalid_anchor');
  await errorCode(await available({ ...heading, content_version: 2 }), 409, 'content_changed');
  await errorCode(await available({ ...heading, sentence_start: heading.end }), 400, 'invalid_anchor');
  assert.equal((await available(heading, blocked)).status, 404);
  assert.equal((await available(heading, other)).status, 409);
  assert.equal((await app.request(availablePath)).status, 401);

  const { job: generation } = await json(await post('/api/admin/tts/audio-jobs', admin, {
    book_id: book.id, selection: { kind: 'range', start: 1, end: 1 },
  }), 202);
  const readGeneration = async () => json(await app.request(`/api/admin/tts/audio-jobs/${generation.id}`, auth(admin)));
  try { await waitUntil(readGeneration, (data) => data.job.status === 'ready'); }
  catch (error) { throw new Error(JSON.stringify(await readGeneration()), { cause: error }); }
  const beforeHit = dispatchState();
  const providerCallsBeforeHit = ttsCalls.length;
  const recovered = await available(heading);
  assert.equal(recovered.status, 200);
  assert.match(recovered.headers.get('access-control-expose-headers') ?? '', /\bRetry-After\b/i);
  assert.equal(recovered.headers.get('x-pbs-audio-source'), 'shared');
  assert.deepEqual(Buffer.from(await recovered.arrayBuffer()), wave);
  assert.equal(ttsCalls.length, providerCallsBeforeHit);
  assert.deepEqual(dispatchState(), beforeHit);
  const fromSpeak = await speak(heading);
  assert.equal(fromSpeak.status, 200);
  for (const name of ['content-type', 'content-length', 'cache-control', 'x-tts-provider', 'x-pbs-audio-rate', 'x-pbs-audio-source']) {
    assert.equal(recovered.headers.get(name), fromSpeak.headers.get(name), name);
  }
  assert.deepEqual(Buffer.from(await fromSpeak.arrayBuffer()), wave);
});
