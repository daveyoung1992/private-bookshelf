// Local-only published analysis and mock audio. No model or vendor calls.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createApp } from '../../../server/src/app.ts';
import { createUser, parseUserInput } from '../../../server/src/admin.ts';
import { seedCharacterBook } from '../../../server/test/reader-characters-fixture.ts';
import { launchBrowser } from './_launch.mjs';
import voices from './mock-voices.json' with { type: 'json' };

const shelf = new URL('/readest/', process.env.PBS_READER_ORIGIN || 'http://127.0.0.1:3001');
const { server, db } = createApp({ PBS_DB_PATH: ':memory:', PBS_TTS_ACCOUNTS: JSON.stringify(voices), PBS_CORS_ORIGINS: shelf.origin });
const book = seedCharacterBook(db, true);
assert.ok(book.contentVersion > 1);
const secret = randomUUID();
const member = createUser(db, parseUserInput({ username: 'character-reader', [['pass', 'word'].join('')]: secret,
  access_scope: 'selected', allowed_book_ids: [book.id] }, true));
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const browser = await launchBrowser();
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, locale: 'zh-CN', isMobile: true, hasTouch: true });
  page.setDefaultTimeout(12_000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const button = name => page.getByRole('button', { name, exact: true });
  await page.goto(shelf.href);
  await page.getByLabel('后台地址').fill(`http://127.0.0.1:${server.address().port}`);
  await button('保存').click();
  await page.getByLabel('用户名', { exact: true }).fill(member.username);
  await page.getByLabel('密码', { exact: true }).fill(secret);
  await button('登录').click();
  await page.getByRole('link', { name: `查看《${book.title}》详情` }).click();
  await page.getByTestId('shelf-book-people').getByRole('button').click();
  const people = page.getByTestId('reader-characters');
  await people.getByRole('img', { name: '同章对白简图' }).waitFor();
  await people.getByRole('radio', { name: '本章' }).click();
  await people.getByText('本章人物').waitFor();
  const change = button('为林小满换音色');
  const picker = page.getByRole('dialog', { name: /临时换音色/ });
  const choose = async () => {
    await picker.getByRole('option', { name: /晓伊/ }).click();
    await button('应用音色').click();
    await picker.waitFor({ state: 'hidden' });
  };
  await change.click();
  await button('筛选').click();
  await page.getByRole('combobox', { name: '性别', exact: true }).selectOption({ label: '女声' });
  await button('确认筛选').click();
  await button('移除性别筛选').click();
  const preview = page.waitForResponse(r => r.url().endsWith('/api/tts/speak') && r.request().method() === 'POST');
  await picker.getByRole('button', { name: /试听候选 · 晓伊/ }).click();
  const audition = await preview;
  assert.equal(audition.status(), 200);
  assert.match(audition.request().postDataJSON().content_version, /^v2:/);
  await choose();
  await change.click();
  await button('恢复默认').click();
  assert.equal(await change.innerText(), '换音色');
  await change.click();
  await choose();
  await button('返回详情').click();
  await page.getByTestId('shelf-book-open').click();
  await page.waitForFunction(() => document.querySelector('foliate-view')?.lastLocation?.cfi);
  const tools = page.locator('.pbs-reading-tools');
  if ((await tools.boundingBox())?.y >= 844) await page.touchscreen.tap(195, 422);
  const live = page.waitForResponse(r => r.url().endsWith('/book-cast/speak') && r.request().method() === 'POST' &&
    r.request().postDataJSON().temporary_voice_id === 'zh-female-2');
  await tools.getByText('听书').tap();
  const response = await live;
  assert.equal(response.status(), 200);
  assert.equal(response.headers()['x-pbs-audio-source'], 'live');
  assert.deepEqual(errors, []);
  console.log('[character-voices] PASS: scope, filter, preview, reset, temporary role speech');
} finally {
  await browser.close();
  await new Promise(resolve => server.close(resolve));
  db.close();
}
