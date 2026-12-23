// The browser uses the actual HTTP routes. All server-side fetches are intercepted locally.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createApp } from '../../../server/src/app.ts';
import { createBook, createUser, parseUserInput } from '../../../server/src/admin.ts';
import { FISH_TTS_ENDPOINT } from '../../../server/src/tts/transport.ts';
import { launchBrowser } from './_launch.mjs';
import voices from './mock-voices.json' with { type: 'json' };

const shelf = new URL('/readest/', process.env.PBS_READER_ORIGIN || 'http://127.0.0.1:3001');
const provider = { id: 'fixture-cloud', label: 'Cloud', provider: 'fish', local: false, api_key_env: 'TTS_FIXTURE_KEY',
  voices: [{ id: 'initial', label: '测试旁白', language: 'zh-CN', gender: 'neutral', provider_voice_id: 'fish-default' }] };
const originalFetch = globalThis.fetch;
const gate = Promise.withResolvers();
let calls = 0;
globalThis.fetch = async url => {
  assert.equal(String(url), FISH_TTS_ENDPOINT);
  calls++;
  await gate.promise;
  return new Response('unusable', { headers: { 'content-type': 'audio/wav' } });
};
const { server, db } = createApp({ PBS_DB_PATH: ':memory:', PBS_CORS_ORIGINS: shelf.origin, TTS_FIXTURE_KEY: randomUUID(),
  PBS_TTS_ACCOUNTS: JSON.stringify([provider, ...voices]) });
const passphrase = randomUUID();
const book = createBook(db, { title: '山与海', language: 'zh-CN', chapters: Array.from({ length: 52 }, (_, index) => ({
  title: `第${index + 1}章 风停之后`, text: '云缓缓散去。\n海面亮了起来。\n'.repeat(30),
})) });
const user = createUser(db, parseUserInput({ username: 'read-voice', [['pass', 'word'].join('')]: passphrase,
  access_scope: 'selected', allowed_book_ids: [book.id] }, true));
db.prepare(`INSERT INTO reader_state VALUES (?, ?, '{}', 'initial', '[]')`).run(user.id, book.id);
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const api = `http://127.0.0.1:${server.address().port}`;
const browser = await launchBrowser();
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, locale: 'en-US', isMobile: true, hasTouch: true });
  page.setDefaultTimeout(15000);
  const errors = [];
  const requests = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => {
    if (request.method() === 'POST' && request.url() === `${api}/api/tts/speak`) requests.push(request.postDataJSON());
  });
  const button = name => page.getByRole('button', { name, exact: true });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 62, topMax: 62 } });
  await page.goto(shelf.href);
  await page.getByLabel('后台地址').fill(api);
  await button('保存').tap();
  await page.getByLabel('用户名', { exact: true }).fill(user.username);
  await page.getByLabel('密码', { exact: true }).fill(passphrase);
  await button('登录').tap();
  const viewport = await page.evaluateHandle(() => document.querySelector('meta[name=viewport]'));
  const checkViewport = async () => {
    assert.equal(await page.evaluate(initial => {
      const tags = document.querySelectorAll('meta[name=viewport]');
      return tags.length === 1 && tags[0] === initial && initial.content.includes('viewport-fit=cover');
    }, viewport), true, 'retain the original iOS viewport node across navigation');
  };
  await page.getByRole('link', { name: `查看《${book.title}》详情` }).tap();
  await page.getByRole('link', { name: '第51章 风停之后', exact: true }).tap();
  await page.waitForFunction(() => document.querySelector('foliate-view')?.renderer?.primaryIndex === 50);
  await page.waitForTimeout(400);
  const tools = page.locator('.pbs-reading-tools');
  if ((await tools.boundingBox())?.y >= 844) await page.touchscreen.tap(195, 422);
  const checkHeader = async () => {
    await page.waitForFunction(() => {
      const header = document.querySelector('.header-bar');
      const rect = header?.getBoundingClientRect();
      const controls = header?.querySelector('.header-tools-start')?.getBoundingClientRect();
      return rect?.top === 0 && rect.height === 118 && controls?.top === 62 &&
        getComputedStyle(header).opacity === '1' &&
        [...document.querySelectorAll('dialog.modal:not([open]) > .dialog-overlay')].every(el => getComputedStyle(el).display === 'none');
    });
  };
  await checkHeader();
  await tools.getByText('听书').tap();
  const notice = page.locator('.toast').filter({ hasText: '正在准备朗读音频' });
  await notice.waitFor();
  await notice.evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)));
  const box = await notice.boundingBox();
  assert.ok(Math.abs(box.x + box.width / 2 - 195) < 2 && Math.abs(box.y + box.height / 2 - (844 + 62 - 16) / 2) < 2);
  assert.equal(calls, 1);
  gate.resolve();
  await notice.waitFor({ state: 'hidden' });
  const player = page.getByTestId('global-player');
  await player.getByText(/未返回有效音频/).waitFor();
  assert.equal(requests[0].chapter_ordinal, 51);
  assert.equal(requests[0].voice_id, 'initial');
  const failed = db.prepare(`SELECT upstream_status, failure_detail, failure_scope FROM managed_tts_attempts
    WHERE status='uncertain' AND error='invalid_output'`).all();
  assert.deepEqual(failed.map(row => ({ ...row })), [{ upstream_status: 200, failure_detail: 'wave_header', failure_scope: 'provider' }]);
  await checkViewport();
  const reader = await page.locator('foliate-view').elementHandle();
  for (const entry of ['card', 'cover']) {
    await page.evaluate(() => window.dispatchEvent(new Event('pbs:shelf')));
    await page.waitForURL(shelf.href);
    await checkViewport();
    if (entry === 'card') await page.locator('a[aria-describedby="recent-position"]').tap();
    else await player.getByRole('button', { name: '回到正在朗读的位置' }).tap();
    await page.waitForURL(/reader[.]html/);
    await checkViewport();
    assert.equal(await page.evaluate(el => el === document.querySelector('foliate-view'), reader), true);
    await page.waitForFunction(() => {
      const probe = document.createElement('div');
      probe.style.backgroundColor = document.querySelector('meta[name=theme-color]').content;
      document.body.appendChild(probe);
      const color = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return getComputedStyle(document.body).backgroundColor === color && getComputedStyle(document.documentElement).backgroundColor === color;
    });
    await page.waitForTimeout(400);
    if ((await tools.boundingBox())?.y >= 844) await page.touchscreen.tap(195, 422);
    await checkHeader();
    assert.equal(requests.length, 1);
  }
  await player.getByRole('button', { name: /^展开播放器/ }).tap();
  const sheet = page.locator('.pbs-tts-surface:visible');
  const theme = await sheet.evaluate(el => {
    const style = getComputedStyle(el);
    return [style.backgroundColor, style.color];
  });
  await button('Voice').tap();
  const catalog = page.locator('.pbs-voice-catalog:visible');
  const actual = await catalog.evaluate(el => {
    const style = getComputedStyle(el);
    return [style.backgroundColor, style.color];
  });
  assert.deepEqual(actual, theme, 'the shared voice catalog inherits the player palette');
  await page.getByRole('option', { name: /晓晓/ }).tap();
  await button('应用音色').tap();
  await button('Play').waitFor();
  assert.equal(calls, 1, 'an uncertain request must not be resent');
  assert.equal(requests.length, 1, 'a voice change after failure must not send a request on its own');
  await button('Play').tap();
  await page.waitForFunction(() => navigator.mediaSession.playbackState === 'playing');
  assert.equal(requests[1].voice_id, 'zh-female-1');
  for (const field of ['chapter_ordinal', 'source', 'start', 'end']) assert.equal(requests[1][field], requests[0][field]);
  assert.equal(calls, 1);
  assert.deepEqual(errors, []);
  console.log('[reader-audio-recovery] PASS: centered startup, invalid audio, explicit alternate voice at the failed anchor');
} finally {
  gate.resolve();
  await browser.close();
  await new Promise(resolve => server.close(resolve));
  db.close();
  globalThis.fetch = originalFetch;
}
