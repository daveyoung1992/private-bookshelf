// Verify that native PCM starts playing before synthesis finishes, then stops on demand.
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
const directory = await mkdtemp(join(tmpdir(), 'pbs-stream-browser-'));
const attempts = Array.from({ length: 3 }, () => ({
  canceled: Promise.withResolvers(), disconnect: Promise.withResolvers(), finished: false,
}));
const allowEof = Promise.withResolvers();
const wav = buildSineWav({ sampleRate: 24_000, durationMs: 650, frequencyHz: 440 });
const pcm = wav.subarray(44);
const upstreamCalls = [];
const streamCalls = [];
const upstream = createServer(async (request, response) => {
  for await (const _ of request) { /* consume test request */ }
  const format = request.headers['x-microsoft-outputformat'];
  upstreamCalls.push(format);
  if (format === 'riff-24khz-16bit-mono-pcm') {
    response.writeHead(200, { 'content-type': 'audio/wav' });
    return response.end(wav);
  }
  const attempt = attempts[streamCalls.length];
  streamCalls.push(format);
  if (!attempt) return response.writeHead(500).end();
  response.on('close', () => { if (!response.writableEnded) attempt.canceled.resolve(); });
  response.once('finish', () => { attempt.finished = true; });
  response.writeHead(200, { 'content-type': 'audio/raw' });
  response.write(pcm);
  const interrupted = await Promise.race([allowEof.promise.then(() => false), attempt.disconnect.promise.then(() => true)]);
  if (interrupted) response.destroy();
  else if (!response.destroyed) response.end(pcm);
});
upstream.listen(0, '127.0.0.1');
await once(upstream, 'listening');
const realFetch = globalThis.fetch;
const providerUrl = 'https://local-probe.tts.speech.microsoft.com/cognitiveservices/v1';
globalThis.fetch = (input, init) => String(input) === providerUrl
  ? realFetch(`http://127.0.0.1:${upstream.address().port}/`, init) : realFetch(input, init);

const env = {
  PBS_DB_PATH: join(directory, 'books.sqlite'), PBS_DEMO_MODE: '1',
  PBS_SOURCE_URL: 'https://example.org/private-bookshelf', PBS_CORS_ORIGINS: shelf.origin,
  PBS_TEST_NATIVE_CREDENTIAL: ['fixture', 'local', 'pcm'].join('-'),
  PBS_TTS_ACCOUNTS: JSON.stringify([{ id: 'speech', label: 'Azure fixture', provider: 'azure', local: false,
    region: 'local-probe', api_key_env: 'PBS_TEST_NATIVE_CREDENTIAL', voices: [
      { id: 'narrator', label: '旁白', language: 'zh-CN', gender: 'neutral', provider_voice_id: 'narrator' },
    ],
  }]),
};
const { server, db } = createApp(env);
const title = '夜雨';
const secondTitle = '晨光';
const passphrase = ['local', 'pcm', 'reader'].join('-');
createUser(db, parseUserInput({ username: 'stream-reader', [['pass', 'word'].join('')]: passphrase, access_scope: 'all' }, true));
const book = createBook(db, { title, language: 'zh-CN', chapters: [{ title: '第一章', text: '她把伞收进门边。\n夜色渐深。' }] });
createBook(db, { title: secondTitle, language: 'zh-CN', chapters: [{ title: '序章', text: '晨光照亮站台。' }] });
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const api = `http://127.0.0.1:${server.address().port}`;
const browser = await launchBrowser();
try {
  const reader = await browser.newPage({ viewport: { width: 900, height: 740 }, locale: 'en-US' });
  reader.setDefaultTimeout(12_000);
  await reader.addInitScript(() => {
    const scheduled = [];
    window.pcmPlayback = scheduled;
    const original = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (when, ...args) {
      const result = original.call(this, when, ...args);
      if (this.buffer?.sampleRate === 24_000 && this.buffer.length > 100) {
        scheduled.push({ at: when ?? 0, context: this.context, duration: this.buffer.duration });
      }
      return result;
    };
  });
  const button = (name) => reader.getByRole('button', { name, exact: true });
  const start = async (action = 'Speak') => {
    await reader.mouse.move(450, 732);
    const audio = reader.waitForResponse((response) => response.url() === `${api}/api/tts/stream` && response.status() === 200);
    await button(action).click();
    const response = await audio;
    assert.equal(response.headers()['x-pbs-audio-format'], 'pcm_s16le_24000_mono');
    return response.request().postDataJSON();
  };
  const awaitCancellation = async (attempt) => {
    const timeout = new AbortController();
    try {
      await Promise.race([attempt.canceled.promise, delay(8_000, undefined, { signal: timeout.signal }).then(() => {
        throw new Error('the Azure fixture remained connected after leaving playback');
      })]);
    } finally { timeout.abort(); }
  };
  await reader.goto(shelf.href);
  await reader.getByLabel('后台地址').fill(api);
  await button('保存').click();
  await reader.getByLabel('用户名', { exact: true }).fill('stream-reader');
  await reader.getByLabel('密码', { exact: true }).fill(passphrase);
  await button('登录').click();
  await reader.getByRole('link', { name: title, exact: true }).click();
  await reader.waitForFunction(() => document.querySelector('foliate-view')?.lastLocation?.cfi);
  const first = await start();
  await reader.waitForFunction(() => window.pcmPlayback.some(({ at, context }) => context.getOutputTimestamp().contextTime > at));
  assert.equal(attempts[0].finished, false, 'audio reached the output clock while the upstream response was open');
  attempts[0].disconnect.resolve();
  await awaitCancellation(attempts[0]);
  await reader.getByText('这句朗读失败。请再按播放，从这句开头重试。', { exact: true }).waitFor();
  assert.equal(upstreamCalls.length, 1, 'an interrupted stream must not synthesize again automatically');
  // The mock connection works again. Expire the cooldown to avoid waiting 15 seconds in CI.
  db.prepare('UPDATE managed_tts_holds SET retry_at = ? WHERE account_id = ? AND code = ?').run(Date.now(), 'speech', 'unavailable');
  const restarted = await start('继续朗读');
  assert.equal(first.book_id, book.id);
  assert.equal(restarted.book_id, first.book_id);
  assert.equal(restarted.source, first.source);
  assert.equal(restarted.start, first.start);
  assert.equal(readAnchoredSpeech(db, restarted), readAnchoredSpeech(db, first));
  await button('更多播放操作').click();
  await reader.getByRole('menuitem', { name: '停止朗读' }).click();
  await awaitCancellation(attempts[1]);
  await reader.getByTestId('global-player').waitFor({ state: 'hidden' });
  await start();
  await reader.getByTitle('Go to Library', { exact: true }).press('Enter');
  await reader.getByRole('link', { name: secondTitle, exact: true }).click();
  await reader.frameLocator('iframe[data-pbs-companion]').locator('foliate-view').waitFor();
  const dock = reader.getByTestId('global-player');
  assert.match(await dock.innerText(), /夜雨/);
  assert.equal(await Promise.race([attempts[2].canceled.promise.then(() => true), delay(250, false)]), false,
    'browsing another book must not cancel the active native stream');
  await dock.getByRole('button', { name: '更多播放操作' }).click();
  await reader.getByRole('menuitem', { name: '停止朗读' }).click();
  await awaitCancellation(attempts[2]);
  allowEof.resolve();
  assert.deepEqual(streamCalls, Array(3).fill('raw-24khz-16bit-mono-pcm'));
  assert.ok(upstreamCalls.every((format) => format === 'raw-24khz-16bit-mono-pcm' || format === 'riff-24khz-16bit-mono-pcm'));
  console.log('[native-tts] PASS: early output, same-sentence restart after disconnect, keep stream across book browsing, cancel on explicit stop');
} finally {
  allowEof.resolve();
  await browser.close();
  await Promise.all([server, upstream].map((listener) => new Promise((resolve) => listener.close(resolve))));
  globalThis.fetch = realFetch;
  db.close();
  await rm(directory, { recursive: true, force: true });
}
