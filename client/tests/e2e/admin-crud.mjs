// Start the private static export with `pnpm start` from client/ before this test.
import assert from 'node:assert/strict';
import { readAnchoredSpeech } from './_speech-anchor.mjs';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../../../server/src/app.ts';
import { readEpubZip } from '../../../server/src/epub-zip.ts';
import { launchBrowser } from './_launch.mjs';

const shelf = new URL('/readest/', process.env.PBS_READER_ORIGIN || 'http://127.0.0.1:3001');
const testDirectory = await mkdtemp(join(tmpdir(), 'pbs-admin-e2e-'));
const { server, db } = createApp({ PBS_CORS_ORIGINS: shelf.origin, PBS_DB_PATH: join(testDirectory, 'books.sqlite'), PBS_DEMO_MODE: '1' });
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const api = `http://127.0.0.1:${server.address().port}`;
const readerName = 'e2e-library-reader';
const readerPassphrase = randomUUID();
const bookTitle = '测试 · 车站来信';
const browser = await launchBrowser();
const errors = [];

async function openShelf(user, passphrase, viewport, locale = 'zh-CN') {
  const page = await browser.newPage({ viewport, locale });
  page.setDefaultTimeout(10_000);
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(shelf.href);
  await page.getByLabel('后台地址').fill(api);
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await page.getByLabel('用户名', { exact: true }).fill(user);
  await page.getByLabel('密码', { exact: true }).fill(passphrase);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await page.getByRole('button', { name: '退出登录' }).waitFor();
  return page;
}

try {
  const admin = await openShelf('admin', 'dev-admin-change-me', { width: 1120, height: 900 });
  const adminLink = admin.getByRole('link', { name: '后台管理（书籍 / 用户）' });
  await adminLink.waitFor();
  await admin.reload();
  await adminLink.waitFor();
  assert.equal(await adminLink.count(), 1, 'admin entry must survive a reload');
  await adminLink.click();
  const nav = admin.getByRole('navigation', { name: '后台导航' });
  const go = (name) => nav.getByRole('link', { name, exact: true }).click();
  const button = (name) => admin.getByRole('button', { name, exact: true });
  const link = (name) => admin.getByRole('link', { name, exact: true });
  const listReads = [];
  let bookWrites = 0;
  admin.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (request.method() === 'GET' && /^\/api\/admin\/(books|users|categories|book-groups)$/.test(path)) listReads.push(path);
    if (request.method() === 'PUT' && /^\/api\/admin\/books\/[^/]+$/.test(path)) bookWrites++;
  });

  await go('清理规则组');
  await button('新建规则组').waitFor();
  listReads.length = 0;
  await admin.reload();
  await button('新建规则组').click();
  assert.deepEqual(listReads, [], 'direct entry to cleanup must not read unrelated admin lists');
  await admin.getByLabel('规则组名称').fill('保护句号示例');
  await admin.getByLabel('启用规则组').check();
  const rules = [
    ['保护句号', '好的。', '$好的句号$'], ['删除句号', '。', ''], ['还原句号', '$好的句号$', '好的。'],
  ];
  for (const [name, find, replace] of rules) {
    await button('新增规则').click();
    await admin.getByLabel('规则名称').last().fill(name);
    await admin.getByLabel('查找文本').last().fill(find);
    await admin.getByLabel('替换文本').last().fill(replace);
  }
  await button('保存规则组').click();
  const originalProfile = admin.getByRole('row', { name: /保护句号示例/ });
  await originalProfile.getByText('已启用', { exact: true }).waitFor();
  const pendingDownload = admin.waitForEvent('download');
  await originalProfile.getByRole('button', { name: '导出 JSON' }).click();
  const download = await pendingDownload;
  const data = await readFile(await download.path());
  assert.deepEqual(JSON.parse(data).rules.map(({ name, find, replacement }) => [name, find, replacement]), rules);
  await admin.getByTestId('cleanup-profile-import').setInputFiles({ name: '清理规则.json', mimeType: 'application/json', buffer: data });
  await admin.getByRole('heading', { name: '核对导入草稿' }).waitFor();
  await admin.getByLabel('规则组名称').fill('共享规则备份');
  await button('保存为停用规则组').click();
  const importedProfile = admin.getByRole('row', { name: /共享规则备份/ });
  await importedProfile.getByText('已停用', { exact: true }).waitFor();

  await go('导入');
  await admin.getByLabel('书籍文件').setInputFiles({
    name: '车站来信.txt', mimeType: 'text/plain',
    buffer: Buffer.from('第一章 站台\n好的。今天下雨。请带伞。\n第二章 雨夜\n把信收好。'),
  });
  await button('上传并预览').click();
  await button('编辑和排序规则').click();
  const profilePicker = admin.getByRole('combobox', { name: '清理规则组', exact: true });
  await profilePicker.selectOption({ label: '保护句号示例（3 条）' });
  assert.equal(await profilePicker.getByRole('option', { name: /共享规则备份/ }).count(), 0);
  await button('追加规则组').click();
  await admin.getByLabel('规则名称').nth(2).waitFor();
  assert.ok(await button('确认入库').isDisabled());
  await button('试跑并更新对照').click();
  const cleaned = admin.getByRole('region', { name: '清理后正文' });
  await cleaned.getByText('好的。今天下雨请带伞', { exact: true }).waitFor();
  await button('上移规则 3').click();
  assert.ok(await button('确认入库').isDisabled());
  await button('试跑并更新对照').click();
  await cleaned.getByText('好的今天下雨请带伞', { exact: true }).waitFor();
  await button('下移规则 2').click();
  await button('试跑并更新对照').click();
  await cleaned.getByText('好的。今天下雨请带伞', { exact: true }).waitFor();
  await admin.getByLabel('导入书名').fill(bookTitle);
  await button('确认入库').click();
  await admin.getByText(`《${bookTitle}》已入库`, { exact: true }).waitFor();
  await go('清理规则组');
  await originalProfile.getByRole('button', { name: '删除规则组', exact: true }).click();
  await originalProfile.getByRole('button', { name: '确认删除规则组', exact: true }).click();
  await originalProfile.waitFor({ state: 'detached' });
  await importedProfile.getByRole('button', { name: '启用', exact: true }).click();
  await importedProfile.getByText('已启用', { exact: true }).waitFor();

  await go('导入');
  await admin.getByLabel('书籍文件').setInputFiles({
    name: '山路小记.txt', mimeType: 'text/plain', buffer: Buffer.from('第一章 山路\n好的。看见花。'),
  });
  await button('上传并预览').click();
  await button('编辑和排序规则').click();
  await button('新增规则').click();
  await admin.getByLabel('规则名称').fill('本书草稿规则');
  await profilePicker.selectOption({ label: '共享规则备份（3 条）' });
  await admin.getByRole('checkbox', { name: '替换当前 1 条草稿规则' }).check();
  await button('用规则组替换当前规则').click();
  await admin.getByLabel('规则名称').nth(2).waitFor();
  assert.equal(await admin.getByLabel('规则名称').count(), 3);
  assert.equal(await admin.getByLabel('规则名称').first().inputValue(), '保护句号');
  await button('试跑并更新对照').click();
  await cleaned.getByText('好的。看见花', { exact: true }).waitFor();
  await button('确认入库').click();
  await admin.getByText('《山路小记》已入库', { exact: true }).waitFor();

  await go('分类与分组');
  await button('新增分类').click();
  await admin.getByLabel('分类名称').fill('测试分类');
  await button('保存分类').click();
  await admin.getByText('测试分类', { exact: true }).waitFor();
  await link('新增分组').click();
  await admin.getByLabel('分组名称').fill('家庭小说');
  await admin.getByRole('checkbox', { name: bookTitle }).check();
  await button('保存分组').click();
  await admin.getByRole('heading', { name: '家庭小说' }).waitFor();

  async function openBook() {
    await go('书库');
    await link(`管理《${bookTitle}》`).click();
    await admin.getByRole('heading', { name: bookTitle, exact: true }).waitFor();
  }
  await openBook();
  const bookNameField = admin.getByRole('textbox', { name: '书名', exact: true });
  assert.equal(await bookNameField.count(), 0, 'book details start in read-only mode');
  await button('编辑资料').click();
  await bookNameField.fill('未保存书名');
  await button('取消').click();
  await bookNameField.waitFor({ state: 'hidden' });
  await button('编辑资料').click();
  assert.equal(await bookNameField.inputValue(), bookTitle);
  await admin.getByLabel('分类', { exact: true }).selectOption({ label: '测试分类' });
  await admin.getByLabel('最低适龄').fill('12');
  const failBookRead = (route) => route.request().method() === 'GET'
    ? route.fulfill({ status: 400, headers: { 'access-control-allow-origin': shelf.origin } }) : route.continue();
  await admin.route(`${api}/api/admin/books`, failBookRead);
  listReads.length = 0;
  const writesBeforeSave = bookWrites;
  await button('保存资料').click();
  await admin.getByText('书籍资料已保存。', { exact: true }).waitFor();
  await admin.getByText('暂时无法读取管理数据，请重试。', { exact: true }).waitFor();
  await bookNameField.waitFor({ state: 'hidden' });
  assert.equal(await button('编辑资料').isDisabled(), true);
  await admin.unroute(`${api}/api/admin/books`, failBookRead);
  await button('刷新管理数据').click();
  await admin.getByText('暂时无法读取管理数据，请重试。', { exact: true }).waitFor({ state: 'hidden' });
  assert.equal(bookWrites, writesBeforeSave + 1, 'a refresh failure must not repeat the saved update');
  assert.deepEqual(listReads, ['/api/admin/books', '/api/admin/books']);
  await button('编辑封面').click();
  await admin.getByLabel('选择封面图片').setInputFiles({
    name: 'cover.png', mimeType: 'image/png',
    buffer: await admin.screenshot({ clip: { x: 20, y: 20, width: 65, height: 90 } }),
  });
  await button('上传封面').click();
  await admin.getByRole('img', { name: '当前封面' }).waitFor();
  await button('上架书籍').click();
  await admin.getByText('书籍已上架。', { exact: true }).waitFor();

  await go('成员与权限');
  await link('新增成员').click();
  await admin.getByLabel('用户名', { exact: true }).fill(readerName);
  await admin.getByLabel('密码', { exact: true }).fill(readerPassphrase);
  await admin.getByLabel('访问范围').selectOption('selected');
  await admin.getByRole('checkbox', { name: /家庭小说/ }).check();
  await admin.getByRole('checkbox', { name: '开启年龄限制' }).check();
  await admin.getByLabel('年龄上限').fill('10');
  const bookPreview = admin.getByRole('row', { name: new RegExp(bookTitle) });
  await bookPreview.getByText('最低适龄 12+', { exact: true }).waitFor();
  await button('创建用户').click();
  await admin.getByText('用户已创建。', { exact: true }).waitFor();

  const reader = await openShelf(readerName, readerPassphrase, { width: 390, height: 844 }, 'en-US');
  await reader.getByText('暂无可读书籍。', { exact: true }).waitFor();
  assert.equal(await reader.getByRole('link', { name: bookTitle, exact: true }).count(), 0);
  await go('成员与权限');
  await link(`管理成员 ${readerName}`).click();
  await admin.getByLabel('年龄上限').fill('12');
  await button('保存权限').click();
  await admin.getByText('成员设置已保存。', { exact: true }).waitFor();
  const readerBook = reader.getByRole('link', { name: bookTitle, exact: true });
  await reader.reload();
  await readerBook.locator('img').waitFor();
  await reader.getByRole('combobox', { name: /分类/ }).selectOption({ label: '测试分类' });
  await readerBook.waitFor();

  await openBook();
  await button('下架书籍').click();
  await button('确认下架').click();
  await admin.getByText('书籍已下架。', { exact: true }).waitFor();
  await reader.reload();
  await reader.getByText('暂无可读书籍。', { exact: true }).waitFor();
  await button('上架书籍').click();
  await admin.getByText('书籍已上架。', { exact: true }).waitFor();
  await reader.reload();
  const privateReader = (await readerBook.getAttribute('href')).includes('/reader.html?');
  await readerBook.click();
  if (privateReader) {
    await reader.waitForFunction(() => document.querySelector('foliate-view')?.lastLocation?.cfi);
    const bookText = await reader.locator('foliate-view').evaluate((view) =>
      view.renderer.getContents()[0].doc.body.textContent);
    assert.ok(bookText.includes('好的。今天下雨请带伞'));
  } else {
    await reader.getByText('好的。今天下雨请带伞', { exact: true }).waitFor();
  }
  const progress = () => db.prepare(`SELECT p.chapter, p.position, p.cfi, p.revision, p.updated_at
    FROM user_progress p JOIN users u ON p.user_id = u.id WHERE u.username = ?`).get(readerName);
  if (privateReader) {
    const saved = reader.waitForResponse((response) => response.url().startsWith(api) &&
      response.url().endsWith('/progress') && response.request().method() === 'PUT' &&
      response.request().postDataJSON().chapter === 2 && response.status() === 200);
    await reader.locator('foliate-view').evaluate((view) => view.goTo(1));
    assert.equal(Object.hasOwn((await saved).request().postDataJSON(), 'content_version'), false);
  }
  const savedProgress = progress();

  await link('正文').click();
  await admin.getByText('当前正文 · 2 章', { exact: true }).waitFor();
  await button('重新清理').click();
  await admin.getByRole('heading', { name: '重新清理', exact: true }).waitFor();
  async function downloadCurrent() {
    const [file, response] = await Promise.all([
      admin.waitForEvent('download'),
      admin.waitForResponse((item) => item.url().endsWith('/content/file')),
      button('下载当前 EPUB').click(),
    ]);
    assert.equal(response.status(), 200);
    assert.match(response.headers()['content-disposition'], /^attachment;/u);
    assert.equal(response.headers()['cache-control'], 'no-store');
    assert.equal(file.suggestedFilename(), `${bookTitle}.epub`);
    return readEpubZip(await readFile(await file.path())).get('EPUB/chapter-2.xhtml').toString('utf8');
  }
  const visibleField = (name) => admin.getByLabel(name, { exact: true }).filter({ visible: true });
  assert.equal(await visibleField('规则名称').count(), 3, 'revising reloads the published rules');
  await button('新增规则').click();
  await visibleField('规则名称').last().fill('修改交信短语');
  await visibleField('查找文本').last().fill('把信收好');
  await visibleField('替换文本').last().fill('把信交给站长');
  await visibleField('目录与正文预览').selectOption('2');
  await button('试跑并更新对照').click();
  await cleaned.getByText('把信交给站长', { exact: true }).waitFor();
  const beforePublish = await downloadCurrent();
  assert.match(beforePublish, /把信收好/u);
  assert.doesNotMatch(beforePublish, /把信交给站长/u);
  await button('发布新正文').click();
  await button('确认发布').click();
  await admin.getByText('新版正文已发布。', { exact: true }).waitFor();
  assert.match(await downloadCurrent(), /把信交给站长/u);
  assert.equal(await button('回退此版本').count(), 0);
  assert.deepEqual(progress(), savedProgress);

  if (privateReader) {
    await reader.reload();
    await reader.waitForFunction(() => {
      const view = document.querySelector('foliate-view');
      const cfi = view?.lastLocation?.cfi;
      return cfi && view.resolveCFI(cfi).index === 1 &&
        Array.from(view.renderer.getContents()).some(({ doc }) => doc?.body?.textContent?.includes('把信交给站长'));
    });
    await reader.setViewportSize({ width: 850, height: 680 });
    await reader.mouse.move(425, 672);
    const [speech] = await Promise.all([
      reader.waitForResponse((response) => response.url() === `${api}/api/tts/speak` &&
        response.request().method() === 'POST' && readAnchoredSpeech(db, response.request().postDataJSON()).includes('把信交给站长')),
      reader.getByRole('button', { name: 'Speak', exact: true }).click(),
    ]);
    assert.equal(speech.status(), 200);
    assert.match(speech.request().postDataJSON().content_version, /^v2:/);
    assert.match(readAnchoredSpeech(db, speech.request().postDataJSON()), /把信交给站长/);
  }
  assert.deepEqual(errors.filter((message) => !message.startsWith('Transition was aborted')), []);
  await admin.screenshot({ path: '/tmp/pbs-book-content.png', fullPage: true });
  await link('任务中心').click();
  await admin.getByLabel('任务分类').selectOption('cleanup');
  await admin.getByLabel('任务状态').selectOption('ready');
  const publicationTask = admin.getByRole('region', { name: '后台任务', exact: true })
    .getByRole('row').filter({ hasText: bookTitle }).filter({ hasText: '正文 v2' });
  await publicationTask.getByText('正文 v2', { exact: true }).waitFor();
  await admin.screenshot({ path: '/tmp/pbs-task-center.png', fullPage: true });
  await publicationTask.getByRole('link', { name: '前往正文', exact: true }).click();
  await link('资料').click();
  await button('永久删除书籍').click();
  const nameConfirmation = admin.getByLabel('输入完整书名以确认');
  await nameConfirmation.fill('书名不一致');
  assert.ok(await button('确认永久删除').isDisabled());
  await nameConfirmation.fill(bookTitle);
  await button('确认永久删除').click();
  await admin.getByText('书籍已永久删除。', { exact: true }).waitFor();
  await link('管理《山路小记》').waitFor();
  assert.equal(await link(`管理《${bookTitle}》`).count(), 0);
  await reader.goto(shelf.href);
  await reader.getByText('暂无可读书籍。', { exact: true }).waitFor();
  console.log('[admin] PASS: reusable cleanup, current downloads, book access and confirmed permanent deletion');
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
  db.close();
  await rm(testDirectory, { recursive: true, force: true });
}
