// Run against the local reader export. The API, model endpoint and books are disposable.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createRequire } from 'node:module';
const { chromium } = createRequire(new URL('../../../../client/package.json', import.meta.url))('playwright');
import { auth, jsonBody, startTestServer } from '../../../test/helpers.ts';
import { createBook } from '../../../src/admin.ts';

const shelf = new URL('/readest/', process.env.PBS_READER_ORIGIN || 'http://127.0.0.1:3001');
const prompts = [];
const release = Promise.withResolvers();
const model = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  const { messages, stream } = JSON.parse(body);
  if (!stream) return res.writeHead(400).end();
  prompts.push(JSON.parse(messages.at(-1).content));
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write('data: {"choices":[{"delta":{"content":"星舟抵达"}}]}\n\n');
  await release.promise;
  res.end('data: {"choices":[{"delta":{"content":"月球。"}}]}\n\ndata: [DONE]\n\n');
});
model.listen(0, '127.0.0.1');
await once(model, 'listening');
const app = await startTestServer({ PBS_CORS_ORIGINS: shelf.origin, PBS_PLUGINS: 'ask-book',
  PBS_AI_ACCOUNTS: JSON.stringify([{ id: 'test', label: 'Test', local: true,
    base_url: `http://127.0.0.1:${model.address().port}/v1`, models: [{ id: 'chat', label: 'Chat', structured: true }] }]),
});
const browser = await chromium.launch({ channel: process.env.PBS_E2E_CHANNEL || 'chrome', args: ['--no-sandbox'] });
try {
  const book = createBook(app.db, { title: '问书验收', author: '本地测试', language: 'en', chapters: [
    { title: 'Launch', text: 'Starship departed at dawn.\n'.repeat(80) },
    { title: 'Arrival', text: '星舟最终抵达月球。' },
  ] });
  const admin = await app.login('admin', app.config.adminPassword);
  assert.equal((await app.request('/api/admin/ai/settings', auth(admin, jsonBody({
    account_id: 'test', model_id: 'chat',
  }, { method: 'PUT' })))).status, 200);
  for (const mobile of [false, true]) {
    const viewport = mobile ? { width: 375, height: 760 } : { width: 1060, height: 720 };
    const page = await browser.newPage({ locale: 'en-US', viewport, isMobile: mobile, hasTouch: mobile });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.setDefaultTimeout(12000);
    const button = name => page.getByRole('button', { name, exact: true });
    const custom = mobile && process.env.PBS_TEST_CUSTOM_SELECTION === '1';
    const touch = custom ? await page.context().newCDPSession(page) : null;
    await page.goto(custom ? `${shelf.href}?selection=custom` : shelf.href);
    await page.getByLabel('后台地址').fill(app.base);
    await button('保存').click();
    await page.getByLabel('用户名', { exact: true }).fill('admin');
    await page.getByLabel('密码', { exact: true }).fill(app.config.adminPassword);
    await button('登录').click();
    await page.getByRole('link', { name: book.title, exact: true }).click();
    await page.waitForFunction(() => document.querySelector('foliate-view')?.lastLocation?.cfi);
    const toolbar = page.locator('.pbs-tool-ask-book:visible').first();
    const panel = page.getByRole('dialog', { name: 'AI 问书' });
    const draftQuote = panel.locator('form blockquote');
    const menu = page.locator('.selection-buttons');
    const selectionButton = menu.getByRole('button', { name: 'AI 问书', exact: true });
    const activate = async element => mobile ? element.tap() : element.click();
    const closePanel = async () => {
      await button('关闭AI 问书').click();
      await panel.waitFor({ state: 'detached' });
    };
    const showToolbar = async () => {
      if (mobile) {
        await page.waitForTimeout(300); // Let the previous touch gesture and dialog focus restoration settle.
        if (await toolbar.evaluate(el => getComputedStyle(el.closest('.footer-bar')).pointerEvents === 'none')) {
          await page.touchscreen.tap(viewport.width / 2, viewport.height / 2);
        }
      } else await page.mouse.move(viewport.width / 2, viewport.height - 8);
      await page.waitForFunction(() => [...document.querySelectorAll('.footer-bar')].some(el => {
        const style = getComputedStyle(el);
        return style.pointerEvents === 'auto' && style.opacity === '1';
      }));
    };
    await toolbar.waitFor();
    await showToolbar();
    await activate(toolbar);
    const ask = async question => {
      await panel.getByLabel('问题', { exact: true }).fill(question);
      await button('发送问题').click();
    };
    if (!mobile) {
      await ask('结局如何？');
      await panel.getByText('星舟抵达', { exact: true }).waitFor();
      release.resolve();
      await panel.getByText('星舟抵达月球。', { exact: true }).waitFor();
      assert.match(prompts[0].正文片段, /星舟最终抵达月球/);
      assert.equal(prompts[0].读者选文, '');
    } else {
      await panel.getByText('星舟抵达月球。', { exact: true }).nth(3).waitFor();
      assert.ok(await panel.evaluate(el => el.scrollWidth <= el.clientWidth));
      assert.match(await panel.getByRole('log').innerText(), /Starship/);
    }
    await closePanel();
    const paragraphs = page.frames().filter(f => f !== page.mainFrame()).map(f => f.locator('p').filter({ hasText: 'Starship' }).first());
    const visible = await Promise.all(paragraphs.map(p => p.isVisible()));
    const paragraph = paragraphs[visible.indexOf(true)];
    assert.ok(paragraph);
    const selectWord = async word => {
      const offset = await paragraph.evaluate((el, word) => {
        const node = el.firstChild;
        const start = node.textContent.indexOf(word);
        const range = el.ownerDocument.createRange();
        range.setStart(node, start);
        range.setEnd(node, start + word.length);
        const rect = range.getBoundingClientRect();
        const parent = el.getBoundingClientRect();
        return { x: rect.x - parent.x + rect.width / 2, y: rect.y - parent.y + rect.height / 2 };
      }, word);
      if (mobile) {
        // The reader groups taps within 250ms into a single double-tap gesture.
        await page.waitForTimeout(300);
        const box = await paragraph.boundingBox();
        const x = box.x + offset.x, y = box.y + offset.y;
        if (touch) {
          await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
          await page.waitForTimeout(650);
          await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        } else {
          await page.touchscreen.tap(x, y);
          await page.touchscreen.tap(x, y);
        }
      } else await paragraph.dblclick({ position: offset });
      try {
        await selectionButton.waitFor();
      } catch (error) {
        console.error(`${mobile ? 'touch' : 'desktop'} selection ${word}:`, await paragraph.evaluate(el => ({
          selected: el.ownerDocument.getSelection()?.toString(), text: el.textContent, rect: el.getBoundingClientRect().toJSON(),
        })), offset);
        throw error;
      }
      assert.equal(await paragraph.evaluate(el => el.ownerDocument.getSelection()?.toString().trim()), custom ? '' : word);
      assert.equal(await selectionButton.innerText(), 'AI 问书');
      assert.ok(await selectionButton.evaluate(el => {
        const button = el.getBoundingClientRect();
        const bar = el.closest('.selection-buttons').getBoundingClientRect();
        return button.left >= bar.left && button.right <= bar.right;
      }));
      assert.equal(await menu.getByRole('button', { name: 'AI 提问', exact: true }).count(), 0);
    };
    const expectQuote = async word => {
      await draftQuote.waitFor();
      assert.equal(await draftQuote.innerText(), word);
      assert.equal(await panel.locator('form').getByText('选文引用').count(), 1);
    };
    const sendSelected = async (word, question) => {
      await expectQuote(word);
      const count = prompts.length;
      await ask(question);
      await panel.getByText('星舟抵达月球。', { exact: true }).nth(count).waitFor();
      await page.waitForFunction(() => document.querySelector('[role="log"]')?.getAttribute('aria-busy') === 'false');
      await panel.getByRole('log').locator('blockquote').filter({ hasText: word }).waitFor();
      await draftQuote.waitFor({ state: 'detached' });
      assert.equal(prompts.length, count + 1);
      assert.equal(prompts.at(-1).读者选文, word);
      await closePanel();
    };
    // Exercise the actual selection popup, then the ordinary reader toolbar.
    await selectWord('Starship');
    let quote = 'Starship';
    if (touch) {
      const handle = page.locator('.cursor-grab.touch-none').nth(1);
      const h = await handle.boundingBox();
      const x = h.x + h.width / 2, y = h.y + h.height / 2;
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
      await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + 55, y }] });
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await selectionButton.waitFor();
      quote = await paragraph.evaluate(el => [...el.ownerDocument.defaultView.CSS.highlights.get('pbs-touch-selection')][0].toString().trim());
      assert.match(quote, /^Starship d/);
    }
    await activate(selectionButton);
    await sendSelected(quote, '它去了哪里？');
    await showToolbar();
    await selectWord('departed');
    if (!mobile) await showToolbar();
    await activate(toolbar);
    await sendSelected('departed', '什么时候出发？');
    await showToolbar();
    await selectWord('dawn');
    await activate(selectionButton);
    await expectQuote('dawn');
    await button('移除选文').click();
    assert.equal(await draftQuote.count(), 0);
    const count = prompts.length;
    const noQuoteQuestion = mobile ? '手机不带选文的问题' : '桌面不带选文的问题';
    await ask(noQuoteQuestion);
    await panel.getByText('星舟抵达月球。', { exact: true }).nth(count).waitFor();
    await page.waitForFunction(() => document.querySelector('[role="log"]')?.getAttribute('aria-busy') === 'false');
    assert.equal(prompts.length, count + 1);
    assert.equal(prompts.at(-1).读者选文, '');
    await closePanel();
    await showToolbar();
    await activate(toolbar);
    try {
      await panel.getByRole('log').getByText(noQuoteQuestion, { exact: true }).waitFor();
    } catch (error) {
      console.error(`${mobile ? 'touch' : 'desktop'} reopen:`, await page.evaluate(() => ({
        dialog: document.querySelector('[data-reader-plugin]')?.innerText,
        footer: document.querySelector('.footer-bar')?.className,
        active: document.activeElement?.outerHTML.slice(0, 180),
      })));
      throw error;
    }
    assert.equal(await draftQuote.count(), 0);
    await closePanel();
    assert.deepEqual(errors, []);
    console.log(`ask-book: ${mobile ? 'touch' : 'desktop'} passed`);
    await page.close();
  }
  assert.equal(prompts.length, 7);
  console.log('ask-book: desktop and touch selection menu, toolbar quotes, removal, live answers and reopened history passed');
} finally {
  release.resolve();
  await browser.close();
  model.closeAllConnections();
  model.close();
  await app.close();
}
