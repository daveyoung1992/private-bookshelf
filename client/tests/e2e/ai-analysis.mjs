// Exercise the private admin UI with a local OpenAI-compatible fixture.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../../../server/src/app.ts';
import { launchBrowser } from './_launch.mjs';

const shelf = new URL('/readest/', process.env.PBS_READER_ORIGIN || 'http://127.0.0.1:3001');
const directory = await mkdtemp(join(tmpdir(), 'pbs-ai-e2e-'));
const requests = [];
const models = [
  { id: 'story-test', name: '小说分析模型' },
  { id: 'story-backup', name: '备用分析模型' },
];
const upstream = createServer(async (request, response) => {
  if (request.url === '/v1/models') {
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: models }));
    return;
  }
  assert.equal(request.url, '/v1/chat/completions');
  const bytes = [];
  for await (const chunk of request) bytes.push(chunk);
  const payload = JSON.parse(Buffer.concat(bytes).toString('utf8'));
  let output;
  if (payload.messages.length === 1) {
    requests.push(['probe', payload.model]);
    assert.doesNotMatch(JSON.stringify(payload), /小猫|蝴蝶/);
    output = { ok: true };
  } else {
    requests.push(['chapter', payload.model]);
    if (requests.filter(([kind]) => kind === 'chapter').length === 1) {
      response.writeHead(503).end();
      return;
    }
    const material = JSON.parse(payload.messages.at(-1).content);
    const span = material.passages.find(({ text }) => text.includes('小猫在院子里追蝴蝶'));
    assert.ok(span);
    output = {
      characters: [
        { name: '小猫', aliases: [], gender: 'unknown', age: null, personality: ['好奇'], confidence: 0.91,
          evidence: [{ passage: span.id, quote: '小猫在院子里追蝴蝶' }] },
        { name: '小家伙', aliases: [], gender: 'unknown', evidence: [{ passage: span.id, quote: '一直追到篱笆边' }] },
      ],
      dialogue: [{ passage: span.id, quote: '明天再一起玩吧。', character_name: '小猫' }],
    };
  }
  response.setHeader('content-type', 'application/json');
  response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(output) }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 14, completion_tokens: 6, total_tokens: 20 } }));
});
upstream.listen(0, '127.0.0.1');
await once(upstream, 'listening');
const { server, db } = createApp({
  PBS_CORS_ORIGINS: shelf.origin, PBS_DB_PATH: join(directory, 'books.sqlite'),
  PBS_DEMO_MODE: '1', PBS_SOURCE_URL: 'https://example.org/private-bookshelf',
  PBS_AI_ACCOUNTS: JSON.stringify([{ id: 'local-test', label: '本地测试供应商', local: true,
    base_url: `http://127.0.0.1:${upstream.address().port}/v1`,
    models: models.map(({ id, name }) => ({ id, label: name, structured: true })) }]),
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const api = `http://127.0.0.1:${server.address().port}`;
const browser = await launchBrowser();
try {
  const page = await browser.newPage({ viewport: { width: 1250, height: 910 }, locale: 'zh-CN' });
  page.setDefaultTimeout(12_000);
  const origins = new Set();
  const jobViews = [];
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (/^https?:$/.test(url.protocol)) origins.add(url.origin);
    if (request.method() === 'GET' && /^\/api\/admin\/ai\/jobs\/[^/]+$/.test(url.pathname)) jobViews.push(url.searchParams.get('view'));
  });
  const button = (name) => page.getByRole('button', { name, exact: true });
  const link = (name) => page.getByRole('link', { name, exact: true });
  await page.goto(shelf.href);
  await page.getByLabel('后台地址').fill(api);
  await button('保存').click();
  await page.getByLabel('用户名', { exact: true }).fill('admin');
  await page.getByLabel('密码', { exact: true }).fill('dev-admin-change-me');
  await button('登录').click();
  await link('后台管理（书籍 / 用户）').click();
  await link('AI 供应商').click();
  await link('人物分析设置').click();
  for (const model of models) {
    await page.getByRole('combobox', { name: '具体模型', exact: true }).fill(model.name);
    await page.getByRole('option', { name: new RegExp(`本地测试供应商.*${model.name}`) }).click();
    await button('添加模型').click();
  }
  await button('保存分析模型').click();
  await page.getByText('分析模型已保存。', { exact: true }).waitFor();
  await link('AI 供应商').last().click();
  await link('管理供应商 本地测试供应商').click();
  await button('测试连接').click();
  await page.getByText('连通', { exact: true }).first().waitFor();
  await link('书库').click();
  await page.getByRole('link', { name: /管理.*儿童短篇/ }).click();
  await link('人物分析结果').click();
  await button('新建分析任务').click();
  await link('人物分析任务').click();
  await link('查看人物分析结果').click();
  await page.getByText('小猫在院子里追蝴蝶', { exact: true }).waitFor();
  await page.getByText('分析完成', { exact: true }).first().waitFor();
  assert.deepEqual(requests, [
    ['probe', 'story-test'], ['chapter', 'story-test'], ['chapter', 'story-backup'],
  ], 'the next chapter call after a 503 must use the second model');
  await link('最近使用 local-test / story-backup').first().waitFor();
  assert.ok(jobViews.includes('status') && jobViews.includes('page'));
  assert.ok(!jobViews.includes('review') && !jobViews.includes(null));
  await button('开始复核').click();
  const characters = page.getByRole('combobox', { name: /选择人物/ });
  await characters.selectOption({ label: '小猫' });
  await page.getByLabel('姓名', { exact: true }).fill('小猫咪');
  await characters.selectOption({ label: '小家伙' });
  await button('刷新结果').click();
  await page.getByRole('combobox', { name: /将当前人物合并到/ }).selectOption({ label: '小猫咪' });
  assert.equal(jobViews.filter((view) => view === 'review').length, 1);
  await button('保存复核草稿').click();
  await page.getByText('复核草稿已保存。', { exact: true }).waitFor();
  await button('确认人物复核').click();
  await page.getByText('人物复核已确认。', { exact: true }).waitFor();
  await page.reload();
  await page.getByText('已确认', { exact: true }).waitFor();
  assert.equal(await characters.locator('option').count(), 1);
  await button('开始复核').click();
  assert.equal(await page.getByLabel('姓名', { exact: true }).inputValue(), '小猫咪');
  assert.equal(await page.getByLabel('别名（每行一个）').inputValue(), '小家伙');
  await page.screenshot({ path: '/tmp/pbs-ai-analysis.png', fullPage: true });
  await link('AI 供应商').click();
  await page.getByText(/40 Token · 3 次/).waitFor();
  await link('人物分析设置').click();
  const modelRow = (id) => page.getByRole('row').filter({ has: page.getByText(`local-test / ${id}`, { exact: true }) });
  await modelRow('story-test').getByText('20 Token · 2 次', { exact: true }).waitFor();
  await modelRow('story-backup').getByText('20 Token · 1 次', { exact: true }).waitFor();
  await modelRow('story-test').getByText('冷却中', { exact: true }).waitFor();
  await modelRow('story-test').getByText('供应商当前不可用。', { exact: true }).waitFor();
  await modelRow('story-backup').getByText('当前生效', { exact: true }).waitFor();
  assert.equal(requests.length, 3, 'viewing results and usage must not dispatch another analysis');
  assert.deepEqual([...origins].sort(), [api, shelf.origin].sort());
  assert.deepEqual(errors, []);
  console.log('[ai] PASS: first model 503, immediate fallback, task attribution, per-model usage, cooldown and confirmed review');
} finally {
  await browser.close();
  await Promise.all([server, upstream].map((process) => new Promise((resolve) => process.close(resolve))));
  db.close();
  await rm(directory, { recursive: true, force: true });
}
