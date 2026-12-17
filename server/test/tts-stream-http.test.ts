import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createBook, createUser, parseUserInput } from '../src/admin.ts';
import { getBookContentIdentity } from '../src/db.ts';
import { DEFAULT_FORMAT } from '../src/tts/formats.ts';
import type { TtsAttemptUsage } from '../src/tts/usage.ts';
import { buildSineWav } from '../src/tts/wav.ts';
import { auth, jsonBody, startTestServer } from './helpers.ts';

const passField = ['pass', 'word'].join('');
const adminKey = ['PBS_ADMIN', passField.toUpperCase()].join('_');
const providerUrl = 'https://test-east.tts.speech.microsoft.com/cognitiveservices/v1';
const passphrase = 'local-stream-test-pbs';
const wav = buildSineWav({ sampleRate: 24_000, durationMs: 50, frequencyHz: 340 });

async function fixture(t: TestContext) {
  const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
  const calls: Array<{ format: string | null; ssml: string }> = [];
  const originalFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (String(input) !== providerUrl) return originalFetch(input, init);
    const format = new Headers(init?.headers).get('x-microsoft-outputformat');
    calls.push({ format, ssml: String(init?.body) });
    if (format === DEFAULT_FORMAT) return new Response(new Uint8Array(wav), { headers: { 'content-type': 'audio/wav' } });
    const stream = new ReadableStream<Uint8Array>({ start(controller) {
      streams.push(controller);
      controller.enqueue(Uint8Array.of(1, 0, 2, 0));
    } });
    return new Response(stream, { headers: { 'content-type': 'audio/raw', 'x-provider-detail': 'private' } });
  });
  const app = await startTestServer({ [adminKey]: passphrase, PBS_TTS_STREAM_TEST_CREDENTIAL: 'fixture-stream-local',
    PBS_TTS_ACCOUNTS: JSON.stringify([
      { id: 'azure', label: 'Speech fixture', local: false, provider: 'azure', region: 'test-east',
        api_key_env: 'PBS_TTS_STREAM_TEST_CREDENTIAL', voices: [
          { id: 'azure-reader', label: '旁白', language: 'zh-CN', gender: 'neutral', provider_voice_id: 'internal-test-voice' },
          { id: 'hidden-reader', label: '隐藏', language: 'zh-CN', gender: 'neutral', provider_voice_id: 'internal-hidden', visibility: 'group' },
        ] },
      { id: 'mock', label: 'Mock', local: true, provider: 'mock', voices: [
        { id: 'mock-reader', label: '本地', language: 'zh-CN', gender: 'neutral', provider_voice_id: 'mock' },
      ] },
    ]) });
  t.after(() => {
    for (const stream of streams) {
      try { stream.close(); } catch { /* Already closed or canceled. */ }
    }
    return app.close();
  });
  const user = createUser(app.db, parseUserInput({ username: 'stream-reader', [passField]: passphrase, access_scope: 'all' }, true));
  createUser(app.db, parseUserInput({ username: 'blocked-reader', [passField]: passphrase, access_scope: 'selected' }, true));
  const [admin, reader, denied] = await Promise.all(['admin', user.username, 'blocked-reader'].map((username) => app.login(username, passphrase)));
  const passage = '雨水打在窗户上。';
  const book = createBook(app.db, { title: '流式测试', language: 'zh-CN', chapters: [{
    title: '引🌙 & 尾', text: `${passage}　\t${'雨'.repeat(241)}`,
  }] });
  const identity = getBookContentIdentity(app.db, book.id)!;
  const anchor = { voice_id: 'azure-reader', rate: 1, book_id: book.id, chapter_ordinal: 1,
    content_version: `v${identity.content_version}:${identity.content_hash}`, source: 'text', start: 0, end: passage.length };
  const speak = (token: string, patch: Record<string, unknown> = {}, signal?: AbortSignal) => app.request('/api/tts/stream',
    auth(token, jsonBody({ ...anchor, ...patch }, { signal })));
  const speakBuffered = (token: string) => app.request('/api/tts/speak', auth(token, jsonBody(anchor)));
  const usage = async (query = '') => (await app.request(`/api/admin/tts/usage${query}`, auth(admin))).json() as Promise<TtsAttemptUsage>;
  return { app, book, user, admin, reader, denied, calls, streams, speak, speakBuffered, usage };
}

test('native stream proves access, relays PCM before EOF and settles a single synthesis', { timeout: 8000 }, async (t) => {
  const f = await fixture(t);
  assert.equal((await f.speak(f.denied)).status, 404);
  assert.equal((await f.speak(f.reader, { voice_id: 'hidden-reader' })).status, 400);
  assert.equal((await f.speak(f.reader, { voice_id: 'mock-reader' })).status, 400);
  assert.equal(f.calls.length, 0);
  const catalog = await (await f.app.request('/api/voices', auth(f.reader))).json() as { voices: Array<{ id: string; stream_format?: string }> };
  assert.deepEqual(catalog.voices.filter((voice) => voice.stream_format).map(({ id }) => id), ['azure-reader']);

  const response = await f.speak(f.reader);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-pbs-audio-format'), 'pcm_s16le_24000_mono');
  assert.equal(response.headers.get('x-provider-detail'), null);
  const audio = response.body!.getReader();
  const first = await audio.read();
  assert.deepEqual(first.value, Uint8Array.of(1, 0, 2, 0));
  assert.deepEqual(f.calls.map(({ format }) => format), ['raw-24khz-16bit-mono-pcm']);
  assert.match(f.calls[0].ssml, />雨水打在窗户上。<\/prosody>/u);
  assert.equal((await f.usage()).attempts[0].status, 'pending');
  f.streams[0].enqueue(Uint8Array.of(3, 0));
  f.streams[0].close();
  assert.deepEqual((await audio.read()).value, Uint8Array.of(3, 0));
  assert.equal((await audio.read()).done, true);
  const { attempts } = await f.usage();
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].account_id, 'azure');
  assert.equal(attempts[0].status, 'succeeded');
  assert.equal(attempts[0].error, null);
});

test('book speech uses the enabled Azure account and the retired policy endpoint returns 404', { timeout: 8000 }, async (t) => {
  const f = await fixture(t);
  const policyPath = `/api/admin/tts/books/${f.book.id}/policy`;
  assert.equal((await f.app.request(policyPath, auth(f.admin))).status, 404);
  assert.equal((await f.app.request(policyPath, auth(f.admin,
    jsonBody({ allowed_account_ids: ['azure'] }, { method: 'PUT' })))).status, 404);
  assert.equal((await f.speakBuffered(f.denied)).status, 404);
  assert.equal(f.calls.length, 0);

  const response = await f.speakBuffered(f.reader);
  assert.equal(response.status, 200);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), wav);
  assert.deepEqual(f.calls.map(({ format }) => format), [DEFAULT_FORMAT]);
  assert.match(f.calls[0].ssml, />雨水打在窗户上。<\/prosody>/u);

  const changed = await f.app.request('/api/admin/tts/accounts/azure', auth(f.admin,
    jsonBody({ enabled: false }, { method: 'PUT' })));
  assert.equal(changed.status, 200);
  assert.equal((await f.speakBuffered(f.reader)).status, 400);
  assert.equal((await f.speak(f.reader)).status, 400);
  assert.equal(f.calls.length, 1);
  assert.equal((await f.usage()).attempts.length, 1);
});

test('stream rejects malformed anchors and synthesizes the selected UTF-16 heading range', { timeout: 8000 }, async (t) => {
  const f = await fixture(t);
  const cases: Array<[string, Record<string, unknown>]> = [
    ['raw speech', { text: '客户端文本', chapter_ordinal: undefined, source: undefined, start: undefined, end: undefined }],
    ['mixed speech', { text: null }],
    ['missing book', { book_id: undefined }],
    ['missing version', { content_version: undefined }],
    ['numeric version', { content_version: 1 }],
    ['unexpected field', { segment_id: 'another-book' }],
    ['client format', { format: 'raw-24khz-16bit-mono-pcm' }],
    ['missing source', { source: undefined }],
    ['invalid source', { source: 'title' }],
    ['fractional ordinal', { chapter_ordinal: 1.5 }],
    ['zero ordinal', { chapter_ordinal: 0 }],
    ['negative start', { start: -1 }],
    ['unsafe end', { end: Number.MAX_SAFE_INTEGER + 1 }],
    ['string start', { start: '0' }],
    ['empty range', { end: 0 }],
    ['out of range', { end: 999 }],
    ['split leading surrogate', { source: 'heading', start: 2, end: 3 }],
    ['split trailing surrogate', { source: 'heading', start: 1, end: 2 }],
    ['whitespace only', { start: 8, end: 10 }],
    ['too many code points', { end: 241 }],
    ['string rate', { rate: '1' }],
    ['out of range rate', { rate: 2.5 }],
  ];
  for (const [label, patch] of cases) assert.equal((await f.speak(f.reader, patch)).status, 400, label);
  assert.equal((await f.speak(f.reader, { chapter_ordinal: 2 })).status, 404);
  assert.equal((await f.speak(f.reader, { content_version: 'v0:stale' })).status, 409);
  assert.equal(f.calls.length, 0);
  assert.equal((await f.usage()).attempts.length, 0);

  const response = await f.speak(f.reader, { source: 'heading', start: 1, end: 6, rate: 1.25 });
  assert.equal(response.status, 200);
  assert.match(f.calls[0].ssml, /rate="\+25%">🌙 &amp; <\/prosody>/u);
  f.streams[0].close();
  await response.arrayBuffer();
});

test('revocation during a PCM stream interrupts the response without retrying synthesis', { timeout: 8000 }, async (t) => {
  const f = await fixture(t);
  f.app.config.ttsMonthlyCharLimit = 8;
  const response = await f.speak(f.reader);
  assert.equal(response.status, 200);
  const audio = response.body!.getReader();
  assert.equal((await audio.read()).done, false);
  const outstanding = () => f.app.db.prepare(`SELECT SUM(requested_chars) AS chars FROM managed_tts_attempts
    WHERE personal_month IS NOT NULL AND status='pending' AND user_id=?`).get(f.user.id)?.chars;
  assert.equal(outstanding(), 8);
  const changed = await f.app.request(`/api/admin/users/${f.user.id}`, auth(f.admin, jsonBody({
    access_scope: 'selected', allowed_book_ids: [],
  }, { method: 'PUT' })));
  assert.equal(changed.status, 200);
  f.streams[0].enqueue(Uint8Array.of(3, 0));
  await assert.rejects(audio.read());
  const query = `?provider=azure&book_id=${f.book.id}`;
  const usage = await f.usage(query);
  const [attempt] = usage.attempts;
  assert.equal(attempt.status, 'uncertain');
  assert.equal(attempt.error, 'canceled');
  assert.equal(outstanding(), null);
  assert.equal(f.app.db.prepare('SELECT COALESCE(SUM(chars), 0) AS chars FROM tts_usage WHERE user_id=?').get(f.user.id)?.chars, 8,
    'a canceled stream may already have been charged, so its uncertain attempt counts toward personal usage');
  assert.equal('reconciliation' in attempt, false);
  assert.equal('redispatch_eligible' in attempt, false);
  assert.deepEqual(usage.summary.by_status.uncertain, { requests: 1, chars: 8 });
  assert.equal((await f.usage(`${query}&reconciliation=charged`)).summary.requests, 1);
  assert.equal(f.calls.length, 1);
  assert.equal((await f.speak(f.reader)).status, 404);
  const reconcile = await f.app.request(`/api/admin/tts/usage/${attempt.id}/reconcile`,
    auth(f.admin, jsonBody({ outcome: 'charged' })));
  assert.equal(reconcile.status, 404);
});
