// Run in a separate process so package discovery and the generated web export refer to one snapshot.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { mkdtempSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { once } from 'node:events';

const work = process.cwd();
const { chromium } = createRequire(new URL('../../client/package.json', import.meta.url))('playwright');
const { startTestServer } = await import(pathToFileURL(join(work, 'server/test/helpers.ts')));
const { discoverPlugins } = await import(pathToFileURL(join(work, 'server/src/plugins/discovery.ts')));
const installed = discoverPlugins();
const ids = (process.env.PROBE_BROWSER_IDS ?? installed.map(plugin => plugin.id).join(',')).split(',').filter(Boolean);
const probes = installed.filter(plugin => ids.includes(plugin.id));
assert.deepEqual(probes.map(plugin => plugin.id), ids);
const [probe] = probes;
const mobile = probes.length === 2;
const web = spawn(process.execPath, [join(import.meta.dirname, '../../client/scripts/serve-reader.mjs')], {
  cwd: join(work, 'client'), env: { READEST_READER_PORT: '0' }, stdio: ['ignore', 'pipe', 'inherit'],
});
let app, browser;
try {
  const output = createInterface({ input: web.stdout });
  const [line] = await once(output, 'line', { signal: AbortSignal.timeout(10000) });
  const { origin } = new URL(line.split(' ').at(-1));
  app = await startTestServer({ PBS_PLUGINS: ids.join(','), PBS_CORS_ORIGINS: origin });
  browser = await chromium.launch({ channel: process.env.PBS_E2E_CHANNEL || 'chromium', args: ['--no-sandbox'] });
  const page = await browser.newPage(mobile ? {
    viewport: { width: 390, height: 760 }, isMobile: true, hasTouch: true,
  } : { viewport: { width: 1060, height: 720 } });
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(`${origin}/readest/`);
  const button = name => page.getByRole('button', { name, exact: true });
  await page.getByLabel('后台地址').fill(app.base);
  await button('保存').click();
  await page.getByLabel('用户名', { exact: true }).fill(app.config.adminUsername);
  await page.getByLabel('密码', { exact: true }).fill(app.config.adminPassword);
  await button('登录').click();
  const { title } = app.db.prepare('SELECT title FROM books WHERE enabled=1 LIMIT 1').get();
  const requests = [];
  page.on('request', req => {
    if (req.url().startsWith(`${app.base}/api/plugins`)) requests.push(req.url());
  });
  await page.getByRole('link', { name: title, exact: true }).click();
  await page.waitForFunction(() => document.querySelector('foliate-view')?.lastLocation?.cfi);
  // An empty registry skips discovery altogether.
  if (mobile) {
    const screenshots = mkdtempSync('/tmp/bookshelf-portability-mobile-');
    console.log('[portability] mobile screenshots:', screenshots);
    const screenshot = name => page.screenshot({ path: join(screenshots, `${name}.png`), animations: 'disabled' });
    const nav = page.locator('.pbs-reading-tools');
    const more = nav.locator('.pbs-tool-more');
    const pluginButtons = nav.locator('.pbs-tool-plugin:visible');
    const collapsed = async (labels = ['目录', '人物', '配色', '排版', '听书', '更多']) => {
      await more.waitFor();
      await page.waitForFunction(expected => {
        const dock = document.querySelector('.pbs-reading-tools');
        const footer = dock?.closest('.footer-bar');
        if (!footer || getComputedStyle(footer).opacity !== '1') return false;
        const buttons = [...dock.querySelectorAll('button')].filter(button => button.getClientRects().length);
        return JSON.stringify(buttons.map(button => button.textContent.trim())) === JSON.stringify(expected) &&
          buttons.every(button => {
            const { top, bottom } = button.getBoundingClientRect();
            return top >= 0 && bottom <= window.innerHeight + 1;
          });
      }, labels);
      assert.deepEqual(await nav.locator('button:visible').allTextContents().then(texts => texts.map(text => text.trim())), labels);
      assert.equal(await pluginButtons.count(), 0);
      assert.equal(await more.getAttribute('aria-expanded'), 'false');
      // All six tools must fit inside the physical viewport, with no horizontal scroll.
      const bounds = await nav.locator('button:visible').evaluateAll(buttons => buttons.map(button => {
        const { left, right } = button.getBoundingClientRect();
        return { left, right };
      }));
      assert.ok(bounds.every(({ left, right }) => left >= -1 && right <= page.viewportSize().width + 1),
        `Mobile tool outside viewport: ${JSON.stringify(bounds)}`);
    };
    const expand = async () => {
      await more.tap();
      for (const plugin of probes) await nav.locator(`.pbs-tool-${plugin.id}`).waitFor();
      assert.equal(await pluginButtons.count(), probes.length);
      assert.deepEqual(await pluginButtons.evaluateAll(buttons => buttons.map(button => button.getAttribute('aria-label'))),
        probes.map(plugin => plugin.name));
      assert.ok(await more.getAttribute('aria-expanded') === 'true');
    };
    try {
      await nav.waitFor();
      const hidden = await nav.evaluate(dock => getComputedStyle(dock.closest('.footer-bar')).pointerEvents === 'none');
      if (hidden) await page.touchscreen.tap(195, 380);
      await collapsed();
      await screenshot('390-collapsed');
      await expand();
      await screenshot('390-expanded');
      for (const plugin of probes) {
        const tool = nav.locator(`.pbs-tool-${plugin.id}`);
        if (!await tool.isVisible()) await expand();
        await tool.tap();
        const dialog = page.locator(`[data-reader-plugin="${plugin.id}"]`);
        const panel = dialog.getByTestId('PORTABILITY_PANEL_8F6C');
        await panel.getByText(title, { exact: true }).waitFor();
        assert.ok(requests.some(url => url.startsWith(`${app.base}/api/plugins/${plugin.id}/books/`) && url.endsWith('/inspect')));
        await screenshot(`390-panel-${plugin.id}`);
        await dialog.getByRole('button', { name: `关闭${plugin.name}`, exact: true }).tap();
        await panel.waitFor({ state: 'detached' });
      }
      if (await more.getAttribute('aria-expanded') === 'true') await more.tap();
      await page.setViewportSize({ width: 320, height: 760 });
      const narrowLabels = ['目录', '人物', '排版', '听书', '更多'];
      await collapsed(narrowLabels);
      await screenshot('320-collapsed');
      await expand();
      const colorTool = nav.locator('.pbs-tool-color');
      await colorTool.waitFor();
      await screenshot('320-expanded');
      await colorTool.tap();
      const color = page.getByTestId('color-scheme-sheet');
      await color.waitFor();
      await screenshot('320-color');
      await color.getByRole('button', { name: '关闭', exact: true }).tap();
      await color.waitFor({ state: 'hidden' });
      await collapsed(narrowLabels);
      await screenshot('320-color-closed');
      assert.ok(requests.includes(`${app.base}/api/plugins`));
    } catch (error) {
      await screenshot('failure').catch(() => {});
      throw error;
    }
  } else if (!probe) {
    await page.mouse.move(530, 712);
    assert.equal(await page.locator('.pbs-tool-plugin').count(), 0);
    assert.deepEqual(requests, []);
  } else {
    const panel = page.getByTestId('PORTABILITY_PANEL_8F6C');
    const open = async () => {
      await page.mouse.move(530, 712);
      await page.locator('.pbs-tool-plugin:visible').first().click();
      await panel.getByText(title, { exact: true }).waitFor();
    };
    await open();
    assert.ok(requests.includes(`${app.base}/api/plugins`));
    await panel.getByText('empty', { exact: true }).waitFor();
    await button('Save sample').click();
    await panel.getByText('saved', { exact: true }).waitFor();
    await button(`关闭${probe.name}`).click();
    await panel.waitFor({ state: 'detached' });
    await open();
    await panel.getByText('saved', { exact: true }).waitFor();
  }
  assert.deepEqual(errors, []);
  console.log('[portability] browser passed', ids.join(',') || 'empty');
} finally {
  web.kill();
  await browser?.close();
  await app?.close();
}
