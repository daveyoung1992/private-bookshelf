import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { createBook, createUser, parseUserInput } from '../src/admin.ts';
import { buildSineWav } from '../src/tts/wav.ts';
import { AudioFlights } from '../src/tts/audio-flights.ts';
import { CastAudio } from '../src/tts/cast-audio.ts';
import { ManagedTtsRouter, type ManagedSpeakRequest } from '../src/tts/managed-router.ts';
import { auth, jsonBody, startTestServer } from './helpers.ts';
import { firstSentence, heading, playbackFixture, secondSentence } from './playback-fixture.ts';

const passField = ['pass', 'word'].join('');
const adminKey = ['PBS_ADMIN', passField.toUpperCase()].join('_');

async function waitUntil<T>(read: () => Promise<T>, ready: (value: T) => boolean): Promise<T> {
  for (let attempt = 0; attempt < 500; attempt++) {
    const value = await read();
    if (ready(value)) return value;
    await delay(20);
  }
  throw new Error('test job did not reach its expected state');
}

async function object(response: Response, status = 200) {
  assert.equal(response.status, status, await response.clone().text());
  return response.json() as Promise<Record<string, any>>;
}

test('leaving one shared playback does not cancel synthesis for the other reader', async () => {
  const flights = new AudioFlights();
  const first = new AbortController();
  const second = new AbortController();
  const next = Promise.withResolvers<void>();
  const key = { book_id: 'book', content_version: 1, cast_revision_id: 'cast', chapter_ordinal: 1,
    source: 'text' as const, start: 0, end: 3 };
  let calls = 0;
  const generate = async (signal: AbortSignal, authorize: () => void) => {
    calls++;
    await next.promise;
    signal.throwIfAborted();
    authorize();
    return { audio: Buffer.from('sample'), contentType: 'audio/wav', provider: 'mock',
      actualVoiceId: 'voice', accountId: 'test', storageAllowed: true };
  };
  const leaving = flights.run(key, { signal: first.signal, authorize() {} }, generate);
  const listening = flights.run(key, { signal: second.signal, authorize() {} }, generate);
  const stops = assert.rejects(leaving, { name: 'AbortError' });
  first.abort();
  next.resolve();
  await stops;
  assert.equal((await listening).audio.toString(), 'sample');
  assert.equal(calls, 1);
});

test('reader hold follows the same-voice group across instances and serves every recorded clip from inventory', async t => {
  const { app, admin, reader, book, bookPath, send, calls, speakers } = await playbackFixture(t, { coldStart: true, browser: true });
  const { group } = await object(await send('/api/admin/tts/groups', admin, {
    label: 'Replicas', language: 'zh-CN', gender: 'neutral', routing: 'rotate', listed: false, same_voice: true,
    members: [{ voice_id: 'narrator' }, { voice_id: 'character' }],
  }), 201);
  const data = app.bookCast.getAdmin(book.id);
  const cast = app.bookCast.saveDraft(book.id, {
    content_version: 1, analysis_revision_id: data.analysis_revision_id!, narration_voice_id: group.id, fallback: 'hold',
    assignments: data.characters.map(({ id }) => ({ character_id: id, voice_id: group.id })),
  }, { publish: true });
  const playback_id = randomUUID();
  const play = async (text: string, source: string) => {
    const start = text === secondSentence ? firstSentence.length : 0;
    const response = await send(`${bookPath}/book-cast/speak`, reader, {
      chapter_ordinal: 1, source: text === heading ? 'heading' : 'text', start, end: start + text.length,
      content_version: 1, cast_revision_id: cast.cast_revision_id, playback_id, sentence_start: start, rate: 1,
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-pbs-audio-source'), source);
    return Buffer.from(await response.arrayBuffer());
  };
  const first = await play(heading, 'live');
  const second = await play(secondSentence, 'live');
  assert.deepEqual([speakers.get(heading), speakers.get(secondSentence)], ['fixture', 'fixture-character']);
  assert.deepEqual(await play(heading, 'shared'), first);
  assert.deepEqual(await play(secondSentence, 'shared'), second);
  assert.deepEqual(calls, [heading, secondSentence]);
  assert.deepEqual(app.db.prepare('SELECT actual_voice_id FROM tts_manifest_entries WHERE state = ? ORDER BY position')
    .all('ready').map(row => row.actual_voice_id), ['narrator', 'character']);
});

test('two readers share a missing segment, cached audio survives disabled suppliers, and book ACL is rechecked', { timeout: 10_000 }, async (t) => {
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const wave = buildSineWav({ sampleRate: 24_000, durationMs: 200, frequencyHz: 440 });
  let synthesisCount = 0;
  const upstream = createServer(async (request, response) => {
    for await (const _ of request) { /* consume the request */ }
    if (request.url === '/v1/chat/completions') {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ choices: [{ message: { content: '{"characters":[],"dialogue":[]}' } }] }));
      return;
    }
    synthesisCount++;
    started.resolve();
    await resume.promise;
    response.writeHead(200, { 'content-type': 'audio/wav' }).end(wave);
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(async () => {
    resume.resolve();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  });
  const base = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
  const passphrase = 'local-shared-audio-test';
  const app = await startTestServer({ [adminKey]: passphrase, PBS_AUDIO_MAX_BYTES: '10485760', PBS_AUDIO_MIN_FREE_BYTES: '0',
    PBS_AI_ACCOUNTS: JSON.stringify([{ id: 'ai', label: 'Test', base_url: `${base}/v1`, local: true,
      models: [{ id: 'model', label: 'Test', structured: true }] }]),
    PBS_TTS_ACCOUNTS: JSON.stringify([{ id: 'audio', label: 'Test', base_url: base, local: true, provider: 'qwen',
      voices: [{ id: 'narrator', label: 'Narrator', gender: 'neutral', language: 'zh-CN', provider_voice_id: 'fixture' }] }]),
  });
  t.after(() => app.close());
  for (const username of ['member-a', 'member-b', 'ungranted']) {
    createUser(app.db, parseUserInput({ username, [passField]: passphrase, access_scope: username === 'ungranted' ? 'selected' : 'all' }, true));
  }
  const [admin, first, second, denied] = await Promise.all(['admin', 'member-a', 'member-b', 'ungranted'].map((username) => app.login(username, passphrase)));
  const text = '雨落在篱笆上。';
  const book = createBook(app.db, { title: 'Test novel', language: 'zh-CN', chapters: [{ title: '第一章', text }] });
  const post = (path: string, token: string, data: unknown, method = 'POST') =>
    app.request(path, auth(token, jsonBody(data, { method })));
  await object(await post('/api/admin/ai/settings', admin, { account_id: 'ai', model_id: 'model' }, 'PUT'));
  const { job } = await object(await post('/api/admin/ai/jobs', admin, { book_id: book.id }), 202);
  let result = await object(await app.request(`/api/admin/ai/jobs/${job.id}`, auth(admin)));
  for (let attempt = 0; attempt < 100 && result.job.status !== 'ready'; attempt++) {
    await delay(15);
    result = await object(await app.request(`/api/admin/ai/jobs/${job.id}`, auth(admin)));
  }
  assert.equal(result.job.status, 'ready');
  const { revision } = await object(await post(`/api/admin/ai/jobs/${job.id}/result`, admin, { publish: true, patch: {} }, 'PUT'));
  const castPath = `/api/admin/tts/books/${book.id}/cast`;
  assert.equal((await app.request(castPath)).status, 401);
  assert.equal((await app.request(castPath, auth(first))).status, 403);
  assert.equal((await app.request('/api/admin/tts/books/missing/cast', auth(admin))).status, 404);
  assert.equal((await post(`${castPath}/suggest`, first, {})).status, 403);
  assert.equal((await post(`${castPath}/suggest`, admin, {})).status, 404);
  const savedCasts = app.db.prepare('SELECT * FROM book_cast_revisions').all();
  const castData = await object(await app.request(castPath, auth(admin)));
  assert.equal(castData.book_id, book.id);
  assert.ok(Object.hasOwn(castData, 'suggested'));
  assert.ok(Object.hasOwn(castData, 'match_notes'));
  assert.deepEqual({ suggested: castData.suggested, match_notes: castData.match_notes },
    app.bookCast.suggest(book.id, app.bookCast.getAdmin(book.id)));
  assert.ok(!Object.hasOwn(castData, 'suggestion_pending'));
  assert.ok(!Object.hasOwn(castData, 'suggestion_source'));
  assert.deepEqual(app.db.prepare('SELECT * FROM book_cast_revisions').all(), savedCasts);
  // Isolate the foreground single-flight from the automatic generation task.
  const cast = app.bookCast.saveDraft(book.id, {
    content_version: 1, analysis_revision_id: revision.id, narration_voice_id: 'narrator', fallback: 'sentence',
  }, { publish: true });
  const path = `/api/books/${book.id}/book-cast`;
  const play = (token: string, rate = 1) => post(`${path}/speak`, token, { chapter_ordinal: 1, source: 'text', start: 0, end: text.length,
    content_version: 1, cast_revision_id: cast.cast_revision_id, playback_id: randomUUID(), sentence_start: 0, rate });

  const bothMissing = Promise.withResolvers<void>();
  const generateShared = CastAudio.prototype.generateShared;
  let missing = 0;
  t.mock.method(CastAudio.prototype, 'generateShared', function (this: CastAudio, ...args: Parameters<typeof generateShared>) {
    if (++missing === 2) bothMissing.resolve();
    return generateShared.apply(this, args);
  });
  const firstAudio = play(first, 1.1);
  await started.promise;
  const secondAudio = play(second, 1.5);
  await bothMissing.promise;
  assert.equal((await play(denied)).status, 404);
  resume.resolve();
  const both = await Promise.all([firstAudio, secondAudio]);
  assert.ok(both.every((response) => response.ok && response.headers.get('x-pbs-audio-rate') === 'client'));
  assert.deepEqual(both.map((response) => response.headers.get('x-pbs-audio-source')), ['live', 'live']);
  for (const response of both) assert.deepEqual(Buffer.from(await response.arrayBuffer()), wave);
  assert.equal(synthesisCount, 1);
  assert.equal(app.db.prepare('SELECT SUM(requests) AS total FROM tts_usage').get()?.total, 1);

  // Admin review serves only saved bytes, and never creates listening demand.
  const mediaPath = `/api/admin/tts/books/${book.id}/audio/1`;
  const previewPath = castPath + '/regeneration/preview';
  const input = { expected_cast_revision_id: cast.cast_revision_id, character_id: null, scope: 'all' };
  assert.equal((await app.request(mediaPath, auth(first))).status, 403);
  assert.equal((await post(previewPath, first, input)).status, 403);
  const media = await object(await app.request(mediaPath, auth(admin)));
  const audioPath = media.clips.find((clip: { ready: boolean }) => clip.ready).audio_path;
  assert.ok(audioPath.startsWith(mediaPath + '/clips/'));
  assert.equal((await app.request(audioPath, auth(first))).status, 403);
  const stream = (range: string) => app.request(audioPath, auth(admin, { headers: { range } }));
  const sample = await stream('bytes=2-15');
  assert.equal(sample.status, 206);
  assert.equal(sample.headers.get('content-range'), `bytes 2-15/${wave.length}`);
  assert.deepEqual(Buffer.from(await sample.arrayBuffer()), wave.subarray(2, 16));
  assert.equal((await stream(`bytes=${wave.length}-`)).status, 416);
  const removal = { confirm: true, media_revision: '0'.repeat(64) };
  assert.equal((await post(mediaPath, first, removal, 'DELETE')).status, 403);
  assert.equal((await post(mediaPath, admin, removal, 'DELETE')).status, 409);
  const counts = await object(await post(previewPath, admin, input));
  assert.equal(counts.chapter_count, 0);
  assert.equal(counts.segment_count, 0);
  assert.equal(synthesisCount, 1);

  const disable = { kind: 'account', id: 'audio', enabled: false };
  const impactPath = '/api/admin/tts/impact';
  assert.equal((await post(impactPath, first, disable)).status, 403);
  const impact = await object(await post(impactPath, admin, disable));
  assert.equal(impact.reader_targets_hidden, 1);
  assert.deepEqual(impact.binding_counts, { published: 1, draft: 0 });
  assert.deepEqual(impact.bindings.map(({ book_id, voice_id, effect }) => [book_id, voice_id, effect]),
    [[book.id, 'narrator', 'unavailable']]);
  const catalog = async () => object(await app.request('/api/voices', auth(second)));
  assert.ok((await catalog()).voices.some(({ id }) => id === 'narrator'));
  await object(await post('/api/admin/tts/accounts/audio', admin, { enabled: false }, 'PUT'));
  assert.ok(!(await catalog()).voices.some(({ id }) => id === 'narrator'));
  assert.equal((await object(await app.request(path, auth(second)))).ready, true);
  const saved = await play(second);
  assert.equal(saved.headers.get('x-pbs-audio-source'), 'shared');
  await saved.arrayBuffer();
  assert.equal((await play(denied)).status, 404);
  assert.equal(synthesisCount, 1);
});

test('waiting for background cast audio records a live delivery and later inventory hits are shared', { timeout: 10_000 }, async (t) => {
  const heading = '车站';
  const wave = buildSineWav({ sampleRate: 24_000, durationMs: 100, frequencyHz: 440 });
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const calls: string[] = [];
  const upstream = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    if (request.url === '/v1/chat/completions') {
      response.writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ choices: [{ message: { content: '{"characters":[],"dialogue":[]}' } }] }));
      return;
    }
    const { text } = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { text: string };
    calls.push(text);
    if (text === heading) {
      started.resolve();
      await finish.promise;
    }
    response.writeHead(200, { 'content-type': 'audio/wav' }).end(wave);
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => {
    finish.resolve();
    return new Promise<void>((resolve) => upstream.close(() => resolve()));
  });
  const base = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
  const passphrase = 'local-background-delivery-test';
  const app = await startTestServer({ [adminKey]: passphrase, PBS_AUDIO_MAX_BYTES: '10485760', PBS_AUDIO_MIN_FREE_BYTES: '0',
    PBS_PLAYBACK_QUALITY_ENABLED: 'true',
    PBS_AI_ACCOUNTS: JSON.stringify([{ id: 'ai', label: 'Test', base_url: `${base}/v1`, local: true,
      models: [{ id: 'model', label: 'Test', structured: true }] }]),
    PBS_TTS_ACCOUNTS: JSON.stringify([{ id: 'tts', label: 'Test', base_url: base, local: true, provider: 'qwen',
      voices: [{ id: 'narrator', label: 'Narrator', gender: 'neutral', language: 'zh-CN', provider_voice_id: 'fixture' }] }]),
  });
  t.after(() => app.close());
  const text = '列车进站。';
  const book = createBook(app.db, { title: 'Test novel', language: 'zh-CN', chapters: [{ title: heading, text }] });
  const admin = await app.login('admin', passphrase);
  const post = (path: string, data: unknown, method = 'POST') => app.request(path, auth(admin, jsonBody(data, { method })));
  await object(await post('/api/admin/ai/settings', { account_id: 'ai', model_id: 'model' }, 'PUT'));
  const { job } = await object(await post('/api/admin/ai/jobs', { book_id: book.id }), 202);
  const aiPath = `/api/admin/ai/jobs/${job.id}`;
  await waitUntil(async () => object(await app.request(aiPath, auth(admin))), data => data.job.status === 'ready');
  const { revision } = await object(await post(`${aiPath}/result`, { publish: true, patch: {} }, 'PUT'));
  const cast = await object(await post(`/api/admin/tts/books/${book.id}/cast`, {
    content_version: 1, analysis_revision_id: revision.id, narration_voice_id: 'narrator', fallback: 'sentence', publish: true,
  }, 'PUT'));
  await started.promise;
  assert.deepEqual(calls, [heading]);

  const checkedInventory = Promise.withResolvers<void>();
  const speak = ManagedTtsRouter.prototype.speak;
  t.mock.method(ManagedTtsRouter.prototype, 'speak', function (this: ManagedTtsRouter, request: ManagedSpeakRequest) {
    if (request.background || !request.checkSharedClip) return speak.call(this, request);
    const checkSharedClip = request.checkSharedClip;
    return speak.call(this, { ...request, checkSharedClip: () => {
      checkSharedClip();
      checkedInventory.resolve();
    } });
  });
  const play = () => post(`/api/books/${book.id}/book-cast/speak`, {
    chapter_ordinal: 1, source: 'heading', start: 0, end: heading.length, content_version: 1,
    cast_revision_id: cast.cast_revision_id, playback_id: randomUUID(), rate: 1, sentence_start: 0,
  });
  const pending = play();
  await checkedInventory.promise;
  finish.resolve();
  const readDelivery = async (response: Response) => {
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), wave);
    const id = response.headers.get('x-pbs-delivery-id');
    assert.ok(id);
    const delivery = await waitUntil(async () => app.db.prepare(`SELECT source, attempt_ids, synthesis_ms, server_buffer_ms
      FROM playback_quality_deliveries WHERE id=?`).get(id), Boolean);
    return { header: response.headers.get('x-pbs-audio-source'), ...delivery };
  };
  const waited = await readDelivery(await pending);
  const stocked = await readDelivery(await play());
  assert.deepEqual([waited.header, waited.source, stocked.header, stocked.source], ['live', 'live', 'shared', 'shared']);
  for (const delivery of [waited, stocked]) {
    assert.equal(delivery.attempt_ids, '[]');
    assert.equal(delivery.synthesis_ms, null);
    assert.ok(Number(delivery.server_buffer_ms) >= 100);
  }
  const audioJobsPath = `/api/admin/tts/audio-jobs?book_id=${book.id}`;
  await waitUntil(async () => object(await app.request(audioJobsPath, auth(admin))), data => data.jobs[0]?.status === 'ready');
  assert.deepEqual(calls, [heading, text]);
  const attempts = app.db.prepare('SELECT source, status FROM managed_tts_attempts WHERE book_id=? ORDER BY rowid').all(book.id);
  assert.deepEqual(attempts.map(({ source, status }) => [source, status]), [['background', 'succeeded'], ['background', 'succeeded']]);
  assert.equal(app.db.prepare('SELECT SUM(requests) AS total FROM tts_usage').get()?.total, null);
});

test('chapter failover publishes a complete replacement for one role while other audio stays available', { timeout: 15_000 }, async (t) => {
  const heading = '车站';
  const firstText = '雨点落地。';
  const otherText = '请随我来。';
  const lastText = '远处传来钟声。';
  const text = `${firstText}\n${otherText}\n${lastText}`;
  const wav = (frequencyHz: number) => buildSineWav({ sampleRate: 24_000, durationMs: 90, frequencyHz });
  const primary = wav(220);
  const backup = wav(440);
  const actor = wav(660);
  const lastStaged = Promise.withResolvers<void>();
  const finishStaging = Promise.withResolvers<void>();
  const ttsCalls: { speaker: string; text: string }[] = [];
  const upstream = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (request.url === '/v1/chat/completions') {
      const passage = JSON.parse(body.messages.at(-1).content).passages[0].id;
      const result = { characters: [{ name: '站长', aliases: [], evidence: [{ passage, quote: otherText }] }],
        dialogue: [{ passage, quote: otherText, character_name: '站长' }] };
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [
        { message: { content: JSON.stringify(result) } },
      ] }));
      return;
    }
    ttsCalls.push({ speaker: body.speaker, text: body.text });
    if (body.speaker === 'primary' && body.text === lastText) {
      response.writeHead(402).end();
      return;
    }
    if (body.speaker === 'backup' && body.text === lastText) {
      lastStaged.resolve();
      await finishStaging.promise;
    }
    const audio = body.speaker === 'primary' ? primary : body.speaker === 'backup' ? backup : actor;
    response.writeHead(200, { 'content-type': 'audio/wav' }).end(audio);
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => {
    finishStaging.resolve();
    return new Promise<void>((resolve) => upstream.close(() => resolve()));
  });
  const base = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
  const passphrase = 'local-voice-replacement-test';
  const app = await startTestServer({ [adminKey]: passphrase, PBS_AUDIO_MAX_BYTES: '16777216', PBS_AUDIO_MIN_FREE_BYTES: '0',
    PBS_AI_ACCOUNTS: JSON.stringify([{ id: 'ai', label: 'Test', base_url: `${base}/v1`, local: true,
      models: [{ id: 'model', label: 'Test', structured: true }] }]),
    PBS_TTS_ACCOUNTS: JSON.stringify(['primary', 'backup', 'actor'].map((id) => ({
      id, label: id, base_url: `${base}/${id}`, local: true, provider: 'qwen',
      voices: [{ id: `voice-${id}`, label: id, gender: 'neutral', language: 'zh-CN', provider_voice_id: id }],
    }))),
  });
  t.after(() => app.close());
  createUser(app.db, parseUserInput({ username: 'reader', [passField]: passphrase, access_scope: 'all' }, true));
  const [admin, reader] = await Promise.all([app.login('admin', passphrase), app.login('reader', passphrase)]);
  const book = createBook(app.db, { title: 'Test novel', language: 'zh-CN', chapters: [{ title: heading, text }] });
  const post = (path: string, token: string, data: unknown, method = 'POST') =>
    app.request(path, auth(token, jsonBody(data, { method })));
  await object(await post('/api/admin/ai/settings', admin, { account_id: 'ai', model_id: 'model' }, 'PUT'));
  const { job } = await object(await post('/api/admin/ai/jobs', admin, { book_id: book.id }), 202);
  const readAnalysis = async () => object(await app.request(`/api/admin/ai/jobs/${job.id}`, auth(admin)));
  const analysis = await waitUntil(readAnalysis, (data) => data.job.status === 'ready');
  const { revision } = await object(await post(`/api/admin/ai/jobs/${job.id}/result`, admin, { publish: true, patch: {} }, 'PUT'));
  const { group } = await object(await post('/api/admin/tts/groups', admin, {
    label: 'Narrator', language: 'zh-CN', gender: 'neutral', routing: 'order',
    members: [{ voice_id: 'voice-primary' }, { voice_id: 'voice-backup' }],
  }), 201);
  const cast = await object(await post(`/api/admin/tts/books/${book.id}/cast`, admin, {
    content_version: 1, analysis_revision_id: revision.id, narration_voice_id: group.id, fallback: 'sentence', publish: true,
    assignments: [{ character_id: analysis.candidate.characters[0].id, voice_id: 'voice-actor' }],
  }, 'PUT'));
  const path = `/api/books/${book.id}/book-cast/speak`;
  const play = async (part: string, source = 'text') => {
    const start = source === 'heading' ? 0 : text.indexOf(part);
    const response = await post(path, reader, { chapter_ordinal: 1, source, start, end: start + part.length,
      content_version: 1, cast_revision_id: cast.cast_revision_id, playback_id: randomUUID(), sentence_start: start, rate: 1 });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-pbs-audio-source'), 'shared');
    return Buffer.from(await response.arrayBuffer());
  };
  const { jobs: queued } = await waitUntil(
    async () => object(await app.request(`/api/admin/tts/audio-jobs?book_id=${book.id}`, auth(admin))),
    data => data.jobs.length > 0);
  assert.equal(queued.length, 1, 'confirming the cast schedules generation');
  const generationId = queued[0].id;
  await lastStaged.promise;
  assert.deepEqual(await play(heading, 'heading'), primary);
  assert.deepEqual(await play(firstText), primary);
  assert.deepEqual(await play(otherText), actor);
  finishStaging.resolve();
  const currentJob = async () => {
    const data = await object(await app.request('/api/admin/tts/audio-jobs', auth(admin)));
    return data.jobs.find(({ id }: { id: string }) => id === generationId);
  };
  await waitUntil(currentJob, (item) => item?.status === 'ready');
  assert.deepEqual(await play(heading, 'heading'), backup);
  assert.deepEqual(await play(firstText), backup);
  assert.deepEqual(await play(otherText), actor);
  assert.deepEqual(await play(lastText), backup);
  assert.equal(ttsCalls.filter(({ speaker }) => speaker === 'actor').length, 1);
  assert.deepEqual(ttsCalls.filter(({ speaker }) => speaker === 'backup').map(({ text }) => text), [heading, firstText, lastText]);
});

test('active readers finish an old cast chapter and only the next chapter takes the new cast', { timeout: 12_000 }, async (t) => {
  const firstChapter = '雨落站台。夜色渐深。';
  const secondChapter = '列车已经到站。';
  const longChapter = `「${'风'.repeat(55)}从窗边吹过。」`;
  const storedBreak = 20;
  const voices = Object.fromEntries(['old', 'new'].map((name, index) => [name,
    buildSineWav({ sampleRate: 24_000, durationMs: 90, frequencyHz: 440 + index * 220 }),
  ]));
  const sent: string[] = [];
  const upstream = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    if (request.url === '/v1/chat/completions') {
      response.writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ choices: [{ message: { content: '{"characters":[],"dialogue":[]}' } }] }));
      return;
    }
    const { speaker } = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { speaker: string };
    sent.push(speaker);
    response.writeHead(200, { 'content-type': 'audio/wav' }).end(voices[speaker]);
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => new Promise<void>((resolve) => upstream.close(() => resolve())));
  const base = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
  const passphrase = 'local-chapter-renewal-test';
  const app = await startTestServer({ [adminKey]: passphrase, PBS_AUDIO_MAX_BYTES: '16777216', PBS_AUDIO_MIN_FREE_BYTES: '0',
    PBS_AI_ACCOUNTS: JSON.stringify([{ id: 'ai', label: 'Test', base_url: `${base}/v1`, local: true,
      models: [{ id: 'model', label: 'Test', structured: true }] }]),
    PBS_TTS_ACCOUNTS: JSON.stringify([{ id: 'tts', label: 'Test', base_url: base, local: true, provider: 'qwen',
      voices: ['old', 'new'].map((id) => ({ id, label: id, gender: 'neutral', language: 'zh-CN', provider_voice_id: id })) }]),
  });
  t.after(() => app.close());
  const users = ['listener-a', 'listener-b'].map((username) => createUser(app.db, parseUserInput({
    username, [passField]: passphrase, access_scope: 'all',
  }, true)));
  const [admin, reader, other] = await Promise.all(['admin', 'listener-a', 'listener-b'].map((username) => app.login(username, passphrase)));
  const book = createBook(app.db, { title: 'Chapter handover', language: 'zh-CN', chapters: [
    { title: '第一章', text: firstChapter }, { title: '第二章', text: secondChapter }, { title: '第三章', text: longChapter },
  ] });
  const post = (path: string, token: string, data: unknown, method = 'POST') =>
    app.request(path, auth(token, jsonBody(data, { method })));
  await object(await post('/api/admin/ai/settings', admin, { account_id: 'ai', model_id: 'model' }, 'PUT'));
  const { job } = await object(await post('/api/admin/ai/jobs', admin, { book_id: book.id }), 202);
  await waitUntil(async () => object(await app.request(`/api/admin/ai/jobs/${job.id}`, auth(admin))), (data) => data.job.status === 'ready');
  const { revision } = await object(await post(`/api/admin/ai/jobs/${job.id}/result`, admin, { publish: true, patch: {} }, 'PUT'));
  const publish = (voice: string) => app.bookCast.saveDraft(book.id, {
    content_version: 1, analysis_revision_id: revision.id, narration_voice_id: voice, fallback: 'sentence',
  }, { publish: true }).cast_revision_id!;
  const oldCast = await publish('old');
  const path = `/api/books/${book.id}/book-cast`;
  const playback = randomUUID();
  const otherPlayback = randomUUID();
  const text = (ordinal: number) => [firstChapter, secondChapter, longChapter][ordinal - 1];
  const plan = (token: string, ordinal: number, id?: string, cast?: string) => post(`${path}/plan`, token, {
    chapter_ordinal: ordinal, source: 'text', start: 0, end: text(ordinal).length,
    content_version: 1, playback_id: id, cast_revision_id: cast,
  });
  const speak = (token: string, id: string, ordinal: number, cast: string, from: number, to: number, sentenceStart = from) => post(`${path}/speak`, token, {
    source: 'text', chapter_ordinal: ordinal, start: from, end: to, sentence_start: sentenceStart,
    content_version: 1, playback_id: id, cast_revision_id: cast, rate: 1,
  });
  const hear = async (promise: Promise<Response>, voice: string) => {
    const response = await promise;
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), voices[voice]);
  };

  assert.equal((await object(await plan(reader, 1, playback))).cast_revision_id, oldCast);
  assert.equal((await object(await plan(other, 1, otherPlayback))).cast_revision_id, oldCast);
  const firstEnd = firstChapter.indexOf('。') + 1;
  await hear(speak(reader, playback, 1, oldCast, 0, firstEnd), 'old');
  const readUsage = async () => object(await app.request(`/api/admin/tts/usage?provider=qwen&book_id=${book.id}`, auth(admin)));
  const beforeCacheHit = await readUsage();
  assert.equal(beforeCacheHit.summary.requests, 1);
  assert.equal(beforeCacheHit.summary.chars, firstEnd);
  assert.equal(beforeCacheHit.attempts[0].book_id, book.id);
  const newCast = await publish('new');
  assert.notEqual(newCast, oldCast);
  assert.equal((await plan(reader, 1, randomUUID(), oldCast)).status, 409);
  assert.equal((await plan(other, 1, playback, oldCast)).status, 409);
  assert.equal((await plan(reader, 1, undefined, oldCast)).status, 409);
  assert.equal((await object(await plan(reader, 1, playback, oldCast))).cast_revision_id, oldCast);
  const freshChapter = randomUUID();
  assert.equal((await object(await plan(reader, 1, freshChapter))).cast_revision_id, newCast);
  await hear(speak(reader, freshChapter, 1, newCast, 0, firstEnd), 'old');
  assert.deepEqual(sent, ['old'], 'the new revision uses the old recording without a provider request');
  const afterCacheHit = await readUsage();
  assert.deepEqual(afterCacheHit.attempts, beforeCacheHit.attempts);
  assert.deepEqual(afterCacheHit.summary, beforeCacheHit.summary);
  await object(await post(`${path}/activity`, reader, { playback_id: playback, chapter_ordinal: 1,
    content_version: 1, cast_revision_id: oldCast, state: 'paused' }));
  await hear(speak(reader, playback, 1, oldCast, 0, firstEnd), 'old');
  await hear(speak(reader, playback, 1, oldCast, firstEnd, firstChapter.length), 'old');
  await object(await post(`${path}/activity`, reader, { playback_id: playback, chapter_ordinal: 1,
    content_version: 1, cast_revision_id: oldCast, state: 'completed' }));
  assert.equal((await object(await plan(reader, 2, playback))).cast_revision_id, newCast);
  await hear(speak(reader, playback, 2, newCast, 0, secondChapter.length), 'new');
  await hear(speak(reader, freshChapter, 1, newCast, firstEnd, firstChapter.length), 'new');
  const refreshedCast = app.bookCast.regenerate(book.id, { start: 1, end: 1, character_id: null }).cast_revision_id!;
  assert.notEqual(refreshedCast, newCast);
  const regenerated = randomUUID();
  assert.equal((await object(await plan(reader, 1, regenerated))).cast_revision_id, refreshedCast);
  await hear(speak(reader, regenerated, 1, refreshedCast, 0, firstEnd), 'new');
  assert.equal((await object(await plan(reader, 2, regenerated))).cast_revision_id, refreshedCast);
  await hear(speak(reader, regenerated, 2, refreshedCast, 0, secondChapter.length), 'new');
  assert.equal((await speak(reader, playback, 1, oldCast, 0, firstEnd)).status, 409);
  await hear(speak(other, otherPlayback, 1, oldCast, 0, firstEnd), 'old');
  const cachedPlayback = randomUUID();
  await object(await plan(reader, 3, cachedPlayback));
  await hear(speak(reader, cachedPlayback, 3, refreshedCast, 0, storedBreak), 'new');
  await hear(speak(reader, cachedPlayback, 3, refreshedCast, storedBreak, longChapter.length), 'new');
  const full = await object(await plan(reader, 3, cachedPlayback, refreshedCast));
  assert.deepEqual(full.parts.map(({ start, end }: { start: number; end: number }) => [start, end]),
    [[0, longChapter.length]], 'noncanonical legacy subranges cannot split a v2 sentence');
  for (const { start, end } of full.parts) {
    const res = await speak(reader, cachedPlayback, 3, refreshedCast, start, end);
    assert.equal(res.headers.get('x-pbs-audio-source'), 'live', 'the first exact request fills the canonical clip');
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), voices.new);
  }
  const offsetPlan = await object(await post(`${path}/plan`, reader, {
    chapter_ordinal: 3, source: 'text', start: 1, end: longChapter.length - 1,
    content_version: 1, playback_id: cachedPlayback, cast_revision_id: refreshedCast,
  }));
  assert.deepEqual(offsetPlan.parts, full.parts, 'cache keys survive a punctuation difference at both ends');
  for (const { start, end } of offsetPlan.parts) {
    const res = await speak(reader, cachedPlayback, 3, refreshedCast, start, end, 1);
    assert.equal(res.headers.get('x-pbs-audio-source'), 'shared');
    await res.arrayBuffer();
  }
  assert.equal((await speak(reader, cachedPlayback, 3, refreshedCast, 0, storedBreak, 2)).status, 400,
    'a reader cannot use a widened key that repeats audible text');
  await object(await post(`/api/admin/users/${users[1].id}`, admin, { access_scope: 'selected', allowed_book_ids: [] }, 'PUT'));
  assert.equal((await speak(other, otherPlayback, 1, oldCast, 0, firstEnd)).status, 404);
  await object(await post(`/api/admin/books/${book.id}`, admin, { chapters: [{ title: '第一章', text: '全新的版本。' },
    { title: '第二章', text: secondChapter }] }, 'PUT'));
  const stale = await object(await speak(reader, playback, 2, newCast, 0, secondChapter.length), 409);
  assert.equal(stale.error, 'book content version changed');
  assert.deepEqual(sent, ['old', 'old', 'new', 'new', 'new', 'new', 'new', 'new']);
});
