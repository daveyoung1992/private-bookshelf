// Mobile task history (docs/mobile-ui-plan.md M2): continuous batches, filters,
// tail retry and restored positions after page and system back. Also covers creation sources (13–15).
// Start the private static export with `pnpm start` from client/ before this test.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../../../server/src/app.ts';
import { createBook, createUser, parseUserInput } from '../../../server/src/admin.ts';
import { createCategory, createBookGroup } from '../../../server/src/library.ts';
import { launchBrowser } from './_launch.mjs';

const shelf = new URL('/readest/', process.env.PBS_READER_ORIGIN || 'http://127.0.0.1:3001');
const directory = await mkdtemp(join(tmpdir(), 'pbs-admin-tasks-'));
const { server, db } = createApp({ PBS_ADMIN_PASSWORD: randomUUID(), PBS_DB_PATH: join(directory, 'books.db'), PBS_CORS_ORIGINS: shelf.origin, PBS_SOURCE_URL: 'https://example.org/source' });
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const api = `http://127.0.0.1:${server.address().port}`;
const passphrase = randomUUID();
createUser(db, parseUserInput({ username: 'task-admin', password: passphrase, role: 'admin', policy: 'all' }, true));

// Static history served through route interception: 80 failed cleanup previews
// followed by 20 finished imports, newest first. Every page holds 30 records.
const PAGE = 30;
const FAILED = 80;
const title = (n) => `移动端历史任务 ${n}${n % 3 === 0 ? ' · 章节与范围重新生成的长书名换行测试' : ''}`;
const records = Array.from({ length: 100 }, (_, n) => ({
  id: `audit:mobile-${n}`, category: n < FAILED ? 'cleanup' : 'import', operation: n < FAILED ? 'invalid_preview' : 'imported',
  format: n < FAILED ? 'txt' : 'epub', status: n < FAILED ? 'failed' : 'ready', book_id: null, book_title: title(n),
  content_version: null, updated_at: new Date(Date.UTC(2026, 0, 1) - n * 60_000).toISOString(), job_id: null,
}));
const reads = [];
for (let i = 1; i <= 41; i++) {
  createCategory(db, { name: `分类 ${i}` });
  createBookGroup(db, { name: `分组 ${i}` });
  createBook(db, { title: `分组选书 ${i}`, language: 'zh-CN', chapters: [{ title: '第一章', text: '测试文本。' }] });
}
const target = createBook(db, { title: '补齐测试书', chapters: ['引子', '末章'].map(title => ({ title, text: '测试文本。' })) });
const browser = await launchBrowser();
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, locale: 'zh-CN', hasTouch: true, isMobile: true });
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(base => localStorage.setItem('private-bookshelf:base-url', base), api);
  await page.goto(shelf.href);
  await page.getByLabel('用户名', { exact: true }).fill('task-admin');
  await page.getByLabel('密码', { exact: true }).fill(passphrase);
  await page.getByRole('button', { name: '登录', exact: true }).tap();
  await page.getByRole('link', { name: /后台管理/ }).first().click();
  await page.waitForURL(/admin.html/);
  let fail = true;
  await page.route('**/api/admin/tasks?view=history*', route => {
    const params = new URL(route.request().url()).searchParams;
    const offset = Number(params.get('offset'));
    const limit = Number(params.get('limit'));
    reads.push(offset);
    if (fail && offset > 0) return route.fulfill({ status: 503, json: { code: 'unavailable' } });
    const filtered = records.filter(task => !params.get('status') || params.get('status') === task.status);
    return route.fulfill({ json: { tasks: filtered.slice(offset, offset + limit), reading_file_queue: null,
      next_offset: offset + limit < filtered.length ? offset + limit : null } });
  });
  await page.getByRole('navigation', { name: '后台导航' }).getByText('任务', { exact: true }).click();
  await page.getByRole('tab', { name: '历史记录' }).tap();
  const status = page.getByLabel('任务状态', { exact: true });
  await status.selectOption('failed');
  const main = page.getByRole('main');
  const row = n => main.locator('li[data-index="' + n + '"] a').first();
  const end = () => main.evaluate(el => {
    el.dispatchEvent(new Event('touchstart', { bubbles: true }));
    el.scrollTop = el.scrollHeight;
  });
  await row(0).waitFor();
  assert.equal(await main.getByText('下一页', { exact: true }).count(), 0);
  const entries = await page.evaluate(() => history.length);
  await end();
  const retry = page.getByRole('button', { name: '重新读取' });
  await retry.waitFor();
  await row(28).waitFor();
  fail = false;
  await retry.click();
  await page.waitForFunction(() => document.querySelector('main').scrollHeight > 8500);
  assert.equal(reads.at(-1), PAGE - 1);
  for (const batch of [2, 3]) {
    await end();
    if (batch === 3) {
      // The third batch can still be in flight after the second detail returns.
      await page.waitForFunction(() => document.querySelector('main').scrollHeight > 11200);
      await end();
    }
    const index = batch === 2 ? 57 : 77;
    await row(index).waitFor();
    await page.setViewportSize({ width: 844, height: 390 });
    await row(index).waitFor();
    assert.equal(await main.getByText('下一页', { exact: true }).count(), 0);
    await page.setViewportSize({ width: 390, height: 844 });
    await row(index).waitFor();
    await row(index).evaluate(el => el.scrollIntoView({ block: 'center' }));
    await page.evaluate(n => new Promise(resolve => {
      let stable = 0;
      let last = Number.NaN;
      let frames = 0;
      const tick = () => {
        const el = document.querySelector('main li[data-index="' + n + '"] a');
        const y = el ? el.getBoundingClientRect().top : Number.NaN;
        stable = Number.isFinite(y) && Math.abs(y - last) < 0.5 ? stable + 1 : 0;
        last = y;
        if (stable >= 3 || ++frames >= 30) resolve();
        else requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    }), index);
    if (batch === 2) assert.equal(await page.evaluate(() => history.length), entries);
    // Locator.click() can auto-scroll a virtual row during its actionability
    // checks even after the test measures it. Drive a real pointer at the
    // already visible link instead and capture the actual trusted click anchor.
    // A wrong hit or layout shift between measurement and pointer/click is
    // itself a failure, not a reason to weaken the restoration assertion.
    const hit = await row(index).evaluate(link => {
      const rect = link.getBoundingClientRect();
      const x = rect.x + rect.width / 2;
      const y = rect.y + rect.height / 2;
      const events = {};
      window.__pbsHistoryPointer = events;
      for (const kind of ['pointerdown', 'click']) {
        document.addEventListener(kind, event => {
          const anchor = event.target.closest('a');
          events[kind] = {
            index: Number(anchor?.closest('li[data-index]')?.dataset.index),
            top: anchor?.getBoundingClientRect().top,
            href: anchor?.getAttribute('href'),
            trusted: event.isTrusted,
          };
        }, { capture: true, once: true });
      }
      return { x, y, top: rect.top, href: link.getAttribute('href'), hit: document.elementFromPoint(x, y)?.closest('a') === link };
    });
    assert.ok(hit.hit, 'history link center must be directly clickable');
    assert.equal(hit.href?.split('?')[0], `#tasks/detail/${encodeURIComponent(records[index].id)}`, 'history task identity before click');
    if (batch === 2) await page.mouse.click(hit.x, hit.y);
    else await page.touchscreen.tap(hit.x, hit.y);
    const events = await page.evaluate(() => window.__pbsHistoryPointer);
    for (const kind of ['pointerdown', 'click']) {
      assert.equal(events[kind]?.trusted, true, `expected actual ${kind}`);
      assert.equal(events[kind]?.index, index, `history ${kind} target`);
      assert.equal(events[kind]?.href, hit.href, `history ${kind} task identity`);
      assert.ok(Math.abs(events[kind].top - hit.top) < 4, `history moved before ${kind}: ${JSON.stringify({ hit, events })}`);
    }
    const top = events.click.top;
    const back = page.getByRole('navigation', { name: '任务导航' }).getByText('返回任务列表');
    await back.waitFor();
    assert.ok(page.url().includes('page=' + batch));
    await page.getByText(title(index), { exact: true }).first().waitFor();
    if (batch === 2) await back.click(); else await page.goBack();
    await page.waitForFunction(({ index, top, href }) => {
      const link = document.querySelector('main li[data-index="' + index + '"] a');
      return link && link.getAttribute('href') === href && Math.abs(link.getBoundingClientRect().top - top) < 4;
    }, { index, top, href: hit.href }, { timeout: 15000 }).catch(async error => {
      const state = await page.evaluate(idx => {
        const m = document.querySelector('main');
        const link = document.querySelector('main li[data-index="' + idx + '"] a');
        const items = [...document.querySelectorAll('main li[data-index]')].map(e => Number(e.dataset.index));
        return {
          url: location.href, scrollTop: m?.scrollTop, scrollHeight: m?.scrollHeight, clientHeight: m?.clientHeight,
          mainTop: m?.getBoundingClientRect().top ?? null, linkTop: link?.getBoundingClientRect().top ?? null, linkHref: link?.getAttribute('href') ?? null,
          items: [items[0], items.at(-1), items.length],
        };
      }, index);
      throw new Error(`restore position timed out (batch=${batch}, index=${index}, expectedTop=${top}, expectedHref=${hit.href}, reads=${JSON.stringify(reads)}): ${JSON.stringify(state)}`, { cause: error });
    });
    assert.equal(await status.inputValue(), 'failed');
  }
  await page.setViewportSize({ width: 320, height: 568 });
  const link = name => main.getByRole('link', { name, exact: true });
  const bookFilter = main.getByLabel('按书筛选', { exact: true });
  const [originId] = await bookFilter.selectOption({ label: '分组选书 1' });
  await status.selectOption('ready');
  const origin = page.url();
  const sourceQuery = new URLSearchParams(origin.split('?')[1]);
  assert.equal(sourceQuery.get('view'), 'history');
  assert.equal(sourceQuery.get('book'), originId);
  assert.equal(sourceQuery.get('status'), 'ready');
  const selected = main.getByRole('combobox', { name: '选择书籍', exact: true });
  const bounds = async locator => {
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    return locator.boundingBox();
  };
  const inView = async locator => {
    await locator.waitFor();
    return locator.evaluate(node => {
      const rect = node.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
      return rect.width > 0 && rect.height > 0 && node.contains(hit);
    });
  };
  const writes = [];
  await page.route('**/api/admin/ai/settings', route => route.fulfill({ json: { models: [{ enabled: true, active: true }] } }));
  await page.route('**/api/admin/ai/jobs', route => {
    if (route.request().method() !== 'POST') return route.continue();
    writes.push(route.request().postDataJSON());
    return route.fulfill({ status: 503, json: { code: 'unavailable' } });
  });
  const firstReady = main.locator('.pbs-task-history li a').first();
  await firstReady.waitFor();
  const analysis = link('章节分析');
  await analysis.scrollIntoViewIfNeeded();
  const before = await bounds(firstReady);
  await analysis.click();
  assert.equal(await selected.inputValue(), originId);
  await selected.selectOption(target.id);
  await main.getByRole('button', { name: '连续章节', exact: true }).tap();
  await main.getByRole('button', { name: /选择结束章节/ }).tap();
  await page.getByRole('dialog', { name: '选择结束章节' }).getByRole('button', { name: '末章' }).tap();
  await main.getByRole('button', { name: '下一步，核对范围' }).tap();
  await main.getByText('引子 至 末章', { exact: true }).waitFor();
  const submit = main.getByRole('button', { name: '确认分析 2 章' });
  await submit.dblclick();
  const check = link('查看本书进行中任务');
  await check.waitFor();
  assert.equal(await inView(check), true);
  assert.equal(await check.getAttribute('href'), '#tasks?view=active&book=' + target.id);
  assert.equal(await link('查看本书近期记录').getAttribute('href'), '#tasks?view=history&book=' + target.id);
  assert.equal(await submit.count(), 0);
  assert.equal(writes.length, 1);
  const { request_id, ...input } = writes[0];
  assert.match(request_id, /^[\da-f-]{36}$/i);
  assert.deepEqual(input, { mode: 'missing', target: { book_id: target.id, analysis_base: `${target.contentVersion}:${target.contentHash}`,
    ranges: [{ start: 1, end: 2 }] } });
  await main.getByRole('button', { name: '用原请求核实' }).waitFor();
  await link('返回任务列表').click();
  await page.waitForURL(origin);
  await firstReady.waitFor();
  assert.equal(await bookFilter.inputValue(), originId);
  assert.equal(await status.inputValue(), 'ready');
  assert.ok(Math.abs((await bounds(firstReady)).y - before.y) < 4);
  await link('补齐章节音频').tap();
  assert.equal(await selected.inputValue(), originId);
  await page.goBack();
  await page.waitForURL(origin);
  await firstReady.waitFor();
  assert.equal(await status.inputValue(), 'ready');
  assert.equal(await bookFilter.inputValue(), originId);
  assert.equal(writes.length, 1);

  const library = page.getByRole('navigation', { name: '后台导航' }).getByText('书库', { exact: true });
  await library.tap();
  const librarySearch = main.getByRole('searchbox', { name: '搜索书库' });
  await librarySearch.fill(target.title);
  await main.getByRole('link', { name: target.title, exact: true }).click();
  const toggle = main.getByRole('button', { name: '任务与库存总览' });
  await toggle.tap();
  const fill = main.getByRole('region', { name: '任务与库存总览' }).getByRole('link', { name: '补齐章节音频' });
  await fill.evaluate(node => node.scrollIntoView({ block: 'center' }));
  const offset = (await bounds(fill)).y;
  const audio = `**/api/admin/tts/books/${target.id}`;
  await page.route(audio + '/cast', async route => {
    const response = await route.fetch();
    return route.fulfill({ response, json: { ...await response.json(), reason: null, cast_revision_id: 'test-cast', ready: true } });
  });
  await page.route(audio + '/audio?*', async route => {
    const response = await route.fetch();
    const data = await response.json();
    return route.fulfill({ response, json: { ...data, cast_revision_id: 'test-cast',
      chapters: data.chapters.map(chapter => ({ ...chapter, status: 'complete' })) } });
  });
  const audioWrites = [];
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/admin/tts/audio-jobs') audioWrites.push(request.method());
  });
  await fill.tap();
  assert.equal(await selected.inputValue(), target.id);
  await main.getByText('引子', { exact: true }).first().waitFor();
  await main.getByText('至 末章', { exact: true }).waitFor();
  await main.getByText(/无需补齐/).waitFor();
  assert.equal(await main.getByRole('button', { name: /确认补齐/ }).count(), 0);
  assert.deepEqual(audioWrites, []);
  await page.unroute(audio + '/audio?*');
  await page.goBack();
  await fill.waitFor();
  await page.waitForFunction(offset => {
    const entry = document.querySelector('main a[href^="#tasks/fill/"]');
    return entry === document.activeElement && Math.abs(entry.getBoundingClientRect().top - offset) < 4;
  }, offset);
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(await inView(fill), true);
  await library.tap();
  await librarySearch.clear();
  await page.getByRole('link', { name: '分类与分组', exact: true }).click();
  await page.getByRole('button', { name: '分类 1', exact: true }).waitFor();
  assert.equal(await main.getByText('下一页', { exact: true }).count(), 0);
  await end();
  await main.getByRole('link', { name: /^分组 / }).first().waitFor();
  await main.getByRole('link', { name: '新增分组', exact: true }).click();
  const picker = main.getByRole('region', { name: '组内书籍' });
  const search = picker.getByLabel('查找可选书籍');
  for (const title of ['分组选书 1', '分组选书 41']) {
    await search.fill(title);
    await picker.getByRole('checkbox', { name: new RegExp('^' + title + '(?:$|（| ·)') }).check();
  }
  await search.clear();
  await picker.getByLabel('仅显示已选').check();
  assert.equal(await picker.getByRole('checkbox', { name: /^分组选书 /, checked: true }).count(), 2);
  await picker.getByLabel('仅显示已选').uncheck();
  assert.equal(await main.getByText('下一页', { exact: true }).count(), 0);
  assert.equal(await picker.evaluate(el => [...el.querySelectorAll('*')].some(node =>
    node.clientHeight && node.scrollHeight > node.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(node).overflowY))), false);
  await end();
  await main.getByRole('button', { name: '保存分组' }).scrollIntoViewIfNeeded();
  assert.deepEqual(errors, []);
  console.log('[mobile-tasks] PASS: history, retry, rotation, creation sources, one analysis POST on 503, full audio and overview return');
} finally {
  await browser.close();
  server.close();
  db.close();
  await rm(directory, { recursive: true, force: true });
}
