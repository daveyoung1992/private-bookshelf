// Run in a separate process so package discovery and the generated web export refer to one snapshot.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { once } from 'node:events';

const work = process.cwd();
const { chromium } = createRequire(new URL('../../client/package.json', import.meta.url))('playwright');
const { startTestServer } = await import(pathToFileURL(join(work, 'server/test/helpers.ts')));
const { discoverPlugins } = await import(pathToFileURL(join(work, 'server/src/plugins/discovery.ts')));
const [probe] = discoverPlugins();
const web = spawn(process.execPath, [join(import.meta.dirname, '../../client/scripts/serve-reader.mjs')], {
  cwd: join(work, 'client'), env: { READEST_READER_PORT: '0' }, stdio: ['ignore', 'pipe', 'inherit'],
});
let app, browser;
try {
  const output = createInterface({ input: web.stdout });
  const [line] = await once(output, 'line', { signal: AbortSignal.timeout(10000) });
  const { origin } = new URL(line.split(' ').at(-1));
  app = await startTestServer({ PBS_PLUGINS: probe?.id ?? '', PBS_CORS_ORIGINS: origin });
  browser = await chromium.launch({ channel: process.env.PBS_E2E_CHANNEL || 'chromium', args: ['--no-sandbox'] });
  const page = await browser.newPage({ viewport: { width: 1060, height: 720 } });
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
  await page.mouse.move(530, 712);
  if (!probe) {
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
  console.log('[portability] browser passed', probe?.id ?? 'empty');
} finally {
  web.kill();
  await browser?.close();
  await app?.close();
}
