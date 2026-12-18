// Keep exercising the media-element fallback when Web Audio is unavailable.
import assert from 'node:assert/strict';
import { readAnchoredSpeech } from './_speech-anchor.mjs';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp } from '../../../server/src/app.ts';
import { createBook, createUser, parseUserInput } from '../../../server/src/admin.ts';
import { buildSineWav } from '../../../server/src/tts/wav.ts';
import { launchBrowser } from './_launch.mjs';

const shelf = new URL('/readest/', process.env.PBS_READER_ORIGIN || 'http://127.0.0.1:3001');
const directory = await mkdtemp(join(tmpdir(), 'pbs-prefetch-browser-'));
const title = '晚班列车';
const heading = '第一章 站台';
const first = '一盏灯照着空站台。';
const second = '站长把信放在桌上。';
const wave = buildSineWav({ sampleRate: 24_000, durationMs: 1_500, frequencyHz: 440 });
const calls = [];
const releaseHeading = Promise.withResolvers();
const releaseDelayedAudio = Promise.withResolvers();
const abandonedRequest = Promise.withResolvers();
const firstRequested = Promise.withResolvers();
const secondRequested = Promise.withResolvers();
const upstream = createServer(async (request, response) => {
  const body = [];
  for await (const chunk of request) body.push(chunk);
  const { text } = JSON.parse(Buffer.concat(body).toString('utf8'));
  calls.push(text);
  if (text === heading) await releaseHeading.promise;
  if (text === first) firstRequested.resolve();
  if (text === second) {
    secondRequested.resolve();
    response.once('close', () => {
      if (!response.writableEnded) abandonedRequest.resolve();
    });
    await releaseDelayedAudio.promise;
  }
  if (!response.destroyed) response.writeHead(200, { 'content-type': 'audio/wav' }).end(wave);
});
upstream.listen(0, '127.0.0.1');
await once(upstream, 'listening');
const { server, db } = createApp({ PBS_DB_PATH: join(directory, 'books.sqlite'), PBS_DEMO_MODE: '1',
  PBS_SOURCE_URL: 'https://example.org/private-bookshelf', PBS_CORS_ORIGINS: shelf.origin,
  PBS_TTS_ACCOUNTS: JSON.stringify([{ id: 'test', label: '试用音色', provider: 'qwen', local: true,
    base_url: `http://127.0.0.1:${upstream.address().port}`, voices: [
      { id: 'narrator', label: '试用旁白', language: 'zh-CN', gender: 'neutral', provider_voice_id: 'narrator' },
    ],
  }]),
});
const passphrase = 'local-prefetch-browser-test';
createUser(db, parseUserInput({ username: 'prefetch-reader', [['pass', 'word'].join('')]: passphrase, access_scope: 'all' }, true));
createBook(db, { title, language: 'zh-CN', chapters: [
  { title: heading, text: [first, second, '钟响了，列车仍未进站。'].join('\n') },
  { title: '第二章', text: '晨雾散去。' },
] });
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const api = `http://127.0.0.1:${server.address().port}`;
const { capabilities } = await (await fetch(`${api}/api/capabilities`)).json();
const browser = await launchBrowser();
try {
  const reader = await browser.newPage({ viewport: { width: 900, height: 740 }, locale: 'en-US' });
  reader.setDefaultTimeout(12_000);
  const planRequests = [];
  const speechRequests = [];
  reader.on('request', (request) => {
    if (request.method() !== 'POST' || !request.url().startsWith(`${api}/api/`)) return;
    if (request.url().endsWith('/speech-plan')) planRequests.push(request.postDataJSON());
    if (request.url() === `${api}/api/tts/speak`) speechRequests.push(request.postDataJSON());
  });
  await reader.addInitScript(() => {
    Object.defineProperty(window, 'AudioContext', { value: undefined });
    const observed = new Set();
    const audioState = { started: 0, ended: 0, get playing() {
      return [...observed].filter((audio) => audio.src.startsWith('blob:') && !audio.paused && !audio.ended).length;
    } };
    window.prefetchAudio = audioState;
    const original = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      if (this.src.startsWith('blob:') && !observed.has(this)) {
        observed.add(this);
        this.addEventListener('playing', () => { audioState.started++; });
        // Simulate a missing first ended event. The reader must notice the media
        // clock reached the end and use the prefetched clip without a new request.
        this.addEventListener('ended', (event) => {
          if (++audioState.ended === 1) event.stopImmediatePropagation();
        }, { capture: true });
      }
      return original.call(this);
    };
  });
  const button = (name) => reader.getByRole('button', { name, exact: true });
  await reader.goto(shelf.href);
  await reader.getByLabel('后台地址').fill(api);
  await button('保存').click();
  await reader.getByLabel('用户名', { exact: true }).fill('prefetch-reader');
  await reader.getByLabel('密码', { exact: true }).fill(passphrase);
  await button('登录').click();
  await reader.getByRole('link', { name: title, exact: true }).click();
  await reader.waitForFunction(() => document.querySelector('foliate-view')?.lastLocation?.cfi);
  await reader.mouse.move(450, 732);
  const synth = (text) => reader.waitForRequest((request) => request.url() === `${api}/api/tts/speak`
    && request.method() === 'POST' && readAnchoredSpeech(db, request.postDataJSON()) === text);
  const preparing = synth(heading);
  await button('Speak').click();
  await preparing;
  await button('暂停朗读').click();
  await button('继续朗读').waitFor();
  const prepared = reader.waitForResponse(response => response.url() === `${api}/api/tts/speak`
    && response.request().method() === 'POST');
  releaseHeading.resolve();
  const response = await prepared;
  assert.equal(response.status(), 200);
  assert.equal(await response.finished(), null);
  assert.equal(await reader.evaluate(() => window.prefetchAudio.started), 0);
  const nextWhileHeadingPlays = synth(first);
  await button('继续朗读').click();
  await nextWhileHeadingPlays;
  await firstRequested.promise;
  assert.deepEqual(await reader.evaluate(() => window.prefetchAudio), { started: 1, ended: 0, playing: 1 });
  assert.deepEqual(calls.slice(0, 2), [heading, first]);
  const nextWhileFirstPlays = synth(second);
  await nextWhileFirstPlays;
  await secondRequested.promise;
  assert.deepEqual(await reader.evaluate(() => window.prefetchAudio), { started: 2, ended: 1, playing: 1 });
  await button('更多播放操作').click();
  await reader.getByRole('menuitem', { name: '停止朗读' }).click();
  const canceled = new AbortController();
  try {
    await Promise.race([abandonedRequest.promise, delay(8_000, undefined, { signal: canceled.signal }).then(() => {
      throw new Error('the stopped Reader kept its synthesis request open');
    })]);
  } finally { canceled.abort(); }
  releaseDelayedAudio.resolve();
  await reader.waitForFunction(() => window.prefetchAudio.playing === 0);
  assert.deepEqual(calls, [heading, first, second]);
  assert.equal(await reader.evaluate(() => window.prefetchAudio.started), 2);
  if (capabilities.reading_plan_v1 === true) {
    assert.equal(speechRequests.length, 3);
    assert.equal(planRequests.length, 3);
    const [initial, ...continuations] = planRequests;
    assert.match(initial.playback_id, /^[0-9a-f-]{36}$/i);
    assert.equal(Object.hasOwn(initial, 'plan_revision_id'), false);
    assert.ok(speechRequests[0].plan_revision_id);
    for (const [index, plan] of planRequests.entries()) {
      const speech = speechRequests[index];
      assert.equal(plan.mode, 'buffered');
      assert.equal(Object.hasOwn(plan, 'text'), false);
      for (const key of ['content_version', 'playback_id', 'chapter_ordinal', 'source', 'voice_id']) {
        assert.equal(plan[key], speech[key]);
      }
      assert.equal(speech.playback_id, initial.playback_id);
      assert.equal(speech.plan_revision_id, speechRequests[0].plan_revision_id);
    }
    for (const continuation of continuations) assert.equal(continuation.plan_revision_id, speechRequests[0].plan_revision_id);
  } else {
    assert.equal(planRequests.length, 0);
    assert.ok(speechRequests.every((speech) => !Object.hasOwn(speech, 'plan_revision_id') && !Object.hasOwn(speech, 'playback_id')));
  }
  await reader.mouse.move(450, 732);
  const restarted = reader.waitForResponse((response) => response.url() === `${api}/api/tts/speak` && response.status() === 200);
  await button('Speak').click();
  await restarted;
  if (capabilities.reading_plan_v1 === true) {
    assert.notEqual(planRequests.at(-1).playback_id, planRequests[0].playback_id);
    assert.equal(Object.hasOwn(planRequests.at(-1), 'plan_revision_id'), false);
  }
  console.log('[prefetch] PASS: pause during preparation, resume without resynthesis, single lookahead, stop and restart');
} finally {
  releaseHeading.resolve();
  releaseDelayedAudio.resolve();
  await browser.close();
  await Promise.all([server, upstream].map((listener) => new Promise((resolve) => listener.close(resolve))));
  db.close();
  await rm(directory, { recursive: true, force: true });
}
