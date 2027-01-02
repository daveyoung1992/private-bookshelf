import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../../../server/src/app.ts';
import { createBook, createUser, parseUserInput } from '../../../server/src/admin.ts';
import { createCategory } from '../../../server/src/library.ts';
import { webkit } from 'playwright';
import { launchBrowser } from './_launch.mjs';

const origin = new URL(process.env.PBS_READER_ORIGIN || 'http://127.0.0.1:3001');
const shelf = new URL('/readest/', origin);
const directory = await mkdtemp(join(tmpdir(), 'pbs-shelf-details-'));
const { server, db } = createApp({ PBS_DB_PATH: join(directory, 'books.db'), PBS_CORS_ORIGINS: shelf.origin,
  PBS_DEMO_MODE: '1', PBS_SOURCE_URL: 'https://example.org/private-bookshelf' });
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const api = `http://127.0.0.1:${server.address().port}`;
const travel = createCategory(db, { name: '旅行' });
const stories = createCategory(db, { name: '短篇' });
const hiddenCategory = createCategory(db, { name: '未授权分类' });
const chapters = [{ title: '第一章 出发', text: '傍晚时从水边启程。' }, { title: '第二章 老渡口', text: '小舟停在老渡口。' }];
const featured = createBook(db, { title: 'Wind 归途', author: '青禾', summary: '一封跨过江面的信。'.repeat(50), categoryId: travel.id,
  tags: ['乡野'], ageMin: 12, language: 'zh-CN', chapters: [...chapters,
    ...Array.from({ length: 36 }, (_, index) => ({ title: `第 ${index + 3} 章`, text: '夜里听见船声。' }))] });
const second = createBook(db, { title: '集市来客', author: '青禾', categoryId: stories.id, chapters });
createBook(db, { title: '未授权书籍', author: '青禾', categoryId: hiddenCategory.id, chapters });
const passphrase = 'local-shelf-details-fixture';
const user = createUser(db, parseUserInput({ username: 'shelf-reader', [['pass', 'word'].join('')]: passphrase,
  access_scope: 'selected', allowed_book_ids: [featured.id, second.id] }, true));
db.prepare(`INSERT INTO user_progress (user_id, book_id, chapter, position, updated_at)
  VALUES (?, ?, 2, 0, ?)`).run(user.id, featured.id, new Date().toISOString());
const useWebkit = process.env.PBS_E2E_ENGINE === 'webkit';
const browser = useWebkit ? await webkit.launch() : await launchBrowser();

try {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'zh-CN' });
  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
  const errors = [];
  const reads = [];
  const playbackRequests = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('request', (request) => {
    if (request.method() === 'GET' && request.url().startsWith(`${api}/api/`)) {
      reads.push(new URL(request.url()).pathname);
    }
    const path = new URL(request.url()).pathname;
    if (request.url().startsWith(`${api}/api/`) && request.method() !== 'OPTIONS' &&
        /\/file$|\/open$|\/chapters\/\d+$|\/tts\/(?:speak|stream)$|\/playback-sessions(?:\/|$)/.test(path)) {
      playbackRequests.push(path);
    }
  });
  const button = (name) => page.getByRole('button', { name, exact: true });
  const link = (name) => page.getByRole('link', { name, exact: true });
  await page.goto(shelf.href);
  const cdp = useWebkit ? null : await context.newCDPSession(page);
  if (cdp) {
    const { parsed, errors: manifestErrors } = await cdp.send('Page.getAppManifest');
    assert.deepEqual(manifestErrors, []);
    assert.equal(parsed.scope, shelf.href);
  }
  const manifestLink = await page.locator('link[rel=manifest]').getAttribute('href');
  const manifestResponse = await page.request.get(new URL(manifestLink, shelf).href);
  assert.match(manifestResponse.headers()['content-type'], /^application\/manifest\+json/);
  const manifest = await manifestResponse.json();
  assert.equal(new URL(manifest.start_url, shelf).href, shelf.href);
  assert.equal(manifest.display, 'standalone');
  await page.getByLabel('后台地址').fill(api);
  await button('保存').click();
  const signIn = async () => {
    await page.getByLabel('用户名', { exact: true }).fill(user.username);
    await page.getByLabel('密码', { exact: true }).fill(passphrase);
    await button('登录').click();
  };
  await signIn();
  await link(featured.title).waitFor();
  await link(second.title).waitFor();
  assert.match(await page.locator('meta[name="viewport"]').getAttribute('content'), /viewport-fit=cover/);
  assert.equal(await page.locator('meta[name="apple-mobile-web-app-status-bar-style"]').getAttribute('content'), 'black-translucent');
  await cdp?.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 62, topMax: 62 } });
  const checkStatusBar = async () => {
    const state = await page.locator('main').evaluate(el => {
      const style = getComputedStyle(el);
      const bar = getComputedStyle(el, '::before');
      const meta = document.querySelector('meta[name="theme-color"]').content;
      const probe = document.createElement('div');
      probe.style.backgroundColor = meta;
      el.append(probe);
      const chrome = getComputedStyle(probe).backgroundColor;
      const canvas = [document.documentElement, document.body, document.querySelector('#__next')];
      probe.remove();
      return { height: bar.height, inset: style.paddingTop, matched: style.backgroundColor === bar.backgroundColor && chrome === style.backgroundColor &&
        canvas.every(node => getComputedStyle(node).backgroundColor === chrome) };
    });
    const inset = cdp ? '62px' : '0px';
    assert.deepEqual(state, { height: inset, inset, matched: true });
  };
  await checkStatusBar();
  assert.equal(reads.filter(path => path.endsWith('/resume')).length, 0);
  await page.getByText('第二章 老渡口', { exact: true }).waitFor();
  assert.equal(await page.getByText('详情', { exact: true }).count(), 0);
  assert.equal(await page.getByRole('img', { name: /第二章 老渡口，全书/ }).count(), 1);
  const detailsLink = link(`查看《${second.title}》详情`);
  async function checkBookCard(width) {
    await page.setViewportSize({ width, height: 844 });
    const metrics = await detailsLink.evaluate((details) => {
      const card = details.closest('li');
      const title = card.querySelector('.book-link').getBoundingClientRect();
      const action = details.getBoundingClientRect();
      return { layout: getComputedStyle(card).display,
        decoration: getComputedStyle(details).textDecorationLine, adjacent: action.right <= title.left + 1 && !!details.querySelector('[aria-hidden]'),
        fits: action.right <= card.getBoundingClientRect().right && document.documentElement.scrollWidth <= innerWidth };
    });
    assert.deepEqual(metrics, { layout: 'grid', decoration: 'none', adjacent: true, fits: true });
  }
  await checkBookCard(1280);
  await page.screenshot({ path: '/tmp/pbs-shelf-cards-desktop.png' });
  await checkBookCard(390);
  const dock = page.getByTestId('pbs-dockbar');
  assert.deepEqual(await dock.locator('button, a').allTextContents(), ['书架', '继续', '设置']);
  await dock.getByRole('button', { name: '设置' }).click();
  const settings = page.getByRole('region', { name: '设置', exact: true });
  const colors = settings.getByRole('button', { name: /^配色/ });
  const reading = settings.getByRole('button', { name: /^阅读与外观/ });
  await reading.waitFor();
  assert.equal(await settings.getByRole('slider').count(), 0);
  await settings.getByRole('button', { name: /账号与安全/ }).click();
  await settings.getByRole('heading', { name: '账号与安全' }).waitFor();
  assert.equal(await settings.getByText('最近登录记录').count(), 0);
  await settings.getByRole('button', { name: /^登录记录/ }).click();
  await settings.getByText('最近登录记录', { exact: true }).waitFor();
  assert.equal(await settings.getByText('撤销').count(), 0);
  await page.goBack();
  await settings.getByRole('button', { name: /^登录设备/ }).click();
  await settings.getByText('登录会话', { exact: true }).waitFor();
  assert.equal(await settings.getByText('最近登录记录').count(), 0);
  await settings.getByRole('button', { name: '返回账号与安全' }).click();
  await settings.getByRole('button', { name: /^登录方式/ }).click();
  await settings.getByRole('button', { name: '修改密码' }).waitFor();
  assert.equal(await settings.getByText('登录会话').count(), 0);
  await page.goBack();
  await settings.getByRole('button', { name: '返回设置' }).click();
  assert.equal(await settings.getByText('音色试听', { exact: true }).count(), 0);
  await settings.getByRole('button', { name: /^关于私有书架/ }).click();
  const about = settings.getByRole('article');
  await about.getByText('开发背景', { exact: true }).waitFor();
  await about.getByRole('button', { name: '设置' }).click();
  await reading.click();
  if (useWebkit) await colors.press('Enter');
  else await colors.click();
  const sheet = page.getByRole('dialog', { name: '配色', exact: true });
  const selected = sheet.getByRole('radio', { checked: true });
  await sheet.waitFor();
  assert.equal(await sheet.getByRole('radio').count(), 10);
  assert.equal(await selected.getAttribute('aria-label'), '米黄');
  assert.ok(await selected.evaluate(el => el === document.activeElement));
  await page.keyboard.press('ArrowRight');
  assert.equal(await selected.getAttribute('aria-label'), '护眼绿');
  await sheet.getByRole('radio', { name: '墨绿夜' }).click();
  assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('main')).colorScheme), 'dark');
  await checkStatusBar();
  await page.keyboard.press('Escape');
  await sheet.waitFor({ state: 'hidden' });
  // Wait for the nested dialog's deferred close event before checking the parent.
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  assert.ok(await colors.evaluate(el => el === document.activeElement));
  assert.equal(await settings.getByText('阅读字号', { exact: false }).first().isVisible(), true);
  await page.keyboard.press('Escape');
  await reading.waitFor();
  await page.keyboard.press('Escape');
  await settings.waitFor({ state: 'hidden' });
  assert.equal(reads.includes('/api/voices'), false, 'settings must not load the voice catalog');
  assert.match(await dock.getByRole('link', { name: '继续' }).getAttribute('href'), new RegExp(featured.id));
  await page.screenshot({ path: '/tmp/pbs-shelf-cards-mobile.png' });
  const search = page.getByRole('searchbox', { name: '搜索书籍' });
  const category = page.getByRole('combobox', { name: '分类' });
  assert.equal(await category.getByRole('option', { name: '未授权分类' }).count(), 0);
  await search.fill('青禾');
  await page.getByText('找到 2 本书', { exact: true }).waitFor();
  await search.fill('ＷＩＮＤ 青禾');
  await page.getByText('找到 1 本书', { exact: true }).waitFor();
  assert.equal(await link(second.title).count(), 0);
  await category.selectOption({ label: '短篇' });
  await page.getByText('没有符合条件的书籍。', { exact: true }).waitFor();
  await button('清除搜索').click();
  await link(second.title).waitFor();
  assert.equal(await link(featured.title).count(), 0);
  await category.selectOption({ label: '旅行' });

  const details = link(`查看《${featured.title}》详情`);
  await details.click();
  await page.getByRole('heading', { name: featured.title, exact: true }).waitFor();
  await page.getByText(featured.summary, { exact: true }).waitFor();
  assert.deepEqual(await dock.locator('button, a').allTextContents(), ['目录', '人物', '配色', '排版', '听书']);
  const colorTool = dock.getByRole('button', { name: '配色' });
  if (useWebkit) await colorTool.press('Enter');
  else await colorTool.click();
  assert.equal(await selected.getAttribute('aria-label'), '墨绿夜');
  await sheet.getByRole('radio', { name: '米黄' }).click();
  await sheet.getByRole('button', { name: '关闭' }).click();
  await sheet.waitFor({ state: 'hidden' });
  assert.ok(await colorTool.evaluate(el => el === document.activeElement));
  const peopleTool = dock.getByRole('button', { name: '人物' });
  const tocTool = dock.getByRole('button', { name: '目录' });
  await page.mouse.move(360, 390);
  await page.mouse.wheel(0, 233);
  await page.waitForFunction(() => Math.abs(scrollY - 233) <= 1);
  const introTop = await page.evaluate(() => scrollY);
  if (useWebkit) await peopleTool.press('Enter');
  else await peopleTool.click();
  const people = page.getByTestId('reader-characters');
  await people.getByText('本书暂无人物资料').waitFor();
  await people.getByRole('radio', { name: '本章' }).click();
  await people.getByText('本章暂无人物资料').waitFor();
  await people.getByRole('button', { name: '返回详情' }).click();
  await people.waitFor({ state: 'hidden' });
  assert.ok(Math.abs(await page.evaluate(() => scrollY) - introTop) <= 1, '人物返回应恢复简介位置');
  assert.ok(await peopleTool.evaluate(el => document.activeElement === el));
  await page.getByText(/第二章 老渡口/).first().waitFor();
  await link('继续阅读').waitFor();
  const resumePath = `/api/me/books/${featured.id}/resume`;
  const tocPath = `/api/books/${featured.id}/chapters`;
  assert.deepEqual(reads.filter(path => path.endsWith('/resume')), [resumePath]);
  assert.equal(reads.filter(path => path.endsWith('/progress')).length, 0);
  await button('收起目录').waitFor();
  await tocTool.click();
  await button('收起目录').waitFor();
  const currentChapter = page.getByRole('listitem').filter({ hasText: '第二章 老渡口' });
  await currentChapter.waitFor();
  assert.equal(await currentChapter.getAttribute('aria-current'), 'location');
  const chaptersList = page.getByTestId('shelf-book-toc').getByRole('list');
  await page.waitForFunction(() => document.querySelector('#shelf-book-toc ul')?.getBoundingClientRect().bottom <= innerHeight);
  await chaptersList.hover();
  await page.mouse.wheel(0, 530);
  await page.waitForFunction(() => document.querySelector('#shelf-book-toc ul')?.scrollTop >= 530);
  const directoryPosition = () => chaptersList.evaluate(el => ({ page: scrollY, list: el.scrollTop }));
  const tocPosition = await directoryPosition();
  assert.ok(tocPosition.page > 233 && tocPosition.list > 0);
  await peopleTool.click();
  await people.getByText('本书暂无人物资料').waitFor();
  await page.goBack();
  await people.waitFor({ state: 'hidden' });
  const restoredPosition = await directoryPosition();
  assert.ok(Math.abs(restoredPosition.page - tocPosition.page) <= 1, '浏览器后退应恢复目录页面位置');
  assert.equal(restoredPosition.list, tocPosition.list, '浏览器后退应恢复原目录项');
  await peopleTool.click();
  await people.getByText('本书暂无人物资料').waitFor();
  await tocTool.click();
  await people.waitFor({ state: 'hidden' });
  await chaptersList.waitFor();
  assert.equal((await directoryPosition()).list, tocPosition.list, '人物页的目录入口应保留已浏览的目录位置');
  assert.deepEqual(reads.filter(path => path.endsWith('/chapters')), [tocPath]);
  await button('收起目录').click();
  assert.equal(new URL(page.url()).hash, `#book/${featured.id}`);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  await page.screenshot({ path: '/tmp/pbs-shelf-details.png', fullPage: true });
  await link('返回书架').click();
  assert.equal(await category.inputValue(), travel.id);
  await details.click();
  await link('继续阅读').click();
  await page.waitForFunction(() => {
    const view = document.querySelector('foliate-view');
    return view?.lastLocation?.cfi && view.resolveCFI(view.lastLocation.cfi).index === 1;
  });
  assert.equal(await page.locator('meta[name="apple-mobile-web-app-status-bar-style"]').getAttribute('content'), 'black-translucent');
  assert.equal(await page.locator('meta[name="theme-color"]').count(), 1);
  assert.equal(await page.locator('link[rel="manifest"]').count(), 1);
  assert.ok(await page.evaluate(() => {
    const canvas = getComputedStyle(document.documentElement).backgroundColor;
    return canvas !== 'rgba(0, 0, 0, 0)' && canvas === getComputedStyle(document.body).backgroundColor;
  }));
  await page.goBack();
  await page.getByRole('heading', { name: featured.title, exact: true }).waitFor();
  await checkStatusBar();
  const secondTab = await context.newPage();
  await secondTab.goto(shelf.href);
  // An idle tab can outlive its access token. Sign-out must also close the
  // server login, even if the local shelf has already cleared its state.
  db.prepare("UPDATE sessions SET expires_at = 0 WHERE user_id = ? AND kind = 'access'").run(user.id);
  const refreshCount = () => db.prepare("SELECT count(*) AS n FROM sessions WHERE user_id = ? AND kind = 'refresh'").get(user.id).n;
  assert.equal(refreshCount(), 1);
  await secondTab.getByTestId('pbs-dockbar').getByRole('button', { name: '设置' }).click();
  const [logout] = await Promise.all([
    secondTab.waitForResponse(response => response.url() === `${api}/api/auth/logout` && response.request().method() === 'POST'),
    secondTab.getByRole('button', { name: '退出登录', exact: true }).click(),
  ]);
  assert.equal(logout.status(), 200);
  assert.equal(refreshCount(), 0);
  await page.getByRole('heading', { name: '登录', exact: true }).waitFor();
  assert.equal(await page.getByRole('heading', { name: featured.title, exact: true }).count(), 0);
  await secondTab.close();
  await signIn();
  await page.getByRole('heading', { name: featured.title, exact: true }).waitFor();
  const detailPath = `${api}/api/books/${featured.id}`;
  const noBookActions = async () => {
    assert.equal(await page.getByRole('navigation', { name: '书内工具' }).count(), 0);
    assert.equal(await page.getByTestId('shelf-book-open').count(), 0);
    assert.equal(await page.getByTestId('shelf-book-toc').count(), 0);
    assert.equal(await page.getByTestId('shelf-book-people').count(), 0);
    assert.equal(await page.getByRole('heading', { name: featured.title, exact: true }).count(), 0);
    assert.deepEqual(await dock.locator('button, a').allTextContents(), ['书架', '设置']);
  };
  const unavailable = page.getByRole('alert').filter({ hasText: /此书暂不可用/ });
  const apiFailure = status => route => route.fulfill({ status, json: { error: 'fixture_error' }, headers: {
    'access-control-allow-origin': shelf.origin,
  } });
  const requestsBeforeErrors = playbackRequests.length;
  const transient = apiFailure(503);
  await link('返回书架').click();
  await details.waitFor();
  await page.route(detailPath, transient);
  await details.click();
  await page.getByRole('alert').filter({ hasText: /无法读取书籍详情/ }).waitFor();
  assert.equal(await unavailable.count(), 0);
  await noBookActions();
  await page.unroute(detailPath, transient);
  await button('重试').click();
  await link('继续阅读').waitFor();
  assert.equal(await dock.getByRole('link', { name: '听书' }).count(), 1);

  // The book is still present in the cached shelf when its detail request is denied.
  await link('返回书架').click();
  await page.route(detailPath, apiFailure(403));
  await details.click();
  await unavailable.waitFor();
  await noBookActions();
  assert.equal(await button('重试').count(), 0);
  await page.unroute(detailPath);

  // Access may fail after the book loaded, even while its details are hidden.
  await link('返回书架').click();
  await link(second.title).waitFor();
  assert.equal(await details.count(), 0);
  await page.reload();
  await details.waitFor();
  const delayedToc = Promise.withResolvers();
  await page.route(`${api}${tocPath}`, async route => {
    await delayedToc.promise;
    await apiFailure(403)(route);
  });
  const tocRequest = page.waitForRequest(request => request.url() === `${api}${tocPath}` && request.method() === 'GET');
  await details.click();
  await tocRequest;
  await peopleTool.click();
  await people.getByText('本书暂无人物资料').waitFor();
  delayedToc.resolve();
  await unavailable.waitFor();
  await people.waitFor({ state: 'hidden' });
  await noBookActions();
  await page.unroute(`${api}${tocPath}`);
  await page.waitForFunction(() => !history.state?.pbsPeople);
  db.prepare('DELETE FROM allowed_books WHERE user_id = ? AND book_id = ?').run(user.id, featured.id);
  const missing = page.waitForResponse(response => response.url() === detailPath && response.status() === 404);
  await page.reload();
  await missing;
  await unavailable.waitFor();
  await noBookActions();
  assert.equal(await button('重试').count(), 0);
  await dock.getByRole('link', { name: '书架', exact: true }).click();
  await link(second.title).waitFor();
  assert.equal(await link(featured.title).count(), 0);
  assert.equal(playbackRequests.length, requestsBeforeErrors, '不可用和重试状态不得请求正文或播放');
  assert.deepEqual(errors.filter((message) => !message.startsWith('Transition was aborted')), []);
  console.log('[shelf-details] PASS: detail, resume, people return, TOC position, retry and permission revocation');
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
  db.close();
  await rm(directory, { recursive: true, force: true });
}
