import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../../../server/src/app.ts';
import { createBook, createUser, parseUserInput } from '../../../server/src/admin.ts';
import { createCategory } from '../../../server/src/library.ts';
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
const featured = createBook(db, { title: 'Wind 归途', author: '青禾', summary: '一封跨过江面的信。', categoryId: travel.id,
  tags: ['乡野'], ageMin: 12, language: 'zh-CN', chapters });
const second = createBook(db, { title: '集市来客', author: '青禾', categoryId: stories.id, chapters });
createBook(db, { title: '未授权书籍', author: '青禾', categoryId: hiddenCategory.id, chapters });
const passphrase = 'local-shelf-details-fixture';
const user = createUser(db, parseUserInput({ username: 'shelf-reader', [['pass', 'word'].join('')]: passphrase,
  access_scope: 'selected', allowed_book_ids: [featured.id, second.id] }, true));
db.prepare(`INSERT INTO user_progress (user_id, book_id, chapter, position, updated_at)
  VALUES (?, ?, 2, 0, ?)`).run(user.id, featured.id, new Date().toISOString());
const browser = await launchBrowser();

try {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'zh-CN' });
  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
  const errors = [];
  const reads = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('request', (request) => {
    if (request.method() === 'GET' && request.url().startsWith(`${api}/api/`)) {
      reads.push(new URL(request.url()).pathname);
    }
  });
  const button = (name) => page.getByRole('button', { name, exact: true });
  const link = (name) => page.getByRole('link', { name, exact: true });
  await page.goto(shelf.href);
  const cdp = await context.newCDPSession(page);
  const { parsed, errors: manifestErrors } = await cdp.send('Page.getAppManifest');
  assert.deepEqual(manifestErrors, []);
  assert.equal(parsed.scope, shelf.href);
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
  assert.equal(reads.filter(path => path.endsWith('/resume')).length, 0);
  const detailsLink = link(`查看《${featured.title}》详情`);
  async function checkBookCard(width) {
    await page.setViewportSize({ width, height: 844 });
    const metrics = await detailsLink.evaluate((details) => {
      const card = details.parentElement;
      const title = card.querySelector('.book-link').getBoundingClientRect();
      const action = details.getBoundingClientRect();
      return { layout: getComputedStyle(card).display,
        decoration: getComputedStyle(details).textDecorationLine, adjacent: action.left >= title.right - 1,
        fits: action.right <= card.getBoundingClientRect().right && document.documentElement.scrollWidth <= innerWidth };
    });
    assert.deepEqual(metrics, { layout: 'grid', decoration: 'none', adjacent: true, fits: true });
  }
  await checkBookCard(1280);
  await page.screenshot({ path: '/tmp/pbs-shelf-cards-desktop.png' });
  await checkBookCard(390);
  const dock = page.getByTestId('pbs-dockbar');
  assert.deepEqual(await dock.locator('button, a').allTextContents(), ['书架', '继续', '设置']);
  await dock.getByRole('button', { name: '继续' }).click();
  await page.getByTestId('continue-empty').waitFor();
  await dock.getByRole('button', { name: '书架' }).click();
  await page.getByTestId('continue-empty').waitFor({ state: 'hidden' });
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

  const details = detailsLink;
  await details.click();
  await page.getByRole('heading', { name: featured.title, exact: true }).waitFor();
  await page.getByText(featured.summary, { exact: true }).waitFor();
  assert.deepEqual(await dock.locator('button, a').allTextContents(), ['目录', '人物', '配色', '排版', '听书']);
  await dock.getByRole('button', { name: '人物' }).click();
  await page.getByTestId('shelf-book-people').waitFor();
  await page.getByText(/第二章 老渡口/).first().waitFor();
  await link('继续阅读').waitFor();
  const resumePath = `/api/me/books/${featured.id}/resume`;
  const tocPath = `/api/books/${featured.id}/chapters`;
  assert.deepEqual(reads.filter(path => path.endsWith('/resume')), [resumePath]);
  assert.equal(reads.filter(path => path.endsWith('/chapters') || path.endsWith('/progress')).length, 0);
  await dock.getByRole('button', { name: '目录' }).click();
  await button('收起目录').waitFor();
  const currentChapter = page.getByRole('listitem').filter({ hasText: '第二章 老渡口' });
  await currentChapter.waitFor();
  assert.equal(await currentChapter.getAttribute('aria-current'), 'location');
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
  await page.goBack();
  await page.getByRole('heading', { name: featured.title, exact: true }).waitFor();
  const secondTab = await context.newPage();
  await secondTab.goto(shelf.href);
  // An idle tab can outlive its access token. Sign-out must also close the
  // server login, even if the local shelf has already cleared its state.
  db.prepare("UPDATE sessions SET expires_at = 0 WHERE user_id = ? AND kind = 'access'").run(user.id);
  const refreshCount = () => db.prepare("SELECT count(*) AS n FROM sessions WHERE user_id = ? AND kind = 'refresh'").get(user.id).n;
  assert.equal(refreshCount(), 1);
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
  db.prepare('DELETE FROM allowed_books WHERE user_id = ? AND book_id = ?').run(user.id, featured.id);
  await page.reload();
  await page.getByRole('alert').filter({ hasText: /此书暂不可用/ }).waitFor();
  assert.equal(await page.getByRole('heading', { name: featured.title, exact: true }).count(), 0);
  assert.equal(await link('继续阅读').count(), 0);
  await link('返回书架').click();
  await link(second.title).waitFor();
  assert.equal(await link(featured.title).count(), 0);
  assert.deepEqual(errors.filter((message) => !message.startsWith('Transition was aborted')), []);
  console.log('[shelf-details] PASS: search, category, detail, resume, cross-tab session and permission revocation');
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
  db.close();
  await rm(directory, { recursive: true, force: true });
}
