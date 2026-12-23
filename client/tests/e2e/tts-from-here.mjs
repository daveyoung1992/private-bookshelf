// Local static Reader + in-memory server with synthetic audio only.
// From client/: node --experimental-transform-types tests/e2e/tts-from-here.mjs
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createApp } from '../../../server/src/app.ts';
import { createBook, createUser, parseUserInput } from '../../../server/src/admin.ts';
import { launchBrowser } from './_launch.mjs';
import { readAnchoredSpeech } from './_speech-anchor.mjs';
import mockVoices from './mock-voices.json' with { type: 'json' };

const shelf = new URL('/readest/', process.env.PBS_READER_ORIGIN || 'http://127.0.0.1:3001');
const { server, db } = createApp({ PBS_TTS_ACCOUNTS: JSON.stringify(mockVoices), PBS_CORS_ORIGINS: shelf.origin, PBS_DB_PATH: ':memory:' });
const book = createBook(db, {
  title: '远处的灯光', language: 'zh-CN', chapters: [1, 2, 3].map(chapter => ({
    title: `第${chapter}章`,
    text: Array.from({ length: 100 }, (_, i) => `第${chapter}章第${i + 1}段，船沿着灰色堤岸慢慢驶过，守夜人望着远处的灯光，听见微风吹动树叶的声音。`).join('\n'),
  })),
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const api = `http://127.0.0.1:${server.address().port}`;
const browser = await launchBrowser();
const errors = [];
const endpoint = `${api}/api/tts/speak`;
const anchorKey = ({ chapter_ordinal, source, start, end }) => `${chapter_ordinal}:${source}:${start}:${end}`;

async function exercise(width, height, mobile) {
  const passphrase = randomUUID();
  const user = createUser(db, parseUserInput({ username: `from-here-${width}`,
    [['pass', 'word'].join('')]: passphrase, access_scope: 'selected', allowed_book_ids: [book.id] }, true));
  const page = await browser.newPage({ locale: 'en-US', viewport: { width, height }, isMobile: mobile, hasTouch: mobile });
  page.setDefaultTimeout(15_000);
  page.on('pageerror', error => errors.push(error.message));
  const speech = [];
  page.on('request', request => {
    if (request.url() === endpoint && request.method() === 'POST') speech.push(request.postDataJSON());
  });
  await page.addInitScript(() => {
    // Use real HTML audio with the mock server's WAVs, so pause/resume can be
    // asserted against a real playback clock without depending on Web Audio.
    Object.defineProperty(window, 'AudioContext', { value: undefined });
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      if (this.src.startsWith('blob:')) window.fromHereAudio = this;
      return play.call(this);
    };
  });
  const button = name => page.getByRole('button', { name, exact: true });
  const view = page.locator('foliate-view');
  const dock = page.getByTestId('global-player');
  const toolbar = page.locator('.footer-bar .pbs-tool-tts:visible');
  const mediaState = state => page.waitForFunction(state => navigator.mediaSession.playbackState === state, state);
  const audible = () => page.waitForFunction(() => {
    const audio = window.fromHereAudio;
    return navigator.mediaSession.playbackState === 'playing' && audio && !audio.paused && audio.duration > 2 && audio.currentTime > 0.05;
  });
  const revealTools = async () => {
    if (!mobile) await page.mouse.move(width / 2, height - 3);
    else {
      const bounds = await toolbar.boundingBox();
      if (!bounds || bounds.y + bounds.height > height) await page.touchscreen.tap(width / 2, height / 2);
    }
  };
  const tapTool = async name => {
    await revealTools();
    assert.equal(await toolbar.getAttribute('aria-label'), name);
    if (mobile) await toolbar.tap();
    else await toolbar.click();
  };
  const nextSpeech = predicate => page.waitForRequest(request => request.method() === 'POST' &&
    request.url() === endpoint && predicate(request.postDataJSON()));

  try {
    await page.goto(shelf.href);
    await page.getByLabel('后台地址').fill(api);
    await button('保存').click();
    await page.getByLabel('用户名', { exact: true }).fill(user.username);
    await page.getByLabel('密码', { exact: true }).fill(passphrase);
    await button('登录').click();
    await page.getByRole('link', { name: book.title, exact: true }).click();
    await page.waitForFunction(() => document.querySelector('foliate-view')?.lastLocation?.cfi);
    await tapTool('Speak');
    await audible();
    await tapTool('暂停');
    await mediaState('paused');
    const paused = await page.evaluate(() => ({ src: window.fromHereAudio.src, time: window.fromHereAudio.currentTime }));
    await tapTool('Speak');
    await mediaState('playing');
    assert.equal(await page.evaluate(() => window.fromHereAudio.src), paused.src, 'unchanged position resumes the same audio');

    // Move several pages within chapter 1 via Foliate's normal navigation API.
    // The next TTS request must intersect the visible paragraph, far from the
    // old cursor, even though the global player is still sounding chapter 1.
    const visible = await view.evaluate(async element => {
      const doc = element.renderer.getContents().find(content => content.index === 0).doc;
      const range = doc.createRange();
      range.selectNodeContents(doc.querySelectorAll('p')[44]);
      await element.goTo(element.getCFI(0, range));
      return { cfi: element.lastLocation.cfi, text: element.lastLocation.range.toString() };
    });
    await revealTools();
    await toolbar.filter({ has: mobile ? page.getByText('此处听', { exact: true }) : page.getByText('从这里听', { exact: true }) }).waitFor();
    assert.equal(await page.evaluate(() => navigator.mediaSession.playbackState), 'playing');
    const fromPage = nextSpeech(request => request.chapter_ordinal === 1 && request.source === 'text' && request.start > 1000);
    await tapTool('从这里听');
    const pageRequest = (await fromPage).postDataJSON();
    const heard = readAnchoredSpeech(db, pageRequest);
    assert.ok(visible.text.includes(heard.slice(-12)), 'same-chapter restart must read from the visible page');
    await audible();
    await tapTool('暂停');
    await mediaState('paused');
    assert.equal(speech.filter(request => anchorKey(request) === anchorKey(pageRequest)).length, 1);

    // A paused session survives a manual chapter change. The global transport
    // still resumes that session until the reader-specific button is pressed.
    await view.evaluate(element => element.goTo(1));
    await revealTools();
    await toolbar.and(page.locator('[aria-label="从这里听"]')).waitFor();
    assert.equal(await page.evaluate(() => navigator.mediaSession.playbackState), 'paused');
    await dock.getByRole('button', { name: '继续朗读', exact: true }).click();
    await mediaState('playing');
    assert.equal(speech.filter(request => request.chapter_ordinal === 2).length, 0);
    await dock.getByRole('button', { name: '暂停朗读', exact: true }).click();
    await mediaState('paused');
    const fromChapter = nextSpeech(request => request.chapter_ordinal === 2);
    await tapTool('从这里听');
    const chapterRequest = (await fromChapter).postDataJSON();
    assert.equal(chapterRequest.chapter_ordinal, 2);
    assert.equal(readAnchoredSpeech(db, chapterRequest), '第2章');
    await audible();
    await tapTool('暂停');
    await mediaState('paused');
    assert.equal(speech.filter(request => anchorKey(request) === anchorKey(chapterRequest)).length, 1);

    // Leaving the reader with a manually changed paused position replaces the
    // obsolete listening cursor with the current unified reading progress.
    await view.evaluate(element => element.goTo(2));
    await page.evaluate(() => window.dispatchEvent(new Event('pbs:shelf')));
    await page.waitForURL(shelf.href);
    await dock.waitFor({ state: 'hidden' });
    await page.getByRole('region', { name: '继续阅读' }).getByText('第3章', { exact: true }).waitFor();
    assert.equal(db.prepare('SELECT chapter FROM user_progress WHERE user_id=? AND book_id=?').get(user.id, book.id).chapter, 3);
  } finally {
    await page.close();
  }
}

try {
  await exercise(390, 800, true);
  await exercise(1100, 800, false);
  assert.deepEqual(errors, []);
  console.log('[tts-from-here] PASS: mobile + desktop, same-page transport, page/chapter restart, shelf resume');
} finally {
  await browser.close();
  await new Promise(resolve => server.close(resolve));
  db.close();
}
