// Run against the private static export with a local API and a generated EPUB fixture.
import assert from 'node:assert/strict';
import { readAnchoredSpeech } from './_speech-anchor.mjs';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../../../server/src/app.ts';
import { epubFixture } from '../../../server/test/epub-fixture.ts';
import { launchBrowser } from './_launch.mjs';

const shelf = new URL('/readest/', process.env.PBS_READER_ORIGIN || 'http://127.0.0.1:3001');
const directory = await mkdtemp(join(tmpdir(), 'pbs-epub-e2e-'));
const { server, db } = createApp({
  PBS_CORS_ORIGINS: shelf.origin, PBS_DB_PATH: join(directory, 'books.sqlite'),
  PBS_DEMO_MODE: '1', PBS_SOURCE_URL: 'https://example.org/private-bookshelf',
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const api = `http://127.0.0.1:${server.address().port}`;
const browser = await launchBrowser();
const origins = new Set();
const errors = [];
const readerName = 'e2e-epub-reader';
const readerSecret = randomUUID();
const bookTitle = '晨雾站台 · 实测';

async function login(username, passphrase, viewport, locale) {
  const page = await browser.newPage({ viewport, locale });
  page.setDefaultTimeout(10_000);
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (/^https?:$/.test(url.protocol)) origins.add(url.origin);
  });
  await page.goto(shelf.href);
  await page.getByLabel('后台地址').fill(api);
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await page.getByLabel('用户名', { exact: true }).fill(username);
  await page.getByLabel('密码', { exact: true }).fill(passphrase);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await page.getByRole('button', { name: '退出登录' }).waitFor();
  return page;
}

try {
  const admin = await login('admin', 'dev-admin-change-me', { width: 390, height: 844 }, 'zh-CN');
  await admin.getByRole('link', { name: '后台管理（书籍 / 用户）' }).click();
  const nav = admin.getByRole('navigation', { name: '后台导航' });
  await nav.getByRole('link', { name: '导入', exact: true }).click();
  const form = admin.getByRole('region', { name: '批量导入' });
  const putFile = (buffer) => form.getByLabel('书籍文件').setInputFiles({
    name: 'morning-station.epub', mimeType: 'application/epub+zip', buffer,
  });
  const upload = () => form.getByRole('button', { name: '上传并预览' }).click();
  await putFile(epubFixture({ fixedLayout: true }));
  await upload();
  await form.getByRole('alert').filter({ hasText: '固定版式' }).waitFor();
  await putFile(epubFixture());
  await upload();
  await form.getByRole('img', { name: 'EPUB 内嵌封面预览' }).waitFor();
  assert.equal(await form.getByLabel('导入书名').inputValue(), '晨雾站台');
  assert.equal(await form.getByLabel('导入作者').inputValue(), '沈青');
  await form.getByLabel('目录与正文预览').selectOption('2');
  await form.getByRole('region', { name: '章节正文预览' }).getByText(/他把信交给站长/).waitFor();
  assert.equal(await admin.evaluate(() => document.documentElement.scrollWidth), 390);
  await admin.screenshot({ path: '/tmp/pbs-epub-preview.png', fullPage: true });
  await form.getByLabel('导入书名').fill(bookTitle);
  await form.getByRole('button', { name: '确认入库' }).click();
  await admin.getByText(`《${bookTitle}》已入库`, { exact: true }).waitFor();
  await admin.getByRole('link', { name: '为这本书新建指定书单用户' }).click();
  await admin.getByLabel('用户名', { exact: true }).fill(readerName);
  await admin.getByLabel('密码', { exact: true }).fill(readerSecret);
  await admin.getByRole('button', { name: '创建用户', exact: true }).click();
  await admin.getByText('用户已创建。', { exact: true }).waitFor();

  const reader = await login(readerName, readerSecret, { width: 850, height: 680 }, 'en-US');
  await reader.getByText('暂无可读书籍。', { exact: true }).waitFor();
  await nav.getByRole('link', { name: '导入', exact: true }).click();
  await admin.getByRole('button', { name: '启用这本书', exact: true }).click();
  await admin.getByText('书籍已启用。', { exact: true }).waitFor();
  await reader.reload();
  const book = reader.getByRole('link', { name: bookTitle, exact: true });
  await book.locator('img').waitFor();
  await book.click();
  await reader.waitForFunction(() => document.querySelector('foliate-view')?.lastLocation?.cfi);
  const chapter = await reader.locator('foliate-view').evaluate((view) => {
    const doc = view.renderer.getContents()[0].doc;
    const opening = doc.querySelector('.opening');
    return { opening: opening?.textContent, weight: opening && doc.defaultView.getComputedStyle(opening).fontWeight,
      toc: view.book.toc.map((item) => item.label), anchors: view.book.toc.map((item) => item.href),
      illustration: doc.querySelector('img')?.getAttribute('src') };
  });
  assert.equal(chapter.opening, '清晨的雾还没有散。');
  assert.equal(chapter.weight, '700');
  assert.deepEqual(chapter.toc, ['站台', '来信']);
  assert.match(chapter.illustration, /^blob:/);
  await reader.mouse.move(425, 672);
  const [speech] = await Promise.all([
    reader.waitForResponse((response) => response.url() === `${api}/api/tts/speak` && response.request().method() === 'POST' &&
      readAnchoredSpeech(db, response.request().postDataJSON()).includes('清晨的雾还没有散')),
    reader.getByRole('button', { name: 'Speak', exact: true }).click(),
  ]);
  assert.equal(speech.status(), 200);
  assert.match(speech.request().postDataJSON().book_id, /^book-/);
  assert.match(speech.headers()['content-type'], /^audio\//);

  const adminButton = (name) => admin.getByRole('button', { name, exact: true });
  const visibleField = (name) => admin.getByLabel(name).filter({ visible: true });
  await nav.getByRole('link', { name: '书库', exact: true }).click();
  await admin.getByRole('link', { name: `管理《${bookTitle}》`, exact: true }).click();
  await admin.getByRole('link', { name: '正文版本', exact: true }).click();
  await adminButton('重新清理').click();
  await adminButton('新增规则').click();
  await visibleField('规则名称').last().fill('改写开头');
  await visibleField('查找文本').last().fill('站台\n清晨');
  await visibleField('替换文本').last().fill('晨雾');
  await visibleField('跨行匹配').last().check();
  await adminButton('试跑并更新对照').click();
  await admin.getByTestId('epub-revision-cleanup-error').filter({ hasText: /不支持跨段落或标记替换/ }).waitFor();
  assert.ok(await adminButton('发布新正文').isDisabled());
  await visibleField('跨行匹配').last().uncheck();
  await visibleField('查找文本').last().fill('雾还没有散');
  await visibleField('替换文本').last().fill('雾已经散了');
  await adminButton('新增规则').click();
  await visibleField('规则名称').last().fill('统一目录名称');
  await visibleField('查找文本').last().fill('站台');
  await visibleField('替换文本').last().fill('清晨站台');
  await visibleField('作用内容').last().selectOption('title');
  await adminButton('试跑并更新对照').click();
  await admin.getByRole('region', { name: '清理前正文' }).getByText(/清晨的雾还没有散/).waitFor();
  await admin.getByRole('region', { name: '清理后正文' }).getByText(/清晨的雾已经散了/).waitFor();
  await admin.screenshot({ path: '/tmp/pbs-epub-cleanup-preview.png', fullPage: true });
  await adminButton('发布新正文').click();
  await adminButton('确认发布').click();
  await admin.getByTestId('book-version-2').getByText('当前发布', { exact: true }).waitFor();
  await admin.getByTestId('book-version-1').getByText('历史版本', { exact: true }).waitFor();

  await reader.reload();
  await reader.waitForFunction(() => document.querySelector('foliate-view')?.lastLocation?.cfi);
  await reader.locator('foliate-view').evaluate((view) => view.goTo(0));
  await reader.waitForFunction(() => document.querySelector('foliate-view')?.renderer.getContents().some(({ doc }) =>
    doc?.querySelector('.opening')?.textContent === '清晨的雾已经散了。'));
  const revised = await reader.locator('foliate-view').evaluate((view) => {
    const doc = view.renderer.getContents().find(({ doc }) => doc?.querySelector('.opening')).doc;
    const opening = doc.querySelector('.opening');
    return { weight: doc.defaultView.getComputedStyle(opening).fontWeight,
      toc: view.book.toc.map(({ label, href }) => [label, href]), illustration: doc.querySelector('img')?.getAttribute('src') };
  });
  assert.equal(revised.weight, '700');
  assert.deepEqual(revised.toc.map(([label]) => label), ['清晨站台', '来信']);
  assert.deepEqual(revised.toc.map(([, href]) => href), chapter.anchors);
  assert.match(revised.illustration, /^blob:/u);
  await reader.mouse.move(425, 672);
  const [revisedSpeech] = await Promise.all([
    reader.waitForResponse((response) => response.url() === `${api}/api/tts/speak` && response.request().method() === 'POST' &&
      readAnchoredSpeech(db, response.request().postDataJSON()).includes('清晨的雾已经散了')),
    reader.getByRole('button', { name: 'Speak', exact: true }).click(),
  ]);
  assert.equal(revisedSpeech.status(), 200);
  assert.match(revisedSpeech.request().postDataJSON().content_version, /^v2:/u);

  await reader.reload();
  await reader.waitForFunction(() => document.querySelector('foliate-view')?.lastLocation?.cfi);
  await reader.locator('foliate-view').evaluate((view) => view.goTo(0));
  const v2Progress = reader.waitForResponse((response) => response.url().endsWith('/progress') && response.status() === 200 &&
    response.request().method() === 'PUT' && response.request().postDataJSON().chapter === 2);
  await reader.locator('foliate-view').evaluate((view) => view.goTo(1));
  assert.match((await v2Progress).request().postDataJSON().content_version, /^v2:/u);

  async function downloadVersion(row) {
    const downloaded = admin.waitForEvent('download');
    await row.getByRole('button', { name: '下载 EPUB', exact: true }).click();
    return readFile(await (await downloaded).path());
  }
  const versionOne = admin.getByTestId('book-version-1');
  const archivedBytes = await downloadVersion(versionOne);
  await versionOne.getByRole('button', { name: '回退此版本', exact: true }).click();
  await versionOne.getByRole('button', { name: '确认回退', exact: true }).click();
  const restoredVersion = admin.getByTestId('book-version-3');
  await restoredVersion.getByText('当前发布', { exact: true }).waitFor();
  await restoredVersion.getByText('回退自 v1', { exact: true }).waitFor();
  await admin.getByTestId('book-version-2').getByText('历史版本', { exact: true }).waitFor();
  assert.deepEqual(await downloadVersion(restoredVersion), archivedBytes, 'restoring reuses the verified historical EPUB');

  await reader.reload();
  await reader.waitForFunction(() => {
    const view = document.querySelector('foliate-view');
    return view?.lastLocation?.cfi && view.resolveCFI(view.lastLocation.cfi).index === 1;
  });
  await reader.locator('foliate-view').evaluate((view) => view.goTo(0));
  await reader.waitForFunction(() => document.querySelector('foliate-view')?.renderer.getContents().some(({ doc }) =>
    doc?.querySelector('.opening')?.textContent === '清晨的雾还没有散。'));
  const restored = await reader.locator('foliate-view').evaluate((view) => {
    const doc = view.renderer.getContents().find(({ doc }) => doc?.querySelector('.opening')).doc;
    return { toc: view.book.toc.map(({ label, href }) => [label, href]),
      illustration: doc.querySelector('img')?.getAttribute('src'),
      weight: doc.defaultView.getComputedStyle(doc.querySelector('.opening')).fontWeight };
  });
  assert.deepEqual(restored.toc, chapter.toc.map((label, index) => [label, chapter.anchors[index]]));
  assert.match(restored.illustration, /^blob:/u);
  assert.equal(restored.weight, '700');
  await reader.mouse.move(425, 672);
  const [restoredSpeech] = await Promise.all([
    reader.waitForResponse((response) => response.url() === `${api}/api/tts/speak` && response.request().method() === 'POST' &&
      readAnchoredSpeech(db, response.request().postDataJSON()).includes('清晨的雾还没有散')),
    reader.getByRole('button', { name: 'Speak', exact: true }).click(),
  ]);
  assert.equal(restoredSpeech.status(), 200);
  assert.match(restoredSpeech.request().postDataJSON().content_version, /^v3:/u);
  // One mixed selection, including a server rejection between two valid previews.
  await nav.getByRole('link', { name: '导入', exact: true }).click();
  await form.getByLabel('书籍文件').setInputFiles([
    { name: '混合导入.TXT', mimeType: 'text/plain', buffer: Buffer.from('第一章 启程\n清晨，列车出发了。') },
    { name: '无效文档.epub', mimeType: 'application/epub+zip', buffer: epubFixture({ fixedLayout: true }) },
    { name: '混合导入.Markdown', mimeType: 'text/markdown', buffer: Buffer.from('# 归途\n\n傍晚，列车回到了站台。') },
  ]);
  await upload();
  const item = (name) => form.getByRole('region', { name, exact: true });
  const txt = item('混合导入.TXT');
  const markdown = item('混合导入.Markdown');
  await item('无效文档.epub').getByRole('alert').filter({ hasText: '固定版式' }).waitFor();
  await markdown.getByRole('region', { name: '章节正文预览' }).getByText(/列车回到了站台/).waitFor();
  await txt.getByLabel('导入书名').fill('混合导入 · 启程');
  await markdown.getByLabel('导入书名').fill('混合导入 · 归途');
  await markdown.getByLabel('导入作者').fill('林舟');
  await txt.getByRole('button', { name: '加入批量确认' }).click();
  await markdown.getByRole('button', { name: '加入批量确认' }).click();
  const imported = () => db.prepare(`SELECT b.title, b.author, b.enabled, f.original_name FROM books b
    JOIN reading_files f ON f.book_id = b.id WHERE b.title LIKE '混合导入 · %' ORDER BY b.title`).all();
  assert.equal(imported().length, 0);
  await form.getByRole('button', { name: '确认批量入库（2 本）' }).click();
  await txt.getByRole('link', { name: '已入库 · 混合导入 · 启程' }).waitFor();
  await markdown.getByRole('link', { name: '已入库 · 混合导入 · 归途' }).waitFor();
  assert.deepEqual(imported().map((row) => [row.title, row.original_name, row.enabled]), [
    ['混合导入 · 启程', '混合导入.TXT', 0], ['混合导入 · 归途', '混合导入.Markdown', 0],
  ]);
  assert.equal(imported()[1].author, '林舟');
  assert.deepEqual([...origins].sort(), [api, shelf.origin].sort());
  assert.deepEqual(errors.filter((message) => !message.startsWith('Transition was aborted')), []);
  console.log('[epub] PASS: EPUB cleanup and restore, preserved reading progress, original resources and anchored speech');
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
  db.close();
  await rm(directory, { recursive: true, force: true });
}
