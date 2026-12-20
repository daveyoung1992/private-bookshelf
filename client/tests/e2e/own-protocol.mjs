/**
 * End-to-end smoke test for the Private Bookshelf own protocol.
 *
 * Prerequisites (two local processes, no production services):
 *   1) cd server && PBS_CORS_ORIGINS=http://127.0.0.1:3001 \
 *        PBS_SOURCE_URL=https://example.org/private-bookshelf node src/main.ts
 *   2) cd client && corepack pnpm build && \
 *        READEST_READER_DIST=out node scripts/serve-reader.mjs
 * Then:  node client/tests/e2e/own-protocol.mjs
 *
 * Uses Playwright with the system Chrome channel. No credentials other than
 * the documented local PoC admin account are used.
 */
import { launchBrowser } from './_launch.mjs';
import assert from 'node:assert/strict';

const BASE = 'http://127.0.0.1:3001/readest/';
const browser = await launchBrowser();
const page = await browser.newPage();
const errors = [];
page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });
page.on('pageerror', (err) => errors.push(String(err)));

const step = (name, value) => console.log(`[e2e] ${name}: ${value}`);

await page.goto(BASE, { waitUntil: 'networkidle' });
step('title', await page.title());
assert.match(await page.title(), /私有书架/);

// 1) Configure own-server origin (no path, no query, no credentials).
await page.getByLabel('后台地址').fill('http://127.0.0.1:8787');
await page.getByRole('button', { name: '保存' }).click();
await page.waitForTimeout(600);
step('capabilities', (await page.locator('body').innerText()).includes('private-bookshelf') ? 'connected' : 'MISSING');
assert.ok((await page.locator('body').innerText()).includes('private-bookshelf'));

// 2) Login with the PoC admin account.
await page.getByLabel('用户名').fill('admin');
await page.getByLabel('密码').fill('dev-admin-change-me');
await page.getByRole('button', { name: '登录' }).click();
await page.waitForTimeout(900);
const shelfText = await page.locator('body').innerText();
await page.getByRole('heading', { name: '可读书籍' }).waitFor();
assert.ok(shelfText.includes('示例'), 'seed books must be listed');
step('books listed', (shelfText.match(/示例/g) || []).length);

// 3) Voice catalog from the server, with filters.
await page.getByRole('button', { name: '设置', exact: true }).click();
await page.getByRole('button', { name: '筛选', exact: true }).click();
const gender = page.getByLabel('性别', { exact: true });
const femaleOption = await gender.locator('option').evaluateAll((options) => {
  const match = options.find((option) => /女/.test(option.textContent || '') && option.value);
  return match?.value || null;
});
assert.ok(femaleOption, 'voice gender filter must expose a female option');
await gender.selectOption(femaleOption);
await page.waitForTimeout(500);
const femaleText = await page.locator('body').innerText();
assert.ok(femaleText.includes('晓晓') || femaleText.includes('Serena'));
step('female voices', 'present');
await page.getByRole('button', { name: '关闭', exact: true }).click();

// 4) Source link (AGPL 13).
const source = await page.getByRole('link', { name: /Source/ }).getAttribute('href');
step('source_url', source);
assert.ok(source?.startsWith('https://'));

// 5) Chapter reading page + ACL-gated synthesis.
const firstBookHref = await page.locator('a[href*="read.html?book="]').first().getAttribute('href');
assert.ok(firstBookHref);
await page.goto(new URL(firstBookHref, BASE).href, { waitUntil: 'networkidle' });
await page.waitForTimeout(900);
const readText = await page.locator('body').innerText();
assert.ok(readText.includes('章节'), 'chapter section must render');
assert.ok(readText.includes('听书'), 'listen section must render');
step('chapter loaded', readText.includes('正在加载章节') ? 'PENDING' : 'ready');
assert.ok(!readText.includes('正在加载章节'), 'chapter text must load');

// Verify the speak request carries book_id and returns decodable audio.
const [speakResponse] = await Promise.all([
  page.waitForResponse((r) => r.url().includes('/api/tts/speak') && r.request().method() === 'POST'),
  page.getByRole('button', { name: /朗读本章/ }).click(),
]);
step('speak status', speakResponse.status());
assert.equal(speakResponse.status(), 200);
const postData = speakResponse.request().postData() || '';
assert.ok(postData.includes('book_id'), 'speak must carry book_id for the server ACL gate');
step('speak carries book_id', 'yes');
assert.equal(speakResponse.headers()['content-type'], 'audio/x-wav');

// 6) No credentials / endpoints / custom TTS form exposed in the DOM.
const html = await page.content();
for (const needle of ['tts.speech.microsoft.com', 'Ocp-Apim', 'PBS_AZURE', 'custom TTS', 'OPDS']) {
  assert.ok(!html.includes(needle), `DOM leaked ${needle}`);
}
step('DOM boundary', 'clean');
step('console errors', errors.length);
assert.equal(errors.length, 0, `console errors: ${errors.join(' | ')}`);

await page.screenshot({ path: '/tmp/pbs-e2e-read.png', fullPage: true });
await browser.close();
console.log('[e2e] PASS');
