import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createBook, createUser, parseUserInput } from '../src/admin.ts';
import { buildSineWav } from '../src/tts/wav.ts';
import { auth, jsonBody, startTestServer } from './helpers.ts';

const passField = ['pass', 'word'].join('');
const adminKey = ['PBS_ADMIN', passField.toUpperCase()].join('_');
const readerName = 'playback-reader';
export const origin = 'http://127.0.0.1:9000';
// SSML normalization replaces the ellipsis. The recorded chapter must still use its own media clock.
export const heading = '雨夜……';
export const firstSentence = '雨落站台。';
export const secondSentence = '列车进站。';
const nextHeading = '清晨';
const nextText = '窗外天亮了。';
const partialHeading = '午后';
const partialText = '云层散开了。';
const characterName = '林舟';
const dialogue = [firstSentence, nextText];
export const sampleRate = 24_000;
export const completeChapters = [[heading, firstSentence, secondSentence], [nextHeading, nextText]];

export type VirtualSession = {
  mode: 'virtual'; sid: string; process_generation: string; audio_path: string;
  playback_id: string; book_id: string; chapter_ordinal: number; content_version: number;
  cast_revision_id: string; plan_revision_id: string; manifest_id: string;
  duration_ms: number; start_position_ms: number; seekable: boolean; timeline_available: boolean;
};

type Job = { id: string; status: string; progress?: { chapters_completed: number } };

export async function expectStatus(response: Response, status: number) {
  if (response.status !== status) assert.equal(response.status, status, await response.text());
  return response;
}

export async function json<T>(response: Response, status = 200): Promise<T> {
  return (await expectStatus(response, status)).json() as Promise<T>;
}

async function waitForJob(read: () => Promise<Job>) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const job = await read();
    if (job.status === 'ready') return job;
    assert.ok(!['failed', 'canceled', 'superseded'].includes(job.status), JSON.stringify(job));
    await delay(25);
  }
  assert.fail('fixture job did not become ready');
}

export async function playbackFixture(t: Pick<TestContext, 'after'>, options: {
  origin?: string;
  browser?: boolean;
  headingOnly?: boolean;
  coldStart?: boolean;
  parallelRefill?: boolean;
  longChapter?: boolean;
  inventory?: boolean;
  failSpeech?: (text: string) => number | undefined;
  missingSentences?: string[];
} = {}) {
  const clips = new Map([...completeChapters.flat(), ...(options.browser ? [] : [partialHeading]), ...(options.inventory ? options.missingSentences ?? [partialText] : [])]
    .map((text, index) => [text, buildSineWav({ sampleRate,
      durationMs: options.longChapter && index < 3 ? 11_000 : options.browser ? 4_000 + index * 500 : 60 + index * 20,
      frequencyHz: 250 + index * 100,
    })]));
  const calls: string[] = [];
  const speakers = new Map<string, string>();
  const upstream = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (request.url === '/v1/chat/completions') {
      const material = JSON.parse(body.messages.at(-1).content) as {
        passages: { id: number; text: string }[]; characters?: { character_id: string }[];
      };
      if (material.characters?.[0]?.character_id) {
        const characters = material.characters.map(({ character_id }) => ({ character_id, tier: 'main' }));
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ characters, relations: [] }) } }],
        }));
        return;
      }
      const evidence = options.browser ? material.passages.flatMap(({ id, text }) =>
        dialogue.filter((quote) => text.includes(quote)).map((quote) => ({ passage: id, quote }))) : [];
      const result = {
        characters: evidence.length ? [{ name: characterName, evidence }] : [],
        dialogue: evidence.map((part) => ({ ...part, character_name: characterName })),
      };
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [
        { message: { content: JSON.stringify(result) } },
      ] }));
      return;
    }
    const { text, speaker } = body as { text: string; speaker: string };
    calls.push(text);
    speakers.set(text, speaker);
    const failure = options.failSpeech?.(text);
    if (failure) { response.writeHead(failure).end(); return; }
    const clip = clips.get(text);
    if (clip) response.writeHead(200, { 'content-type': 'audio/wav' }).end(clip);
    else response.writeHead(422).end();
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => new Promise<void>((resolve) => upstream.close(() => resolve())));
  const base = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  const passphrase = randomUUID();
  const adminPassphrase = randomUUID();
  const app = await startTestServer({
    [adminKey]: adminPassphrase,
    PBS_CORS_ORIGINS: options.origin ?? origin,
    PBS_CONTINUOUS_PLAYBACK_ENABLED: 'true',
    PBS_VIRTUAL_AUDIO_ENABLED: 'true',
    // Retired variable must not restrict virtual playback to the listed account.
    PBS_VIRTUAL_AUDIO_USERS: readerName,
    PBS_AUDIO_MAX_BYTES: '16777216',
    PBS_AUDIO_MIN_FREE_BYTES: '0',
    PBS_AI_ACCOUNTS: JSON.stringify([{ id: 'ai', label: 'Test', base_url: `${base}/v1`, local: true,
      models: [{ id: 'model', label: 'Test', structured: true }] }]),
    PBS_TTS_ACCOUNTS: JSON.stringify([{ id: 'tts', label: 'Test', base_url: base, local: true, provider: 'qwen', max_parallel: options.missingSentences || options.parallelRefill ? 2 : 1,
      voices: [
        { id: 'narrator', label: 'Narrator', gender: 'neutral', language: 'zh-CN', provider_voice_id: 'fixture' },
        ...(options.browser ? [{ id: 'character', label: characterName, gender: 'neutral', language: 'zh-CN',
          provider_voice_id: 'fixture-character' }] : []),
      ] }]),
  });
  t.after(() => app.close());
  const otherName = 'playback-other';
  const owner = createUser(app.db, parseUserInput({ username: readerName, [passField]: passphrase, access_scope: 'all' }, true));
  createUser(app.db, parseUserInput({ username: otherName, [passField]: passphrase, access_scope: 'all' }, true));
  const [admin, reader, other] = await Promise.all([app.login('admin', adminPassphrase), app.login(readerName, passphrase),
    app.login(otherName, passphrase)]);
  const send = (path: string, token: string, body: unknown, method = 'POST') =>
    app.request(path, auth(token, jsonBody(body, { method })));
  const book = createBook(app.db, { title: 'Playback session fixture', author: '测试作者', language: 'zh-CN', chapters: [
    ...completeChapters.map(([title, ...sentences]) => ({ title, text: sentences.join('') })),
    ...(options.browser ? [] : [{ title: partialHeading, text: options.missingSentences?.join('') ?? partialText }]),
  ] });
  const bookPath = `/api/books/${book.id}`;
  const contentVersion = book.contentVersion ?? 1;
  await expectStatus(await send('/api/admin/ai/settings', admin, { account_id: 'ai', model_id: 'model' }, 'PUT'), 200);
  const { job: analysis } = await json<{ job: Job }>(await send('/api/admin/ai/jobs', admin, { book_id: book.id }), 202);
  const analysisPath = `/api/admin/ai/jobs/${analysis.id}`;
  await waitForJob(async () => (await json<{ job: Job }>(await app.request(analysisPath, auth(admin)))).job);
  const { revision } = await json<{ revision: { id: string } }>(
    await send(`${analysisPath}/result`, admin, { publish: true, patch: {} }, 'PUT'));

  const characters = options.browser ? app.bookCast.getAdmin(book.id).characters : [];
  if (options.browser) assert.deepEqual(characters.map(({ name }) => name), [characterName]);
  const draft = {
    content_version: contentVersion, analysis_revision_id: revision.id, narration_voice_id: 'narrator', fallback: 'sentence',
    assignments: characters.map(({ id }) => ({ character_id: id, voice_id: 'character' })),
  };
  const cast = options.inventory
    ? await json<{ cast_revision_id: string }>(await send(`/api/admin/tts/books/${book.id}/cast`, admin, { ...draft, publish: true }, 'PUT'))
    : app.bookCast.saveDraft(book.id, draft, { publish: true });
  assert.ok(cast.cast_revision_id);
  async function prepareHeading(chapter: number, text: string) {
    const scope = { playback_id: randomUUID(), content_version: contentVersion, chapter_ordinal: chapter,
      source: 'heading', start: 0, end: text.length };
    const plan = await json<{ plan_revision_id: string; manifest_id: string }>(await send(`${bookPath}/book-cast/plan`, reader,
      { ...scope, plan_protocol: 1 }));
    const audio = await expectStatus(await send(`${bookPath}/book-cast/speak`, reader, {
      ...scope, cast_revision_id: cast.cast_revision_id, plan_revision_id: plan.plan_revision_id,
      manifest_id: plan.manifest_id, sentence_start: 0, rate: 1,
    }), 200);
    assert.deepEqual(Buffer.from(await audio.arrayBuffer()), clips.get(text));
  }
  if (options.coldStart) {
    assert.equal(calls.length, 0);
  } else if (options.headingOnly) {
    // Leave both dialogue and narration missing for a mixed live/shared session.
    await prepareHeading(1, heading);
    assert.deepEqual(calls, [heading]);
  } else {
    const jobsPath = '/api/admin/tts/audio-jobs';
    const generation = options.inventory ? undefined : (await json<{ job: Job }>(await send(jobsPath, admin, {
      book_id: book.id, selection: { kind: 'range', start: 1, end: completeChapters.length },
    }), 202)).job;
    const generated = await waitForJob(async () => generation ? (await json<{ job: Job }>(
      await app.request(`${jobsPath}/${generation.id}`, auth(admin)))).job :
      (await json<{ jobs: Job[] }>(await app.request(jobsPath, auth(admin)))).jobs[0] ?? { id: '', status: 'waiting' });
    assert.equal(generated.progress?.chapters_completed, options.inventory ? 1 : completeChapters.length);

    if (options.browser) {
      for (const text of clips.keys()) {
        assert.equal(speakers.get(text), dialogue.includes(text) ? 'fixture-character' : 'fixture', text);
      }
    } else if (!options.inventory) {
      await prepareHeading(3, partialHeading);
    }
    assert.deepEqual([...calls].sort(), options.inventory ? [...completeChapters[0]!].sort() : [...clips.keys()].sort());
  }

  const createBody = () => ({
    request_id: randomUUID(), playback_id: randomUUID(), chapter_ordinal: 1, content_version: contentVersion,
    reader_version: `v${contentVersion}:${book.contentHash}`, cast_revision_id: cast.cast_revision_id,
    source: 'text', offset: 0,
  });
  const open = (body = createBody(), token = reader) => send(`${bookPath}/playback-sessions`, token, body);
  const openVirtual = async (body = createBody(), token = reader) => {
    const session = await json<VirtualSession>(await open(body, token));
    assert.equal(session.mode, 'virtual');
    return session;
  };
  return { app, admin, reader, other, owner, loginReaderAgain: () => app.login(readerName, passphrase),
    readerName, passphrase, adminPassphrase, calls, clips, speakers, book, bookPath, send, createBody, open, openVirtual };
}
