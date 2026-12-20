// Run against the local private-bookshelf static export.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createApp } from '../../../server/src/app.ts';
import mockVoices from './mock-voices.json' with { type: 'json' };
import { createBook } from '../../../server/src/admin.ts';
import { launchBrowser } from './_launch.mjs';

const shelf = new URL('/readest/', process.env.PBS_READER_ORIGIN || 'http://127.0.0.1:3001');
const passphrase = randomUUID();
const { server, db } = createApp({ PBS_TTS_ACCOUNTS: JSON.stringify(mockVoices), PBS_CORS_ORIGINS: shelf.origin, PBS_DB_PATH: ':memory:', PBS_ADMIN_PASSWORD: passphrase });
const [original, other] = ['Harbor Notes', 'Valley Notes'].map(title => createBook(db, {
  title, language: 'en', chapters: [1, 2].map(number => ({
    title: `${title} Chapter ${number}`,
    text: Array.from({ length: 90 }, (_, i) => `Entry ${i + 1}. The morning train passed the old station.`).join('\n'),
  })),
}));
const readerUrl = book => new URL(`reader.html?book=${book.id}`, shelf).href;
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const api = `http://127.0.0.1:${server.address().port}`;
const browser = await launchBrowser();
const releaseCompanionSave = Promise.withResolvers();

try {
  const page = await browser.newPage({ locale: 'en-US', viewport: { width: 950, height: 740 } });
  page.setDefaultTimeout(15_000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const button = name => page.getByRole('button', { name, exact: true });
  const dock = page.getByTestId('global-player');
  const sheet = page.getByRole('dialog', { name: 'Read Aloud', exact: true });
  const view = page.locator('foliate-view');
  const open = book => page.getByRole('link', { name: book.title, exact: true }).click();
  const expand = () => dock.getByRole('button', { name: /^展开播放器 ·/ }).click();
  const goToShelf = async () => {
    await page.evaluate(() => window.dispatchEvent(new Event('pbs:shelf')));
    await page.waitForURL(shelf.href);
  };
  const checkReturn = async (count, playback, toc = false) => {
    await page.waitForURL(readerUrl(original));
    try {
      await page.waitForFunction(count => (window.returnEvents?.length ?? 0) >= count, count);
    } catch (error) {
      const status = await page.evaluate(() => ({
        returns: window.returnEvents, requests: window.returnRequests, hidden: document.querySelector('[data-pbs-host]')?.inert,
        reader: Boolean(document.querySelector('foliate-view')), playback: navigator.mediaSession.playbackState,
        routes: window.returnRoutes,
      }));
      throw new Error(`Missing playback return ${count}: ${JSON.stringify({ ...status, errors })}`, { cause: error });
    }
    const received = await page.evaluate(() => window.returnEvents);
    assert.equal(received.length, count);
    assert.deepEqual(received.at(-1), {
      url: readerUrl(original), hidden: false, companionOpen: false, playback, toc,
    });
    await sheet.waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => performance.timeOrigin), documentStart);
    assert.equal(await page.evaluate(() => navigator.mediaSession.playbackState), playback);
  };

  await page.goto(shelf.href);
  await page.getByLabel('后台地址').fill(api);
  await button('保存').click();
  await page.getByLabel('用户名', { exact: true }).fill('admin');
  await page.getByLabel('密码', { exact: true }).fill(passphrase);
  await button('登录').click();
  await open(original);
  await page.waitForFunction(() => document.querySelector('foliate-view')?.lastLocation?.cfi);
  const documentStart = await page.evaluate(() => {
    window.returnEvents = [];
    window.returnRequests = [];
    window.returnRoutes = [];
    window.addEventListener('pbs:read', event => {
      window.returnRequests.push({ path: location.pathname, toc: event.detail.toc });
    });
    for (const name of ['routeChangeStart', 'routeChangeComplete', 'routeChangeError']) {
      window.next?.router?.events.on(name, (...args) => {
        const route = name === 'routeChangeError' ? args[1] : args[0];
        window.returnRoutes.push({ name, path: new URL(route, location.href).pathname });
      });
    }
    window.addEventListener('pbs:focus-reading', event => {
      window.returnEvents.push({ url: location.href, hidden: document.querySelector('[data-pbs-host]').inert,
        companionOpen: Boolean(document.querySelector('iframe[data-pbs-companion]')),
        playback: navigator.mediaSession.playbackState, toc: event.detail.toc });
    });
    return performance.timeOrigin;
  });
  // Fail just the first sentence. Clicking Play during Retry-After must not
  // issue another synthesis, even after leaving the Reader.
  const requests = [];
  await page.route(api + '/api/tts/speak', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    requests.push(route.request().postDataJSON());
    if (requests.length > 1) return route.continue();
    await route.fulfill({ status: 503, headers: {
      'access-control-allow-origin': shelf.origin, 'access-control-expose-headers': 'Retry-After', 'retry-after': '4',
    }, json: { code: 'unavailable' } });
  });
  await page.mouse.move(475, 732);
  await button('Speak').press('Enter');
  await dock.getByText(/秒后可重试/).waitFor();
  await goToShelf();
  await dock.getByRole('button', { name: '继续朗读' }).click();
  await expand();
  await sheet.getByRole('alert').filter({ hasText: /朗读服务暂时异常/ }).waitFor();
  await sheet.getByRole('button', { name: 'Close', exact: true }).click();
  await dock.getByText(/现在可点播放重试/).waitFor();
  assert.equal(requests.length, 1);
  await dock.getByRole('button', { name: '继续朗读' }).click();
  await page.waitForFunction(() => navigator.mediaSession.playbackState === 'playing');
  assert.equal(requests[1].start, requests[0].start);
  assert.equal(requests[1].chapter_ordinal, requests[0].chapter_ordinal);
  await dock.getByRole('button', { name: '回到正在朗读的位置' }).click();
  await page.waitForFunction(() => window.returnEvents.length === 1);
  await page.evaluate(() => { window.returnEvents.length = 0; });

  await goToShelf();
  await expand();
  await sheet.getByRole('button', { name: '回到原文', exact: true }).click();
  await checkReturn(1, 'playing');

  await goToShelf();
  await button('设置').click();
  await page.getByRole('link', { name: '后台管理（书籍 / 用户）' }).click();
  await page.waitForURL(new URL('admin.html', shelf).href);
  await dock.getByRole('button', { name: '回到正在朗读的位置', exact: true }).click();
  await checkReturn(2, 'playing');

  await goToShelf();
  await dock.getByRole('button', { name: '暂停朗读', exact: true }).click();
  await page.waitForFunction(() => navigator.mediaSession.playbackState === 'paused');
  const originalView = await view.elementHandle();
  await view.evaluate(element => element.goTo(1));
  assert.equal(await view.evaluate(element => element.resolveCFI(element.lastLocation.cfi).index), 1);
  await open(other);
  const frame = page.locator('iframe[data-pbs-companion]');
  await frame.waitFor();
  await page.waitForFunction(() => document.querySelector('iframe[data-pbs-companion]')?.contentDocument?.querySelector('foliate-view')?.lastLocation?.cfi);
  const desktop = page.viewportSize();
  await page.setViewportSize({ width: 402, height: 800 });
  const safeArea = await page.addStyleTag({ content: ':root { --safe-area-inset-bottom: 34px }' });
  const checkDock = async () => page.waitForFunction(() => {
    const frame = document.querySelector('iframe[data-pbs-companion]').getBoundingClientRect();
    const bar = document.querySelector('[data-testid="global-player"]').getBoundingClientRect();
    return Math.abs(bar.top - frame.bottom) < 1 && Math.abs(bar.bottom - visualViewport.height - visualViewport.offsetTop) < 1;
  });
  await checkDock();
  await page.evaluate(() => {
    Object.defineProperty(visualViewport, 'height', { configurable: true, value: 688 });
    Object.defineProperty(visualViewport, 'offsetTop', { configurable: true, value: 12 });
    visualViewport.dispatchEvent(new Event('resize'));
  });
  await checkDock();
  await page.evaluate(() => {
    delete visualViewport.height;
    delete visualViewport.offsetTop;
    visualViewport.dispatchEvent(new Event('resize'));
  });
  await safeArea.evaluate(element => element.remove());
  await page.setViewportSize(desktop);
  await checkDock();
  const progressUrl = `${api}/api/me/books/${other.id}/progress`;
  await page.route(progressUrl, async route => {
    if (route.request().method() !== 'PUT') return route.continue();
    await releaseCompanionSave.promise;
    await route.abort().catch(() => {});
  });
  const saving = page.waitForRequest(request => request.url() === progressUrl && request.method() === 'PUT');
  await frame.contentFrame().locator('foliate-view').evaluate(element => element.goTo(1));
  await saving;
  await expand();
  await sheet.getByRole('button', { name: '原文目录', exact: true }).click();
  await checkReturn(3, 'paused', true);
  await page.waitForFunction(() => {
    const reader = document.querySelector('foliate-view');
    return reader?.lastLocation?.cfi && reader.resolveCFI(reader.lastLocation.cfi).index === 0;
  });
  await page.getByLabel('Sidebar', { exact: true }).getByText(`${original.title} Chapter 2`).waitFor();
  assert.ok(await view.evaluate((element, before) => element === before, originalView));
  await originalView.dispose();

  await goToShelf();
  await open(other);
  await frame.waitFor();
  const companionView = frame.contentFrame().locator('foliate-view');
  await page.waitForFunction(() => document.querySelector('iframe[data-pbs-companion]')?.contentDocument?.querySelector('foliate-view')?.lastLocation?.cfi);
  await companionView.evaluate(element => element.goTo(1));
  const otherView = await companionView.elementHandle();
  const duplicateReads = [];
  page.on('request', request => {
    if (request.method() === 'GET' && [`/api/books/${other.id}/file`, `/api/me/books/${other.id}/open`].includes(new URL(request.url()).pathname)) {
      duplicateReads.push(new URL(request.url()).pathname.split('/').pop());
    }
  });
  const otherSpeech = page.waitForRequest(request => request.url() === `${api}/api/tts/speak` &&
    request.method() === 'POST' && request.postDataJSON().book_id === other.id);
  await frame.contentFrame().getByRole('button', { name: 'Speak', exact: true }).press('Enter');
  await button('切换朗读').click();
  const active = page.frameLocator('iframe[data-pbs-reader-frame]:not([data-pbs-companion])');
  const shown = active.locator('foliate-view');
  assert.ok(await shown.evaluate((element, previous) => element === previous, otherView));
  await active.getByTestId('global-player').waitFor({ state: 'attached' });
  assert.equal((await otherSpeech).postDataJSON().chapter_ordinal, 2);
  await goToShelf();
  await dock.getByRole('button', { name: `展开播放器 · ${other.title}`, exact: true }).waitFor();
  await dock.getByRole('button', { name: '回到正在朗读的位置', exact: true }).click();
  await page.waitForURL(readerUrl(other));
  await shown.waitFor();
  assert.ok(await shown.evaluate((element, previous) => element === previous, otherView));
  assert.deepEqual(duplicateReads, []);
  await otherView.dispose();
  assert.deepEqual(errors, []);
  console.log('[playback-return] PASS');
} finally {
  releaseCompanionSave.resolve();
  await browser.close();
  await new Promise(resolve => server.close(resolve));
  db.close();
}
