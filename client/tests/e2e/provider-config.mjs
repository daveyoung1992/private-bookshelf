import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../../../server/src/app.ts';
import { buildSineWav } from '../../../server/src/tts/wav.ts';
import { launchBrowser } from './_launch.mjs';

const shelf = new URL('/readest/', process.env.PBS_READER_ORIGIN || 'http://127.0.0.1:3001');
const folder = await mkdtemp(join(tmpdir(), 'pbs-admin-provider-'));
const aiKey = ['fixture', 'ai', 'browser'].join('-');
const ttsKey = ['fixture', 'tts', 'browser'].join('-');
const rotatedKey = ['fixture', 'rotated', 'browser'].join('-');
const calls = [];
const wave = buildSineWav({ sampleRate: 24_000, durationMs: 100, frequencyHz: 440 });
const upstream = createServer(async (request, response) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const payload = chunks.length ? JSON.parse(Buffer.concat(chunks)) : null;
  calls.push({ path: request.url, payload, authorized: request.headers.authorization });
  if (request.url === '/v1/chat/completions' || request.url === '/second/chat/completions') {
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      choices: [{ finish_reason: 'stop', message: { content: '{"ok":true}' } }],
    }));
  } else if (request.url === '/v1/models') {
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [
      { id: 'auto/story-model', display_name: '小说原模型' },
      { id: 'group/story-fast', display_name: '小说替换组' },
    ] }));
  } else if (request.url === '/second/models') {
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [
      { id: 'group/second-story', display_name: '第二供应商小说模型' },
    ] }));
  } else if (request.url === '/usage') {
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      windows: [{ period: '5h', unit: 'percent', used_percent: 37 }, { period: 'week', unit: 'tokens', used: 20, limit: 100 }],
      balance: { currency: 'USD', remaining: 8.8 }, spend: { currency: 'USD', amount: 2.3, period: 'month' },
    }));
  } else if (request.url === '/api/synthesis') {
    response.writeHead(200, { 'content-type': 'audio/wav' }).end(wave);
  } else response.writeHead(404).end();
});
upstream.listen(0, '127.0.0.1');
await once(upstream, 'listening');
const origin = `http://127.0.0.1:${upstream.address().port}`;
const env = { PBS_DB_PATH: join(folder, 'books.db'), PBS_DEMO_MODE: '1', PBS_CORS_ORIGINS: shelf.origin,
  PBS_SOURCE_URL: 'https://example.org/private-bookshelf',
  PBS_AI_ACCOUNTS: JSON.stringify([
    { id: 'second-ai', label: '第二个账号', base_url: `${origin}/second`, local: true, models: [] },
    { id: 'unavailable-ai', label: '暂不可用供应商', base_url: `${origin}/unavailable`, local: true, models: [] },
  ]) };
let app = createApp(env);
app.server.listen(0, '127.0.0.1');
await once(app.server, 'listening');
const api = `http://127.0.0.1:${app.server.address().port}`;
const browser = await launchBrowser();
const closeServer = (server) => new Promise((resolve) => {
  server.close(resolve);
  server.closeAllConnections();
});

try {
  const page = await browser.newPage({ viewport: { width: 1050, height: 850 }, locale: 'zh-CN' });
  page.setDefaultTimeout(12_000);
  await page.addInitScript((base) => localStorage.setItem('private-bookshelf:base-url', base), api);
  await page.goto(shelf.href);
  const link = (name) => page.getByRole('link', { name, exact: true });
  const button = (name) => page.getByRole('button', { name, exact: true });
  const field = (name) => page.getByLabel(name, { exact: true });
  const nav = (name) => page.getByRole('navigation', { name: '后台导航' }).getByRole('link', { name, exact: true });
  await field('用户名').fill('admin');
  await field('密码').fill(['dev', 'admin', 'change', 'me'].join('-'));
  await button('登录').click();
  await link('后台管理（书籍 / 用户）').click();
  await nav('AI 供应商').click();
  await button('新增 AI 供应商').click();
  await field('账号 ID').fill('browser-ai');
  await field('账号名称').fill('浏览器 AI');
  await field('服务地址').fill(`${origin}/v1`);
  await field('本地推理').check();
  await field('API 密钥').fill(aiKey);
  await button('保存 AI 供应商').click();
  assert.equal(await button('新增模型').count(), 0);
  assert.equal(await button('编辑模型').count(), 0);
  await button('测试连接').click();
  await page.getByText('连通', { exact: true }).first().waitFor();
  assert.ok(calls.some(({ path, authorized }) => path === '/v1/models' && authorized === `Bearer ${aiKey}`));
  const picker = (name) => page.getByRole('combobox', { name, exact: true });
  const choose = async (name, query, option) => {
    await picker(name).fill(query);
    await page.getByRole('option', { name: option }).click();
  };
  await page.getByTestId('admin-ai-settings-link').first().click();
  await choose('具体模型', 'story-model', /浏览器 AI.*小说原模型/);
  await button('添加模型').click();
  await button('保存分析模型').click();
  await page.getByText('分析模型已保存。', { exact: true }).waitFor();
  const modelForm = page.locator('form').filter({ has: picker('具体模型') });
  const modelList = page.getByRole('listbox');
  await page.getByText('暂不可用供应商', { exact: false }).first().waitFor();
  for (const width of [1050, 390]) {
    await page.setViewportSize({ width, height: 850 });
    const trigger = modelForm.getByRole('button', { name: /展开具体模型选项/ });
    await trigger.scrollIntoViewIfNeeded();
    const before = (await modelForm.boundingBox()).height;
    await trigger.click();
    await modelList.getByRole('option', { name: /小说替换组/ }).waitFor();
    const listBounds = await modelList.boundingBox();
    const inputBounds = await picker('具体模型').boundingBox();
    assert.ok(listBounds.x >= 0 && listBounds.x + listBounds.width <= width);
    assert.ok(listBounds.y >= inputBounds.y + inputBounds.height || listBounds.y + listBounds.height <= inputBounds.y);
    assert.equal((await modelForm.boundingBox()).height, before, 'opening choices does not resize the edit form');
    assert.equal(await modelList.locator('small').first().evaluate((element) => getComputedStyle(element).display), 'block');
    await picker('具体模型').press('Escape');
    await modelList.waitFor({ state: 'hidden' });
  }
  await page.setViewportSize({ width: 1050, height: 850 });
  await choose('具体模型', 'second-story', /第二个账号.*第二供应商小说模型/);
  await button('添加模型').click();
  await button('上移 second-ai / group/second-story').click();
  await button('停用 browser-ai / auto/story-model').click();
  await choose('具体模型', 'story-fast', /小说替换组/);
  await button('添加模型').click();
  await button('移除 browser-ai / group/story-fast').click();
  const expectedModels = [
    { account_id: 'second-ai', model_id: 'group/second-story', enabled: true },
    { account_id: 'browser-ai', model_id: 'auto/story-model', enabled: false },
  ];
  const saved = page.waitForResponse((response) => response.url() === `${api}/api/admin/ai/settings` && response.request().method() === 'PUT');
  await button('保存分析模型').click();
  assert.deepEqual((await saved).request().postDataJSON(), { models: expectedModels });
  await page.getByText('分析模型已保存。', { exact: true }).waitFor();
  await nav('AI 供应商').click();
  await link('管理供应商 第二个账号').click();
  await button('测试连接').click();
  await page.getByText('连通', { exact: true }).first().waitFor();
  assert.equal(calls.filter(({ payload }) => payload?.model).at(-1)?.payload.model, 'group/second-story');
  await link('返回 AI 供应商').click();
  await link('管理供应商 浏览器 AI').click();
  await button('配置用量来源').click();
  await page.getByRole('form', { name: '配置用量来源' }).getByRole('combobox').selectOption('balance_url');
  await field('JSON 额度接口地址').fill(`${origin}/usage`);
  await field('Bearer 令牌（可选）').fill(aiKey);
  await button('保存用量配置').click();
  await page.getByText('用量配置已保存。', { exact: true }).waitFor();
  const refreshing = page.waitForResponse((response) => response.url() === `${api}/api/admin/usage/ai/browser-ai/refresh`);
  await button('立即刷新 浏览器 AI 的供应商读数').click();
  const { usage } = await (await refreshing).json();
  assert.equal(usage.status, 'known');
  assert.deepEqual(usage.windows.map(({ period }) => period), ['5h', 'week']);
  assert.equal(usage.balance.remaining, 8.8);
  assert.equal(usage.metrics[0].value, 2.3);
  assert.equal(calls.at(-1)?.authorized, `Bearer ${aiKey}`);
  await page.getByText(/用量费用.*2\.3/).waitFor();
  await page.getByTestId('admin-ai-settings-link').first().click();
  await button('启用 browser-ai / auto/story-model').waitFor();
  assert.ok(await button('上移 second-ai / group/second-story').isDisabled());
  assert.ok(await button('保存分析模型').isDisabled(), 'a saved list needs no further edits');

  console.log('[provider-config] AI account, model probe and ordered model settings saved');
  await nav('TTS 供应商').click();
  await button('新增 TTS 账号').click();
  await field('账号 ID').fill('browser-tts');
  await field('账号名称').fill('浏览器 TTS');
  await field('服务地址').fill(origin);
  await field('本地合成').check();
  await field('API 密钥').fill(ttsKey);
  await button('保存 TTS 账号').click();
  await button('新增音色').click();
  await field('音色 ID').fill('test-voice');
  await field('音色名称').fill('温和旁白');
  await field('语言').fill('zh-CN');
  await field('供应商音色 ID').fill('upstream-voice');
  await button('保存音色').click();
  const configResponse = page.waitForResponse((response) =>
    response.url() === `${api}/api/admin/tts/accounts/browser-tts/config` && response.request().method() === 'GET');
  await button('编辑 TTS 账号').click();
  const { config } = await (await configResponse).json();
  assert.equal(config.credential_configured, true);
  for (const fieldName of ['api_key', 'api_key_env', 'base_url']) assert.ok(!Object.hasOwn(config, fieldName));
  assert.equal(await field('API 密钥').inputValue(), '');
  assert.equal(await field('服务地址').inputValue(), '');
  await field('API 密钥').fill(rotatedKey);
  await button('保存 TTS 账号').click();
  const synthesis = page.waitForResponse((response) => response.url() === `${api}/api/admin/tts/preview` && response.status() === 200);
  await button('试听 温和旁白').click();
  assert.deepEqual(await (await synthesis).body(), wave);
  assert.equal(calls.at(-1)?.authorized, `Bearer ${rotatedKey}`);
  assert.equal(calls.at(-1)?.payload.speaker, 'upstream-voice');
  await button('编辑音色 温和旁白').click();
  assert.equal(await field('供应商音色 ID').inputValue(), '');
  await field('音色名称').fill('清晰旁白');
  await button('保存音色').click();
  await page.getByText('清晰旁白', { exact: true }).waitFor();
  console.log('[provider-config] TTS account, rotating credentials and voice edits verified');
  const port = app.server.address().port;
  await closeServer(app.server);
  app.db.close();
  app = createApp(env);
  app.server.listen(port, '127.0.0.1');
  await once(app.server, 'listening');
  await page.reload();
  await page.getByText('清晰旁白', { exact: true }).waitFor();
  const resumed = page.waitForResponse((response) => response.url() === `${api}/api/admin/tts/preview` && response.status() === 200);
  await button('试听 清晰旁白').click();
  await resumed;
  assert.equal(calls.at(-1)?.authorized, `Bearer ${rotatedKey}`);
  await nav('AI 供应商').click();
  const defaultAfterRestart = page.waitForResponse((response) => response.url() === `${api}/api/admin/ai/settings` && response.ok());
  await link('人物分析设置').click();
  const settings = await (await defaultAfterRestart).json();
  assert.deepEqual(settings.selection, { account_id: 'second-ai', model_id: 'group/second-story' });
  assert.deepEqual(settings.models.map(({ account_id, model_id, enabled }) => ({ account_id, model_id, enabled })), expectedModels);
  await button('启用 browser-ai / auto/story-model').waitFor();
  await page.getByText('当前生效', { exact: true }).waitFor();
  console.log('[provider-config] PASS: searchable catalog, ordered models across accounts, probe and audition, rotate and persist without displaying secrets');
} finally {
  await browser.close();
  await closeServer(app.server);
  app.db.close();
  await closeServer(upstream);
  await rm(folder, { recursive: true, force: true });
}
