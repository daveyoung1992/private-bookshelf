// Disposable book and API. Chromium drives actual touch input, WebKit replays
// touch events for geometry/paint coverage (not a substitute for iOS UI).
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { createRequire } from 'node:module';
const { createCanvas, loadImage } = createRequire(new URL('../../../server/package.json', import.meta.url))('@napi-rs/canvas');
import { startTestServer } from '../../../server/test/helpers.ts';
import { createBook } from '../../../server/src/admin.ts';

const site = new URL('/readest/?selection=custom', process.env.PBS_READER_ORIGIN || 'http://127.0.0.1:3001');
const app = await startTestServer({ PBS_CORS_ORIGINS: site.origin });
try {
  const book = createBook(app.db, { title: '选区验收', author: '测试', language: 'zh', chapters: [
    { title: '初见', text: '白云飘过山谷，远处的船队驶向海港。\n'.repeat(80) },
  ] });
  const engine = process.env.PBS_E2E_ENGINE === 'webkit' ? webkit : chromium;
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, locale: 'zh-CN' });
    if (engine === webkit) await page.addInitScript(() => {
      Object.defineProperty(navigator, 'maxTouchPoints', { value: 5 });
      // Headless WebKit places the window offscreen but emits screenX in phone coordinates.
      if (window.screenX === -10000) Object.defineProperty(window, 'screenX', { value: 0 });
    });
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const button = name => page.getByRole('button', { name, exact: true });
    await page.goto(site.href);
    await page.getByLabel('后台地址').fill(app.base);
    await button('保存').click();
    await page.getByLabel('用户名', { exact: true }).fill('admin');
    await page.getByLabel('密码', { exact: true }).fill(app.config.adminPassword);
    await button('登录').click();
    await page.getByRole('link', { name: book.title, exact: true }).click();
    await page.waitForFunction(() => document.querySelector('foliate-view')?.lastLocation?.cfi);
    await page.getByText('自定义选词 · 翻页模式', { exact: true }).first().waitFor();
    const frames = page.frames().filter(f => f !== page.mainFrame());
    const hits = await Promise.all(frames.map(f => f.locator('p').filter({ hasText: '白云' }).first().isVisible()));
    const frame = frames[hits.indexOf(true)];
    assert.ok(frame);
    const paragraph = frame.locator('p').filter({ hasText: '白云' }).nth(2);
    await paragraph.waitFor();
    const box = await paragraph.boundingBox();
    const point = await paragraph.evaluate(el => {
      const doc = el.ownerDocument;
      const range = doc.createRange();
      const node = el.firstChild;
      const index = node.textContent.indexOf('山谷');
      range.setStart(node, index);
      range.setEnd(node, index + 1);
      const rect = range.getBoundingClientRect();
      const parent = el.getBoundingClientRect();
      return { x: rect.left + rect.width / 2 - parent.left, y: rect.top + rect.height / 2 - parent.top };
    });
    const x = box.x + point.x, y = box.y + point.y;
    const state = () => frame.evaluate(() => ({
      text: [...(CSS.highlights.get('pbs-touch-selection') ?? [])].map(r => r.toString()).join(''),
      native: getSelection().toString(),
    }));
    const cdp = engine === chromium ? await page.context().newCDPSession(page) : null;
    async function send(type, x, y) {
      if (cdp) return cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
      await paragraph.evaluate((el, { type, point }) => {
        const rect = el.getBoundingClientRect();
        const ev = new Event(type.toLowerCase(), { bubbles: true, cancelable: true });
        const touches = [{ identifier: 1, target: el, clientX: rect.left + point.x, clientY: rect.top + point.y }];
        Object.assign(ev, { touches: type === 'touchEnd' ? [] : touches, targetTouches: type === 'touchEnd' ? [] : touches, changedTouches: touches });
        el.dispatchEvent(ev);
      }, { type, point });
    }
    await frame.evaluate(() => {
      window.taps = 0;
      document.addEventListener('touchstart', e => { window.cancelled = e.defaultPrevented; }, { once: true });
      document.addEventListener('click', () => window.taps++);
    });
    // Check the actual pixels under the selected glyph, not just HighlightRegistry.
    const bluePixels = async () => {
      const image = await loadImage(await page.screenshot({ clip: {
        x: Math.floor(x) - 6, y: Math.floor(y) - 6, width: 12, height: 12,
      } }));
      const ctx = createCanvas(12, 12).getContext('2d');
      ctx.drawImage(image, 0, 0, 12, 12);
      const { data } = ctx.getImageData(0, 0, 12, 12);
      let blue = 0;
      for (let i = 0; i < data.length; i += 4) if (data[i + 2] - data[i] > 24) blue++;
      return blue;
    };
    assert.equal(await bluePixels(), 0);
    await send('touchStart', x, y);
    assert.equal(await frame.evaluate(() => window.cancelled), true);
    await page.waitForTimeout(650);
    const initial = await state();
    assert.equal(initial.native, '');
    assert.match(initial.text, /山/);
    await send('touchEnd', x, y);
    const menu = page.locator('.selection-buttons');
    await menu.waitFor();
    const handles = page.locator('.cursor-grab.touch-none');
    await handles.nth(1).waitFor();
    assert.ok(await bluePixels() > 40, 'selected text must have a visible blue background');
    if (cdp) {
      for (const [i, dx] of [[1, 55], [0, -42]]) {
        const before = await state();
        const h = await handles.nth(i).boundingBox();
        const cx = h.x + h.width / 2, cy = h.y + h.height / 2;
        await send('touchStart', cx, cy);
        await send('touchMove', cx + dx, cy);
        await send('touchEnd', cx + dx, cy);
        await menu.waitFor();
        const after = await state();
        assert.equal(after.native, '');
        assert.ok(after.text.length > before.text.length, JSON.stringify({ before, after }));
      }
      assert.equal(await frame.evaluate(() => window.taps), 0);
      await page.touchscreen.tap(180, 570);
      await frame.waitForFunction(() => window.taps === 1);
      await menu.waitFor({ state: 'hidden' });
      assert.deepEqual(await state(), { native: '', text: '' });
      assert.equal(await bluePixels(), 0);
      const location = () => page.evaluate(() => document.querySelector('foliate-view').lastLocation.cfi);
      const original = await location();
      await send('touchStart', x, y);
      await page.waitForTimeout(600);
      await send('touchMove', x + 90, y);
      await send('touchEnd', x + 90, y);
      await menu.waitFor();
      await page.waitForTimeout(400);
      const extended = await state();
      assert.equal(extended.native, '');
      assert.ok(extended.text.length > initial.text.length && extended.text.startsWith(initial.text));
      assert.equal(await location(), original);
    }
    await page.goto(new URL('?selection=native', site).href);
    await page.getByRole('link', { name: book.title, exact: true }).click();
    await page.waitForFunction(() => document.querySelector('foliate-view')?.lastLocation?.cfi);
    assert.equal(await page.evaluate(() => sessionStorage.getItem('pbs-touch-selection')), null);
    for (const f of page.frames().filter(f => f !== page.mainFrame())) {
      assert.equal(await f.evaluate(() => Array.from(document.querySelectorAll('style'))
        .some(el => el.textContent.includes('::highlight(pbs-touch-selection)'))), false);
    }
    // Enter without the experiment flag, then switch the mounted chapter in place.
    const liveFrames = page.frames().filter(f => f !== page.mainFrame());
    const liveHits = await Promise.all(liveFrames.map(f => f.locator('p').filter({ hasText: '白云' }).first().isVisible()));
    const liveFrame = liveFrames[liveHits.indexOf(true)];
    assert.ok(liveFrame);
    const reveal = async name => {
      if (!await button(name).isVisible()) await page.touchscreen.tap(195, 420);
      await button(name).waitFor();
    };
    await reveal('原生选词');
    await button('原生选词').tap();
    await reveal('自定义选词');
    assert.equal(await button('自定义选词').getAttribute('aria-pressed'), 'true');
    await liveFrame.evaluate(simulateChange => {
      const range = document.createRange();
      range.selectNodeContents(document.querySelector('p'));
      getSelection().removeAllRanges();
      getSelection().addRange(range);
      // WebKit does not notify for script-created, non-rendered selections on user-select:none.
      if (simulateChange) document.dispatchEvent(new Event('selectionchange'));
    }, engine === webkit);
    await liveFrame.waitForFunction(() => getSelection().isCollapsed);
    await button('自定义选词').tap();
    await reveal('原生选词');
    assert.equal(await liveFrame.evaluate(() => Array.from(document.querySelectorAll('style'))
      .some(el => el.textContent.includes('::highlight(pbs-touch-selection)'))), false);
    assert.deepEqual(errors, []);
    console.log(engine.name(), 'custom selection passed');
  } finally { await browser.close(); }
} finally { await app.close(); }
