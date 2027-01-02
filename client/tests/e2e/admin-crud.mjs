// Start the private static export with `pnpm start` from client/ before this test.
import assert from 'node:assert/strict';
import { readAnchoredSpeech } from './_speech-anchor.mjs';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../../../server/src/app.ts';
import mockVoices from './mock-voices.json' with { type: 'json' };
import { readEpubZip } from '../../../server/src/epub-zip.ts';
import { launchBrowser } from './_launch.mjs';
import { assertAdminNavigation, openAdminSection, openAdminSetting, openBookAction, openBookImport } from './_admin-navigation.mjs';

const shelf = new URL('/readest/', process.env.PBS_READER_ORIGIN || 'http://127.0.0.1:3001');
const testDirectory = await mkdtemp(join(tmpdir(), 'pbs-admin-e2e-'));
const { server, db } = createApp({ PBS_TTS_ACCOUNTS: JSON.stringify(mockVoices), PBS_CORS_ORIGINS: shelf.origin, PBS_DB_PATH: join(testDirectory, 'books.sqlite'), PBS_DEMO_MODE: '1' });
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
  await page.getByTestId('pbs-dockbar').waitFor();
  return page;
}

try {
  const admin = await openShelf('admin', 'dev-admin-change-me', { width: 1120, height: 900 });
  const adminLink = admin.getByRole('link', { name: '后台管理（书籍 / 用户）' });
  await adminLink.waitFor();
  await admin.reload();
  await adminLink.waitFor();
  assert.equal(await adminLink.count(), 1, 'admin entry must survive a reload');
  const listReads = [];
  let bookWrites = 0;
  let memberWrites = 0;
  let inviteWrites = 0;
  const assertReachable = async (control, focus = false) => {
    await control.waitFor();
    await admin.waitForFunction(({ el, focus }) => {
      const rect = el.getBoundingClientRect();
      return (!focus || document.activeElement === el) && rect.top >= 0 && rect.bottom <= innerHeight &&
        el.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
    }, { el: await control.elementHandle(), focus });
  };
  admin.on('request', (request) => {
    const { pathname, search } = new URL(request.url());
    if (request.method() === 'GET' && /^\/api\/admin\/(books|users|categories|book-groups)$/.test(pathname)) listReads.push(pathname + search);
    if (request.method() === 'PUT' && /^\/api\/admin\/books\/[^/]+$/.test(pathname)) bookWrites++;
    if (request.method() === 'PUT' && pathname.startsWith('/api/admin/users/')) memberWrites++;
    if (request.method() === 'POST' && pathname === '/api/admin/invitations/create') inviteWrites++;
  });
  await adminLink.click();
  await assertAdminNavigation(admin);
  listReads.length = 0;
  await openAdminSection(admin, '书库');
  await admin.getByRole('list', { name: '书籍列表', exact: true }).getByRole('link').first().waitFor().catch(async error => {
    console.error('[admin] shelf reads:', listReads, 'admin content:', await admin.getByRole('main').innerText());
    throw error;
  });
  const initialBookReads = listReads.filter(path => path.startsWith('/api/admin/books'));
  assert.ok(initialBookReads.length > 0);
  for (const path of initialBookReads) {
    assert.deepEqual(Object.fromEntries(new URL(path, api).searchParams), { page: '1', per_page: '32' });
  }
  const go = (name) => openAdminSection(admin, name);
  const setting = (name) => openAdminSetting(admin, name);
  const button = (name) => admin.getByRole('button', { name, exact: true });
  const link = (name) => admin.getByRole('link', { name, exact: true });

  const visibleField = (name) => admin.getByLabel(name, { exact: true }).filter({ visible: true });
  const cleanup = admin.getByTestId('admin-cleanup-profiles');
  const cleanupButton = (name) => cleanup.getByRole('button', { name, exact: true });
  const selectedProfile = cleanup.locator('[data-profile-id]');
  const groupPicker = cleanup.getByRole('combobox', { name: '规则组', exact: true });
  const backToRules = () => cleanupButton('返回清理规则').click();
  async function manageRules() {
    await cleanupButton('更多规则操作').click();
    await cleanupButton('管理规则组').click();
  }
  await setting('清理规则');
  await cleanupButton('添加').waitFor();
  listReads.length = 0;
  await admin.reload();
  await cleanupButton('添加').click();
  assert.deepEqual(listReads, [], 'direct entry to cleanup must not read unrelated admin lists');
  const rules = [
    ['保护句号', '好的。', '$好的句号$'], ['删除句号', '。', ''], ['还原句号', '$好的句号$', '好的。'],
  ];
  for (const [index, [name, find, replace]] of rules.entries()) {
    if (index) await cleanupButton('添加').click();
    await cleanup.getByLabel('名称', { exact: true }).fill(name);
    await cleanup.getByLabel('查找文字', { exact: true }).fill(find);
    await cleanup.getByLabel('替换为', { exact: true }).fill(replace);
    if (index) {
      await cleanupButton('更多规则设置').click();
      assert.equal(await groupPicker.locator('option:checked').innerText(), `保护句号（${index} 条）`);
    }
    await cleanupButton('保存').click();
    await cleanup.getByText('保存规则成功。', { exact: true }).waitFor();
    await backToRules();
  }
  await manageRules();
  await cleanup.getByLabel('规则组名称').fill('保护句号示例');
  await cleanup.getByRole('checkbox', { name: '启用规则组', exact: true }).check();
  await cleanupButton('保存规则组').click();
  await cleanup.getByText('规则组已保存。', { exact: true }).waitFor();
  await backToRules();
  await selectedProfile.waitFor();
  const originalProfileId = await selectedProfile.getAttribute('data-profile-id');
  assert.ok(originalProfileId);
  const originalProfile = cleanup.locator(`[data-profile-id="${originalProfileId}"]`);
  for (const [name] of rules) assert.ok(await originalProfile.getByRole('checkbox', { name: `${name} 启用`, exact: true }).isChecked());
  await cleanupButton('更多规则操作').click();
  const [download] = await Promise.all([
    admin.waitForEvent('download'), cleanupButton('导出全部规则').click(),
  ]);
  const data = await readFile(await download.path());
  const exportedProfile = JSON.parse(data);
  assert.equal(exportedProfile.name, '保护句号示例');
  assert.deepEqual(exportedProfile.rules.map(({ name, find, replacement }) => [name, find, replacement]), rules);
  await cleanup.getByRole('button', { name: /^导入规则/ }).click();
  await cleanup.getByTestId('cleanup-profile-import').setInputFiles({ name: '清理规则.json', mimeType: 'application/json', buffer: data });
  await cleanup.getByText('校验通过 · 将追加 3 条', { exact: true }).waitFor();
  await cleanupButton('导入到规则组 · 新建').click();
  await cleanup.getByLabel('规则组名称').fill('共享规则备份');
  await cleanupButton('确认导入').click();
  await cleanup.getByText('规则组已保存为停用。', { exact: true }).waitFor();
  await backToRules();
  const disabledProfile = cleanup.getByText('规则组「共享规则备份」已停用', { exact: true });
  await disabledProfile.waitFor();
  assert.equal(await groupPicker.locator('option:checked').innerText(), '共享规则备份（3 条）');

  await openBookImport(admin);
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
  await setting('清理规则');
  await groupPicker.selectOption({ label: '保护句号示例（3 条）' });
  await originalProfile.waitFor();
  await manageRules();
  await cleanupButton('规则组管理').click();
  await cleanupButton('删除规则组').click();
  await cleanupButton('确认删除规则组').click();
  await cleanup.getByText('规则组已删除。', { exact: true }).waitFor();
  await disabledProfile.waitFor();
  await originalProfile.waitFor({ state: 'detached' });
  assert.equal(await groupPicker.count(), 0, 'only the imported group should remain');
  await cleanupButton('启用规则组').click();
  await cleanup.getByText('规则组已启用。', { exact: true }).waitFor();
  await disabledProfile.waitFor({ state: 'hidden' });
  for (const [name] of rules) assert.ok(await selectedProfile.getByRole('checkbox', { name: `${name} 启用`, exact: true }).isChecked());

  await openBookImport(admin);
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

  await go('书库');
  const search = admin.getByRole('searchbox', { name: '搜索书库', exact: true });
  const filteredBooks = admin.waitForResponse(response => {
    const url = new URL(response.url());
    return url.pathname === '/api/admin/books' && url.searchParams.get('q') === bookTitle;
  });
  await search.fill(bookTitle);
  const filteredResponse = await filteredBooks;
  assert.equal(filteredResponse.status(), 200);
  assert.deepEqual(Object.fromEntries(new URL(filteredResponse.url()).searchParams), { page: '1', per_page: '32', q: bookTitle });
  const filteredPage = await filteredResponse.json();
  assert.deepEqual(filteredPage.books.map(book => book.title), [bookTitle]);
  await link(bookTitle).waitFor();
  await search.clear();
  await link('山路小记').waitFor();
  await link('分类与分组').click();
  await button('新增分类').click();
  await admin.getByLabel('分类名称').fill('测试分类');
  await button('保存分类').click();
  await admin.getByText('测试分类', { exact: true }).waitFor();
  await link('新增分组').click();
  await admin.getByLabel('分组名称').fill('家庭小说');
  await admin.getByRole('region', { name: '组内书籍', exact: true }).getByRole('checkbox', { name: `${bookTitle}（已下架）`, exact: true }).check();
  await button('保存分组').click();
  await admin.getByRole('heading', { name: '家庭小说' }).waitFor();

  const openBook = (action) => openBookAction(admin, bookTitle, action);
  await go('书库');
  await link(bookTitle).waitFor();
  const bookNameField = admin.getByRole('textbox', { name: '书名', exact: true });
  assert.equal(await bookNameField.count(), 0, 'the shelf must not open an edit form automatically');
  await admin.setViewportSize({ width: 320, height: 568 });
  await openBook('编辑资料');
  const writesBeforeCancel = bookWrites;
  await bookNameField.fill('未保存书名');
  await admin.goBack();
  await button('继续编辑').click();
  assert.equal(await bookNameField.inputValue(), '未保存书名');
  assert.equal(bookWrites, writesBeforeCancel);
  await link('返回书库').click();
  await button('放弃修改').click();
  await bookNameField.waitFor({ state: 'hidden' });
  await admin.getByRole('list', { name: '书籍列表', exact: true }).getByRole('link', { name: bookTitle, exact: true }).waitFor();
  await openBook('编辑资料');
  assert.equal(await bookNameField.inputValue(), bookTitle);
  assert.equal(bookWrites, writesBeforeCancel, 'explicit discard must leave the original book untouched');
  await admin.setViewportSize({ width: 1120, height: 900 });
  await visibleField('分类').selectOption({ label: '测试分类' });
  await button('封面与其他资料').click();
  await visibleField('最低适龄').fill('12');
  const failBookRead = (route) => route.request().method() === 'GET'
    ? route.fulfill({ status: 400, headers: { 'access-control-allow-origin': shelf.origin } }) : route.continue();
  const bookListPath = url => url.origin === api && url.pathname === '/api/admin/books';
  await admin.route(bookListPath, failBookRead);
  listReads.length = 0;
  const writesBeforeSave = bookWrites;
  await button('保存资料').click();
  await admin.getByText('书籍资料已保存。', { exact: true }).waitFor();
  await admin.getByText('暂时无法读取管理数据，请重试。', { exact: true }).waitFor();
  assert.equal(await bookNameField.isDisabled(), true);
  assert.equal(await button('保存资料').isDisabled(), true);
  await admin.unroute(bookListPath, failBookRead);
  await button('刷新管理数据').click();
  await admin.getByText('暂时无法读取管理数据，请重试。', { exact: true }).waitFor({ state: 'hidden' });
  assert.equal(bookWrites, writesBeforeSave + 1, 'a refresh failure must not repeat the saved update');
  assert.equal(listReads.length, 2, 'only the failed resource is reread');
  assert.ok(listReads.every(path => new URL(path, api).pathname === '/api/admin/books'));
  assert.equal(listReads[0], listReads[1], 'the retry must use the same resource query');
  await visibleField('选择封面图片').setInputFiles({
    name: 'cover.png', mimeType: 'image/png',
    buffer: await admin.screenshot({ clip: { x: 20, y: 20, width: 65, height: 90 } }),
  });
  await button('保存资料').click();
  await admin.getByRole('img', { name: '当前封面' }).waitFor();
  await openBook('上架');
  await button('上架书籍').click();
  await button('确认上架').click();
  await admin.getByText('书籍已上架。', { exact: true }).waitFor();

  await setting('成员与权限');
  await admin.setViewportSize({ width: 320, height: 568 });
  await admin.getByRole('navigation', { name: '站点管理' }).getByRole('link', { name: '认证与安全' }).waitFor();
  await button('邀请成员').click();
  const invite = admin.getByRole('dialog', { name: '邀请成员', exact: true });
  await invite.waitFor();
  await invite.getByRole('radio', { name: '3 天' }).click();
  const invitationCount = () => db.prepare('SELECT count(*) AS n FROM auth_invitations').get().n;
  const before = invitationCount();
  await button('生成邀请链接').click();
  const verify = admin.getByRole('dialog', { name: '验证管理员身份' });
  const password = verify.getByLabel('管理员密码');
  await password.fill(randomUUID());
  await button('验证并执行').click();
  const error = verify.getByRole('alert');
  await error.waitFor();
  await assertReachable(password, true);
  await assertReachable(error);
  await assertReachable(button('验证并执行'));
  await assertReachable(verify.getByRole('button', { name: '取消', exact: true }));
  assert.ok(await error.getAttribute('id'));
  assert.equal(await password.getAttribute('aria-describedby'), await error.getAttribute('id'));
  assert.equal(await password.inputValue(), '');
  await admin.keyboard.press('Escape');
  await assertReachable(button('生成邀请链接'), true);
  await admin.keyboard.press('Escape');
  await assertReachable(button('邀请成员'), true);
  assert.equal(inviteWrites, 0);
  assert.equal(invitationCount(), before);
  assert.equal(await invite.getByLabel('邀请链接', { exact: true }).count(), 0);
  await button('邀请成员').click();
  await invite.getByRole('radio', { name: '3 天' }).click();
  await button('生成邀请链接').click();
  await admin.getByLabel('管理员密码', { exact: true }).fill('dev-admin-change-me');
  await button('验证并执行').click();
  await invite.getByLabel('邀请链接', { exact: true }).waitFor();
  assert.equal(invitationCount(), before + 1);
  assert.equal(inviteWrites, 1);
  await button('关闭链接和二维码').click();
  await invite.waitFor({ state: 'hidden' });
  await admin.setViewportSize({ width: 1120, height: 900 });
  await admin.getByRole('region', { name: '成员列表', exact: true }).getByRole('link', { name: '添加', exact: true }).click();
  await admin.getByLabel('账号名称', { exact: true }).fill(readerName);
  await admin.getByLabel('初始口令（至少 8 字符）', { exact: true }).fill(readerPassphrase);
  assert.equal(await admin.getByLabel('访问范围').count(), 0);
  await button('保存成员').click();
  await admin.getByText('用户已创建。', { exact: true }).waitFor();
  await admin.getByRole('heading', { name: '编辑成员', exact: true }).waitFor();
  assert.equal(await admin.getByLabel('访问范围').inputValue(), 'selected');
  assert.equal(await admin.getByRole('checkbox', { name: '家庭小说', exact: true }).isChecked(), false);
  await admin.getByRole('checkbox', { name: '家庭小说', exact: true }).check();
  await admin.getByRole('checkbox', { name: '开启年龄限制' }).check();
  await admin.getByLabel('适龄上限').selectOption('custom');
  await admin.getByLabel('自定义年龄上限', { exact: true }).fill('10');
  await admin.getByRole('button', { name: /^实际可读书目 · / }).click();
  const bookPreview = admin.getByRole('list', { name: '实际可读书目', exact: true }).getByRole('listitem')
    .filter({ hasText: bookTitle });
  await bookPreview.getByText('适龄 12+，超过上限', { exact: true }).waitFor();
  await bookPreview.getByText('排除', { exact: true }).waitFor();
  await button('保存成员').click();
  await admin.getByText('保存成员成功。', { exact: true }).waitFor();

  const reader = await openShelf(readerName, readerPassphrase, { width: 390, height: 844 }, 'en-US');
  await reader.getByText('暂无可读书籍。', { exact: true }).waitFor();
  assert.equal(await reader.getByRole('link', { name: bookTitle, exact: true }).count(), 0);
  await setting('成员与权限');
  await admin.setViewportSize({ width: 320, height: 568 });
  const memberSearch = admin.getByRole('searchbox', { name: '搜索成员' });
  await memberSearch.fill(readerName);
  const permissions = link(`${readerName} 权限`);
  const previousWrites = memberWrites;
  await permissions.press('Enter');
  await admin.getByLabel('访问范围').selectOption('all');
  await admin.getByRole('checkbox', { name: '开启年龄限制' }).click();
  await admin.getByRole('button', { name: /^实际可读书目 · / }).click();
  const results = admin.getByRole('list', { name: '实际可读书目' });
  await results.waitFor();
  assert.ok(await button('保存成员').evaluate((el, list) => !!(el.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING), await results.elementHandle()));
  await admin.goBack();
  await button('继续编辑').click();
  assert.equal(await admin.getByLabel('访问范围').inputValue(), 'all');
  await admin.getByRole('navigation', { name: '后台导航' }).filter({ visible: true }).getByRole('link', { name: '服务' }).click();
  await button('继续编辑').click();
  assert.equal(await admin.getByLabel('访问范围').inputValue(), 'all');
  await admin.getByRole('link', { name: '返回成员' }).first().click();
  await button('放弃修改').click();
  await assertReachable(permissions, true);
  assert.equal(await memberSearch.inputValue(), readerName);
  await admin.keyboard.press('Tab');
  const account = link(`${readerName} 账号`);
  await assertReachable(account, true);
  await account.press('Enter');
  const backLinks = admin.getByRole('link', { name: '返回成员', exact: true });
  await backLinks.nth(1).waitFor();
  await backLinks.first().click();
  await assertReachable(account, true);
  assert.equal(await memberSearch.inputValue(), readerName);
  await link('权限试算').click();
  await backLinks.nth(1).click();
  await assertReachable(link('权限试算'), true);
  assert.equal(await memberSearch.inputValue(), readerName);
  assert.equal(memberWrites, previousWrites);
  await permissions.click();
  assert.equal(await admin.getByLabel('访问范围').inputValue(), 'selected');
  assert.equal(await admin.getByLabel('自定义年龄上限').inputValue(), '10');
  await admin.getByRole('combobox', { name: '适龄上限', exact: true }).selectOption('12');
  await button('保存成员').click();
  await admin.getByText('保存成员成功。', { exact: true }).waitFor();
  assert.equal(memberWrites, previousWrites + 1);
  await admin.setViewportSize({ width: 1120, height: 900 });
  const readerBook = reader.getByRole('link', { name: bookTitle, exact: true });
  await reader.reload();
  // The reader shelf contract is the authorized book link. Cover metadata is
  // loaded separately and may be absent from a paginated list response.
  await readerBook.waitFor();
  await reader.getByRole('combobox', { name: /分类/ }).selectOption({ label: '测试分类' });
  await readerBook.waitFor();

  await openBook('下架');
  await button('下架书籍').click();
  await button('确认下架').click();
  await admin.getByText('书籍已下架。', { exact: true }).waitFor();
  await reader.reload();
  await reader.getByText('暂无可读书籍。', { exact: true }).waitFor();
  await button('上架书籍').click();
  await button('确认上架').click();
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

  await openBook('更新正文');
  await admin.getByText(`《${bookTitle}》 · 原有 2 章`, { exact: true }).waitFor();
  await button('预览章节').click();
  await admin.getByRole('heading', { name: '核对新正文', exact: true }).waitFor();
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
  assert.equal(await visibleField('规则名称').count(), 3, 'updating the original reloads the saved cleanup rules');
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
  await button('替换正文').click();
  await button('确认替换正文').click();
  await admin.getByText('正文已更新。', { exact: true }).waitFor();
  assert.match(await downloadCurrent(), /把信交给站长/u);
  assert.equal(db.prepare('SELECT content_version FROM books WHERE title = ?').get(bookTitle).content_version, 2);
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
  await admin.setViewportSize({ width: 390, height: 844 });
  await go('任务');
  // A final full batch must reach the last record in one scroll, even with wrapped errors.
  const historyPage = '**/api/admin/tasks?view=history*';
  let historyReads = 0;
  await admin.route(historyPage, route => {
    historyReads++;
    return route.fulfill({ json: {
      tasks: Array.from({ length: 30 }, (_, i) => ({
        id: 'ai:' + i, job_id: String(i), category: 'ai', operation: 'analysis', status: 'failed',
        book_id: 'sample', book_title: '测试长书名 · 章节与范围重新生成的内容测试任务列表滚动 ' + i,
        updated_at: '2026-01-01T00:00:00Z', reason: 'voice_unavailable', progress: { completed: 100, total: 100 },
      })), next_offset: null, reading_file_queue: null,
    } });
  });
  await admin.getByRole('tab', { name: '历史记录' }).click();
  const history = admin.getByRole('region', { name: '任务记录', exact: true });
  const rows = history.getByRole('link');
  await rows.first().waitFor();
  await rows.first().evaluate(row => {
    let viewport = row.parentElement;
    while (viewport && getComputedStyle(viewport).overflowY !== 'auto') viewport = viewport.parentElement;
    viewport.scrollTop = viewport.scrollHeight;
  });
  await admin.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(resolve)))));
  const last = history.locator('a[href*="ai%3A29?"]');
  assert.ok(await last.evaluateAll(links => links.length === 1 && links[0].getBoundingClientRect().bottom <=
    document.querySelector('.pbs-admin-bottom').getBoundingClientRect().top + 1), 'history moved away from the last task');
  assert.equal(historyReads, 1);
  await admin.unroute(historyPage);
  await admin.setViewportSize({ width: 1120, height: 900 });
  await admin.getByLabel('按类型筛选', { exact: true }).selectOption('cleanup');
  await admin.getByLabel('任务状态').selectOption('ready');
  const updateTask = admin.getByRole('region', { name: '任务记录', exact: true })
    .getByRole('link', { name: `更新正文 · ${bookTitle} · 已完成 · 详情`, exact: true });
  await updateTask.waitFor();
  await admin.screenshot({ path: '/tmp/pbs-task-center.png', fullPage: true });
  await updateTask.click();
  const taskDetail = admin.getByRole('region', { name: '任务详情', exact: true });
  const summary = taskDetail.locator('.pbs-task-summary');
  await summary.getByText(bookTitle, { exact: true }).waitFor();
  await summary.getByText('已完成', { exact: true }).waitFor();
  const bookId = db.prepare('SELECT id FROM books WHERE title = ?').get(bookTitle).id;
  const destination = taskDetail.getByRole('link', { name: /^查看书籍/ });
  assert.equal(await destination.getAttribute('href'), `#books/${encodeURIComponent(bookId)}/chapters`);
  await destination.click();
  await admin.getByRole('heading', { level: 1, name: bookTitle, exact: true }).waitFor();
  listReads.length = 0;
  await admin.reload();
  await admin.getByRole('heading', { level: 1, name: bookTitle, exact: true }).waitFor();
  assert.equal(listReads.length, 1, 'a direct chapter entry should only load the selected book');
  const deepLinkRead = new URL(listReads[0], api);
  assert.equal(deepLinkRead.pathname, '/api/admin/books');
  assert.deepEqual(Object.fromEntries(deepLinkRead.searchParams), { page: '1', id: bookId, per_page: '1' });
  await openBook('永久删除');
  const deletion = admin.getByRole('dialog', { name: '永久删除', exact: true });
  const nameConfirmation = deletion.getByLabel('输入完整书名以确认');
  const confirmDeletion = deletion.getByRole('button', { name: '确认永久删除', exact: true });
  await nameConfirmation.fill('书名不一致');
  assert.ok(await confirmDeletion.isDisabled());
  await nameConfirmation.fill(bookTitle);
  await confirmDeletion.click();
  await deletion.waitFor({ state: 'hidden' });
  await admin.getByText('书籍已永久删除。', { exact: true }).waitFor();
  await link('山路小记').waitFor();
  assert.equal(await link(bookTitle).count(), 0);
  assert.equal(db.prepare('SELECT id FROM books WHERE id = ?').get(bookId), undefined);
  await reader.goto(shelf.href);
  await reader.getByText('暂无可读书籍。', { exact: true }).waitFor();
  console.log('[admin] PASS: reusable cleanup, current downloads, book access and confirmed permanent deletion');
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
  db.close();
  await rm(testDirectory, { recursive: true, force: true });
}
