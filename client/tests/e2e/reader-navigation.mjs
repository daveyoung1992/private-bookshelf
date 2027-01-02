// Reader tool history, including mobile touch (where tapping a button need not focus it).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { webkit } from 'playwright';
import { createApp } from '../../../server/src/app.ts';
import { createBook, createUser, parseUserInput } from '../../../server/src/admin.ts';
import { seedCharacterBook } from '../../../server/test/reader-characters-fixture.ts';
import { launchBrowser } from './_launch.mjs';
import voices from './mock-voices.json' with { type: 'json' };

const shelf = new URL('/readest/', process.env.PBS_READER_ORIGIN || 'http://127.0.0.1:3001');
const { server, db } = createApp({ PBS_DB_PATH: ':memory:', PBS_TTS_ACCOUNTS: JSON.stringify(voices), PBS_CORS_ORIGINS: shelf.origin });
const book = seedCharacterBook(db, true);
const long = createBook(db, { title: '沿海岸线漫游的旅人和灯塔守望者的最后一封长信', author: '测试作者', language: 'zh-CN',
  chapters: Array.from({ length: 65 }, (_, i) => ({ title: `第${i + 1}章 远处的灯塔与海边的守望者`, text: '灯塔上的灯光在海面上闪烁。\n'.repeat(40) })) });
for (let i = 0; i < 12; i++) createBook(db, { title: `小镇笔记 ${i}`, chapters: [{ title: '序', text: '试读。' }] });
const secret = randomUUID();

server.listen(0, '127.0.0.1');
await once(server, 'listening');
const api = `http://127.0.0.1:${server.address().port}`;
const browser = process.env.PBS_E2E_ENGINE === 'webkit' ? await webkit.launch() : await launchBrowser();

async function check(width, path) {
  const mobile = path !== 'desktop-tools';
  const height = mobile ? (width === 320 ? 568 : 844) : 800;
  const username = `reader-${path}-${width}`;
  createUser(db, parseUserInput({ username, password: secret, access_scope: 'all' }, true));
  const page = await browser.newPage({ viewport: { width, height }, locale: 'zh-CN', isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block' });
  page.setDefaultTimeout(10000);
  const errors = [];
  let speaks = 0;
  page.on('pageerror', error => {
    if (process.env.PBS_E2E_ENGINE === 'webkit' && /\/api\/books\/[^/]+\/chapters due to access control checks\.$/.test(error.message)) return;
    errors.push(error.message);
  });
  page.on('request', request => {
    if (request.method() === 'POST' && request.url().endsWith('/tts/speak')) speaks++;
  });
  await page.addInitScript(base => localStorage.setItem('private-bookshelf:base-url', base), api);
  const role = (type, name) => page.getByRole(type, { name, exact: typeof name === 'string' });
  const button = name => role('button', name);
  const hidden = target => target.waitFor({ state: 'hidden' });
  const tap = name => mobile ? button(name).tap() : button(name).click();
  const back = () => page.goBack();
  const escape = () => page.keyboard.press('Escape');
  // macOS WebKit uses Option-Tab for links and buttons with full keyboard access off.
  const next = () => page.keyboard.press(process.env.PBS_E2E_ENGINE === 'webkit' ? 'Alt+Tab' : 'Tab');
  const cover = role('link', `查看《${book.title}》详情`);
  const detail = page.getByTestId('shelf-book-detail');
  const dock = page.getByTestId('pbs-dockbar');
  const people = page.getByTestId('reader-characters');
  const character = button('为林小满换音色');
  const filter = role('combobox', '性别');
  const option = role('option', /晓伊/);
  const voice = button('语音');
  const tools = page.locator('.pbs-reading-tools');
  const tool = id => tools.locator(`.pbs-tool-${id}`);
  const current = () => page.locator('foliate-view').evaluate(view => [view.lastLocation.cfi, navigator.mediaSession?.playbackState]);
  const checkHit = async (target, focus = true) => {
    await target.waitFor();
    if (focus) await page.waitForFunction(el => el === document.activeElement, await target.elementHandle(), { timeout: 2500 }).catch(async () => {
      const actual = await page.evaluate(() => document.activeElement?.className || document.activeElement?.tagName);
      throw new Error(`Expected focus on ${target}, found ${actual}`);
    });
    await target.evaluate(el => Promise.all(el.closest('.footer-bar')?.getAnimations().map(animation => animation.finished) ?? []));
    const bounds = await target.evaluate(el => {
      const { x, y, width, height } = el.getBoundingClientRect();
      return { y, height, hit: y >= 0 && y + height <= innerHeight + 1 && el.contains(document.elementFromPoint(x + width / 2, y + height / 2)) };
    });
    assert.ok(bounds.hit, `${target} ${JSON.stringify(bounds)}`);
    return bounds.y;
  };
  const choose = async (open, cancel, source) => {
    await open.tap();
    const search = role('combobox', '搜索音色、语言或供应商');
    await search.fill('晓');
    await page.getByText(/找到 \d+ 个音色/).waitFor();
    await option.tap();
    await tap('筛选');
    await filter.selectOption({ label: '女声' });
    const before = speaks;
    await back();
    await hidden(filter);
    assert.equal(await search.inputValue(), '晓');
    assert.equal(await option.getAttribute('aria-selected'), 'true');
    await checkHit(button('筛选'));
    await page.goForward();
    await filter.waitFor();
    assert.equal(await filter.inputValue(), '');
    await escape();
    await hidden(filter);
    await tap('筛选');
    await tap('取消筛选');
    await hidden(filter);
    await back();
    await hidden(search);
    await checkHit(open);
    assert.equal(await source.isVisible(), true);
    assert.equal(speaks, before);
    await page.goForward();
    await search.waitFor();
    await page.goForward();
    await filter.waitFor();
    await escape();
    await hidden(filter);
    await escape();
    await hidden(search);
    await checkHit(open);
    await open.tap();
    await cancel.tap();
    await checkHit(open);
  };
  try {
    await page.goto(shelf.href);
    await page.getByLabel('用户名', { exact: true }).fill(username);
    await page.getByLabel('密码', { exact: true }).fill(secret);
    await tap('登录');
    await cover.waitFor();
    if (path === 'detail') {
      await role('searchbox', '搜索书籍').fill('小镇');
      await cover.evaluate(el => el.scrollIntoView({ block: 'center' }));
      const top = await checkHit(cover, false);
      await cover.tap();
      await detail.getByRole('heading', { name: book.title }).waitFor();
      const peopleTool = dock.getByRole('button', { name: '人物' });
      await peopleTool.tap();
      await character.waitFor();
      await back();
      await hidden(people);
      assert.equal(new URL(page.url()).hash, `#book/${book.id}`);
      await checkHit(peopleTool);
      await back();
      await cover.waitFor();
      assert.equal(new URL(page.url()).hash, '');
      assert.ok(Math.abs(await checkHit(cover) - top) <= 2);
      await next();
      await checkHit(role('link', book.title));
      await page.goForward();
      await peopleTool.waitFor();
      await page.goForward();
      await character.waitFor();
      await choose(character, button('取消'), people);
      assert.equal(await character.innerText(), '换音色');
      await page.evaluate(() => history.go(-2));
      await checkHit(cover);
      assert.equal(await detail.count(), 0);
      await cover.tap();
      await page.getByTestId('shelf-book-people').getByRole('button').tap();
      await tap('返回详情');
      await checkHit(page.getByTestId('shelf-book-people').getByRole('button'));
      await role('link', '返回书架').tap();
      await checkHit(cover);
      await page.goto(`${shelf.href}#book/${book.id}`);
      await page.reload();
      await detail.getByRole('heading', { name: book.title }).waitFor();
      await role('link', '返回书架').tap();
      await cover.waitFor();
      assert.equal(new URL(page.url()).hash, '');
      assert.equal(speaks, 0);
    } else if (path === 'tools') {
      await role('link', book.title).tap();
      await page.waitForFunction(() => document.querySelector('foliate-view')?.lastLocation?.cfi);
      await tools.waitFor({ state: 'attached' });
      const toolsVisible = (timeout = 1500) => page.waitForFunction(() => {
        const bar = document.querySelector('.pbs-reading-tools');
        return bar && !bar.closest('[inert]') && bar.getBoundingClientRect().bottom <= innerHeight + 1;
      }, undefined, { timeout }).then(() => true, () => false);
      for (let attempt = 0; attempt < 3; attempt++) {
        if (await toolsVisible(attempt === 0 ? 800 : 1500)) break;
        if (process.env.PBS_E2E_ENGINE === 'webkit') {
          if (attempt === 0) await page.mouse.click(width / 2, height / 2);
          else await page.locator('.sectioninfo').first().click({ force: true });
        } else {
          await page.touchscreen.tap(width / 2, height / 2);
        }
      }
      await page.waitForFunction(() => {
        const bar = document.querySelector('.pbs-reading-tools');
        return bar && !bar.closest('[inert]') && bar.getBoundingClientRect().bottom <= innerHeight + 1;
      });
      await checkHit(tool('toc'), false);
      const position = await current();
      for (const [id, panel, close, following] of [
        ['toc', button('关闭目录'), button('关闭目录'), 'people'],
        ['people', people, button('返回阅读'), 'color'],
        ['color', role('dialog', '配色'), role('dialog', '配色').getByRole('button', { name: '关闭' }), 'font'],
      ]) {
        await tool(id).tap();
        await panel.waitFor();
        await back();
        await hidden(panel);
        assert.match(page.url(), /reader\.html\?book=/);
        await checkHit(tool(id));
        assert.deepEqual(await current(), position);
        await next();
        await checkHit(tool(following));
        await page.goForward();
        await panel.waitFor();
        await close.tap();
        await hidden(panel);
        await checkHit(tool(id));
        assert.deepEqual(await current(), position);
      }
      await tool('font').tap();
      await tap('进阶排版');
      await button('更多设置').waitFor();
      await back();
      await hidden(button('更多设置'));
      await checkHit(button('进阶排版'));
      await page.goForward();
      await tap('更多设置');
      const settings = page.locator('dialog[open]').last();
      await settings.waitFor();
      await back();
      await hidden(settings);
      await button('更多设置').waitFor();
      await escape();
      await hidden(button('更多设置'));
      await checkHit(button('进阶排版'));
      await escape();
      await hidden(button('进阶排版'));
      await checkHit(tool('font'));
      await tool('font').tap();
      await tap('进阶排版');
      await button('更多设置').waitFor();
      await tool('toc').tap();
      await button('关闭目录').waitFor();
      await back();
      await hidden(button('关闭目录'));
      await checkHit(tool('toc'));
      await hidden(button('进阶排版'));
      assert.deepEqual(await current(), position);
      await back();
      await cover.waitFor();
      assert.equal(speaks, 0);
    } else if (path === 'desktop-tools') {
      const reader = page.locator('foliate-view');
      const nextChapter = page.getByRole('contentinfo', { name: '底部栏' }).getByTitle('下一章', { exact: true });
      const prevChapter = page.getByRole('contentinfo', { name: '底部栏' }).getByTitle('上一章', { exact: true });
      const waitForChapter = ordinal => page.waitForFunction(expected => {
        const view = document.querySelector('foliate-view');
        return view?.lastLocation?.cfi && view.resolveCFI(view.lastLocation.cfi).index + 1 === expected;
      }, ordinal);
      const expectPeople = async (ordinal, name) => {
        await people.getByText(`第 ${ordinal} 章`, { exact: true }).waitFor();
        await people.getByRole('button', { name: `为${name}换音色`, exact: true }).waitFor();
      };
      await role('link', book.title).click();
      await waitForChapter(1);
      await page.mouse.move(width / 2, height - 10);
      await button('人物').click();
      await expectPeople(1, '林小满');
      await page.mouse.move(width / 2, height / 2);
      await checkHit(nextChapter, false);
      await nextChapter.click();
      await waitForChapter(2);
      await expectPeople(2, '阿婆');
      assert.equal(await people.getByText('第 1 章', { exact: true }).count(), 0);

      const chapterTwo = await reader.evaluate(view => view.lastLocation.cfi);
      await back();
      await hidden(people);
      await page.goForward();
      await expectPeople(2, '阿婆');
      assert.equal(await reader.evaluate(view => view.lastLocation.cfi), chapterTwo);

      await checkHit(prevChapter, false);
      await prevChapter.click();
      await waitForChapter(1);
      await expectPeople(1, '林小满');
      await button('返回阅读').click();
      await hidden(people);
      await checkHit(button('人物'));
      assert.equal(speaks, 0);
    } else {
      await role('link', `听《${long.title}》`).tap();
      await tap('播放');
      await page.waitForFunction(() => navigator.mediaSession?.playbackState === 'playing');
      await page.getByText('正在朗读', { exact: true }).first().waitFor();
      await tap('暂停');
      await page.waitForFunction(() => navigator.mediaSession?.playbackState === 'paused');
      await checkHit(voice, false);
      await choose(voice, button('返回'), button('播放'));
      await voice.tap();
      await option.tap();
      await tap('应用音色');
      await checkHit(voice);
      await page.setViewportSize({ width: 932, height: 430 });
      await page.addStyleTag({ content: 'html { font-size: 22px !important }' });
      await voice.evaluate(el => el.scrollIntoView({ block: 'nearest' }));
      await checkHit(voice);
      assert.equal(await page.evaluate(() => navigator.mediaSession.playbackState), 'paused');
      await back();
      await hidden(voice);
      assert.match(page.url(), /reader\.html\?book=/);
      await back();
      await cover.waitFor();
      await page.getByTestId('global-player').waitFor();
      assert.equal(await page.evaluate(() => navigator.mediaSession.playbackState), 'paused');
    }
    assert.deepEqual(errors, []);
    console.log(`[reader-navigation] PASS ${width} ${path}, speech POSTs ${speaks}`);
  } finally { await page.close(); }
}
try {
  const paths = process.argv.length > 2 ? process.argv.slice(2) : ['detail', 'tools', 'player'];
  if (process.argv.length <= 2 && process.env.PBS_E2E_ENGINE !== 'webkit') paths.push('desktop-tools');
  for (const path of paths) {
    for (const width of path === 'desktop-tools' ? [1280] : [320, 390]) await check(width, path);
  }
} finally {
  await browser.close();
  server.close();
  db.close();
}
