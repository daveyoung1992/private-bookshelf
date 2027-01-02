// Validate the rendered Reader against a private, in-memory API and real audio clocks.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { devices, webkit } from 'playwright';
import { createApp } from '../../../server/src/app.ts';
import mockVoices from './mock-voices.json' with { type: 'json' };
import { createBook, createUser, parseUserInput } from '../../../server/src/admin.ts';
import { launchBrowser } from './_launch.mjs';
import { readAnchoredSpeech } from './_speech-anchor.mjs';
import { chooseLockScreenTitle } from './_lock-screen.mjs';

const shelf = new URL('/readest/', process.env.PBS_READER_ORIGIN || 'http://127.0.0.1:3001');
const { server, db } = createApp({ PBS_TTS_ACCOUNTS: JSON.stringify(mockVoices), PBS_CORS_ORIGINS: shelf.origin, PBS_DB_PATH: ':memory:' });
const secret = randomUUID();
const user = createUser(db, parseUserInput({ username: 'clock-reader', [['pass', 'word'].join('')]: secret, access_scope: 'all' }, true));
const heading = '第一章 清晨的环城电车缓缓驶出车站';
const paragraphs = Array.from({ length: 32 }, (_, i) => `第${i + 1}站到了。`);
const book = createBook(db, { title: '环城电车', language: 'zh-CN', chapters: [
  { title: heading, text: paragraphs.join('\n') }, { title: '第二章', text: '回到原点。' },
] });
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const api = `http://127.0.0.1:${server.address().port}`;
const useWebkit = process.env.PBS_E2E_CHANNEL === 'webkit';
const nativePhone = useWebkit || process.env.PBS_TEST_IPHONE === '1';
const browser = useWebkit ? await webkit.launch() : await launchBrowser();
console.log('[continuous-listening] browser:', browser.browserType().name());
if (process.env.PBS_E2E_CHANNEL === 'webkit') assert.equal(browser.browserType().name(), 'webkit');
const reader = await browser.newPage({ ...(nativePhone ? devices['iPhone 15'] : { viewport: { width: 390, height: 790 }, isMobile: true, hasTouch: true }), locale: 'en-US' });
reader.setDefaultTimeout(15_000);
const requested = [];
const errors = [];
reader.on('pageerror', error => errors.push(error.message));
reader.on('request', request => {
  if (request.url() === `${api}/api/tts/speak` && request.method() === 'POST') {
    requested.push(readAnchoredSpeech(db, request.postDataJSON()));
  }
});
try {
  await reader.addInitScript(() => {
    // A controllable OS interruption signal, independent of the real media element.
    const system = Object.assign(new EventTarget(), { state: 'active', type: 'auto' });
    Object.defineProperty(navigator, 'audioSession', { value: system, configurable: true });
    const entries = [];
    const actions = new Map();
    const media = Object.getPrototypeOf(navigator.mediaSession);
    const register = media.setActionHandler;
    media.setActionHandler = function (name, fn) {
      if (fn) actions.set(name, fn); else actions.delete(name);
      return register.call(this, name, fn);
    };
    const positions = [];
    const setPosition = media.setPositionState;
    media.setPositionState = function (info) {
      if (info) positions.push({ ...info });
      return setPosition?.call(this, info);
    };
    const outputs = new Set();
    const sources = new Set();
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      if (this.src.startsWith('blob:')) {
        outputs.add(this);
        sources.add(this.src);
      }
      return play.call(this);
    };
    window.timeline = { entries, actions, positions, outputs, sources };
    const start = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (when = 0, offset = 0, ...rest) {
      const now = this.context.currentTime;
      start.call(this, when, offset, ...rest);
      if (!this.buffer || this.buffer.duration < 0.2) return;
      const at = Math.max(now, when);
      const entry = { node: this, at, queued: now, end: at + (this.buffer.duration - offset) / this.playbackRate.value, offset };
      entries.push(entry);
      this.addEventListener('ended', () => { entry.ended = true; });
    };
  });
  const button = name => reader.getByRole('button', { name, exact: true });
  await reader.goto(shelf.href);
  await reader.getByLabel('后台地址').fill(api);
  await button('保存').tap();
  await reader.getByLabel('用户名', { exact: true }).fill(user.username);
  await reader.getByLabel('密码', { exact: true }).fill(secret);
  await button('登录').tap();
  await chooseLockScreenTitle(reader, '逐句');
  await reader.getByRole('link', { name: book.title, exact: true }).tap();
  await reader.waitForFunction(() => document.querySelector('foliate-view')?.lastLocation?.cfi);
  const { width, height } = reader.viewportSize();
  const speak = button('Speak');
  // Wait for the initial toolbar transition before deciding whether a tap is needed.
  await speak.waitFor({ state: 'attached' });
  await reader.evaluate(() => Promise.all(document.getAnimations().filter(animation =>
    animation.effect?.getTiming().iterations === 1).map(animation => animation.finished.catch(() => {}))));
  const activate = async control => {
    if (useWebkit) {
      if (control !== speak) return control.press('Enter');
      if (await reader.locator('[data-pbs-mobile-toolbar]').evaluate(el => el.inert)) await reader.keyboard.press('Enter');
      return control.tap();
    }
    const bounds = await control.boundingBox();
    if (!bounds || bounds.y < 0 || bounds.y + bounds.height / 2 >= height) await reader.touchscreen.tap(width / 2, height / 2);
    await control.tap();
  };
  await activate(speak);
  if (nativePhone) {
    await reader.waitForFunction(() => [...window.timeline.outputs].some(audio => audio.currentTime > 0.08 && !audio.paused));
    await reader.evaluate(() => {
      // Exercise hidden/visible reconciliation. OS audio focus is a separate device test.
      Object.defineProperty(document, 'hidden', { configurable: true, value: true });
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await reader.waitForFunction(() => window.timeline.positions.some(p => p.position > 0 && p.duration > p.position));
  } else {
    await reader.waitForFunction(() => window.timeline.entries.length >= 3 && navigator.mediaSession.metadata?.title);
    const clock = await reader.evaluate(() => {
      const [a, b, c] = window.timeline.entries;
      return { sameClock: a.node.context === b.node.context && a.node.context === c.node.context,
        advance: a.end - c.queued, gaps: [b.at - a.end, c.at - b.end], title: navigator.mediaSession.metadata.title };
    });
    assert.ok(clock.sameClock, 'consecutive blocks must use one output clock');
    assert.ok(clock.advance > 0, 'the third clip must be queued before the heading ends');
    for (const gap of clock.gaps) assert.ok(Math.abs(gap - 0.3) < 0.02, `unexpected paragraph gap ${gap}`);
    assert.equal(clock.title, heading, 'prefetch must not highlight future sentences');
    console.log('[continuous] Web Audio advance and gaps', clock.advance, clock.gaps);
  }
  await reader.waitForFunction(text => navigator.mediaSession.metadata?.title === text, paragraphs[1]);
  if (nativePhone) {
    const snapshot = await reader.evaluate(() => {
      delete document.hidden;
      delete document.visibilityState;
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('pageshow'));
      return { state: navigator.mediaSession.playbackState, nodes: window.timeline.outputs.size,
        duration: [...window.timeline.outputs][0].duration, position: window.timeline.positions.at(-1)?.position };
    });
    assert.equal(snapshot.state, 'playing');
    assert.equal(snapshot.nodes, 1);
    assert.ok(snapshot.duration > 1.5 && snapshot.position > 0, JSON.stringify(snapshot));
  }
  const action = name => reader.evaluate(name => window.timeline.actions.get(name)({ action: name }), name);
  await action('pause');
  await reader.waitForFunction(() => navigator.mediaSession.playbackState === 'paused');
  const pausedTitle = await reader.evaluate(() => navigator.mediaSession.metadata.title);
  await delay(1200);
  assert.equal(await reader.evaluate(() => navigator.mediaSession.metadata.title), pausedTitle);
  assert.ok(requested.length < paragraphs.length, 'the queue must stay bounded');
  await action('play');
  if (nativePhone) {
    await reader.waitForFunction(text => navigator.mediaSession.metadata?.title === text, paragraphs[4]);
    // Reproduce WebKit pausing the media element externally. A visibility
    // change alone must not restart sound after the interruption.
    await reader.evaluate(() => [...window.timeline.outputs][0].pause());
    await reader.waitForFunction(() => navigator.mediaSession.playbackState === 'paused');
    const before = await reader.evaluate(() => {
      window.dispatchEvent(new Event('pageshow'));
      return [...window.timeline.outputs][0].currentTime;
    });
    await delay(600);
    assert.equal(await reader.evaluate(() => [...window.timeline.outputs][0].currentTime), before);
    await action('play');
    await reader.waitForFunction(() => navigator.mediaSession.playbackState === 'playing');
    await reader.waitForFunction(text => navigator.mediaSession.metadata?.title === text, paragraphs[7]);
    await reader.evaluate(() => {
      navigator.audioSession.state = 'interrupted';
      navigator.audioSession.dispatchEvent(new Event('statechange'));
    });
    await reader.waitForFunction(() => navigator.mediaSession.playbackState === 'paused' && [...window.timeline.outputs][0].paused);
    await reader.evaluate(() => {
      navigator.audioSession.state = 'active';
      navigator.audioSession.dispatchEvent(new Event('statechange'));
    });
    await delay(300);
    assert.ok(await reader.evaluate(() => [...window.timeline.outputs][0].paused));
    await action('play');
  }
  // Cross the 24-mark batch boundary. No future chapter may be requested as a
  // side effect of preview, and no paragraph may be skipped or billed twice.
  await reader.waitForFunction(text => navigator.mediaSession.metadata?.title === text, paragraphs[25], { timeout: 40_000 });
  assert.ok(requested.length >= 27);
  assert.deepEqual(requested, [heading, ...paragraphs].slice(0, requested.length), 'never resynthesize buffered sentences on resume');
  // Freeze the clock before operating the menu on a short synthetic chapter.
  await action('pause');
  await reader.waitForFunction(() => navigator.mediaSession.playbackState === 'paused');
  const player = reader.getByTestId('global-player');
  if (await player.evaluate(element => element.inert)) {
    // Return to the shelf where the dock stays visible even on WebKit phones.
    await reader.evaluate(() => window.dispatchEvent(new Event('pbs:shelf')));
    await reader.waitForFunction(() => document.querySelector('[data-testid="global-player"]')?.inert === false);
  }
  await activate(button('更多播放操作'));
  await activate(reader.getByRole('menuitem', { name: '停止朗读' }));
  await reader.waitForFunction(() => window.timeline.entries.every(entry => entry.ended));
  assert.deepEqual(errors, []);
  if (nativePhone) {
    const native = await reader.evaluate(() => ({ elements: window.timeline.outputs.size, sources: window.timeline.sources.size,
      paused: [...window.timeline.outputs].every(element => element.paused), positions: window.timeline.positions.length }));
    assert.equal(native.elements, 1);
    assert.ok(native.paused && native.sources < requested.length && native.positions > 2, JSON.stringify(native));
    console.log('[continuous] native audio', native);
  }
  console.log('[continuous] PASS', useWebkit ? 'WebKit' : 'Chrome');
} catch (error) {
  console.error('Playback diagnostics', requested.length, errors, await reader.evaluate(() => ({
    positions: window.timeline?.positions.slice(-3), outputs: window.timeline?.outputs.size, sources: window.timeline?.sources.size,
    actions: [...(window.timeline?.actions.keys() ?? [])], nodes: window.timeline?.entries.map(({ at, end, queued, offset, ended }) => ({ at, end, queued, offset, ended })).slice(0, 10),
    title: navigator.mediaSession?.metadata?.title, state: navigator.mediaSession?.playbackState,
  })));
  throw error;
} finally {
  await browser.close();
  await new Promise(resolve => server.close(resolve));
  db.close();
}
