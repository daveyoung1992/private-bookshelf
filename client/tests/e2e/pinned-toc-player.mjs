// Run against the local private-bookshelf static export with Node 24.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createApp } from '../../../server/src/app.ts';
import { createBook, createUser } from '../../../server/src/admin.ts';
import { launchBrowser } from './_launch.mjs';
import mockVoices from './mock-voices.json' with { type: 'json' };

const shelf = new URL('/readest/', process.env.PBS_READER_ORIGIN || 'http://127.0.0.1:3001');
assert.equal(shelf.hostname, '127.0.0.1');
const { server, db } = createApp({ PBS_TTS_ACCOUNTS: JSON.stringify(mockVoices), PBS_CORS_ORIGINS: shelf.origin, PBS_DB_PATH: ':memory:' });
const password = randomUUID();
const user = createUser(db, { username: 'toc-reader', password, accessScope: 'all' });
const book = createBook(db, {
  title: 'Pinned TOC Fixture', language: 'en',
  chapters: Array.from({ length: 20 }, (_, i) => ({
    title: `Fixture Chapter ${i + 1}`,
    text: `Chapter ${i + 1} starts here.\n` + 'A paper boat crossed the lake.\n'.repeat(80),
  })),
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const api = `http://127.0.0.1:${server.address().port}`;
let browser;

try {
  browser = await launchBrowser();
  const page = await browser.newPage({ locale: 'en-US', viewport: { width: 950, height: 680 }, reducedMotion: 'reduce' });
  page.setDefaultTimeout(10_000);
  await page.route(/^https?:/, route => [shelf.origin, api].includes(new URL(route.request().url()).origin)
    ? route.continue() : route.abort());
  const button = name => page.getByRole('button', { name, exact: true });
  await page.goto(shelf.href);
  await page.getByLabel('后台地址').fill(api);
  await button('保存').click();
  await page.getByLabel('用户名', { exact: true }).fill(user.username);
  await page.getByLabel('密码', { exact: true }).fill(password);
  await button('登录').click();
  await page.getByRole('link', { name: book.title, exact: true }).click();
  await page.waitForURL(new URL(`reader.html?book=${book.id}`, shelf).href);
  await page.waitForFunction(() => document.querySelector('foliate-view')?.lastLocation?.cfi);

  await page.mouse.move(475, 8);
  const pinnedSidebar = page.getByRole('navigation', { name: 'Sidebar' });
  if (!await pinnedSidebar.isVisible()) await button('Toggle Sidebar').click();
  const pin = pinnedSidebar.getByTitle('Pin Sidebar', { exact: true });
  const unpin = pinnedSidebar.getByTitle('Unpin Sidebar', { exact: true });
  await pinnedSidebar.waitFor();
  if (await pin.isVisible()) await pin.click();
  await unpin.waitFor();
  const toc = page.getByRole('navigation', { name: 'Sidebar' }).getByRole('tree');
  const scroller = toc.locator('[data-virtuoso-scroller]');
  const player = page.getByTestId('global-player');
  const playback = state => page.waitForFunction(state => navigator.mediaSession.playbackState === state, state);

  await page.mouse.move(475, 672);
  await button('Speak').click();
  await playback('playing');
  await player.getByRole('button', { name: '暂停朗读', exact: true }).click();
  await playback('paused');

  // Use wheel input and actual hit targets; locator.click can scroll the row again.
  await scroller.hover();
  await page.mouse.wheel(0, 10_000);
  await page.waitForFunction(() => {
    const el = document.querySelector('.sidebar-container .toc-list [data-virtuoso-scroller]');
    return el?.scrollTop > 0 && el.scrollHeight - el.scrollTop - el.clientHeight <= 1;
  });
  await player.waitFor();
  const rows = await toc.getByRole('treeitem', { name: /^Fixture Chapter (19|20)(,|$)/ }).evaluateAll(items => items.map(row => {
    const rect = row.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    const hit = document.elementFromPoint(x, y);
    return {
      x, y, bottom: rect.bottom, playerTop: document.querySelector('[data-testid="global-player"]').getBoundingClientRect().top,
      hit: row.contains(hit) ? 'chapter' : hit?.closest('[data-testid]')?.getAttribute('data-testid') ?? hit?.tagName,
    };
  }));
  assert.deepEqual(rows.map(row => row.hit), ['chapter', 'chapter'], JSON.stringify(rows));
  assert.ok(rows.every(row => row.bottom <= row.playerTop), 'both final rows clear the visible player');
  await page.mouse.click(rows[1].x, rows[1].y);
  await page.waitForFunction(() => {
    const view = document.querySelector('foliate-view');
    return view.lastLocation?.cfi && view.resolveCFI(view.lastLocation.cfi).index === 19;
  });

  // Keep the sidebar's tab controls reachable when leaving the TOC.
  await page.mouse.move(475, 672);
  await player.waitFor();
  await pinnedSidebar.getByRole('button', { name: 'Annotate', exact: true }).click();
  await pinnedSidebar.locator('.toc-list').waitFor({ state: 'detached' });
  await page.mouse.move(475, 672);
  await player.waitFor();
  const tocButton = pinnedSidebar.getByRole('button', { name: 'TOC', exact: true });
  const tocButtonHit = await tocButton.evaluate(el => {
    const r = el.getBoundingClientRect();
    const player = document.querySelector('[data-testid="global-player"]');
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return { hit: el.contains(hit), top: r.top, bottom: r.bottom, playerTop: player.getBoundingClientRect().top,
      playerBottom: player.getBoundingClientRect().bottom, inert: player.hasAttribute('inert') };
  });
  assert.ok(tocButtonHit.hit && !tocButtonHit.inert, JSON.stringify(tocButtonHit));
  await tocButton.click();
  await toc.waitFor();
  await page.mouse.move(475, 672);
  await player.getByRole('button', { name: '继续朗读', exact: true }).click();
  await playback('playing');
  await player.getByRole('button', { name: '收起播放器', exact: true }).click();
  const ball = page.getByTestId('pbs-floating-ball');
  await ball.waitFor();
  await player.waitFor({ state: 'detached' });
  await page.waitForFunction(() => !document.documentElement.style.getPropertyValue('--pbs-reader-player-inset'));
  await ball.press('Space');
  await playback('paused');
  await ball.press('Escape');
  await player.waitFor();
  await player.getByRole('button', { name: '更多播放操作', exact: true }).click();
  await page.getByRole('menuitem', { name: '停止朗读', exact: true }).click();
  await player.waitFor({ state: 'detached' });
  await page.waitForFunction(() => !document.documentElement.style.getPropertyValue('--pbs-reader-player-inset'));
  await playback('none');
  console.log('Pinned TOC: Chromium hits both final rows, clicking chapter 20 jumps, and playback controls work.');
} finally {
  await browser?.close();
  await new Promise(resolve => server.close(resolve));
  db.close();
}
