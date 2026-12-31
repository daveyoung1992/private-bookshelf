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
import { chooseLockScreenTitle } from './_lock-screen.mjs';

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

async function openReader(width, height, fastClips = 0, account = user, lockScreenTitle = '章节') {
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
  await page.getByLabel('用户名', { exact: true }).fill(account.username);
  await page.getByLabel('密码', { exact: true }).fill(passphrase);
  await button('登录').tap();
  await chooseLockScreenTitle(page, lockScreenTitle);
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
  const first = await openReader(390, 760, longChapter.length + 1, user, '逐句');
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
  assert.equal(progress?.chapter, 2, 'single voice writes the shared reading position');
  assert.match(progress.cfi, /^epubcfi\(/);
  const exactText = await page.locator('foliate-view').evaluate((view, cfi) => {
    const { index, anchor } = view.resolveCFI(cfi);
    const { doc } = view.renderer.getContents().find((item) => item.index === index);
    return anchor(doc).toString();
  }, progress.cfi);
  assert.equal(exactText, checkpoint);
  const fresh = await openReader(430, 820, 0, user, '逐句');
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
  // Start from chapter one so playback cannot end mid-gesture at the previous account's last sentence.
  const playerUser = createUser(db, parseUserInput({ username: 'player-reader', password: passphrase, access_scope: 'all' }, true));
  const mobile = await openReader(390, 844, 0, playerUser);
  await speak(mobile);
  const phone = mobile.page;
  const playback = (state) => phone.waitForFunction(expected => navigator.mediaSession.playbackState === expected, state);
  await playback('playing');
  // Let a body sentence become audible before checking the default lock-screen privacy.
  await phone.waitForFunction(() => window.listening.audio.length >= 2 &&
    !window.listening.audio.at(-1).paused && window.listening.audio.at(-1).currentTime > 0.08);
  assert.deepEqual(await phone.evaluate(() => {
    const { title, album } = navigator.mediaSession.metadata;
    return [title, album];
  }), [firstHeading, firstHeading], 'default lock-screen metadata must expose the chapter only');
  await phone.goBack();
  const transport = phone.getByTestId('global-player');
  const tabbar = phone.getByTestId('pbs-dockbar');
  await transport.waitFor();
  await transport.evaluate(el => Promise.all(el.getAnimations().map(animation => animation.finished)));
  const [transportBox, tabbarBox] = await Promise.all([transport.boundingBox(), tabbar.boundingBox()]);
  assert.ok(Math.abs(transportBox.y + transportBox.height - tabbarBox.y) <= 1, 'player and tab bar meet at the progress divider');
  assert.equal(await transport.evaluate(el => getComputedStyle(el).backgroundColor),
    await tabbar.evaluate(el => getComputedStyle(el).backgroundColor));
  await mobile.button(`暂停《${title}》朗读`).tap();
  await playback('paused');
  await mobile.button(`继续《${title}》朗读`).tap();
  await playback('playing');
  await mobile.button('收起播放器').tap();
  const ball = phone.getByTestId('pbs-floating-ball');
  const restore = mobile.button('恢复播放器');
  await ball.waitFor();
  assert.equal(await ball.getAttribute('data-edge'), 'right');
  const accessibility = await phone.context().newCDPSession(phone);
  const { nodes } = await accessibility.send('Accessibility.getFullAXTree');
  await accessibility.detach();
  assert.ok(nodes.some(node => !node.ignored && node.role?.value === 'button'
    && node.name?.value === '恢复播放器'), 'hidden restore button must be in the accessibility tree');
  for (const state of ['playing', 'paused']) {
    await ball.waitFor();
    assert.ok((await restore.boundingBox()).width <= 1);
    await ball.press('Tab');
    assert.ok(await restore.evaluate(el => el === document.activeElement));
    const box = await restore.boundingBox();
    assert.ok(box.width > 44 && box.height >= 44 && box.x >= 0 && box.x + box.width <= 390
      && box.y >= 0 && box.y + box.height <= 844);
    await phone.keyboard.press('Shift+Tab');
    assert.ok((await restore.boundingBox()).width <= 1);
    if (state === 'playing') {
      await phone.keyboard.press('Tab');
      await phone.keyboard.press('Enter');
    } else {
      // Activation without pointer coordinates, as with an accessibility action.
      await restore.evaluate(el => el.click());
    }
    await phone.getByTestId('global-player').waitFor();
    assert.ok(await mobile.button('收起播放器').evaluate(el => el === document.activeElement));
    assert.equal(await phone.evaluate(() => navigator.mediaSession.playbackState), state);
    await mobile.button('收起播放器').tap();
    if (state === 'playing') {
      await ball.press('Space');
      await playback('paused');
    }
  }
  await ball.press('Escape');
  await phone.getByTestId('global-player').waitFor();
  await mobile.button('收起播放器').tap();
  await playback('paused');
  await ball.press('Enter');
  await playback('playing');
  await ball.tap();
  await playback('paused');
  const arc = ball.locator('circle + circle');
  const length = async () => Number((await arc.getAttribute('stroke-dasharray')).split(' ')[0]);
  const rightArc = await length();
  const exposed = 32;
  const visibleArc = Math.acos((28 - exposed) / 25) / Math.PI;
  assert.ok(rightArc >= 0 && rightArc <= visibleArc);
  const checkArcStart = async edge => {
    const start = await arc.evaluate(ring => {
      const point = ring.getPointAtLength(0).matrixTransform(ring.getScreenCTM());
      return { x: point.x, y: point.y, ink: getComputedStyle(ring).stroke,
        theme: getComputedStyle(ring.closest('button')).color };
    });
    assert.ok(Math.abs(start.x - (edge === 'left' ? 0 : phone.viewportSize().width)) < 0.5, 'arc starts flush with screen edge');
    const box = await ball.boundingBox();
    const left = Math.max(0, box.x);
    const right = Math.min(phone.viewportSize().width, box.x + box.width);
    assert.equal(right - left, exposed, 'snapped ball exposes only 32px');
    const x = edge === 'left' ? left + 43 : right - 43;
    const y = box.y + box.height / 2;
    for (const dy of [-21, 0, 21]) {
      assert.ok(await ball.evaluate((el, point) => el.contains(document.elementFromPoint(point.x, point.y)),
        { x, y: y + dy }), 'transparent extension keeps a 44px touch target');
    }
    const arcTop = box.y + 28 - Math.sqrt(25 ** 2 - (exposed - 28) ** 2);
    assert.ok(Math.abs(start.y - arcTop) < 0.5, 'progress arc begins at the top intersection');
    assert.equal(start.ink, start.theme);
  };
  await checkArcStart('right');
  const preview = phone.getByTestId('pbs-dock-preview');
  const armedPreview = phone.locator('[data-testid="pbs-dock-preview"][data-armed]');
  assert.equal(await preview.count(), 0);
  const bounds = await ball.boundingBox();
  await phone.mouse.move(bounds.x + 14, bounds.y + 24);
  await phone.mouse.down();
  await phone.mouse.move(180, 430, { steps: 5 });
  await preview.waitFor();
  const guide = await preview.boundingBox();
  assert.ok(Math.abs(guide.y + guide.height + 8 - tabbarBox.y) <= 1, 'guide sits above the actual tab bar');
  assert.deepEqual(await preview.evaluate(el => [getComputedStyle(el).borderStyle, getComputedStyle(el).pointerEvents, el.parentElement.getAttribute('aria-hidden')]),
    ['dashed', 'none', 'true']);
  assert.equal(await preview.getAttribute('data-armed'), null);
  await phone.mouse.up();
  await preview.waitFor({ state: 'detached' });
  await ball.waitFor();
  assert.equal(await ball.getAttribute('data-edge'), null);
  assert.ok(Math.abs((await length()) * visibleArc - rightArc) < 1e-6, 'full ball preserves the paused chapter fraction');
  assert.equal(await phone.evaluate(() => navigator.mediaSession.playbackState), 'paused');
  await ball.hover();
  await phone.mouse.down();
  await phone.mouse.move(3, 430, { steps: 5 });
  await phone.mouse.up();
  assert.equal(await ball.getAttribute('data-edge'), 'left');
  assert.equal(await length(), rightArc, 'both edges show the same paused fraction');
  await ball.evaluate(el => Promise.all(el.getAnimations().map(animation => animation.finished)));
  await checkArcStart('left');
  const touchY = (await ball.boundingBox()).y + 28;
  await phone.touchscreen.tap(43, touchY);
  await playback('playing');
  await phone.touchscreen.tap(43, touchY);
  await playback('paused');
  await ball.hover();
  const left = await ball.boundingBox();
  const edgePoint = { x: 4, y: left.y + 28 };
  await phone.touchscreen.tap(edgePoint.x, edgePoint.y);
  await playback('playing');
  await phone.touchscreen.tap(edgePoint.x, edgePoint.y);
  await playback('paused');
  const touch = await phone.context().newCDPSession(phone);
  const startTouch = async (point, prevented) => {
    const observed = await ball.evaluateHandle(el => {
      const result = {};
      el.addEventListener('touchstart', event => { result.prevented = event.defaultPrevented; },
        { passive: true, once: true });
      return result;
    });
    await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
    await phone.waitForFunction(result => 'prevented' in result, observed);
    assert.deepEqual(await observed.jsonValue(), { prevented }, 'only the left hemisphere guards touchstart');
    await observed.dispose();
  };
  await startTouch(edgePoint, true);
  await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: 100, y: 430 }] });
  await preview.waitFor();
  assert.equal(await ball.getAttribute('data-edge'), null);
  await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: 180, y: 430 }] });
  await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await preview.waitFor({ state: 'detached' });
  assert.equal(await phone.evaluate(() => navigator.mediaSession.playbackState), 'paused');
  await ball.hover();
  const center = await ball.boundingBox();
  assert.ok(Math.abs((center.x - left.x) - (180 - edgePoint.x)) <= 2, 'rightward drag keeps following the finger after leaving the edge');
  await startTouch({ x: center.x + 28, y: center.y + 28 }, false);
  await touch.send('Input.dispatchTouchEvent', { type: 'touchMove',
    touchPoints: [{ x: 180, y: tabbarBox.y + 10 }] });
  await armedPreview.waitFor();
  await touch.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] });
  await touch.detach();
  await preview.waitFor({ state: 'detached' });
  await ball.hover();
  const cancelled = await ball.boundingBox();
  assert.ok(Math.abs(cancelled.x - center.x) <= 1 && Math.abs(cancelled.y - center.y) <= 1,
    'cancelling an armed drag restores the previous ball position');
  assert.equal(await phone.evaluate(() => navigator.mediaSession.playbackState), 'paused');

  await phone.emulateMedia({ reducedMotion: 'reduce' });
  await phone.setViewportSize({ width: 844, height: 390 });
  await ball.hover();
  const landscapeDock = await tabbar.boundingBox();
  await phone.mouse.down();
  await phone.mouse.move(422, landscapeDock.y + 10, { steps: 5 });
  await armedPreview.waitFor();
  assert.equal(await ball.evaluate(el => getComputedStyle(el).transform), 'none');
  assert.equal(await preview.evaluate(el => getComputedStyle(el).transform), 'none');
  await phone.mouse.move(422, 100, { steps: 5 });
  assert.equal(await preview.getAttribute('data-armed'), null);
  assert.equal(await preview.getAttribute('data-near'), null);
  await phone.mouse.up();
  await preview.waitFor({ state: 'detached' });
  assert.equal(await transport.count(), 0, 'leaving the dock before release keeps the floating player');
  assert.equal(await phone.evaluate(() => navigator.mediaSession.playbackState), 'paused');
  await ball.hover();
  await phone.mouse.down();
  await phone.mouse.move(422, landscapeDock.y + 10, { steps: 5 });
  await armedPreview.waitFor();
  await phone.mouse.up();
  await transport.waitFor();
  assert.equal(await transport.evaluate(el => el.getAnimations().length), 0, 'reduced motion restores the player immediately');
  await mobile.button('收起播放器').tap();
  await phone.setViewportSize({ width: 390, height: 844 });
  await phone.emulateMedia({ reducedMotion: 'no-preference' });
  await ball.hover();
  const portraitDock = await tabbar.boundingBox();
  await phone.mouse.down();
  await phone.mouse.move(180, portraitDock.y - 88, { steps: 5 });
  assert.equal(await preview.getAttribute('data-near'), 'true');
  assert.equal(await preview.getAttribute('data-armed'), null);
  await phone.mouse.move(180, portraitDock.y - 40, { steps: 5 });
  await armedPreview.waitFor();
  assert.notEqual(await ball.evaluate(el => getComputedStyle(el).transform), 'none');
  await phone.mouse.up();
  await preview.waitFor({ state: 'detached' });
  await transport.waitFor();
  assert.equal(await transport.getAttribute('data-docking'), 'true');
  await transport.evaluate(async el => { await Promise.all(el.getAnimations().map(animation => animation.finished)); });
  const restoredBar = await transport.boundingBox();
  assert.ok(Math.abs(restoredBar.y + restoredBar.height - portraitDock.y) <= 1, 'morphed player rejoins the tab bar');
  assert.equal(await phone.evaluate(() => navigator.mediaSession.playbackState), 'paused');
  console.log('[mobile-listening] floating player keyboard, drag guide, cancellation, landscape and reduced motion passed');
  await mobile.button('设置').tap();
  const settings = phone.getByRole('region', { name: '设置' });
  await settings.getByRole('button', { name: /^听书/ }).tap();
  const lockScreen = settings.getByRole('radiogroup', { name: '锁屏标题' });
  await lockScreen.getByRole('radio', { name: '逐句', exact: true }).tap();
  await phone.waitForFunction(heading => navigator.mediaSession.metadata?.title && navigator.mediaSession.metadata.title !== heading, firstHeading);
  assert.equal(await phone.evaluate(() => navigator.mediaSession.playbackState), 'paused');
  await lockScreen.getByRole('radio', { name: '章节', exact: true }).tap();
  await phone.waitForFunction(heading => navigator.mediaSession.metadata?.title === heading, firstHeading);
  await settings.getByRole('button', { name: '返回设置' }).tap();
  await settings.getByRole('button', { name: '退出登录' }).evaluate(el => el.scrollIntoView({ block: 'end' }));
  const logout = await settings.getByRole('button', { name: '退出登录' }).boundingBox();
  const bar = await phone.getByTestId('global-player').boundingBox();
  assert.ok(logout.y + logout.height <= bar.y + 1, 'settings must clear playback controls');
  await phone.getByTestId('pbs-dockbar').getByRole('button', { name: '书架' }).tap();
  await phone.getByRole('link', { name: '查看《' + title + '》详情' }).first().tap();
  await phone.getByTestId('pbs-dockbar').getByRole('link', { name: '听书' }).tap();
  await phone.waitForURL(url => url.searchParams.get('tool') === 'tts');
  await phone.getByText('朗读已暂停', { exact: true }).first().waitFor();
  assert.equal(await phone.evaluate(() => navigator.mediaSession.playbackState), 'paused');
  // Next may drop Reader-only stylesheets when the retained player moves to admin.
  const manager = createUser(db, parseUserInput({ username: 'mobile-manager', password: passphrase, role: 'admin', access_scope: 'all' }, true));
  const adminReader = await openReader(390, 844, 0, manager);
  const admin = adminReader.page;
  await speak(adminReader);
  await admin.waitForFunction(() => navigator.mediaSession.playbackState === 'playing');
  await admin.goBack();
  const player = admin.getByTestId('global-player');
  await player.waitFor();
  const palette = () => player.evaluate(async el => {
    const toggle = el.querySelector('.pbs-toggle');
    // A tap transitions the button back from its pressed color.
    await Promise.allSettled(toggle.getAnimations().map(animation => animation.finished));
    const style = getComputedStyle(el);
    return [style.backgroundColor, style.color, getComputedStyle(toggle).backgroundColor];
  });
  const shelfColors = await palette();
  assert.match(shelfColors[0], /^rgb\(/, 'the transport needs a solid surface');
  await admin.getByTestId('pbs-dockbar').getByRole('button', { name: '设置' }).tap();
  await admin.getByRole('link', { name: /后台管理/ }).tap();
  await admin.waitForURL(/admin\.html/);
  await admin.getByRole('navigation', { name: '后台导航' }).getByText('服务', { exact: true }).tap();
  await admin.getByRole('heading', { name: '服务', exact: true }).waitFor();
  await admin.locator('main').evaluate(el => { el.scrollTop = 35; });
  assert.deepEqual(await palette(), shelfColors, 'scrolling content must not show through the admin player');
  await player.locator('.pbs-toggle').tap();
  await admin.waitForFunction(() => navigator.mediaSession.playbackState === 'paused');
  await admin.setViewportSize({ width: 932, height: 430 });
  assert.deepEqual(await palette(), shelfColors, 'paused landscape player keeps the same theme');
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(failedAssets, []);
  console.log('[mobile-listening] simulated headset pause/play resumed the same WAV at the paused offset and advanced');
} finally {
  await Promise.all(browsers.map((browser) => browser.close()));
  await new Promise((resolve) => server.close(resolve));
  db.close();
}
