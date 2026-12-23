import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { createBook, createUser, parseUserInput } from '../src/admin.ts';
import { readerCharacterId } from '../src/analysis/reader-character-id.ts';
import { chapterId, segmentId } from '../src/tts/audio-identity.ts';
import { DEFAULT_FORMAT } from '../src/tts/formats.ts';
import { SharedAudio } from '../src/tts/shared-audio.ts';
import { listTtsAttemptUsage } from '../src/tts/usage.ts';
import { buildSineWav } from '../src/tts/wav.ts';
import { auth, jsonBody, startTestServer, type TestApp } from './helpers.ts';

const passField = ['pass', 'word'].join('');
const adminKey = ['PBS_ADMIN', passField.toUpperCase()].join('_');
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const narration = '曾牛曾经来过这里。';
const dialogue = '「请随我来。」';
const chapterText = `${narration}\n${dialogue}`;

async function json(response: Response, status = 200) {
  assert.equal(response.status, status, await response.clone().text());
  return response.json() as Promise<Record<string, any>>;
}

async function waitUntil<T>(read: () => Promise<T>, ready: (value: T) => boolean): Promise<T> {
  for (let attempt = 0; attempt < 400; attempt++) {
    const value = await read();
    if (ready(value)) return value;
    await delay(15);
  }
  throw new Error('test job did not reach its expected state');
}

const pickBase = (value: Record<string, any>) => ({
  content_version: value.content_version,
  content_hash: value.content_hash,
  analysis_revision_id: value.analysis_revision_id,
  cast_revision_id: value.cast_revision_id,
  dictionary_revision_id: value.dictionary_revision_id,
});

test('an annotation migrates only its occurrence, reuses old audio, previews free, and rolls back', { timeout: 20_000 }, async (t) => {
  const waves = new Map<string, Buffer>();
  const waveFor = (speaker: string, text: string) => {
    const key = `${speaker}:${text}`;
    let audio = waves.get(key);
    if (!audio) {
      audio = buildSineWav({ sampleRate: 24_000, durationMs: 90, frequencyHz: 300 + waves.size * 40 });
      waves.set(key, audio);
    }
    return audio;
  };
  const ttsCalls: Array<{ speaker: string; text: string }> = [];
  let pauseActor: (() => Promise<void>) | undefined;
  const upstream = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    if (request.url === '/v1/chat/completions') {
      const passages = (JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        messages: Array<{ content: string }>;
      }).messages.at(-1)!.content;
      const passage = (JSON.parse(passages) as { passages: Array<{ id: number }> }).passages[0]!.id;
      const result = {
        characters: [{ name: '站长', aliases: [], evidence: [{ passage, quote: dialogue }] }],
        dialogue: [{ passage, quote: dialogue, character_name: '站长' }],
      };
      response.writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(result) } }] }));
      return;
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { speaker: string; text: string };
    ttsCalls.push({ speaker: body.speaker, text: body.text });
    if (body.speaker === 'actor') await pauseActor?.();
    response.writeHead(200, { 'content-type': 'audio/wav' }).end(waveFor(body.speaker, body.text));
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => new Promise<void>((resolve) => upstream.close(() => resolve())));
  const baseUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;

  const passphrase = 'local-reading-plan-migration';
  const app = await startTestServer({
    [adminKey]: passphrase,
    PBS_AUDIO_MAX_BYTES: '16777216',
    PBS_AUDIO_MIN_FREE_BYTES: '0',
    PBS_AI_ACCOUNTS: JSON.stringify([{ id: 'ai', label: 'Local AI', base_url: `${baseUrl}/v1`, local: true,
      models: [{ id: 'model', label: 'Local model', structured: true }] }]),
    PBS_TTS_ACCOUNTS: JSON.stringify([{ id: 'tts', label: 'Local TTS', base_url: baseUrl, local: true,
      provider: 'qwen', allow_storage: true, max_parallel: 2, voices: [
        { id: 'narrator', label: 'Narrator', gender: 'neutral', language: 'zh-CN', provider_voice_id: 'narrator' },
        { id: 'actor', label: 'Actor', gender: 'neutral', language: 'zh-CN', provider_voice_id: 'actor' },
      ] }]),
  });
  t.after(() => app.close());
  createUser(app.db, parseUserInput({ username: 'plan-member', [passField]: passphrase, access_scope: 'all' }, true));
  const [admin, reader] = await Promise.all([app.login('admin', passphrase), app.login('plan-member', passphrase)]);

  const request = (path: string, token: string, data?: unknown, method = 'POST') =>
    app.request(path, data === undefined ? auth(token) : auth(token, jsonBody(data, { method })));
  const book = createBook(app.db, { title: 'Migration novel', language: 'zh-CN', chapters: [{ title: '第一章', text: chapterText }] });

  await json(await request('/api/admin/ai/settings', admin, { account_id: 'ai', model_id: 'model' }, 'PUT'));
  const { job } = await json(await request('/api/admin/ai/jobs', admin, { book_id: book.id }), 202);
  const analysis = await waitUntil(
    async () => json(await request(`/api/admin/ai/jobs/${job.id}`, admin)),
    (data) => data.job.status === 'ready',
  );
  const { revision } = await json(await request(`/api/admin/ai/jobs/${job.id}/result`, admin,
    { publish: true, patch: {} }, 'PUT'));
  const characterId = analysis.candidate.characters[0].id as string;

  // Publish directly so this test does not race an unrelated background generation job.
  const cast = app.bookCast.saveDraft(book.id, {
    content_version: 1,
    analysis_revision_id: revision.id,
    narration_voice_id: 'narrator',
    assignments: [{ character_id: characterId, voice_id: 'actor' }],
    fallback: 'sentence',
  }, { publish: true });
  assert.match(cast.cast_revision_id!, uuid);

  // Create the two-sentence audio the migration will later diff against.
  const castPath = `/api/books/${book.id}/book-cast`;
  const playback = randomUUID();
  const castPlan = await json(await request(`${castPath}/plan`, reader, {
    content_version: 1, playback_id: playback, chapter_ordinal: 1, source: 'text',
    start: 0, end: chapterText.length, plan_protocol: 1,
  }));
  assert.match(castPlan.plan_revision_id, uuid);
  assert.match(castPlan.manifest_id, uuid);
  assert.deepEqual(castPlan.parts.map(({ start, end }: { start: number; end: number }) => [start, end]),
    [[0, narration.length], [narration.length + 1, chapterText.length]]);
  assert.equal(castPlan.parts[0].character_id, null);
  assert.equal(castPlan.parts[1].character_id, readerCharacterId(book.id, characterId));
  for (const part of castPlan.parts) {
    const response = await request(`${castPath}/speak`, reader, {
      content_version: 1, chapter_ordinal: 1, source: 'text', cast_revision_id: cast.cast_revision_id,
      playback_id: playback, sentence_start: part.start, rate: 1,
      plan_revision_id: castPlan.plan_revision_id, manifest_id: castPlan.manifest_id,
      start: part.start, end: part.end,
    });
    assert.equal(response.status, 200, await response.clone().text());
    await response.arrayBuffer();
  }
  assert.equal(listTtsAttemptUsage(app.db).summary.requests, 2, 'the baseline has exactly two synths');
  assert.deepEqual(ttsCalls.map(({ speaker }) => speaker).sort(), ['actor', 'narrator'],
    'the baseline must synthesize one sentence per cast voice');

  const planPath = `/api/admin/tts/books/${book.id}/reading-plan`;
  const planView = async () => json(await request(`${planPath}?chapter_ordinal=1`, admin));
  const firstView = await planView();
  assert.equal(firstView.content_version, 1);
  assert.equal(firstView.content_hash, book.contentHash);
  assert.equal(firstView.analysis_revision_id, revision.id);
  assert.equal(firstView.cast_revision_id, cast.cast_revision_id);
  assert.equal(firstView.dictionary_revision_id, null);
  assert.equal(firstView.plan_revision_id, castPlan.plan_revision_id);
  assert.equal(firstView.manifest_id, castPlan.manifest_id);
  assert.ok(Number.isSafeInteger(firstView.generation) && firstView.generation >= 1);
  assert.equal(firstView.rollback, null);
  assert.ok(firstView.draft_id === null || typeof firstView.draft_id === 'string');
  assert.deepEqual(firstView.parts.filter((p: {source:string})=>p.source==='text').map(({ start, end }: { start: number; end: number }) => [start, end]),
    castPlan.parts.map(({ start, end }: { start: number; end: number }) => [start, end]));

  // Management routes are admin-only, including the review-only reads.
  const base = pickBase(firstView);
  assert.equal((await request(`${planPath}?chapter_ordinal=1`, reader)).status, 403);
  assert.equal((await request(`${planPath}/annotations`, reader, { ...base, expected_draft_id: firstView.draft_id,
    operations: [] }, 'PUT')).status, 403);
  assert.equal((await request(`${planPath}/diff`, reader, { ...base, draft_id: firstView.draft_id,
    start: 1, end: 1, purpose: 'migrate' })).status, 403);
  assert.equal((await request(`${planPath}/apply`, reader,
    { diff_id: randomUUID(), request_id: randomUUID(), confirm: true })).status, 403);
  assert.equal((await request(`${planPath}/rollback`, reader, { ...base, chapter_ordinal: 1,
    expected_generation: firstView.generation, plan_revision_id: firstView.plan_revision_id,
    manifest_id: firstView.manifest_id, request_id: randomUUID(), confirm: true })).status, 403);

  const annotation = await json(await request(`${planPath}/annotations`, admin, {
    ...base,
    expected_draft_id: firstView.draft_id,
    operations: [{
      op: 'set', scope: 'occurrence', chapter_ordinal: 1, source: 'text',
      start: 0, end: 1, original: '曾', pinyin: ['zeng1'], replacement: '增',
    }],
  }, 'PUT'));
  assert.match(annotation.draft_id, uuid);
  assert.notEqual(annotation.draft_id, firstView.draft_id);
  assert.ok(Array.isArray(annotation.affected_chapters) && annotation.affected_chapters.includes(1));
  const drafted = await planView();
  assert.equal(drafted.draft_id, annotation.draft_id);
  assert.equal(drafted.plan_revision_id, firstView.plan_revision_id, 'annotation alone never publishes a plan');

  const jobsPath = `/api/admin/tts/audio-jobs?book_id=${book.id}`;
  const jobsBefore = (await json(await request(jobsPath, admin))).jobs as unknown[];
  const callsBeforePreview = ttsCalls.length;
  const usageBeforePreview = listTtsAttemptUsage(app.db).summary.requests;
  const diff = await json(await request(`${planPath}/diff`, admin, {
    ...base, draft_id: annotation.draft_id, start: 1, end: 1, purpose: 'migrate',
  }));
  assert.match(diff.diff_id, uuid);
  const chapterDiff = (diff.chapters as Array<Record<string, number>>).find(({ chapter_ordinal }) => chapter_ordinal === 1);
  assert.ok(chapterDiff, 'the diff must describe chapter 1');
  assert.equal(chapterDiff.retire, 0);
  assert.equal(chapterDiff.missing, 0, 'every target part already exists');
  assert.equal(chapterDiff.replace, 1, 'only the annotated sentence changes');
  assert.equal(chapterDiff.reuse, 1, 'the untouched sentence is reused');
  assert.ok(chapterDiff.chars > 0, 'the paid estimate must be visible');
  assert.equal(ttsCalls.length, callsBeforePreview, 'diff preview must not call the provider');
  assert.equal(listTtsAttemptUsage(app.db).summary.requests, usageBeforePreview, 'diff preview must not meter usage');
  assert.equal((await json(await request(jobsPath, admin))).jobs.length, jobsBefore.length, 'diff preview must not enqueue a job');

  const callsBeforeApply = ttsCalls.length;
  const applied = await json(await request(`${planPath}/apply`, admin,
    { diff_id: diff.diff_id, request_id: randomUUID(), confirm: true }), 202);
  assert.match(applied.job_id, uuid);
  const finished = await waitUntil(
    async () => (await json(await request(`/api/admin/tts/audio-jobs/${applied.job_id}`, admin))).job,
    (value) => ['ready', 'failed', 'canceled', 'superseded'].includes(value.status),
  );
  assert.equal(finished.status, 'ready', JSON.stringify(finished));

  const replacements = ttsCalls.slice(callsBeforeApply);
  assert.deepEqual(replacements.map(({ text }) => text), ['增牛曾经来过这里。'],
    'only the annotated part is synthesized, with the confirmed replacement');
  const jobsAfterApply = (await json(await request(jobsPath, admin))).jobs as Array<{ id: string }>;
  assert.ok(jobsAfterApply.some(({ id }) => id === applied.job_id));

  const replay = await request(`${planPath}/apply`, admin,
    { diff_id: diff.diff_id, request_id: randomUUID(), confirm: true });
  assert.ok(replay.status === 200 || replay.status === 202, await replay.clone().text());
  assert.equal(((await replay.json()) as Record<string, any>).job_id, applied.job_id,
    'replaying a confirmed diff returns the original job');
  assert.equal((await json(await request(jobsPath, admin))).jobs.length, jobsAfterApply.length,
    'replaying a confirmed diff must not enqueue another job');
  assert.equal(ttsCalls.length, callsBeforeApply + 1);

  const migratedView = await planView();
  assert.notEqual(migratedView.plan_revision_id, firstView.plan_revision_id);
  assert.notEqual(migratedView.manifest_id, firstView.manifest_id);
  assert.ok(migratedView.generation > firstView.generation);
  assert.deepEqual(migratedView.parts.filter((p: {source:string})=>p.source==='text').map(({ start, end }: { start: number; end: number }) => [start, end]),
    castPlan.parts.map(({ start, end }: { start: number; end: number }) => [start, end]));

  const freshPlayback = randomUUID();
  const migratedPlan = await json(await request(`${castPath}/plan`, reader, {
    content_version: 1, playback_id: freshPlayback, chapter_ordinal: 1, source: 'text',
    start: 0, end: chapterText.length, plan_protocol: 1,
  }));
  assert.equal(migratedPlan.plan_revision_id, migratedView.plan_revision_id);
  assert.equal(migratedPlan.manifest_id, migratedView.manifest_id);
  assert.equal(migratedPlan.parts[1].character_id, readerCharacterId(book.id, characterId));

  const hear = async (plan: Record<string, any>, playbackId: string, part: { start: number; end: number }) => {
    const response = await request(`${castPath}/speak`, reader, {
      content_version: 1, chapter_ordinal: 1, source: 'text', cast_revision_id: cast.cast_revision_id,
      playback_id: playbackId, sentence_start: part.start, rate: 1,
      plan_revision_id: plan.plan_revision_id, manifest_id: plan.manifest_id, start: part.start, end: part.end,
    });
    assert.equal(response.status, 200, await response.clone().text());
    return {
      source: response.headers.get('x-pbs-audio-source'),
      audio: Buffer.from(await response.arrayBuffer()),
    };
  };

  const callsBeforePlayback = ttsCalls.length;
  const migratedNarration = await hear(migratedPlan, freshPlayback, migratedPlan.parts[0]);
  const migratedDialogue = await hear(migratedPlan, freshPlayback, migratedPlan.parts[1]);
  assert.equal(migratedNarration.source, 'shared');
  assert.equal(migratedDialogue.source, 'shared');
  assert.deepEqual(migratedNarration.audio, waveFor('narrator', '增牛曾经来过这里。'), 'the new reading is served');
  assert.deepEqual(migratedDialogue.audio, waveFor('actor', dialogue),
    'the unchanged sentence reuses the old object');
  assert.equal(ttsCalls.length, callsBeforePlayback, 'both migrated parts are already stored');

  // The original playback stays bound to the retained manifest and old pronunciation.
  const oldNarration = await hear(castPlan, playback, castPlan.parts[0]);
  assert.equal(oldNarration.source, 'shared');
  assert.deepEqual(oldNarration.audio, waveFor('narrator', narration), 'the old session still hears the old reading');
  assert.equal(ttsCalls.length, callsBeforePlayback);

  const rollback = await json(await request(`${planPath}/rollback`, admin, {
    ...pickBase(migratedView),
    chapter_ordinal: 1,
    expected_generation: migratedView.generation,
    plan_revision_id: firstView.plan_revision_id,
    manifest_id: firstView.manifest_id,
    request_id: randomUUID(),
    confirm: true,
  }));
  assert.equal(rollback.plan_revision_id, firstView.plan_revision_id);
  assert.equal(rollback.manifest_id, firstView.manifest_id);
  assert.ok(Number.isSafeInteger(rollback.generation) && rollback.generation > migratedView.generation);
  const restored = await planView();
  assert.equal(restored.plan_revision_id, firstView.plan_revision_id);
  assert.equal(restored.manifest_id, firstView.manifest_id);
  assert.equal(restored.generation, rollback.generation);

  const restoredPlayback = randomUUID();
  const restoredPlan = await json(await request(`${castPath}/plan`, reader, {
    content_version: 1, playback_id: restoredPlayback, chapter_ordinal: 1, source: 'text',
    start: 0, end: chapterText.length, plan_protocol: 1,
  }));
  assert.equal(restoredPlan.plan_revision_id, firstView.plan_revision_id);
  assert.equal(restoredPlan.manifest_id, firstView.manifest_id);
  assert.equal(restoredPlan.parts[1].character_id, readerCharacterId(book.id, characterId));
  const callsBeforeRestored = ttsCalls.length;
  const restoredNarration = await hear(restoredPlan, restoredPlayback, restoredPlan.parts[0]);
  assert.deepEqual(restoredNarration.audio, waveFor('narrator', narration), 'rollback restores the old object');
  assert.equal(ttsCalls.length, callsBeforeRestored, 'rollback must not synthesize');

  const store = new SharedAudio(app.db, app.config.dbPath, { minimumFreeBytes: 0, capacityBytes: 16_777_216 });
  const regenerationPath = `/api/admin/tts/books/${book.id}/cast/regeneration`;
  const regenerateWhile = async (fill: () => void) => {
    const started = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<void>();
    pauseActor = () => {
      started.resolve();
      return finished.promise;
    };
    let jobId: string;
    try {
      const queued = await json(await request(regenerationPath, admin, {
        start: 1, end: 1, character_id: characterId, expected_cast_revision_id: cast.cast_revision_id, confirm: true,
      }), 202);
      jobId = queued.job_id;
      await Promise.race([started.promise, delay(3_000, undefined, { ref: false }).then(() => assert.fail('actor request did not start'))]);
      fill();
    } finally {
      pauseActor = undefined;
      finished.resolve();
    }
    return waitUntil(async () => (await json(await request(`/api/admin/tts/audio-jobs/${jobId}`, admin))).job,
      (value) => ['ready', 'failed', 'superseded'].includes(value.status));
  };
  const heading = restored.parts.find((part: { source: string }) => part.source === 'heading');
  assert.ok(heading);
  const current = { book_id: book.id, content_version: 1, chapter_ordinal: 1, cast_revision_id: cast.cast_revision_id!,
    plan_revision_id: restored.plan_revision_id, manifest_id: restored.manifest_id, format: DEFAULT_FORMAT };
  const headingKey = { ...current, source: 'heading' as const, start: heading.start, end: heading.end };
  assert.equal(store.lookup(headingKey), null);
  const titled = await regenerateWhile(() => {
    assert.ok(store.putImmediate(headingKey, { audio: waveFor('narrator', '第一章'), contentType: 'audio/wav',
      actualVoiceId: 'narrator', provider: 'qwen', roleKey: 'null' }));
  });
  assert.equal(titled.status, 'ready', JSON.stringify(titled));
  const published = await planView();
  assert.equal(published.plan_revision_id, restored.plan_revision_id);
  assert.notEqual(published.manifest_id, restored.manifest_id);
  assert.ok(store.lookup({ ...headingKey, manifest_id: published.manifest_id }));

  const actor = castPlan.parts[1];
  const actorKey = { ...current, manifest_id: published.manifest_id, source: 'text' as const, start: actor.start, end: actor.end };
  const conflicting = await regenerateWhile(() => {
    app.db.prepare('UPDATE shared_audio_segments SET actual_voice_id = ? WHERE id = ?')
      .run('changed-by-another-writer', segmentId(actorKey));
  });
  assert.equal(conflicting.status, 'failed', JSON.stringify(conflicting));
  assert.equal(conflicting.error, 'diff_stale');
  assert.equal((await planView()).manifest_id, published.manifest_id);
});

test('legacy shared audio without a manifest is registered once and survives restarts', { timeout: 15_000 }, async (t) => {
  const upstream = createServer(async (request, response) => {
    for await (const _ of request) { /* consume the request */ }
    response.writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ choices: [{ message: { content: '{"characters":[],"dialogue":[]}' } }] }));
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => new Promise<void>((resolve) => upstream.close(() => resolve())));
  const baseUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;

  const passphrase = 'local-legacy-migration';
  const directory = mkdtempSync(join(tmpdir(), 'pbs-reading-plan-migration-'));
  const env = {
    [adminKey]: passphrase,
    PBS_DB_PATH: join(directory, 'legacy.db'),
    PBS_AUDIO_MAX_BYTES: '16777216',
    PBS_AUDIO_MIN_FREE_BYTES: '0',
    PBS_AI_ACCOUNTS: JSON.stringify([{ id: 'ai', label: 'Local AI', base_url: `${baseUrl}/v1`, local: true,
      models: [{ id: 'model', label: 'Local model', structured: true }] }]),
    PBS_TTS_ACCOUNTS: JSON.stringify([{ id: 'tts', label: 'Local TTS', base_url: baseUrl, local: true,
      provider: 'qwen', allow_storage: true,
      voices: [{ id: 'narrator', label: 'Narrator', gender: 'neutral', language: 'zh-CN', provider_voice_id: 'narrator' }] }]),
  };
  const opened: TestApp[] = [];
  t.after(async () => {
    for (const app of opened.splice(0)) await app.close().catch(() => undefined);
    rmSync(directory, { recursive: true, force: true });
  });
  const open = async () => {
    const app = await startTestServer(env);
    opened.push(app);
    return app;
  };
  const stop = async (app: TestApp) => {
    const index = opened.indexOf(app);
    if (index !== -1) opened.splice(index, 1);
    await app.close();
  };

  const first = await open();
  const book = createBook(first.db, { title: 'Legacy shelf', language: 'zh-CN',
    chapters: [{ title: '第一章', text: '旧章节正文。' }] });
  const firstAdmin = await first.login('admin', passphrase);
  const post = (path: string, data: unknown, method = 'POST') =>
    first.request(path, auth(firstAdmin, jsonBody(data, { method })));
  await json(await post('/api/admin/ai/settings', { account_id: 'ai', model_id: 'model' }, 'PUT'));
  const { job } = await json(await post('/api/admin/ai/jobs', { book_id: book.id }), 202);
  await waitUntil(
    async () => json(await first.request(`/api/admin/ai/jobs/${job.id}`, auth(firstAdmin))),
    (data) => data.job.status === 'ready',
  );
  const { revision } = await json(await post(`/api/admin/ai/jobs/${job.id}/result`, { publish: true, patch: {} }, 'PUT'));
  const cast = first.bookCast.saveDraft(book.id, {
    content_version: book.contentVersion ?? 1,
    analysis_revision_id: revision.id,
    narration_voice_id: 'narrator',
    fallback: 'sentence',
  }, { publish: true });
  const castId = cast.cast_revision_id!;
  assert.match(castId, uuid);
  const legacyChapter = chapterId({
    book_id: book.id, content_version: book.contentVersion ?? 1, cast_revision_id: castId, chapter_ordinal: 1,
  });
  first.db.prepare(`INSERT INTO shared_audio_chapters
    (id, book_id, content_version, cast_revision_id, chapter_ordinal, expected, reclaimed)
    VALUES (?, ?, ?, ?, 1, NULL, 0)`)
    .run(legacyChapter, book.id, book.contentVersion ?? 1, castId);
  const storage = new SharedAudio(first.db, env.PBS_DB_PATH, { minimumFreeBytes: 0 });
  const key = { book_id: book.id, content_version: book.contentVersion ?? 1, cast_revision_id: castId,
    chapter_ordinal: 1, source: 'text' as const, start: 0, end: 6 };
  assert.ok(storage.putImmediate(key, { audio: buildSineWav({ sampleRate: 24000, durationMs: 80, frequencyHz: 440 }),
    contentType: 'audio/wav', actualVoiceId: 'narrator', provider: 'qwen', roleKey: 'null' }));
  await stop(first);

  const snapshot = (app: TestApp) => ({
    plans: (app.db.prepare('SELECT * FROM tts_reading_plans').all() as Array<Record<string, any>>)
      .map(({ id, origin, analysis_revision_id }) => ({ id, origin, analysis_revision_id })),
    manifests: (app.db.prepare(`SELECT id, plan_id, storage_chapter_id, state, cast_revision_id
      FROM tts_audio_manifests`).all() as Array<Record<string, any>>)
      .map(({ id, plan_id, storage_chapter_id, state, cast_revision_id }) =>
        ({ id, plan_id, storage_chapter_id, state, cast_revision_id })),
    heads: (app.db.prepare('SELECT plan_id, generation FROM tts_plan_heads').all() as Array<Record<string, any>>)
      .map(({ plan_id, generation }) => ({ plan_id, generation })),
  });

  const second = await open();
  const migrated = snapshot(second);
  assert.equal(migrated.plans.length, 1, 'legacy audio is registered as one plan');
  assert.equal(migrated.plans[0]!.origin, 'legacy');
  assert.equal(migrated.plans[0]!.analysis_revision_id, revision.id);
  assert.equal(migrated.manifests.length, 1, 'legacy audio is registered as one active manifest');
  assert.equal(migrated.manifests[0]!.storage_chapter_id, legacyChapter, 'the physical legacy chapter id is preserved');
  assert.equal(migrated.manifests[0]!.state, 'active');
  assert.equal(migrated.manifests[0]!.plan_id, migrated.plans[0]!.id);
  assert.equal(migrated.manifests[0]!.cast_revision_id, castId);
  assert.deepEqual(migrated.heads, [{ plan_id: migrated.plans[0]!.id, generation: 1 }]);
  assert.equal(listTtsAttemptUsage(second.db).summary.requests, 0, 'migration must not synthesize');

  const admin = await second.login('admin', passphrase);
  const view = await json(await second.request(`/api/admin/tts/books/${book.id}/reading-plan?chapter_ordinal=1`, auth(admin)));
  assert.equal(view.plan_revision_id, migrated.plans[0]!.id);
  assert.equal(view.manifest_id, migrated.manifests[0]!.id);
  assert.equal(view.generation, 1);
  assert.equal(view.content_version, book.contentVersion ?? 1);
  assert.equal(view.content_hash, book.contentHash);
  assert.equal(view.analysis_revision_id, revision.id);
  assert.equal(view.cast_revision_id, castId);
  await stop(second);

  const third = await open();
  assert.deepEqual(snapshot(third), migrated, 'opening the same database again must not duplicate migration rows');
  assert.equal(listTtsAttemptUsage(third.db).summary.requests, 0);

  // A new cast can inherit legacy inventory even after startup migration has finished.
  const next = third.bookCast.saveDraft(book.id, { content_version: key.content_version, analysis_revision_id: revision.id,
    narration_voice_id: 'narrator', fallback: 'sentence' }, {publish:true});
  const inherited = snapshot(third);
  assert.ok(inherited.manifests.some(m => m.cast_revision_id === next.cast_revision_id && m.state === 'active'));
  await stop(third);
  const fourth = await open();
  assert.deepEqual(snapshot(fourth), inherited, 'restarting cannot change the preceding manifest of a pending diff');
});
