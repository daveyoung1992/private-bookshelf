// Start the static export with `pnpm start` from client/ before running this test.
import assert from 'node:assert/strict';
import { readAnchoredSpeech } from './_speech-anchor.mjs';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createApp } from '../../../server/src/app.ts';
import { createBook, createUser, parseBookInput, parseUserInput } from '../../../server/src/admin.ts';
import { launchBrowser } from './_launch.mjs';

const shelf = new URL('/readest/', process.env.PBS_READER_ORIGIN || 'http://127.0.0.1:3001');
const { server, db } = createApp({ PBS_CORS_ORIGINS: shelf.origin });
const passphrase = randomUUID();
const reader = createUser(db, parseUserInput({ username: 'reader-a', password: passphrase, policy: 'allowlist' }, true));
const books = ['Alpha', 'Beta', 'Restricted'].map((title) => createBook(db, parseBookInput({
  title,
  language: 'en',
  chapters: [1, 2].map((number) => ({
    title: `${title} Chapter ${number}`,
    text: Array.from({ length: 100 }, (_, index) => `${title} ${number} paragraph ${index}. ${'A journey across the valley. '.repeat(6)}`).join('\n'),
  })),
}, true)));
for (const book of books.slice(0, 2)) {
  db.prepare('INSERT INTO allowed_books (user_id, book_id) VALUES (?, ?)').run(reader.id, book.id);
}
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const api = `http://127.0.0.1:${server.address().port}`;
const browser = await launchBrowser();
const origins = new Set();
const pageErrors = [];

async function logIn() {
  const context = await browser.newContext({ locale: 'en-US', viewport: { width: 850, height: 680 } });
  const page = await context.newPage();
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (/^https?:$/.test(url.protocol)) origins.add(url.origin);
  });
  page.on('pageerror', (error) => pageErrors.push(error.message));
  if (process.env.PBS_READER_DEBUG) {
    page.on('console', (message) => console.log('[browser]', message.type(), message.text()));
    page.on('response', (response) => { if (response.status() >= 400) console.log('[status]', response.status(), new URL(response.url()).pathname); });
  }
  await page.goto(shelf.href);
  await page.getByLabel('后台地址').fill(api);
  await page.getByRole('button', { name: '保存' }).click();
  await page.getByLabel('用户名').fill(reader.username);
  await page.getByLabel('密码').fill(passphrase);
  await page.getByRole('button', { name: '登录' }).click();
  await page.locator('a[href*="reader.html?book="]').first().waitFor();
  return page;
}

async function checkMockSpeech(page, book) {
  const { width, height } = page.viewportSize();
  await page.mouse.move(width / 2, height - 8);
  const [response] = await Promise.all([
    page.waitForResponse((result) => result.url() === `${api}/api/tts/speak`
      && result.request().method() === 'POST', { timeout: 10000 }),
    page.getByRole('button', { name: 'Speak', exact: true }).click(),
  ]);
  const speech = response.request().postDataJSON();
  assert.equal(speech.book_id, book.id);
  assert.ok(readAnchoredSpeech(db, speech));
  assert.equal(response.status(), 200);
  assert.match(response.headers()['content-type'], /^audio\//);
}

function savedProgress(book) {
  return db.prepare('SELECT chapter, cfi, revision FROM user_progress WHERE user_id = ? AND book_id = ?')
    .get(reader.id, book.id);
}

async function openFromShelf(page, book) {
  await page.locator(`a[href$="book=${book.id}"]`).click();
  await page.waitForFunction(() => document.querySelector('foliate-view')?.lastLocation?.cfi, null, { timeout: 10000 });
  assert.match(page.url(), /\/reader\.html\?book=book-/);
  const text = await page.locator('foliate-view').evaluate((view) =>
    view.renderer.getContents()[0].doc.body.textContent);
  assert.ok(text.includes(book.title));
}

async function returnToShelf(page) {
  await page.locator('foliate-view').evaluate((view) => {
    const { doc } = view.renderer.getContents()[0];
    doc.dispatchEvent(new MouseEvent('mousemove', { clientX: 425, clientY: 5, bubbles: true }));
  });
  await page.mouse.move(425, 8);
  await page.getByTitle('Go to Library', { exact: true }).click();
  await page.waitForURL(shelf.href);
}

try {
  const page = await logIn();
  const locations = [];
  for (const [index, book] of books.slice(0, 2).entries()) {
    await openFromShelf(page, book);
    assert.equal(savedProgress(book), undefined);
    const view = page.locator('foliate-view');
    const hash = await view.getAttribute('id');
    assert.match(hash, /^foliate-view-[0-9a-f]{64}-/);
    const location = await view.evaluate(async (element, targetChapter) => {
      await element.goTo(targetChapter);
      await element.next();
      return element.lastLocation.cfi;
    }, index);
    locations.push({ cfi: location, hash: hash.split('-')[2] });
    await returnToShelf(page);
    assert.equal(savedProgress(book).chapter, index + 1);
    assert.equal(savedProgress(book).cfi, location);
    assert.ok(savedProgress(book).revision >= 1);
  }
  assert.notEqual(locations[0].hash, locations[1].hash);
  const fresh = await logIn();
  for (const [index, book] of books.slice(0, 2).entries()) {
    const previous = savedProgress(book);
    await openFromShelf(fresh, book);
    const view = fresh.locator('foliate-view');
    const expected = locations[index];
    assert.equal((await view.getAttribute('id')).split('-')[2], expected.hash);
    assert.equal(await view.evaluate((element) => element.lastLocation.cfi), expected.cfi);
    await returnToShelf(fresh);
    assert.deepEqual(savedProgress(book), previous);
  }
  await openFromShelf(fresh, books[0]);
  await checkMockSpeech(fresh, books[0]);
  await fresh.waitForFunction(() => navigator.mediaSession.playbackState === 'playing');
  const started = await fresh.evaluate(() => performance.timeOrigin);
  const dock = fresh.getByTestId('global-player');
  await dock.waitFor();
  const expandPlayer = dock.getByRole('button', { name: /^展开播放器 ·/ });
  await expandPlayer.focus();
  await fresh.keyboard.press('Enter');
  const player = fresh.getByRole('dialog', { name: 'Read Aloud' });
  await player.waitFor();
  assert.equal(await dock.isVisible(), false);
  await fresh.waitForFunction(() => document.activeElement?.id === 'tts_player_sheet');
  await fresh.keyboard.press('Escape');
  await dock.waitFor();
  // The reader toolbar performs its own deferred focus after 100 ms.
  await fresh.waitForTimeout(250);
  assert.ok(await expandPlayer.evaluate(el => el === document.activeElement), 'keyboard goes back to the player');
  const originalBar = await dock.elementHandle();
  const geometry = () => dock.evaluate(el => [el.offsetWidth, el.offsetHeight, getComputedStyle(el).backgroundColor,
    ...Array.from(el.querySelectorAll('button'), button => button.getAttribute('aria-label'))]);
  const readingBar = await geometry();
  await returnToShelf(fresh);
  await dock.waitFor();
  assert.ok(await dock.evaluate((el, before) => el === before, originalBar), 'navigation preserves the same player element');
  assert.deepEqual(await geometry(), readingBar, 'reading and library share the same controls and dimensions');
  await originalBar.dispose();
  assert.match(await dock.innerText(), /Alpha/);
  await fresh.getByRole('button', { name: '设置', exact: true }).click();
  await fresh.getByRole('dialog', { name: '设置' }).waitFor();
  assert.equal(await fresh.evaluate(() => navigator.mediaSession.playbackState), 'playing');
  await dock.getByRole('button', { name: '暂停朗读' }).click();
  await fresh.getByRole('button', { name: '关闭', exact: true }).click();
  await fresh.waitForFunction(() => navigator.mediaSession.playbackState === 'paused');
  await fresh.getByRole('link', { name: books[1].title, exact: true }).click();
  const second = fresh.frameLocator('iframe[data-pbs-companion]');
  await second.locator('foliate-view').waitFor();
  assert.equal(await fresh.getByRole('dialog').count(), 0, 'browsing another book must not prompt or replace playback');
  const secondView = second.locator('foliate-view');
  await fresh.waitForFunction(() => document.querySelector('iframe[data-pbs-companion]')?.contentDocument?.querySelector('foliate-view')?.lastLocation?.cfi);
  const secondLocation = await secondView.evaluate(async view => { await view.next(); return view.lastLocation.cfi; });
  await fresh.goBack();
  await fresh.getByRole('link', { name: books[1].title, exact: true }).waitFor();
  assert.equal(savedProgress(books[1]).cfi, secondLocation, 'Back saves the companion position before destroying its view');
  await fresh.goForward();
  await secondView.waitFor();
  await dock.getByRole('button', { name: '继续朗读' }).click();
  await fresh.waitForFunction(() => navigator.mediaSession.playbackState === 'playing');
  await fresh.mouse.move(425, 582);
  const speak = second.getByRole('button', { name: 'Speak', exact: true });
  await speak.click();
  await fresh.getByRole('button', { name: '继续听原书' }).click();
  assert.match(await dock.innerText(), /Alpha/);
  await fresh.mouse.move(425, 581);
  await speak.click();
  const nextSpeech = fresh.waitForRequest(req => req.url() === api + '/api/tts/speak' &&
    req.method() === 'POST' && req.postDataJSON().book_id === books[1].id);
  await fresh.getByRole('button', { name: '切换朗读' }).click();
  await nextSpeech;
  await fresh.waitForFunction(() => navigator.mediaSession.playbackState === 'playing');
  assert.equal(await fresh.evaluate(() => performance.timeOrigin), started);
  assert.equal(await fresh.locator('iframe[data-pbs-companion]').count(), 0);
  await returnToShelf(fresh);
  await dock.waitFor();
  assert.match(await dock.innerText(), /Beta/);
  await fresh.goto(new URL(`read.html?book=${books[0].id}`, shelf).href);
  await fresh.waitForURL(new URL(`reader.html?book=${books[0].id}`, shelf).href);
  await fresh.waitForFunction(() => document.querySelector('foliate-view')?.lastLocation?.cfi);
  await fresh.goto(new URL(`read.html?book=${books[2].id}`, shelf).href);
  await fresh.waitForURL(new URL(`reader.html?book=${books[2].id}`, shelf).href);
  await fresh.getByText('无法打开这本书，请检查登录状态与书籍权限。').waitFor();
  await fresh.getByRole('link', { name: '返回书架' }).click();
  await fresh.waitForURL(shelf.href);
  assert.deepEqual([...origins].sort(), [api, shelf.origin].sort());
  assert.deepEqual(pageErrors, []);
  console.log('[reader-host] PASS');
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
  db.close();
}
