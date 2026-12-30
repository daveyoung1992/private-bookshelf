// Run the private static export. Both synthesis endpoints are local test fixtures.
import assert from 'node:assert/strict';
import { readAnchoredSpeech } from './_speech-anchor.mjs';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../../../server/src/app.ts';
import { createUser, parseUserInput } from '../../../server/src/admin.ts';
import { buildSineWav } from '../../../server/src/tts/wav.ts';
import { TtsQuota } from '../../../server/src/tts/tts-quota.ts';
import { launchBrowser } from './_launch.mjs';
import { openAdminSetting, openVoiceGroups } from './_admin-navigation.mjs';

const shelf = new URL('/readest/', process.env.PBS_READER_ORIGIN || 'http://127.0.0.1:3001');
const directory = await mkdtemp(join(tmpdir(), 'pbs-tts-browser-'));
const quotaFile = join(directory, 'primary.json');
await writeFile(quotaFile, JSON.stringify({ as_of: new Date().toISOString(), windows: [{
  period: '5h', unit: 'characters', used: 100, limit: 2_000, reset_at: new Date(Date.now() + 3_600_000).toISOString(),
}] }));
const wave = buildSineWav({ sampleRate: 24_000, durationMs: 350, frequencyHz: 440 });
const upstreamPaths = [];
const upstream = createServer(async (request, response) => {
  for await (const _ of request) { /* consume fixed snippet */ }
  upstreamPaths.push(request.url);
  if (request.url === '/primary/api/synthesis') response.writeHead(429, { 'Retry-After': '180' }).end();
  else response.writeHead(200, { 'Content-Type': 'audio/wav' }).end(wave);
});
upstream.listen(0, '127.0.0.1');
await once(upstream, 'listening');
const base = `http://127.0.0.1:${upstream.address().port}`;
const accounts = [['primary', '主供应商', '主音色'], ['backup', '备用供应商', '备用音色']].map(([id, label, voice]) => ({
  id, label, provider: 'qwen', local: true, base_url: `${base}/${id}`,
  billing: id === 'primary' ? 'plan' : 'payg', ...(id === 'primary' ? { quota_file: quotaFile } : {}),
  voices: [{ id: `${id}-voice`, label: voice, language: 'zh-CN', gender: 'female', provider_voice_id: `internal-${id}` }],
}));
const { server, db } = createApp({ PBS_DB_PATH: join(directory, 'books.sqlite'), PBS_DEMO_MODE: '1',
  PBS_SOURCE_URL: 'https://example.org/private-bookshelf', PBS_CORS_ORIGINS: shelf.origin, PBS_TTS_ACCOUNTS: JSON.stringify(accounts) });
const readerPassword = 'browser-managed-speech';
createUser(db, parseUserInput({ username: 'voice-reader', password: readerPassword, access_scope: 'all' }, true));
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const api = `http://127.0.0.1:${server.address().port}`;
const browser = await launchBrowser();
const errors = [];
const origins = new Set();

async function login(username, passphrase, viewport, locale) {
  const page = await browser.newPage({ viewport, locale });
  page.setDefaultTimeout(12_000);
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (/^https?:$/.test(url.protocol)) origins.add(url.origin);
  });
  await page.goto(shelf.href);
  await page.getByLabel('后台地址').fill(api);
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await page.getByLabel('用户名', { exact: true }).fill(username);
  await page.getByLabel('密码', { exact: true }).fill(passphrase);
  const books = page.waitForRequest(request => request.method() === 'GET' && request.url() === api + '/api/books');
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await page.getByTestId('pbs-dockbar').waitFor();
  return { page, books: await books };
}

try {
  const { page: admin } = await login('admin', 'dev-admin-change-me', { width: 1180, height: 900 }, 'zh-CN');
  await admin.getByRole('link', { name: '后台管理（书籍 / 用户）' }).click();
  const setting = (name) => openAdminSetting(admin, name);
  const link = (name) => admin.getByRole('link', { name, exact: true });
  const button = (name) => admin.getByRole('button', { name, exact: true });
  const hideDirect = async (label) => {
    await admin.getByRole('combobox', { name: `${label}的可见性`, exact: true }).selectOption('group');
    await button(`保存 ${label} 的可见性`).click();
    await admin.getByText(/涉及 \d+ 本书、\d+ 个音色组/).waitFor();
    await button('确认限制音色为组内使用').click();
    await admin.getByText('音色可见性已保存。', { exact: true }).waitFor();
  };
  await setting('合成供应商');
  await link('管理 主供应商').click();
  await hideDirect('主音色');
  await openVoiceGroups(admin);
  await link('新建音色组').click();
  await admin.getByLabel('组名', { exact: true }).fill('暖声组合');
  await admin.getByLabel('语言', { exact: true }).fill('zh-CN');
  await admin.getByRole('combobox', { name: /分组路由/ }).selectOption('order');
  await button('加入 主音色 · 主供应商').click();
  await button('加入 备用音色 · 备用供应商').click();
  const [create] = await Promise.all([
    admin.waitForResponse((response) => response.url() === `${api}/api/admin/tts/groups` && response.request().method() === 'POST'),
    button('保存音色组').click(),
  ]);
  assert.equal(create.status(), 201);
  const { group } = await create.json();
  await button('返回音色组列表').click();
  await link('编辑 暖声组合').waitFor();
  const preview = admin.waitForResponse(response => response.url() === `${api}/api/admin/tts/preview` && response.request().method() === 'POST');
  await button('试听 暖声组合').click();
  assert.equal((await preview).status(), 200);
  assert.equal(await admin.locator('audio[controls]').count(), 0);
  assert.deepEqual(upstreamPaths, ['/primary/api/synthesis', '/backup/api/synthesis']);
  await setting('语音用量与额度');
  await link('主供应商').click();
  await admin.getByText(/5 小时/).first().waitFor();
  await link('返回').click();
  await link('调用明细').click();
  await admin.setViewportSize({ width: 320, height: 568 });
  const attempt = link('备用音色 · 成功');
  await admin.getByRole('button', { name: '筛选调用' }).waitFor();
  await attempt.waitFor();
  assert.ok(await admin.locator('.pbs-admin-content a[href*="/detail/"]').first().evaluate(row =>
    row.getBoundingClientRect().top < document.querySelector('.pbs-admin-bottom').getBoundingClientRect().top));
  await attempt.click();
  const detail = (name, value) => admin.locator('dt').filter({ hasText: new RegExp(`^${name}$`) })
    .locator('xpath=following-sibling::dd').filter({ hasText: new RegExp(`^${value}$`) });
  await detail('实际账号', '备用供应商').waitFor();
  await detail('音色组', '暖声组合').waitFor();
  await admin.getByText('成功', { exact: true }).waitFor();
  await admin.screenshot({ path: '/tmp/pbs-managed-tts-usage.png', fullPage: true });
  await link('返回').click();
  await attempt.and(admin.locator(':focus')).waitFor();
  await admin.setViewportSize({ width: 1180, height: 900 });

  const { page: reader, books: readerBooks } = await login('voice-reader', readerPassword, { width: 850, height: 680 }, 'en-US');
  // Verify reader visibility independently of the removed settings catalog.
  const catalog = await reader.request.get(api + '/api/voices', {
    headers: { Authorization: await readerBooks.headerValue('authorization') },
  });
  assert.equal(catalog.status(), 200);
  const labels = (await catalog.json()).voices.filter(voice => voice.enabled).map(voice => voice.label);
  assert.ok(labels.includes('暖声组合'));
  assert.ok(labels.includes('备用音色'));
  assert.ok(!labels.includes('主音色'));
  await setting('合成供应商');
  await link('管理 备用供应商').click();
  await hideDirect('备用音色');
  await reader.getByRole('link', { name: /^示例 · 小王子风格短章/ }).click();
  await reader.waitForFunction(() => document.querySelector('foliate-view')?.lastLocation?.cfi);
  await reader.mouse.move(425, 672);
  // Foliate exposes a CFI before the footer has committed reading progress.
  // Use the keyboard so the hover strip cannot intercept the animated button.
  await reader.getByRole('textbox', { name: 'Go to Page', exact: true }).waitFor();
  const [speech] = await Promise.all([
    reader.waitForResponse((response) => response.url() === `${api}/api/tts/speak` && response.request().method() === 'POST'),
    reader.getByRole('button', { name: 'Speak', exact: true }).press('Enter'),
  ]);
  assert.equal(speech.status(), 200);
  assert.equal(speech.request().postDataJSON().voice_id, group.id);
  assert.match(speech.request().postDataJSON().book_id, /^book-/);
  assert.ok(readAnchoredSpeech(db, speech.request().postDataJSON()));
  assert.equal(upstreamPaths.at(-1), '/backup/api/synthesis');

  const bookId = speech.request().postDataJSON().book_id;
  const userId = db.prepare("SELECT id FROM users WHERE username='voice-reader'").get().id;
  const attemptId = 'fixture-unknown-charge';
  const now = Date.now();
  const quota = new TtsQuota(db);
  quota.reserve({ id: attemptId, accountId: 'backup', voiceId: 'backup-voice', groupId: group.id,
    bookId, provider: 'qwen', userId, chars: 17 }, now);
  assert.equal(quota.dispatch(attemptId, now), true);
  quota.finish(attemptId, 'uncertain', 'timeout', now + 1);
  await setting('语音用量与额度');
  await link('调用明细').click();
  await admin.getByRole('combobox', { name: /^书籍/ }).selectOption(`value:${bookId}`);
  const unknown = admin.getByRole('link', { name: '备用音色 · 结果未知', exact: true })
    .and(admin.locator(`a[href$="/${attemptId}"]`));
  await unknown.getByText(/17 字符/).waitFor();
  assert.equal(await unknown.getByRole('button', { name: '结清', exact: true }).count(), 0);
  assert.equal(await unknown.getByRole('button', { name: '批准重发', exact: true }).count(), 0);
  assert.equal(await admin.getByRole('combobox', { name: /^对账状态/ }).count(), 0);
  assert.equal(await admin.getByRole('columnheader', { name: '对账', exact: true }).count(), 0);
  await unknown.click();
  await admin.getByRole('heading', { name: '调用详情', level: 1, exact: true }).waitFor();
  await detail('请求编号', attemptId).waitFor();
  await detail('请求字符', '17').waitFor();
  await admin.getByText('结果未知', { exact: true }).waitFor();
  assert.equal(await button('结清').count(), 0);
  assert.equal(await button('批准重发').count(), 0);
  assert.deepEqual([...origins].sort(), [api, shelf.origin].sort());
  assert.deepEqual(errors.filter((message) => !message.startsWith('Transition was aborted')), []);
  console.log('[tts] PASS: visibility, group setup, quota window, fallback, account attribution, uncertain status and Reader speech');
} finally {
  await browser.close();
  await Promise.all([server, upstream].map((listener) => new Promise((resolve) => listener.close(resolve))));
  db.close();
  await rm(directory, { recursive: true, force: true });
}
