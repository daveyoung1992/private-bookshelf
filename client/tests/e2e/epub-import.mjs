// Run against the private static export with a local API and a generated EPUB fixture.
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
import { epubFixture } from '../../../server/test/epub-fixture.ts';
import { launchBrowser } from './_launch.mjs';
import { openBookAction, openBookImport } from './_admin-navigation.mjs';

const shelf = new URL('/readest/', process.env.PBS_READER_ORIGIN || 'http://127.0.0.1:3001');
const directory = await mkdtemp(join(tmpdir(), 'pbs-epub-e2e-'));
const { server, db } = createApp({ PBS_TTS_ACCOUNTS: JSON.stringify(mockVoices),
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
  await page.getByTestId('pbs-dockbar').waitFor();
  return page;
}

try {
  const admin = await login('admin', 'dev-admin-change-me', { width: 390, height: 844 }, 'zh-CN');
  await admin.getByRole('link', { name: '后台管理（书籍 / 用户）' }).click();
  await openBookImport(admin);
  const form = admin.getByRole('region', { name: '批量导入', exact: true });
  const item = (name) => form.getByRole('region', { name, exact: true });
  const epub = item('morning-station.epub');
  const putFile = (buffer) => form.getByLabel('书籍文件').setInputFiles({
    name: 'morning-station.epub', mimeType: 'application/epub+zip', buffer,
  });
  const upload = () => form.getByRole('button', { name: '上传并预览' }).click();
  await putFile(epubFixture({ fixedLayout: true }));
  await upload();
  await epub.getByRole('alert').filter({ hasText: '固定版式' }).waitFor();
  await epub.getByRole('button', { name: '移除文件', exact: true }).click();
  await epub.waitFor({ state: 'detached' });
  await putFile(epubFixture());
  await upload();
  await epub.getByRole('img', { name: 'EPUB 内嵌封面预览' }).waitFor();
  assert.equal(await epub.getByLabel('导入书名').inputValue(), '晨雾站台');
  assert.equal(await epub.getByLabel('导入作者').inputValue(), '沈青');
  await epub.getByLabel('目录与正文预览').selectOption('2');
  await epub.getByRole('region', { name: '章节正文预览' }).getByText(/他把信交给站长/).waitFor();
  assert.equal(await admin.evaluate(() => document.documentElement.scrollWidth), 390);
  await admin.screenshot({ path: '/tmp/pbs-epub-preview.png', fullPage: true });
  await epub.getByLabel('导入书名').fill(bookTitle);
  await epub.getByRole('button', { name: '确认入库', exact: true }).click();
  await admin.getByText(`《${bookTitle}》已入库`, { exact: true }).waitFor();
  await admin.getByRole('link', { name: '为这本书新建指定书单用户' }).click();
  await admin.getByLabel('账号名称', { exact: true }).fill(readerName);
  await admin.getByLabel('初始口令（至少 8 字符）', { exact: true }).fill(readerSecret);
  await admin.getByRole('button', { name: '保存成员', exact: true }).click();
  await admin.getByText('用户已创建。', { exact: true }).waitFor();
  await admin.getByRole('heading', { name: '编辑成员', exact: true }).waitFor();

  const reader = await login(readerName, readerSecret, { width: 850, height: 680 }, 'en-US');
  await reader.getByText('暂无可读书籍。', { exact: true }).waitFor();
  // New members have no grants, even when created from an import receipt.
  await admin.getByRole('button', { name: '直接授权 · 0 本' }).click();
  const grant = admin.getByRole('checkbox', { name: `${bookTitle} · 未上架` });
  assert.equal(await grant.isChecked(), false);
  await grant.check();
  await admin.getByRole('button', { name: '保存成员', exact: true }).click();
  await admin.getByText('保存成员成功。', { exact: true }).waitFor();
  await reader.reload();
  await reader.getByText('暂无可读书籍。', { exact: true }).waitFor();
  await openBookImport(admin);
  await admin.getByText(`《${bookTitle}》已入库`, { exact: true }).waitFor();
  await admin.getByRole('button', { name: '启用这本书', exact: true }).click();
  await admin.getByText('书籍已启用。', { exact: true }).waitFor();
  await reader.reload();
  const book = reader.getByRole('link', { name: bookTitle, exact: true });
  await book.waitFor();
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

  const progress = () => db.prepare(`SELECT p.chapter, p.position, p.cfi, p.revision, p.updated_at
    FROM user_progress p JOIN users u ON p.user_id = u.id WHERE u.username = ?`).get(readerName);
  const saved = reader.waitForResponse((response) => response.url().endsWith('/progress') && response.status() === 200 &&
    response.request().method() === 'PUT' && response.request().postDataJSON().chapter === 2);
  await reader.locator('foliate-view').evaluate((view) => view.goTo(1));
  assert.equal(Object.hasOwn((await saved).request().postDataJSON(), 'content_version'), false);
  assert.equal(progress().chapter, 2);

  const adminButton = (name) => admin.getByRole('button', { name, exact: true });
  async function downloadCurrent() {
    const [file] = await Promise.all([admin.waitForEvent('download'), adminButton('下载当前 EPUB').click()]);
    const zip = readEpubZip(await readFile(await file.path()));
    return zip.get('EPUB/chapter-1.xhtml').toString('utf8');
  }
  const visibleField = (name) => admin.getByLabel(name).filter({ visible: true });
  await openBookAction(admin, bookTitle, '更新正文');
  await adminButton('预览章节').click();
  await adminButton('新增规则').click();
  await visibleField('规则名称').last().fill('改写开头');
  await visibleField('查找文本').last().fill('站台\n清晨');
  await visibleField('替换文本').last().fill('晨雾');
  await visibleField('跨行匹配').last().check();
  await adminButton('试跑并更新对照').click();
  await admin.getByRole('alert').filter({ hasText: /替换不能跨段落、链接或排版标记/ }).waitFor();
  assert.ok(await adminButton('替换正文').isDisabled());
  await visibleField('跨行匹配').last().uncheck();
  await visibleField('查找文本').last().fill('雾还没有散');
  await visibleField('替换文本').last().fill('雾已经散了');
  await adminButton('新增规则').click();
  await visibleField('规则名称').last().fill('统一目录名称');
  await visibleField('查找文本').last().fill('站台');
  await visibleField('替换文本').last().fill('清晨站台');
  await visibleField('作用内容').last().selectOption('title');
  const trialPath = '**/api/admin/epub-imports/*/preview';
  const finishTrial = Promise.withResolvers();
  await admin.route(trialPath, async (route) => {
    await finishTrial.promise;
    await route.continue();
  }, { times: 1 });
  try {
    await Promise.all([admin.waitForRequest(trialPath), adminButton('试跑并更新对照').click()]);
    assert.match(await downloadCurrent(), /雾还没有散/u);
  } finally {
    finishTrial.resolve();
  }
  await admin.getByRole('region', { name: '清理前正文' }).getByText(/清晨的雾还没有散/).waitFor();
  await admin.getByRole('region', { name: '清理后正文' }).getByText(/清晨的雾已经散了/).waitFor();
  await admin.screenshot({ path: '/tmp/pbs-epub-cleanup-preview.png', fullPage: true });
  const progressPath = '**/api/me/books/*/progress';
  // Isolate writes by the content replacement from follow-up relocate events in the reader.
  await reader.route(progressPath, async (route) => {
    if (route.request().method() === 'PUT') await route.abort();
    else await route.continue();
  });
  const savedProgress = progress();
  const confirmPath = '**/api/admin/epub-imports/*/confirm';
  let committedStatus;
  let confirmationRequests = 0;
  admin.on('request', (request) => {
    if (request.method() === 'POST' && /\/api\/admin\/epub-imports\/[^/]+\/confirm$/.test(new URL(request.url()).pathname)) confirmationRequests++;
  });
  await admin.route(confirmPath, async (route) => {
    const response = await route.fetch();
    committedStatus = response.status();
    await route.abort('failed');
  }, { times: 1 });
  await adminButton('替换正文').click();
  await adminButton('确认替换正文').click();
  await admin.getByRole('alert').filter({ hasText: /尚未确认替换结果/ }).waitFor();
  assert.equal(committedStatus, 200);
  assert.ok(await adminButton('确认替换正文').isDisabled());
  assert.match(await downloadCurrent(), /雾已经散了/u);
  await openBookAction(admin, bookTitle, '更新正文');
  assert.match(await downloadCurrent(), /雾已经散了/u);
  assert.equal(confirmationRequests, 1, 'an unknown replacement result must not be resubmitted');
  assert.equal(db.prepare('SELECT content_version FROM books WHERE title = ?').get(bookTitle).content_version, 2);
  assert.deepEqual(progress(), savedProgress);
  await reader.unroute(progressPath);

  await reader.reload();
  await reader.waitForFunction(() => {
    const view = document.querySelector('foliate-view');
    return view?.lastLocation?.cfi && view.resolveCFI(view.lastLocation.cfi).index === 1;
  });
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
  assert.equal(Object.hasOwn((await v2Progress).request().postDataJSON(), 'content_version'), false);
  // One mixed selection, including a server rejection between two valid previews.
  await openBookImport(admin);
  await form.getByLabel('书籍文件').setInputFiles([
    { name: '混合导入.TXT', mimeType: 'text/plain', buffer: Buffer.from('第一章 启程\n清晨，列车出发了。') },
    { name: '无效文档.epub', mimeType: 'application/epub+zip', buffer: epubFixture({ fixedLayout: true }) },
    { name: '混合导入.Markdown', mimeType: 'text/markdown', buffer: Buffer.from('# 归途\n\n傍晚，列车回到了站台。') },
  ]);
  await upload();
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
  console.log('[epub] PASS: EPUB cleanup, current downloads, uncertain replacement recovery, preserved reading progress and anchored speech');
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
  db.close();
  await rm(directory, { recursive: true, force: true });
}
