import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../../../server/src/app.ts';
import { createUser, parseUserInput } from '../../../server/src/admin.ts';
import { recordAudit } from '../../../server/src/audit.ts';
import { launchBrowser } from './_launch.mjs';
import { assertAdminNavigation, openAdminSetting } from './_admin-navigation.mjs';

const shelf = new URL('/readest/', process.env.PBS_READER_ORIGIN || 'http://127.0.0.1:3001');
const directory = await mkdtemp(join(tmpdir(), 'pbs-admin-audit-'));
const { server, db } = createApp({ PBS_DB_PATH: join(directory, 'books.db'), PBS_CORS_ORIGINS: shelf.origin, PBS_DEMO_MODE: '1' });
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const api = `http://127.0.0.1:${server.address().port}`;
const passphrase = 'local-audit-browser-fixture';
for (const role of ['admin', 'member']) {
  createUser(db, parseUserInput({ username: `audit-${role}`, [['pass', 'word'].join('')]: passphrase, role, policy: 'all' }, true));
}
const at = '2026-04-09T12:00:00.000Z';
const fixtureCount = 28;
for (let index = 1; index <= fixtureCount; index++) {
  recordAudit(db, { at, actor_username: 'audit-fixture', action: 'admin.book.update',
    target: `sample-book-${index}`, outcome: 'success' });
}
recordAudit(db, { at, actor_username: 'audit-fixture', action: 'auth.login', outcome: 'failure' });
recordAudit(db, { at, actor_username: 'audit-fixture', action: 'admin.book.version.download', target: 'sample-book-denied', outcome: 'denied' });
recordAudit(db, { at, actor_username: 'audit-fixture', action: 'admin.user.update', target: 'sample-book-account', outcome: 'success' });
recordAudit(db, { at: '2026-04-08T12:00:00.000Z', actor_username: 'audit-fixture', action: 'admin.book.update', target: 'sample-book-previous-day', outcome: 'success' });
recordAudit(db, { at, actor_username: 'audit-fixture', action: 'admin.book.update', target: 'other-book', outcome: 'success' });
const browser = await launchBrowser();

async function signIn(role) {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, locale: 'zh-CN', timezoneId: 'UTC' });
  page.setDefaultTimeout(10_000);
  await page.addInitScript((base) => localStorage.setItem('private-bookshelf:base-url', base), api);
  await page.goto(shelf.href);
  await page.getByLabel('用户名', { exact: true }).fill(`audit-${role}`);
  await page.getByLabel('密码', { exact: true }).fill(passphrase);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await page.getByRole('heading', { name: '可读书籍', exact: true }).waitFor();
  return page;
}

try {
  const page = await signIn('admin');
  await page.getByRole('link', { name: /后台管理/ }).click();
  await assertAdminNavigation(page);
  await openAdminSetting(page, '运行记录');
  await page.getByRole('heading', { level: 1, name: '运行记录', exact: true }).waitFor();
  assert.equal(new URL(page.url()).hash, '#logs');
  await page.getByRole('main').getByRole('link', { name: '操作审计', exact: true }).click();
  await page.getByRole('heading', { level: 1, name: '操作审计', exact: true }).waitFor();
  await page.setViewportSize({ width: 320, height: 568 });
  await page.getByText('高级筛选', { exact: true }).click();
  await page.getByLabel('开始日期').fill('2026-04-10');
  await page.getByLabel('结束日期').fill('2026-04-09');
  await page.getByRole('button', { name: '应用筛选' }).click();
  const dateError = page.getByText('开始日期须早于或等于结束日期。');
  await dateError.waitFor();
  await page.waitForFunction(() => {
    const field = document.activeElement;
    const error = document.getElementById(field.getAttribute('aria-describedby'));
    return field.name === 'from' && error?.getBoundingClientRect().top >= 0 &&
      error.getBoundingClientRect().bottom <= document.querySelector('.pbs-admin-bottom').getBoundingClientRect().top;
  });
  await page.getByRole('button', { name: '重置筛选' }).click();
  await dateError.waitFor({ state: 'hidden' });
  await page.getByText('高级筛选', { exact: true }).click();
  // Desktop pagination and mobile automatic continuation use the same filtered cursor.
  await page.setViewportSize({ width: 1120, height: 900 });
  await page.getByText('高级筛选', { exact: true }).click();
  await page.getByLabel('操作分组').selectOption('books');
  await page.getByLabel('操作结果').selectOption('success');
  await page.getByRole('searchbox', { name: '搜索操作或对象' }).fill('sample-book-');
  await page.getByLabel('开始日期').fill('2026-04-09');
  await page.getByLabel('结束日期').fill('2026-04-09');
  const submit = page.getByRole('button', { name: '应用筛选' });
  await submit.click();
  const rows = page.getByTestId('audit-row');
  const orderedTargets = Array.from({ length: fixtureCount }, (_, index) => `sample-book-${fixtureCount - index}`);
  const firstRecord = rows.first().getByText(new RegExp(`目标 ID：${orderedTargets[0]}$`, 'u'));
  const exportButton = page.getByRole('button', { name: '导出当前记录', exact: true });
  async function assertExport(targets) {
    const [download] = await Promise.all([page.waitForEvent('download'), exportButton.click()]);
    assert.equal(download.suggestedFilename(), 'audit.json');
    const entries = JSON.parse(await readFile(await download.path(), 'utf8'));
    assert.deepEqual(entries.map(entry => entry.target), targets);
    const lookup = db.prepare('SELECT id, at, actor_id, actor_username, action, target, outcome, detail FROM audit_log WHERE id=?');
    for (const entry of entries) {
      assert.deepEqual(entry, { ...lookup.get(entry.id) });
    }
  }
  await firstRecord.waitFor();
  assert.equal(await rows.count(), 25);
  await assertExport(orderedTargets.slice(0, 25));
  const next = page.getByRole('button', { name: '下一页', exact: true });
  await next.click();
  await rows.last().getByText(/目标 ID：sample-book-1$/u).waitFor();
  assert.equal(await rows.count(), 3);
  assert.equal(await next.isDisabled(), true);
  await assertExport(orderedTargets.slice(25));
  await page.getByRole('button', { name: '上一页', exact: true }).click();
  await firstRecord.waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  const mobileList = page.getByRole('list', { name: '操作记录列表' });
  await next.waitFor({ state: 'hidden' });
  await firstRecord.waitFor();
  assert.ok(await rows.count() < 25, 'mobile records must be virtualized');
  assert.equal(await next.count(), 0, 'mobile pagination should follow scrolling');
  const continuation = page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.pathname === '/api/admin/audit' && url.searchParams.has('cursor') && response.ok();
  });
  const scroller = mobileList.locator(':scope > div');
  await scroller.hover();
  const last = mobileList.getByText(/目标 ID：sample-book-1$/u);
  for (let step = 0; step < fixtureCount && !await last.isVisible(); step++) {
    await page.mouse.wheel(0, 500);
    await last.waitFor({ timeout: 300 }).catch(() => {});
  }
  const continuationPage = await (await continuation).json();
  assert.deepEqual(continuationPage.entries.map(entry => entry.target), orderedTargets.slice(25));
  await last.waitFor();
  const mountedIds = await rows.evaluateAll(elements => elements.map(element => element.dataset.auditId));
  assert.equal(new Set(mountedIds).size, mountedIds.length);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  await page.screenshot({ path: '/tmp/pbs-admin-audit.png', fullPage: true });
  await assertExport(orderedTargets);
  await page.getByRole('searchbox', { name: '搜索操作或对象' }).fill('没有这种记录');
  await page.getByRole('button', { name: '搜索', exact: true }).click();
  await page.getByText('没有符合条件的操作记录。', { exact: true }).waitFor();
  assert.equal(await exportButton.isDisabled(), true);
  await page.getByRole('link', { name: '返回运行记录', exact: true }).click();
  await page.getByRole('heading', { level: 1, name: '运行记录', exact: true }).waitFor();
  assert.equal(new URL(page.url()).hash, '#logs');
  await page.waitForFunction(() => document.activeElement.getAttribute('href') === '#audit');
  assert.ok(db.prepare("SELECT 1 FROM audit_log WHERE action='audit.read' AND actor_username='audit-admin'").get());

  const ordinary = await signIn('member');
  assert.equal(await ordinary.getByRole('link', { name: /后台管理/ }).count(), 0);
  for (const hash of ['#logs', '#audit']) {
    await ordinary.goto(new URL(`/readest/admin.html${hash}`, shelf).href);
    await ordinary.getByRole('button', { name: '切换账号', exact: true }).waitFor();
    assert.equal(await ordinary.getByTestId('admin-audit').count(), 0);
    assert.equal(await ordinary.getByRole('link', { name: '操作审计', exact: true }).count(), 0);
    assert.equal(await ordinary.getByRole('button', { name: '导出当前记录', exact: true }).count(), 0);
  }
  // A member can be rejected by the shell before it sends a request. Verify the server gate as well.
  const denied = await ordinary.evaluate(async base => {
    const session = JSON.parse(localStorage.getItem('private-bookshelf:session-info'));
    const response = await fetch(`${base}/api/admin/audit?paged=1&limit=25`, {
      headers: { authorization: `Bearer ${session.accessToken}` },
    });
    return { status: response.status, body: await response.text() };
  }, api);
  assert.equal(denied.status, 403);
  assert.doesNotMatch(denied.body, /sample-book-/u);
  console.log('[audit] PASS: logs entry, admin-only page and API, combined filters, filtered exports, time ties, paging, empty state and narrow layout');
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
  db.close();
  await rm(directory, { recursive: true, force: true });
}
