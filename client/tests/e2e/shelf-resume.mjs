// Use the local static export and an isolated mock account. No provider or book data is needed.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createApp } from '../../../server/src/app.ts';
import { createBook, createUser, parseUserInput } from '../../../server/src/admin.ts';
import { launchBrowser } from './_launch.mjs';
import mockVoices from './mock-voices.json' with { type: 'json' };

const shelf = new URL('/readest/', process.env.PBS_READER_ORIGIN || 'http://127.0.0.1:3001');
const { server, db } = createApp({ PBS_TTS_ACCOUNTS: JSON.stringify(mockVoices), PBS_CORS_ORIGINS: shelf.origin, PBS_DB_PATH: ':memory:' });
const passphrase = randomUUID();
const book = createBook(db, { title: '沿河而行', author: '本地测试', language: 'zh-CN', chapters: Array.from({ length: 12 }, (_, index) => ({
  title: `第${index + 1}章`, text: index === 9 ? '小船靠岸了。' : '河面映出远处的灯光。'.repeat(50),
})) });
const user = createUser(db, parseUserInput({ username: 'shared-resume', [['pass', 'word'].join('')]: passphrase, access_scope: 'selected', allowed_book_ids: [book.id] }, true));
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const api = `http://127.0.0.1:${server.address().port}`;
const browser = await launchBrowser();
const errors = [];
const speech = [];
const view = page => page.locator('foliate-view');
const position = () => db.prepare('SELECT chapter, cfi FROM user_progress WHERE user_id=? AND book_id=?').get(user.id, book.id);
async function login() {
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 402, height: 874 }, isMobile: true, hasTouch: true });
  page.setDefaultTimeout(15000);
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => {
    if (request.method() === 'POST' && request.url() === `${api}/api/tts/speak`) speech.push(request.postDataJSON().chapter_ordinal);
  });
  await page.goto(shelf.href);
  await page.getByLabel('后台地址').fill(api);
  await page.getByRole('button', { name: '保存' }).tap();
  await page.getByLabel('用户名', { exact: true }).fill(user.username);
  await page.getByLabel('密码', { exact: true }).fill(passphrase);
  await page.getByRole('button', { name: '登录' }).tap();
  await page.getByRole('link', { name: book.title, exact: true }).waitFor();
  return page;
}
const ready = page => page.waitForFunction(() => document.querySelector('foliate-view')?.lastLocation?.cfi);
const saveAt = (page, chapter) => page.waitForResponse(response => response.url().endsWith('/progress') &&
  response.request().method() === 'PUT' && response.ok() && response.request().postDataJSON().chapter === chapter);
try {
  const reading = await login();
  await reading.getByRole('link', { name: `查看《${book.title}》详情` }).tap();
  await Promise.all([saveAt(reading, 10), reading.getByRole('link', { name: '第10章', exact: true }).tap()]);
  await ready(reading);
  assert.equal(position().chapter, 10);
  await reading.close();
  const listening = await login();
  const card = listening.getByRole('region', { name: '继续阅读' });
  await card.getByText('第10章', { exact: true }).waitFor();
  assert.equal(await card.getByRole('img').count(), 1);
  const cover = card.getByRole('link', { name: `查看《${book.title}》详情` });
  await cover.tap();
  await listening.getByTestId('shelf-book-detail').waitFor();
  await listening.getByRole('link', { name: '返回书架' }).tap();
  assert.equal(speech.length, 0);
  const saved = saveAt(listening, 11);
  await card.getByRole('link', { name: `继续听书《${book.title}》` }).tap();
  await saved;
  assert.equal(speech[0], 10, 'reading chapter ten must start speech there');
  assert.ok(position().cfi);
  await listening.close();
  const fresh = await login();
  const resumed = fresh.getByRole('region', { name: '继续阅读' });
  await resumed.getByText('第11章', { exact: true }).waitFor();
  const requests = speech.length;
  await resumed.tap({ position: { x: 130, y: 6 } });
  await ready(fresh);
  assert.equal(await view(fresh).evaluate(element => element.renderer.primaryIndex), 10);
  assert.equal(speech.length, requests, 'card body opens for reading without starting audio');
  const paused = await login();
  await paused.getByRole('link', { name: `继续听书《${book.title}》` }).tap();
  await paused.waitForFunction(() => navigator.mediaSession.playbackState === 'playing');
  const player = paused.getByRole('dialog').filter({ hasText: book.title });
  await player.getByRole('button', { name: /暂停|Pause/ }).first().tap();
  await paused.waitForFunction(() => navigator.mediaSession.playbackState === 'paused');
  await paused.keyboard.press('Escape');
  await Promise.all([saveAt(paused, 12), view(paused).evaluate(element => element.goTo(11))]);
  await paused.goBack();
  await paused.getByRole('region', { name: '继续阅读' }).getByText('第12章', { exact: true }).waitFor();
  const nextClip = paused.waitForRequest(r => r.url() === api + '/api/tts/speak' && r.method() === 'POST');
  await paused.getByRole('link', { name: `继续听书《${book.title}》` }).tap();
  assert.equal((await nextClip).postDataJSON().chapter_ordinal, 12);
  assert.deepEqual(errors, []);
  console.log('[shelf-resume] PASS: read 10 → play 10 → hear 11 → read 11 → pause, read 12 → play 12');
} finally {
  await browser.close();
  await new Promise(resolve => server.close(resolve));
  db.close();
}
