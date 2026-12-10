/**
 * Step 3a browser check: the own-protocol chapter reader renders server text
 * through the vendored foliate-js paginator.
 *
 * Prerequisites: backend on :8787 with PBS_CORS_ORIGINS=http://127.0.0.1:3001
 * and static client on :3001 (see README.md). Run from the client directory:
 *   node tests/e2e/foliate-render.mjs
 */
import { launchBrowser } from './_launch.mjs';
import assert from 'node:assert/strict';
const BASE = 'http://127.0.0.1:3001/readest/';
const browser = await launchBrowser();
const page = await browser.newPage({ viewport: { width: 1100, height: 900 } });
page.on('pageerror', (e) => console.log('PAGEERROR', String(e)));
page.on('console', (m) => { if (m.type() === 'error') console.log('CONSOLE', m.text()); });
await page.goto(BASE, { waitUntil: 'networkidle' });
await page.getByLabel('后台地址').fill('http://127.0.0.1:8787');
await page.getByRole('button', { name: '保存' }).click();
await page.getByLabel('用户名').fill('admin');
await page.getByLabel('密码').fill('dev-admin-change-me');
await page.getByRole('button', { name: '登录' }).click();
await page.waitForTimeout(800);
const href = await page.locator('a[href*="read.html?book="]').first().getAttribute('href');
await page.goto(new URL(href, BASE).href, { waitUntil: 'networkidle' });
await page.waitForTimeout(500);
await page.getByRole('button', { name: '分页阅读' }).click();
await page.waitForTimeout(6000);
const r = await page.evaluate(() => {
  const view = document.querySelector('foliate-view');
  const renderer = view?.shadowRoot?.querySelector('foliate-paginator');
  const rShadow = renderer?.shadowRoot;
  const container = rShadow?.getElementById?.('container') ?? rShadow?.querySelector('#container');
  const children = Array.from(container?.children ?? []).map(c => ({
    tag: c.tagName, children: c.children.length, shadowLen: c.shadowRoot?.innerHTML.length ?? 0,
    htmlLen: c.innerHTML.length,
  }));
  const allIframes = rShadow?.querySelectorAll('iframe').length ?? 0;
  // recurse into nested shadows for srcdoc text
  let text = '';
  const walk = (root, depth) => {
    if (!root || depth > 4) return;
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot) { walk(el.shadowRoot, depth+1); }
      if (el.tagName === 'IFRAME') {
        try { text += (el.contentDocument?.body?.innerText ?? '').slice(0, 100); } catch {}
      }
    }
  };
  walk(rShadow, 0);
  return { containerChildren: children, allIframes, nestedText: text.slice(0, 150),
    viewSections: view?.book?.sections?.map(s => ({ id: s.id, href: s.href, linear: s.linear })) };
});
console.log('[foliate]', JSON.stringify(r));
if (!r.allIframes || r.allIframes < 1) throw new Error('foliate paginator did not create section iframes');
// Seed book ids/order are random, so assert generic rendering evidence instead
// of a specific book's text: the TXT header and at least one non-empty chapter.
if (!r.nestedText || r.nestedText.length < 20) throw new Error('chapter text missing from foliate view');
if (!r.nestedText.includes('第') || !r.nestedText.includes('《')) throw new Error('chapter headings missing from foliate view');
console.log('[foliate] PASS');
assert.ok(href);
await browser.close();
