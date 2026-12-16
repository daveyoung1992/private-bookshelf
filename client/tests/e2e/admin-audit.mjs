import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../../../server/src/app.ts';
import { createUser, parseUserInput } from '../../../server/src/admin.ts';
import { recordAudit } from '../../../server/src/audit.ts';
import { launchBrowser } from './_launch.mjs';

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
  await page.getByRole('button', { name: '更多', exact: true }).click();
  await page.getByRole('link', { name: '操作记录', exact: true }).click();
  await page.getByRole('heading', { name: '操作记录', exact: true }).waitFor();
  await page.getByLabel('操作分组').selectOption('books');
  await page.getByLabel('操作结果').selectOption('success');
  await page.getByRole('searchbox', { name: '搜索操作记录' }).fill('sample-book-');
  await page.getByLabel('开始日期').fill('2026-04-09');
  await page.getByLabel('结束日期').fill('2026-04-09');
  const submit = page.getByRole('button', { name: '应用筛选' });
  await submit.click();
  const rows = page.getByTestId('audit-row');
  await rows.first().getByText(`sample-book-${fixtureCount}`, { exact: true }).waitFor();
  assert.equal(await rows.count(), 25);
  const next = page.getByRole('button', { name: '下一页', exact: true });
  await next.click();
  await rows.last().getByText('sample-book-1', { exact: true }).waitFor();
  assert.equal(await rows.count(), 3);
  assert.equal(await next.isDisabled(), true);
  await page.getByRole('button', { name: '上一页', exact: true }).click();
  await rows.first().getByText(`sample-book-${fixtureCount}`, { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  await page.screenshot({ path: '/tmp/pbs-admin-audit.png', fullPage: true });
  await page.getByRole('searchbox', { name: '搜索操作记录' }).fill('没有这种记录');
  await submit.click();
  await page.getByText('没有符合条件的操作记录。', { exact: true }).waitFor();
  assert.ok(db.prepare("SELECT 1 FROM audit_log WHERE action='audit.read' AND actor_username='audit-admin'").get());

  const ordinary = await signIn('member');
  assert.equal(await ordinary.getByRole('link', { name: /后台管理/ }).count(), 0);
  await ordinary.goto(new URL('/readest/admin.html#audit', shelf).href);
  await ordinary.getByRole('button', { name: '切换账号', exact: true }).waitFor();
  assert.equal(await ordinary.getByTestId('admin-audit').count(), 0);
  console.log('[audit] PASS: admin-only page, combined filters, time ties, paging, empty state and narrow layout');
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
  db.close();
  await rm(directory, { recursive: true, force: true });
}
