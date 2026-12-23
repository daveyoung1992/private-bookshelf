// Start the static export with `pnpm start` from client/ before running this test.
import assert from 'node:assert/strict';
import { readAnchoredSpeech } from './_speech-anchor.mjs';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { createApp } from '../../../server/src/app.ts';
import mockVoices from './mock-voices.json' with { type: 'json' };
import { createBook, createUser, parseBookInput, parseUserInput } from '../../../server/src/admin.ts';

const shelf = new URL('/readest/', process.env.PBS_READER_ORIGIN || 'http://127.0.0.1:3001');
const { server, db } = createApp({ PBS_TTS_ACCOUNTS: JSON.stringify(mockVoices), PBS_DB_PATH: ':memory:', PBS_DEMO_MODE: '1', PBS_CORS_ORIGINS: shelf.origin });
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
// Delay one real history recheck without browser routing, which can affect BFCache.
let historyCheck;
let progressFault;
const [handleRequest] = server.listeners('request');
server.removeListener('request', handleRequest);
server.on('request', async (request, response) => {
  if (historyCheck && request.method === 'GET' && request.url === `/api/books/${books[0].id}`) {
    await historyCheck.promise;
  }
  if (progressFault && request.method === 'PUT' && request.url === `/api/me/books/${books[1].id}/progress`) {
    const fault = progressFault;
    fault.attempts++;
    fault.entered.resolve();
    request.resume();
    await fault.release.promise;
    if (!response.destroyed) {
      response.writeHead(503, { 'access-control-allow-origin': shelf.origin, 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: 'unavailable' }));
    }
    return;
  }
  if (!response.destroyed) handleRequest(request, response);
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const api = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({
  channel: process.env.PBS_E2E_CHANNEL || 'chrome',
  args: ['--no-sandbox'],
  ignoreDefaultArgs: ['--disable-back-forward-cache'],
});
const origins = new Set();
const pageErrors = [];

async function logIn() {
  const context = await browser.newContext({ locale: 'en-US', viewport: { width: 850, height: 680 } });
  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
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

const bookPath = (book) => `${api}/api/books/${book.id}`;
const readerPath = (book) => `${api}/api/me/books/${book.id}`;
const readerUrl = (book) => new URL(`reader.html?book=${book.id}`, shelf).href;
const get = (request, url) => request.method() === 'GET' && request.url().split('?')[0] === url;
const ready = (page) => page.waitForFunction(() => document.querySelector('foliate-view')?.lastLocation?.cfi, null, { timeout: 10_000 });

function savedProgress(book) {
  return db.prepare('SELECT chapter, cfi, updated_at FROM user_progress WHERE user_id = ? AND book_id = ?')
    .get(reader.id, book.id);
}

async function waitForSavedProgress(book, chapter, cfi) {
  const deadline = Date.now() + 10_000;
  while (savedProgress(book)?.cfi !== cfi && Date.now() < deadline) await delay(25);
  assert.equal(savedProgress(book)?.chapter, chapter);
  assert.equal(savedProgress(book)?.cfi, cfi);
}

async function openFromShelf(page, book) {
  const previous = savedProgress(book);
  const openUrl = `${readerPath(book)}/open`;
  const fileUrl = `${bookPath(book)}/file`;
  const reads = [];
  const track = (request) => {
    const url = [openUrl, fileUrl, bookPath(book), `${readerPath(book)}/progress`, `${readerPath(book)}/reader-state`]
      .find((path) => get(request, path));
    if (url) reads.push(url);
  };
  page.on('request', track);
  try {
    const [open, file] = await Promise.all([
      page.waitForResponse((response) => get(response.request(), openUrl)),
      page.waitForResponse((response) => get(response.request(), fileUrl)),
      page.getByRole('link', { name: book.title, exact: true }).click(),
    ]);
    assert.equal(open.status(), 200);
    assert.equal(file.status(), 200);
    const snapshot = await open.json();
    assert.deepEqual(Object.keys(snapshot).sort(), ['book', 'content_version', 'progress', 'state', 'state_available']);
    assert.equal(snapshot.book.id, book.id);
    assert.ok(snapshot.content_version);
    assert.equal(snapshot.content_version, file.headers()['x-pbs-content-version']);
    assert.equal(snapshot.state_available, true);
    assert.ok(snapshot.state);
    if (previous) {
      assert.equal(snapshot.progress.chapter, previous.chapter);
      assert.equal(snapshot.progress.cfi, previous.cfi);
    } else assert.equal(snapshot.progress, null);
    await ready(page);
    assert.deepEqual(reads, [openUrl, fileUrl]);
    await page.waitForURL(readerUrl(book));
    const text = await page.locator('foliate-view').evaluate((view) =>
      view.renderer.getContents().find(({ index }) => index === view.resolveCFI(view.lastLocation.cfi).index).doc.body.textContent);
    assert.ok(text.includes(book.title));
  } finally {
    page.off('request', track);
  }
}

async function returnToShelf(page) {
  await page.locator('foliate-view').evaluate((view) => {
    const { doc } = view.renderer.getContents()[0];
    doc.dispatchEvent(new MouseEvent('mousemove', { clientX: 425, clientY: 5, bubbles: true }));
  });
  await page.mouse.move(425, 8);
  await page.getByTitle('Go to Library', { exact: true }).press('Enter');
  await page.waitForURL(shelf.href);
}

async function checkFileFailure(page) {
  // The first book was just read, so choose a different book to force a download.
  const book = books[1];
  const fileUrl = `${bookPath(book)}/file`;
  let failures = 0;
  const rejectFile = async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    failures++;
    await route.fulfill({ status: 422, json: { error: 'reading file unavailable' },
      headers: { 'access-control-allow-origin': shelf.origin } });
  };
  await page.route(fileUrl, rejectFile);
  try {
    const [response] = await Promise.all([
      page.waitForResponse((result) => get(result.request(), fileUrl)),
      page.getByRole('link', { name: book.title, exact: true }).click(),
    ]);
    assert.equal(response.status(), 422);
    await page.getByRole('status').filter({ hasText: /书籍文件暂时无法读取/ }).waitFor();
    assert.equal(await page.locator('foliate-view').count(), 0);
    assert.equal(failures, 1);
  } finally {
    await page.unroute(fileUrl, rejectFile);
  }
  const [response] = await Promise.all([
    page.waitForResponse((result) => get(result.request(), fileUrl) && result.ok()),
    page.getByRole('button', { name: '重新打开书籍', exact: true }).click(),
  ]);
  assert.match(response.headers()['x-pbs-file-sha256'], /^[a-f0-9]{64}$/);
  await ready(page);
}

async function checkHistory() {
  const book = books[0];
  const page = await logIn();
  await openFromShelf(page, book);
  // A saved turn proves the reader has finished initializing, beyond its first CFI.
  const before = savedProgress(book)?.cfi;
  const turn = await page.locator('foliate-view').evaluate(async (view) => {
    await view.next();
    const { cfi } = view.lastLocation;
    return { cfi, chapter: view.resolveCFI(cfi).index + 1 };
  });
  assert.notEqual(turn.cfi, before);
  await waitForSavedProgress(book, turn.chapter, turn.cfi);
  await page.evaluate(() => {
    window.addEventListener('pagehide', (event) => {
      if (event.persisted) {
        window.historyView = document.querySelector('foliate-view');
        window.historyViewReady = Boolean(window.historyView?.lastLocation?.cfi);
      }
    }, { capture: true, once: true });
    window.addEventListener('pageshow', (event) => {
      if (!event.persisted) return;
      const currentView = document.querySelector('foliate-view');
      let container = currentView;
      while (container?.parentElement && container.parentElement !== document.body) container = container.parentElement;
      const style = container && getComputedStyle(container);
      window.historyRestore = {
        gated: document.documentElement.hasAttribute('data-pbs-history-hidden'),
        hidden: !currentView || (style.opacity === '0' && style.pointerEvents === 'none'),
      };
    });
  });
  await page.goto(shelf.href);
  const detail = bookPath(book);
  const open = `${readerPath(book)}/open`;
  const files = [];
  page.on('request', (request) => { if (get(request, `${bookPath(book)}/file`)) files.push(request); });
  historyCheck = Promise.withResolvers();
  try {
    const verification = page.waitForRequest((request) => get(request, detail) || get(request, open));
    await page.evaluate(() => history.back());
    const request = await verification;
    await page.waitForURL(readerUrl(book), { waitUntil: 'commit' });
    if (get(request, open)) {
      await ready(page);
      assert.equal(files.length, 1);
      console.log('[reader-host] BFCache miss: normal open verified');
      return;
    }
    await page.getByRole('status').filter({ hasText: /正在重新确认书籍访问权限/ }).waitFor();
    assert.deepEqual(await page.evaluate(() => window.historyRestore), { gated: true, hidden: true },
      'hide the original document before the ACL response');
    assert.equal(files.length, 0);
    assert.equal(await page.evaluate(() => window.historyViewReady), true);
    const recheck = page.waitForResponse((response) => get(response.request(), detail));
    historyCheck.resolve();
    const rechecked = await recheck;
    assert.equal(rechecked.status(), 200);
    assert.ok(rechecked.headers()['x-pbs-content-version']);
    await page.locator('html:not([data-pbs-history-hidden])').waitFor();
    await ready(page);
    assert.equal(files.length, 0, 'restoring a usable page must not download the EPUB again');
    assert.equal(await page.locator('foliate-view').evaluate((view) => view === window.historyView), true);
    console.log('[reader-host] BFCache hit: authorization gate, same view, no EPUB download');
  } finally {
    historyCheck.resolve();
    historyCheck = undefined;
    await page.context().close();
  }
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
    await waitForSavedProgress(book, index + 1, location);
    const [resume] = await Promise.all([
      page.waitForResponse((response) => get(response.request(), `${api}/api/books`)),
      returnToShelf(page),
    ]);
    assert.equal(resume.status(), 200);
    const { progress } = (await resume.json()).books.find(item => item.id === book.id);
    assert.equal(progress.chapter_count, 2);
    assert.equal(progress.reading.chapter, index + 1);
    assert.equal(progress.reading.title, `${book.title} Chapter ${index + 1}`);
  }
  assert.notEqual(locations[0].hash, locations[1].hash);
  const reads = [];
  page.on('request', request => {
    if (get(request, readerPath(books[1]) + '/open')) reads.push('open');
    if (get(request, bookPath(books[1]) + '/file')) reads.push('file');
  });
  await page.getByRole('link', { name: books[1].title, exact: true }).click();
  await ready(page);
  assert.deepEqual(reads, ['open'], 'same-tab reopen reauthorizes before reusing the last verified file');
  await returnToShelf(page);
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
  await fresh.getByRole('region', { name: '设置' }).waitFor();
  assert.equal(await fresh.evaluate(() => navigator.mediaSession.playbackState), 'playing');
  await fresh.getByTestId('pbs-dockbar').getByRole('button', { name: '书架' }).click();
  // Explicit chapter links work for both a retained player and the companion reader.
  await fresh.getByRole('link', { name: '查看《Alpha》详情' }).click();
  await fresh.getByRole('link', { name: 'Alpha Chapter 2', exact: true }).click();
  await fresh.waitForFunction(() => document.querySelector('foliate-view')?.renderer.primaryIndex === 1);
  await dock.getByRole('button', { name: /^展开播放器 ·/ }).click();
  await player.getByRole('button', { name: '从封面回到原文' }).click();
  await fresh.waitForFunction(() => document.querySelector('foliate-view')?.renderer.primaryIndex === 0);
  await dock.getByRole('button', { name: '暂停朗读' }).click();
  await fresh.waitForFunction(() => navigator.mediaSession.playbackState === 'paused');
  await returnToShelf(fresh);
  await fresh.getByRole('link', { name: '查看《Beta》详情' }).click();
  await fresh.getByRole('link', { name: 'Beta Chapter 1', exact: true }).click();
  const second = fresh.frameLocator('iframe[data-pbs-companion]');
  await second.locator('foliate-view').waitFor();
  assert.equal(await fresh.getByRole('dialog').count(), 0, 'browsing another book must not prompt or replace playback');
  const secondView = second.locator('foliate-view');
  await fresh.waitForFunction(() => document.querySelector('iframe[data-pbs-companion]')?.contentDocument?.querySelector('foliate-view')?.lastLocation?.cfi);
  assert.equal(await secondView.evaluate(view => view.renderer.primaryIndex), 0);
  const beforeFailedSave = savedProgress(books[1]);
  const progressUrl = `${readerPath(books[1])}/progress`;
  const progressPut = (request) => request.method() === 'PUT' && request.url() === progressUrl;
  const fault = progressFault = { entered: Promise.withResolvers(), release: Promise.withResolvers(), attempts: 0 };
  try {
    const [pending] = await Promise.all([
      fresh.waitForRequest(progressPut),
      secondView.evaluate(view => view.next()),
    ]);
    const request = pending.postDataJSON();
    assert.ok(request.cfi, 'companion sent a progress write');
    assert.equal(Object.hasOwn(request, 'revision'), false);
    assert.equal(Object.hasOwn(request, 'content_version'), false);
    assert.equal(await Promise.race([fault.entered.promise.then(() => true), delay(6_000, false, { ref: false })]), true);
    await fresh.goBack({ timeout: 6000 });
    await fresh.getByRole('heading', { name: books[1].title, exact: true }).waitFor({ timeout: 6000 });
    assert.equal(await fresh.locator('iframe[data-pbs-companion]').count(), 0);
    assert.equal(fault.attempts, 1);
    assert.deepEqual(savedProgress(books[1]), beforeFailedSave);
    assert.equal(await fresh.getByRole('dialog').count(), 0);
  } finally {
    fault.release.resolve();
  }
  await fresh.goForward();
  await secondView.waitFor();
  await fresh.waitForFunction(() => document.querySelector('iframe[data-pbs-companion]')?.contentDocument?.querySelector('foliate-view')?.lastLocation?.cfi);
  const rejected = fresh.waitForResponse((response) => progressPut(response.request()) && response.status() === 503);
  await secondView.evaluate(view => view.next());
  await rejected;
  assert.equal(fault.attempts, 2);
  progressFault = undefined;
  await dock.getByRole('button', { name: '继续朗读' }).click();
  await fresh.waitForFunction(() => navigator.mediaSession.playbackState === 'playing');
  await fresh.mouse.move(425, 582);
  const speak = second.getByRole('button', { name: 'Speak', exact: true });
  await speak.click();
  await fresh.getByRole('button', { name: '继续听原书' }).click();
  assert.match(await dock.innerText(), /Alpha/);
  const switchFault = progressFault = { entered: Promise.withResolvers(), release: Promise.withResolvers(), attempts: 0 };
  try {
    await secondView.evaluate(view => view.next());
    assert.equal(await Promise.race([switchFault.entered.promise.then(() => true), delay(6_000, false, { ref: false })]), true);
    await fresh.mouse.move(425, 581);
    await speak.click();
    await Promise.all([
      fresh.waitForRequest((request) => request.url() === `${api}/api/tts/speak` && request.method() === 'POST'
        && request.postDataJSON().book_id === books[1].id, { timeout: 6000 }),
      fresh.getByRole('button', { name: '切换朗读' }).click(),
    ]);
    await fresh.waitForFunction(() => document.querySelector('iframe[data-pbs-reader-frame]')?.contentWindow.navigator.mediaSession.playbackState === 'playing');
    assert.equal(await fresh.evaluate(() => performance.timeOrigin), started);
    assert.equal(await fresh.locator('iframe[data-pbs-companion]').count(), 0);
  } finally {
    switchFault.release.resolve();
    progressFault = undefined;
  }
  await fresh.frameLocator('iframe[data-pbs-reader-frame]').getByTitle('Go to Library', { exact: true }).press('Enter');
  await dock.waitFor();
  assert.match(await dock.innerText(), /Beta/);
  await fresh.goto(readerUrl(books[0]));
  await fresh.waitForURL(new URL(`reader.html?book=${books[0].id}`, shelf).href);
  await ready(fresh);
  await returnToShelf(fresh);
  await checkFileFailure(fresh);
  await checkHistory();
  const denied = fresh.waitForResponse((response) => get(response.request(), `${readerPath(books[2])}/open`));
  let restrictedFiles = 0;
  fresh.on('request', (request) => { if (get(request, `${bookPath(books[2])}/file`)) restrictedFiles++; });
  await fresh.goto(readerUrl(books[2]));
  await fresh.waitForURL(readerUrl(books[2]));
  const refusal = await denied;
  assert.equal(refusal.status(), 404);
  assert.deepEqual(await refusal.json(), { error: 'book not found', code: 'not_found' });
  await fresh.getByRole('status').filter({ hasText: '登录已失效或书籍已不可读。' }).waitFor();
  assert.equal(await fresh.locator('foliate-view').count(), 0);
  assert.equal(restrictedFiles, 0);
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
