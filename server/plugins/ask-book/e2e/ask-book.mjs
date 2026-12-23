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
  if (prompts.at(-1).问题 === '中途停止') {
    res.write('data: {"choices":[{"delta":{"content":"待停止的回答"}}]}\n\n');
    return; // Hold the stream open until the reader cancels it.
  }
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
    const touch = mobile ? await page.context().newCDPSession(page) : null;
    await page.goto(shelf.href);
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
    const input = panel.getByRole('textbox', { name: '问题' });
    const composer = panel.locator('form > div:has(textarea)');
    const send = button('发送问题');
    const measure = () => composer.evaluate(async el => {
      await Promise.allSettled(el.getAnimations({ subtree: true }).map(animation => animation.finished));
      const rect = el.getBoundingClientRect();
      const form = el.closest('form').getBoundingClientRect();
      const field = el.querySelector('textarea');
      return {
        height: rect.height, left: rect.left - form.left, right: form.right - rect.right,
        radius: parseFloat(getComputedStyle(el).borderTopLeftRadius),
        font: getComputedStyle(field).fontSize, align: getComputedStyle(field).textAlign,
        bottom: rect.bottom, textBottom: field.getBoundingClientRect().bottom,
        scrolls: field.scrollHeight > field.clientHeight && getComputedStyle(field).overflowY === 'auto',
      };
    });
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
    if (mobile) {
      assert.equal(await toolbar.innerText(), '问书');
      assert.ok(await toolbar.evaluate(el => {
        const row = [...el.parentElement.querySelectorAll('button')];
        const rect = node => node.getBoundingClientRect();
        return row.every(item => Math.abs(rect(item).width - rect(el).width) < 1 &&
          rect(item.querySelector('svg')).width === 23 && rect(item.querySelector('span')).top === rect(el.querySelector('span')).top);
      }), 'all six tool buttons must align');
    }
    await showToolbar();
    if (mobile) {
      const dock = page.locator('.pbs-reading-tools');
      const more = dock.getByRole('button', { name: '更多', exact: true });
      for (const [width, labels] of [[320, '目录 人物 排版 听书 更多'], [256, '目录 排版 听书 更多'], [210, '目录 听书 更多']]) {
        await page.setViewportSize({ width, height: viewport.height });
        await page.waitForFunction(text => [...document.querySelectorAll('.pbs-reading-tools button')]
          .map(item => item.textContent).join(' ') === text, labels);
        assert.ok(await dock.evaluate(el => el.scrollWidth <= el.clientWidth));
      }
      await page.setViewportSize({ width: 320, height: viewport.height });
      await dock.locator('.pbs-tool-people').waitFor();
      await more.tap();
      const options = dock.getByRole('group', { name: '更多工具' });
      await options.waitFor();
      assert.deepEqual(await options.locator('.pbs-dockbar-item').allTextContents(), ['配色', 'AI 问书']);
      await activate(toolbar);
      await panel.getByLabel('问题', { exact: true }).waitFor();
      await options.waitFor({ state: 'detached' });
      await closePanel();
      await page.setViewportSize(viewport);
      await toolbar.waitFor();
      await showToolbar();
    }
    await activate(toolbar);
    await input.waitFor();
    if (mobile) await page.setViewportSize({ ...viewport, width: 402 });
    assert.equal(await input.evaluate(el => document.activeElement === el), false);
    const capsule = await measure();
    assert.deepEqual([capsule.left, capsule.right, capsule.height, capsule.font, capsule.align], [19, 19, 46, '17px', 'center']);
    assert.ok(capsule.radius >= 23);
    assert.equal(await send.isVisible(), false);
    await activate(input);
    const expanded = await measure();
    assert.deepEqual([expanded.left, expanded.right, expanded.height, expanded.radius], [12, 12, 100, 24]);
    assert.ok(['left', 'start'].includes(expanded.align));
    await input.fill(' 　\n');
    assert.equal(await send.isVisible(), false);
    await input.fill('未发送的草稿');
    await input.dispatchEvent('keydown', { key: 'Enter', ctrlKey: true, isComposing: true });
    await input.blur();
    const draft = await measure();
    assert.equal(draft.height, expanded.height);
    assert.equal(await input.inputValue(), '未发送的草稿');
    const arrow = await send.boundingBox();
    const box = await composer.boundingBox();
    assert.deepEqual([arrow.width, arrow.height], [32, 32]);
    const visuals = await send.evaluate(el => {
      const style = getComputedStyle(el);
      const probe = document.createElement('span');
      probe.style.cssText = 'background-color:var(--pbs-chrome-accent);color:var(--pbs-chrome-on-accent)';
      el.append(probe);
      const themed = style.backgroundColor === getComputedStyle(probe).backgroundColor && style.color === getComputedStyle(probe).color;
      probe.remove();
      const panel = el.closest('[data-reader-plugin]').querySelector('header');
      return { themed, radius: getComputedStyle(panel.parentElement).borderTopLeftRadius };
    });
    assert.equal(visuals.themed, true);
    assert.equal(visuals.radius === '0px', mobile);
    assert.ok(arrow.y > draft.textBottom);
    assert.equal(box.x + box.width - arrow.x - arrow.width, 7);
    assert.equal(draft.bottom - arrow.y - arrow.height, 7);
    await input.fill('第一行\n第二行\n第三行');
    const lines = await measure();
    assert.ok(lines.height > draft.height && !lines.scrolls);
    await input.fill('自动换行'.repeat(300));
    const capped = await measure();
    assert.ok(capped.height > lines.height && capped.scrolls);
    await input.fill('自动换行'.repeat(450));
    assert.equal((await measure()).height, capped.height);
    await input.fill('');
    await input.blur();
    assert.equal((await measure()).height, capsule.height);
    if (mobile) await page.setViewportSize(viewport);
    const ask = async question => {
      await input.fill(question);
      await send.click();
    };
    if (!mobile) {
      await ask('结局如何？');
      await panel.getByText('星舟抵达', { exact: true }).waitFor();
      await button('停止回答').waitFor();
      assert.equal(await send.isVisible(), false);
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
      if (touch) {
        const box = await paragraph.boundingBox();
        const x = box.x + offset.x, y = box.y + offset.y;
        await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
        await page.waitForTimeout(650);
        await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      } else await paragraph.dblclick({ position: offset });
      try {
        await selectionButton.waitFor();
      } catch (error) {
        console.error(`${mobile ? 'touch' : 'desktop'} selection ${word}:`, await paragraph.evaluate(el => ({
          selected: el.ownerDocument.getSelection()?.toString(), text: el.textContent, rect: el.getBoundingClientRect().toJSON(),
        })), offset);
        throw error;
      }
      assert.equal(await paragraph.evaluate(el => el.ownerDocument.getSelection()?.toString().trim()), mobile ? '' : word);
      assert.equal(await selectionButton.innerText(), '');
      assert.equal(await selectionButton.locator('svg').count(), 1);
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
      await page.waitForFunction(expected => {
        const normalize = (value) => value.replace(/\s+/gu, ' ').trim();
        const target = normalize(expected);
        return [...document.querySelectorAll('[role="log"] blockquote')]
          .some(element => normalize(element.textContent ?? '') === target);
      }, word);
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
      // The touch selection commits through the iframe event queue. Let the
      // selection popup observe the committed range before opening the panel.
      await page.waitForTimeout(250);
      quote = await paragraph.evaluate(el => [...el.ownerDocument.defaultView.CSS.highlights.get('pbs-touch-selection')][0].toString().trim());
      assert.match(quote, /^Starship d/);
    }
    // The selection menu button is already the committed selection action. A
    // second synthetic touch from locator.tap() can clear the custom range on
    // slow mobile runners, so dispatch the button click without another touch.
    await selectionButton.click();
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
    if (mobile) {
      const safeArea = await page.addStyleTag({ content: ':root { --safe-area-inset-bottom: 34px }' });
      assert.equal((await measure()).bottom, viewport.height - 34);
      await input.fill('键盘弹出后仍然可以编辑\n'.repeat(60));
      await page.evaluate(() => {
        Object.defineProperty(visualViewport, 'height', { configurable: true, value: 320 });
        Object.defineProperty(visualViewport, 'offsetTop', { configurable: true, value: 38 });
        visualViewport.dispatchEvent(new Event('resize'));
      });
      const compact = await measure();
      assert.ok(compact.scrolls && compact.height < capped.height);
      assert.equal(compact.bottom, 38 + 320 - 12);
      const quoteBox = await draftQuote.boundingBox();
      assert.ok(quoteBox.y >= 38 && quoteBox.y + quoteBox.height <= compact.bottom - compact.height);
      await page.evaluate(() => {
        delete visualViewport.height;
        delete visualViewport.offsetTop;
        visualViewport.dispatchEvent(new Event('resize'));
      });
      assert.equal((await measure()).bottom, viewport.height - 34);
      await safeArea.evaluate(el => el.remove());
      await input.fill('');
    }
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
    if (mobile) {
      await ask('中途停止');
      await panel.getByText('待停止的回答', { exact: true }).waitFor();
      await activate(button('停止回答'));
      await send.waitFor();
      assert.equal(await input.inputValue(), '中途停止');
      assert.equal(await panel.getByText('待停止的回答').count(), 0);
      assert.equal(await panel.getByRole('alert').count(), 0);
    }
    await closePanel();
    if (!mobile) {
      await showToolbar();
      await paragraph.evaluate(el => el.ownerDocument.getSelection().selectAllChildren(el.ownerDocument.body));
      await activate(toolbar);
      await draftQuote.waitFor();
      await input.fill('长问题'.repeat(500));
      const withQuote = await measure();
      assert.ok(withQuote.scrolls);
      assert.ok(await draftQuote.evaluate(el => el.scrollHeight > el.clientHeight && el.clientHeight > 0));
      const quoteBox = await draftQuote.boundingBox();
      assert.ok(quoteBox.y + quoteBox.height <= withQuote.bottom - withQuote.height);
      await closePanel();
    }
    assert.deepEqual(errors, []);
    console.log(`ask-book: ${mobile ? 'touch' : 'desktop'} passed`);
    await page.close();
  }
  assert.equal(prompts.length, 8);
  assert.equal(prompts.at(-1).问题, '中途停止');
  console.log('ask-book: desktop and touch selection menu, toolbar quotes, removal, live answers and reopened history passed');
} finally {
  release.resolve();
  await browser.close();
  model.closeAllConnections();
  model.close();
  await app.close();
}
