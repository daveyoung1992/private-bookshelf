import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../../../server/src/app.ts';
import mockVoices from './mock-voices.json' with { type: 'json' };
import { createBook, createUser, parseUserInput } from '../../../server/src/admin.ts';
import { launchBrowser } from './_launch.mjs';

const shelf = new URL('/readest/', process.env.PBS_READER_ORIGIN || 'http://127.0.0.1:3001');
const directory = await mkdtemp(join(tmpdir(), 'pbs-reader-state-'));
const { server, db } = createApp({ PBS_TTS_ACCOUNTS: JSON.stringify(mockVoices), PBS_DB_PATH: join(directory, 'books.db'), PBS_CORS_ORIGINS: shelf.origin, PBS_DEMO_MODE: '1' });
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
const openUrl = `${api}/api/me/books/${book.id}/open`;
const stateUrl = `${api}/api/me/books/${book.id}/reader-state`;
const isStateWrite = (request) => request.url() === stateUrl && request.method() === 'PUT';
const saved = (page, accept) => page.waitForResponse((response) => isStateWrite(response.request()) &&
  response.ok() && accept(response.request().postDataJSON()));
const button = (page, name) => page.getByRole('button', { name, exact: true });
const ready = (page) => page.waitForFunction(() => document.querySelector('foliate-view')?.lastLocation?.cfi);

async function openFontSettings(page) {
  const toolbar = page.locator('[data-pbs-mobile-toolbar]');
  await toolbar.waitFor({ state: 'attached' });
  // Let the desktop sidebar finish resizing before invoking the mobile tools.
  await page.locator('[aria-label="Sidebar"]').waitFor({ state: 'hidden' });
  if (await toolbar.evaluate(el => el.inert)) await page.mouse.click(290, 425);
  await page.locator('[data-pbs-mobile-toolbar]:not([inert])').waitFor();
  await button(page, 'Font & Layout').press('Enter');
  await page.getByRole('slider', { name: 'Font Size' }).waitFor();
}

async function open(username = 'preferences-reader', shelfScheme) {
  const page = await browser.newPage({ viewport: { width: 1050, height: 850 }, locale: 'en-US' });
  page.setDefaultTimeout(12_000);
  await page.addInitScript((base) => localStorage.setItem('private-bookshelf:base-url', base), api);
  await page.goto(shelf.href);
  await page.getByLabel('用户名', { exact: true }).fill(username);
  await page.getByLabel('密码', { exact: true }).fill(passphrase);
  await button(page, '登录').click();
  if (shelfScheme) {
    await page.getByTestId('pbs-dockbar').getByRole('button', { name: '设置' }).click();
    await page.getByRole('button', { name: /^阅读与外观/ }).click();
    await page.getByRole('button', { name: /^配色/ }).click();
    await page.getByRole('radio', { name: shelfScheme }).click();
    await page.keyboard.press('Escape');
    await page.getByRole('dialog', { name: '配色' }).waitFor({ state: 'hidden' });
    await page.getByTestId('pbs-dockbar').getByRole('button', { name: '书架' }).click();
  }
  const [response] = await Promise.all([
    page.waitForResponse((result) => result.url() === openUrl && result.request().method() === 'GET'),
    page.getByRole('link', { name: book.title, exact: true }).click(),
  ]);
  assert.equal(response.status(), 200);
  const snapshot = await response.json();
  assert.equal(snapshot.book.id, book.id);
  assert.equal(snapshot.state_available, true);
  assert.ok(snapshot.state);
  await ready(page);
  return { page, state: snapshot.state };
}

try {
  const { page: original, state: empty } = await open();
  assert.deepEqual(empty.bookmarks, []);
  assert.deepEqual(empty.preferences, {});
  assert.equal(empty.voice_id, null);
  const bookmarkWrite = saved(original, (data) => data.bookmarks?.upsert.length > 0);
  await original.mouse.move(490, 7);
  await button(original, 'Add Bookmark').click();
  const bookmarkResponse = await bookmarkWrite;
  assert.ok(bookmarkResponse.request().postDataJSON().content_version);
  const bookmark = (await bookmarkResponse.json()).state.bookmarks[0];
  assert.equal(bookmark.chapter, 1);
  assert.equal(bookmark.status, 'exact');

  await original.setViewportSize({ width: 580, height: 850 });
  await openFontSettings(original);
  const font = original.getByRole('slider', { name: 'Font Size' });
  const preferenceWrite = saved(original, (data) => data.preferences?.defaultFontSize !== undefined);
  await font.press('End');
  const fontPatch = (await preferenceWrite).request().postDataJSON();
  assert.deepEqual(Object.keys(fontPatch), ['preferences']);
  const fontSize = fontPatch.preferences.defaultFontSize;
  await button(original, 'Font & Layout').press('Enter');
  await button(original, 'Color').press('Enter');
  const themeWrite = saved(original, (data) => data.preferences?.theme === 'grass-dark');
  const schemes = original.getByRole('radiogroup', { name: '配色方案' });
  await schemes.waitFor();
  assert.equal(await schemes.getByRole('radio').count(), 10);
  await schemes.getByRole('radio', { name: '墨绿夜' }).press('Space');
  await themeWrite;
  await original.keyboard.press('Escape');
  await schemes.waitFor({ state: 'hidden' });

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

  const { page: override, state: beforeOverride } = await open('preferences-reader', '雾蓝');
  assert.equal(beforeOverride.preferences.theme, 'grass-dark');
  assert.equal(await override.locator('html').getAttribute('data-theme'), 'sky-light');
  await override.close();

  const { page: fresh, state: restored } = await open();
  assert.equal(restored.bookmarks[0]?.id, bookmark.id);
  assert.equal(restored.preferences.defaultFontSize, fontSize);
  assert.equal(restored.voice_id, chosenVoice);
  // At 120px the last spoken sentence can occupy a later page than the original bookmark.
  await fresh.locator('foliate-view').evaluate((view, cfi) => view.goTo(cfi), bookmark.cfi);
  await fresh.mouse.move(490, 7);
  await button(fresh, 'Remove Bookmark').waitFor();
  await fresh.waitForFunction(() => document.documentElement.getAttribute('data-theme') === 'grass-dark');
  await fresh.setViewportSize({ width: 580, height: 850 });
  await openFontSettings(fresh);
  assert.equal(Number(await fresh.getByRole('slider', { name: 'Font Size' }).getAttribute('aria-valuenow')), fontSize);
  await button(fresh, 'Font & Layout').press('Enter');
  await fresh.setViewportSize({ width: 1050, height: 850 });
  await fresh.mouse.move(500, 841);
  const spoken = fresh.waitForResponse((response) => response.url() === `${api}/api/tts/speak` && response.ok());
  await button(fresh, 'Speak').click();
  assert.equal((await spoken).request().postDataJSON().voice_id, chosenVoice);
  await fresh.close();

  const { page: other, state: privateState } = await open('other-reader');
  await other.mouse.move(490, 7);
  await button(other, 'Add Bookmark').waitFor();
  assert.notEqual(await other.locator('html').getAttribute('data-theme'), 'grass-dark');
  assert.deepEqual(privateState.bookmarks, []);
  assert.equal(privateState.voice_id, null);
  await other.close();

  const { page: degraded } = await open();
  const writes = [];
  degraded.on('request', (request) => { if (isStateWrite(request)) writes.push(request.postDataJSON()); });
  let faults = 0;
  await degraded.route(openUrl, async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const upstream = await route.fetch();
    const snapshot = await upstream.json();
    assert.equal(upstream.status(), 200);
    assert.equal(snapshot.state_available, true);
    assert.equal(snapshot.state.bookmarks[0]?.id, bookmark.id);
    faults++;
    await route.fulfill({ response: upstream, json: { ...snapshot, state: null, state_available: false } });
  });
  const faultyResponse = degraded.waitForResponse((response) => response.url() === openUrl && response.request().method() === 'GET');
  await degraded.reload();
  assert.equal((await (await faultyResponse).json()).state_available, false);
  assert.equal(faults, 1);
  await degraded.getByRole('status').filter({ hasText: /暂时无法读取已保存的书签、阅读偏好和音色/ }).waitFor();
  await ready(degraded);
  await degraded.setViewportSize({ width: 580, height: 850 });
  await openFontSettings(degraded);
  assert.deepEqual(writes, [], 'initial layout does not upload defaults after a state fault');
  const degradedFont = degraded.getByRole('slider', { name: 'Font Size' });
  const explicitWrite = saved(degraded, (data) => data.preferences?.defaultFontSize !== undefined);
  await degradedFont.press('Home');
  const updated = (await (await explicitWrite).json()).state;
  assert.deepEqual(writes, [{ preferences: { defaultFontSize: updated.preferences.defaultFontSize } }]);
  assert.notEqual(updated.preferences.defaultFontSize, fontSize);
  assert.equal(updated.preferences.theme, restored.preferences.theme);
  assert.equal(updated.voice_id, chosenVoice);
  assert.equal(updated.bookmarks[0]?.id, bookmark.id);
  await degraded.close();

  const { page: reopen } = await open();
  await reopen.locator('foliate-view').evaluate((view, cfi) => view.goTo(cfi), bookmark.cfi);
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
