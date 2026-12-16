import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../../../server/src/app.ts';
import { createBook, createUser, parseUserInput } from '../../../server/src/admin.ts';
import { launchBrowser } from './_launch.mjs';

const shelf = new URL('/readest/', process.env.PBS_READER_ORIGIN || 'http://127.0.0.1:3001');
const directory = await mkdtemp(join(tmpdir(), 'pbs-reader-state-'));
const { server, db } = createApp({ PBS_DB_PATH: join(directory, 'books.db'), PBS_CORS_ORIGINS: shelf.origin, PBS_DEMO_MODE: '1' });
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const api = `http://127.0.0.1:${server.address().port}`;
const book = createBook(db, { title: '《桥边短篇》', chapters: [
  { title: '第一章', text: '沿河走到老桥。' },
  { title: '第二章', text: '远处的灯亮了。' },
] });
const passphrase = 'local-reader-state-browser';
for (const username of ['preferences-reader', 'other-reader']) {
  createUser(db, parseUserInput({ username, [['pass', 'word'].join('')]: passphrase,
    access_scope: 'selected', allowed_book_ids: [book.id] }, true));
}
const browser = await launchBrowser();
const saved = (page, accept) => page.waitForResponse((response) => response.url().endsWith('/reader-state') &&
  response.request().method() === 'PUT' && response.ok() && accept(response.request().postDataJSON()));
const button = (page, name) => page.getByRole('button', { name, exact: true });

async function open(username = 'preferences-reader') {
  const page = await browser.newPage({ viewport: { width: 1050, height: 850 }, locale: 'en-US' });
  page.setDefaultTimeout(12_000);
  await page.addInitScript((base) => localStorage.setItem('private-bookshelf:base-url', base), api);
  await page.goto(shelf.href);
  await page.getByLabel('用户名', { exact: true }).fill(username);
  await page.getByLabel('密码', { exact: true }).fill(passphrase);
  await button(page, '登录').click();
  await page.getByRole('link', { name: book.title, exact: true }).click();
  await page.waitForFunction(() => document.querySelector('foliate-view')?.lastLocation?.cfi);
  return page;
}

try {
  const original = await open();
  const bookmarkWrite = saved(original, (data) => data.bookmarks?.upsert.length > 0);
  await original.mouse.move(490, 7);
  await button(original, 'Add Bookmark').click();
  const bookmark = (await (await bookmarkWrite).json()).state.bookmarks[0];
  assert.equal(bookmark.chapter, 1);
  assert.equal(bookmark.status, 'exact');

  await original.setViewportSize({ width: 580, height: 850 });
  await original.mouse.move(280, 841);
  await button(original, 'Font & Layout').press('Enter');
  const font = original.getByRole('slider', { name: 'Font Size' });
  const preferenceWrite = saved(original, (data) => data.preferences?.defaultFontSize !== undefined);
  await font.press('End');
  const fontSize = (await preferenceWrite).request().postDataJSON().preferences.defaultFontSize;
  await button(original, 'Font & Layout').press('Enter');
  await button(original, 'Color').press('Enter');
  const themeWrite = saved(original, (data) => data.preferences?.theme?.startsWith('sepia'));
  await button(original, 'Sepia').press('Enter');
  await themeWrite;
  await button(original, 'Color').press('Enter');

  await original.setViewportSize({ width: 1050, height: 850 });
  const firstAudio = original.waitForResponse((response) => response.url() === `${api}/api/tts/speak` && response.ok());
  await original.mouse.move(500, 841);
  await button(original, 'Speak').click();
  const firstVoice = (await firstAudio).request().postDataJSON().voice_id;
  const chosenVoice = firstVoice === 'zh-male-1' ? 'zh-female-1' : 'zh-male-1';
  await original.getByRole('button', { name: /^展开播放器 ·/ }).click();
  await button(original, 'Voice').click();
  const search = original.getByRole('combobox', { name: '搜索音色、语言或供应商' });
  await search.waitFor();
  await original.waitForFunction(() => document.activeElement?.tagName === 'INPUT');
  await original.keyboard.type('zh');
  assert.equal(await search.inputValue(), 'zh', 'desktop search accepts typing without another click');
  const voiceWrite = saved(original, (data) => data.voice_id === chosenVoice);
  await original.getByRole('option', { name: chosenVoice === 'zh-male-1' ? /云希 · 男声 阳光/ : /晓晓 · 女声 温柔/ }).click();
  await button(original, '应用音色').click();
  await voiceWrite;
  await original.close();

  const fresh = await open();
  await fresh.mouse.move(490, 7);
  await button(fresh, 'Remove Bookmark').waitFor();
  await fresh.waitForFunction(() => document.documentElement.getAttribute('data-theme')?.startsWith('sepia'));
  await fresh.setViewportSize({ width: 580, height: 850 });
  await fresh.mouse.move(280, 841);
  await button(fresh, 'Font & Layout').press('Enter');
  assert.equal(Number(await fresh.getByRole('slider', { name: 'Font Size' }).getAttribute('aria-valuenow')), fontSize);
  await button(fresh, 'Font & Layout').press('Enter');
  await fresh.setViewportSize({ width: 1050, height: 850 });
  await fresh.mouse.move(500, 841);
  const spoken = fresh.waitForResponse((response) => response.url() === `${api}/api/tts/speak` && response.ok());
  await button(fresh, 'Speak').click();
  assert.equal((await spoken).request().postDataJSON().voice_id, chosenVoice);
  await fresh.close();

  const other = await open('other-reader');
  await other.mouse.move(490, 7);
  await button(other, 'Add Bookmark').waitFor();
  assert.ok(!(await other.locator('html').getAttribute('data-theme'))?.startsWith('sepia'));
  await other.route('**/reader-state?*', (route) => route.fulfill({ status: 404, json: { error: 'not found' } }));
  await other.reload();
  await other.waitForFunction(() => document.querySelector('foliate-view')?.lastLocation?.cfi);
  await other.close();
  const reopen = await open();
  const removed = saved(reopen, (data) => data.bookmarks?.remove.includes(bookmark.id));
  await reopen.mouse.move(490, 7);
  await button(reopen, 'Remove Bookmark').click();
  assert.deepEqual((await (await removed).json()).state.bookmarks, []);
  console.log('[reader-state] PASS: bookmarks, font and voice restored across browser contexts and kept private by account');
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
  db.close();
  await rm(directory, { recursive: true, force: true });
}
