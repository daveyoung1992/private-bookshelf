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
import { finishTtsAttempt, insertTtsAttempt } from '../../../server/src/tts/tts-quota.ts';
import { launchBrowser } from './_launch.mjs';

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
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await page.getByRole('button', { name: '退出登录' }).waitFor();
  return page;
}

try {
  const admin = await login('admin', 'dev-admin-change-me', { width: 1180, height: 900 }, 'zh-CN');
  await admin.getByRole('link', { name: '后台管理（书籍 / 用户）' }).click();
  const sidebar = admin.getByRole('navigation', { name: '后台导航' });
  const go = (name) => sidebar.getByRole('link', { name, exact: true }).click();
  const link = (name) => admin.getByRole('link', { name, exact: true });
  const button = (name) => admin.getByRole('button', { name, exact: true });
  const hideDirect = async (label) => {
    await admin.getByRole('combobox', { name: `${label}的可见性`, exact: true }).selectOption('group');
    await button(`保存 ${label} 的可见性`).click();
    await admin.getByText(/涉及 \d+ 本书、\d+ 个音色组/).waitFor();
    await button('确认限制音色为组内使用').click();
    await admin.getByText('音色可见性已保存。', { exact: true }).waitFor();
  };
  await go('TTS 供应商');
  await link('管理 主供应商').click();
  await hideDirect('主音色');
  await go('音色与分组');
  await link('新建音色组').click();
  await admin.getByLabel('组名', { exact: true }).fill('暖声组合');
  await admin.getByLabel('语言', { exact: true }).fill('zh-CN');
  await admin.getByRole('combobox', { name: /分组路由/ }).selectOption('order');
  await admin.getByRole('option', { name: /主音色/ }).click();
  await button('添加候选').click();
  await admin.getByRole('option', { name: /备用音色/ }).click();
  await button('添加候选').click();
  const [create] = await Promise.all([
    admin.waitForResponse((response) => response.url() === `${api}/api/admin/tts/groups` && response.request().method() === 'POST'),
    button('保存音色组').click(),
  ]);
  assert.equal(create.status(), 201);
  const { group } = await create.json();
  const preview = admin.waitForResponse(response => response.url() === `${api}/api/admin/tts/preview` && response.request().method() === 'POST');
  await button('试听 暖声组合').click();
  assert.equal((await preview).status(), 200);
  assert.equal(await admin.locator('audio[controls]').count(), 0);
  assert.deepEqual(upstreamPaths, ['/primary/api/synthesis', '/backup/api/synthesis']);
  await go('TTS 用量');
  await admin.getByText(/5 小时/).first().waitFor();

  await admin.getByRole('row', { name: /备用供应商.*暖声组合.*成功/ }).first().waitFor();
  await admin.screenshot({ path: '/tmp/pbs-managed-tts-usage.png', fullPage: true });

  const reader = await login('voice-reader', readerPassword, { width: 850, height: 680 }, 'en-US');
  await reader.getByRole('button', { name: '设置', exact: true }).click();
  const settings = reader.getByRole('dialog', { name: '设置' });
  await settings.getByRole('button', { name: '试听 暖声组合', exact: true }).waitFor();
  await settings.getByRole('button', { name: '试听 备用音色', exact: true }).waitFor();
  assert.equal(await settings.getByRole('button', { name: '试听 主音色', exact: true }).count(), 0);
  await settings.getByRole('button', { name: '关闭', exact: true }).click();
  await go('TTS 供应商');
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
  insertTtsAttempt(db, { id: attemptId, accountId: 'backup', voiceId: 'backup-voice', groupId: group.id,
    bookId, provider: 'qwen', userId, chars: 17 }, now, true);
  finishTtsAttempt(db, attemptId, 'uncertain', 'timeout', now + 1);
  await go('TTS 用量');
  await admin.getByRole('combobox', { name: /^书籍/ }).selectOption(`value:${bookId}`);
  const unknown = admin.getByRole('row', { name: /17.*结果未知/ });
  await unknown.waitFor();
  assert.equal(await unknown.getByRole('button', { name: '结清', exact: true }).count(), 0);
  assert.equal(await unknown.getByRole('button', { name: '批准重发', exact: true }).count(), 0);
  assert.equal(await admin.getByRole('combobox', { name: /^对账状态/ }).count(), 0);
  assert.equal(await admin.getByRole('columnheader', { name: '对账', exact: true }).count(), 0);
  assert.deepEqual([...origins].sort(), [api, shelf.origin].sort());
  assert.deepEqual(errors.filter((message) => !message.startsWith('Transition was aborted')), []);
  console.log('[tts] PASS: visibility, group setup, quota window, fallback, account attribution, uncertain status and Reader speech');
} finally {
  await browser.close();
  await Promise.all([server, upstream].map((listener) => new Promise((resolve) => listener.close(resolve))));
  db.close();
  await rm(directory, { recursive: true, force: true });
}
