// With the local static Reader running, use Node 24 from client/:
// node --experimental-transform-types tests/e2e/mobile-listening.mjs
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createApp } from '../../../server/src/app.ts';
import mockVoices from './mock-voices.json' with { type: 'json' };
import { createBook, createUser, parseUserInput } from '../../../server/src/admin.ts';
import { launchBrowser } from './_launch.mjs';
import { readAnchoredSpeech } from './_speech-anchor.mjs';

const shelf = new URL('/readest/', process.env.PBS_READER_ORIGIN || 'http://127.0.0.1:3001');
const title = '夜航听书测试';
const firstHeading = '雾港';
const secondHeading = '灯塔';
const longChapter = Array.from({ length: 38 }, (_, index) =>
  `第 ${index + 1} 段，船沿着灰色堤岸慢慢驶过，岸边的灯影在波浪间明灭，守夜人拢了拢衣领，听见远处传来一阵迟缓的钟声。`);
const chapterCodePoints = [...longChapter.join('')].length;
assert.ok(chapterCodePoints > 2_000, `expected over 2,000 Unicode code points without newlines, got ${chapterCodePoints}`);
const before = '守塔人取下墙上的钥匙。';
const checkpoint = '窗外的海浪拍着石阶，雾里隐约亮起一盏灯。';
const after = '他推开木门走下台阶。';
const { server, db } = createApp({ PBS_TTS_ACCOUNTS: JSON.stringify(mockVoices), PBS_CORS_ORIGINS: shelf.origin, PBS_DB_PATH: ':memory:' });
const passphrase = randomUUID();
const user = createUser(db, parseUserInput({ username: 'mobile-reader', password: passphrase, access_scope: 'all' }, true));
const book = createBook(db, { title, author: '本地测试', language: 'zh-CN', chapters: [
  { title: firstHeading, text: longChapter.join('\n') },
  { title: secondHeading, text: before + checkpoint + after },
] });
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const api = `http://127.0.0.1:${server.address().port}`;
const pageErrors = [];
const failedAssets = [];
const browsers = [];

async function openReader(width, height, fastClips = 0) {
  const browser = await launchBrowser();
  browsers.push(browser);
  const page = await browser.newPage({ locale: 'en-US', viewport: { width, height }, hasTouch: true, isMobile: true });
  page.setDefaultTimeout(12_000);
  const clips = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('response', (response) => {
    if (!response.ok() && new URL(response.url()).origin === shelf.origin)
      failedAssets.push([response.status(), new URL(response.url()).pathname]);
  });
  page.on('request', (request) => {
    if (request.url() === `${api}/api/tts/speak` && request.method() === 'POST') clips.push(request.postDataJSON());
  });
  if (process.env.PBS_READER_DEBUG) {
    page.on('console', (message) => console.log('[chrome]', message.type(), message.text()));
  }
  await page.addInitScript((fastClips) => {
    // Cover the fallback on browsers without Web Audio. The continuous path
    // has its own clock and media-session checks in continuous-listening.mjs.
    Object.defineProperty(window, 'AudioContext', { value: undefined });
    const actions = new Map();
    const setActionHandler = navigator.mediaSession.setActionHandler;
    navigator.mediaSession.setActionHandler = function (action, handler) {
      setActionHandler.call(this, action, handler);
      if (handler) actions.set(action, handler);
      else actions.delete(action);
    };
    const audio = [];
    const sources = new Set();
    const ended = new Set();
    // With accelerated playback the progress watchdog can observe ended=true
    // and release the source before Chrome delivers its queued ended event.
    // Both paths require the native element to reach the end of this source.
    const remove = HTMLMediaElement.prototype.removeAttribute;
    HTMLMediaElement.prototype.removeAttribute = function (name) {
      if (name === 'src' && this.ended && sources.has(this.src)) ended.add(this.src);
      return remove.call(this, name);
    };
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      if (this.src.startsWith('blob:') && !sources.has(this.src)) {
        const source = this.src;
        sources.add(source);
        audio.push(this);
        this.addEventListener('ended', () => ended.add(source), { once: true });
        // Keep the long chapter fast while still letting each real WAV end naturally.
        if (audio.length <= fastClips) this.playbackRate = 8;
      }
      return play.call(this);
    };
    window.listening = { actions, audio, ended };
  }, fastClips);
  const button = (name) => page.getByRole('button', { name, exact: true });
  await page.goto(shelf.href);
  await page.getByLabel('后台地址').fill(api);
  await button('保存').tap();
  await page.getByLabel('用户名', { exact: true }).fill(user.username);
  await page.getByLabel('密码', { exact: true }).fill(passphrase);
  await button('登录').tap();
  await page.getByRole('link', { name: title, exact: true }).tap();
  await page.waitForURL(new URL(`reader.html?book=${book.id}`, shelf).href);
  await page.waitForFunction(() => document.querySelector('foliate-view')?.lastLocation?.cfi);
  return { page, clips, button };
}

async function speak({ page, button }) {
  const { width, height } = page.viewportSize();
  const speakButton = button('Speak');
  const bounds = await speakButton.boundingBox();
  if (!bounds || bounds.y >= height) await page.touchscreen.tap(width / 2, height / 2);
  await speakButton.tap();
}

function sendMediaAction(page, action) {
  return page.evaluate((action) => {
    const handler = window.listening.actions.get(action);
    if (!handler) throw new Error(`Missing Media Session action: ${action}`);
    handler({ action });
  }, action);
}

function savedProgress() {
  return db.prepare('SELECT chapter, cfi FROM user_progress WHERE user_id = ? AND book_id = ?').get(user.id, book.id);
}

function speechOffset({ book_id, chapter_ordinal, content_version, source, start, end }) {
  return { book_id, chapter_ordinal, content_version, source, start, end };
}

try {
  const first = await openReader(390, 760, longChapter.length + 1);
  const { page } = first;
  const pages = await page.locator('foliate-view').evaluate((view) => view.renderer.pages);
  assert.ok(pages >= 3, `expected a multi-page chapter, got ${pages} pages`);
  await speak(first);
  await page.waitForFunction(() => window.listening.audio.some(clip => !clip.paused));
  const originTime = await page.evaluate(() => performance.timeOrigin);
  await page.goBack();
  await page.getByTestId('global-player').waitFor();
  assert.equal(await page.evaluate(() => performance.timeOrigin), originTime);
  const playingCheckpoint = await page.waitForFunction((text) => {
    const { audio, actions } = window.listening;
    const clip = audio.at(-1);
    const session = navigator.mediaSession;
    return actions.has('pause') && session.playbackState === 'playing' && session.metadata?.title === text &&
      clip && !clip.paused && clip.currentTime >= 0.25 && audio.length;
  }, checkpoint, { timeout: 90_000 });
  const audioAtCheckpoint = await playingCheckpoint.jsonValue();
  assert.equal(audioAtCheckpoint, longChapter.length + 4);
  assert.equal(await page.evaluate(() => new Set(window.listening.audio).size), 1,
    'the unlocked audio element should survive sentence and chapter handoffs');
  assert.equal(await page.evaluate(() => window.listening.ended.size), audioAtCheckpoint - 1);
  await sendMediaAction(page, 'pause');
  await page.waitForFunction(() => navigator.mediaSession.playbackState === 'paused' && window.listening.audio.at(-1).paused);
  // A repeated directional action must leave playback paused.
  await sendMediaAction(page, 'pause');
  const pausedAt = await page.evaluate(() => window.listening.audio.at(-1).currentTime);
  assert.equal(await page.evaluate(() => navigator.mediaSession.playbackState), 'paused');
  assert.ok(pausedAt >= 0.25);
  assert.equal(await page.locator('foliate-view').evaluate((view) => view.renderer.primaryIndex), 1);
  assert.deepEqual(first.clips.filter((clip) => clip.chapter_ordinal === 1).map((clip) => readAnchoredSpeech(db, clip)),
    [firstHeading, ...longChapter]);
  assert.deepEqual(first.clips.filter((clip) => clip.chapter_ordinal === 2).slice(0, 3).map((clip) => readAnchoredSpeech(db, clip)),
    [secondHeading, before, checkpoint]);
  console.log(`[mobile-listening] ${chapterCodePoints}-code-point chapter (${pages} pages) crossed naturally into chapter 2`);

  await page.getByRole('button', { name: '回到正在朗读的位置' }).tap();
  await page.waitForURL(new URL(`reader.html?book=${book.id}`, shelf).href);
  assert.equal(await page.evaluate(() => performance.timeOrigin), originTime);
  const progress = savedProgress();
  assert.equal(progress?.chapter, 2);
  assert.match(progress.cfi, /^epubcfi\(/);
  const exactText = await page.locator('foliate-view').evaluate((view, cfi) => {
    const { index, anchor } = view.resolveCFI(cfi);
    const { doc } = view.renderer.getContents().find((item) => item.index === index);
    return anchor(doc).toString();
  }, progress.cfi);
  assert.equal(exactText, checkpoint);
  const fresh = await openReader(430, 820);
  assert.deepEqual(savedProgress(), progress, 'opening in the second browser must not overwrite the sentence anchor');
  assert.equal(fresh.clips.length, 0, 'restoring the reader must wait for a playback gesture');
  const response = fresh.page.waitForResponse((result) => result.url() === `${api}/api/tts/speak` && result.request().method() === 'POST');
  await speak(fresh);
  assert.equal((await response).status(), 200);
  assert.equal(readAnchoredSpeech(db, fresh.clips[0]), checkpoint, 'new browser must start at the last audible sentence');
  assert.deepEqual(speechOffset(fresh.clips[0]), speechOffset(first.clips.find((clip) => readAnchoredSpeech(db, clip) === checkpoint)));
  await fresh.page.waitForFunction((text) => navigator.mediaSession.metadata?.title === text &&
    !window.listening.audio.at(-1)?.paused && window.listening.audio.at(-1)?.currentTime > 0, checkpoint);
  await sendMediaAction(fresh.page, 'pause');
  await fresh.page.waitForFunction(() => navigator.mediaSession.playbackState === 'paused');
  assert.equal(await page.evaluate(() => window.listening.audio.at(-1).currentTime), pausedAt);
  console.log('[mobile-listening] independent Chrome session replayed the exact saved sentence from its start');

  await page.bringToFront();
  await sendMediaAction(page, 'play');
  await page.waitForFunction(() => navigator.mediaSession.playbackState === 'playing');
  await sendMediaAction(page, 'play');
  await page.waitForFunction(({ pausedAt, audioAtCheckpoint }) => {
    const { audio } = window.listening;
    return audio.length !== audioAtCheckpoint || audio.at(-1).currentTime > pausedAt + 0.15;
  }, { pausedAt, audioAtCheckpoint });
  assert.equal(await page.evaluate(() => window.listening.audio.length), audioAtCheckpoint,
    'Media Session play must continue the paused audio on the same element');
  assert.equal(first.clips.filter((clip) => readAnchoredSpeech(db, clip) === checkpoint).length, 1);
  assert.equal(await page.evaluate(() => navigator.mediaSession.playbackState), 'playing');
  assert.match(await page.evaluate(() => navigator.mediaSession.metadata.artwork[0].src), /^data:image\//);
  await page.waitForFunction((count) => window.listening.ended.size === count, audioAtCheckpoint + 1);
  assert.equal(readAnchoredSpeech(db, first.clips.at(-1)), after);
  const mobile = await openReader(390, 844);
  await speak(mobile);
  const phone = mobile.page;
  const playback = (state) => phone.waitForFunction(expected => navigator.mediaSession.playbackState === expected, state);
  await playback('playing');
  await phone.goBack();
  await mobile.button('收起播放器').tap();
  const ball = phone.getByTestId('pbs-floating-ball');
  await ball.press('Space');
  await playback('paused');
  await ball.press('Enter');
  await playback('playing');
  await ball.tap();
  await playback('paused');
  const bounds = await ball.boundingBox();
  await phone.mouse.move(bounds.x + 14, bounds.y + 24);
  await phone.mouse.down();
  await phone.mouse.move(180, 430, { steps: 5 });
  await phone.mouse.up();
  await ball.waitFor();
  assert.equal(await phone.evaluate(() => navigator.mediaSession.playbackState), 'paused');
  await ball.hover();
  const touch = await phone.context().newCDPSession(phone);
  const center = await ball.boundingBox();
  await touch.send('Input.dispatchTouchEvent', { type: 'touchStart',
    touchPoints: [{ x: center.x + 28, y: center.y + 28 }] });
  await touch.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] });
  await touch.detach();
  assert.equal(await phone.evaluate(() => navigator.mediaSession.playbackState), 'paused');
  await ball.hover();
  await phone.mouse.down();
  await phone.mouse.move(180, 810, { steps: 5 });
  await phone.mouse.up();
  await phone.getByTestId('global-player').waitFor();
  assert.equal(await phone.evaluate(() => navigator.mediaSession.playbackState), 'paused');
  console.log('[mobile-listening] floating player keyboard, touch and drag passed');
  await mobile.button('设置').tap();
  const dialog = await phone.getByRole('dialog', { name: '设置' }).boundingBox();
  const bar = await phone.getByTestId('global-player').boundingBox();
  assert.ok(dialog.y + dialog.height <= bar.y + 1, 'settings must clear playback controls');
  await mobile.button('关闭').tap();
  await phone.getByRole('link', { name: '查看《' + title + '》详情' }).first().tap();
  await phone.getByTestId('pbs-dockbar').getByRole('link', { name: '听书' }).tap();
  await phone.waitForURL(url => url.searchParams.get('tool') === 'tts');
  await phone.getByText('朗读已暂停', { exact: true }).first().waitFor();
  assert.equal(await phone.evaluate(() => navigator.mediaSession.playbackState), 'paused');
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(failedAssets, []);
  console.log('[mobile-listening] simulated headset pause/play resumed the same WAV at the paused offset and advanced');
} finally {
  await Promise.all(browsers.map((browser) => browser.close()));
  await new Promise((resolve) => server.close(resolve));
  db.close();
}
