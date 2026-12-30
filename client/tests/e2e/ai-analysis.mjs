// Exercise the private admin UI with a local OpenAI-compatible fixture.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../../../server/src/app.ts';
import { launchBrowser } from './_launch.mjs';
import { openAdminSection, openAdminSetting, openBookCast } from './_admin-navigation.mjs';

const shelf = new URL('/readest/', process.env.PBS_READER_ORIGIN || 'http://127.0.0.1:3001');
const directory = await mkdtemp(join(tmpdir(), 'pbs-ai-e2e-'));
const requests = [];
const models = [
  { id: 'story-test', name: '小说分析模型', account: 'local-test', label: '本地测试供应商' },
  { id: 'story-backup', name: '备用分析模型', account: 'local-backup', label: '本地备用供应商' },
];
const upstream = createServer(async (request, response) => {
  if (request.url === '/v1/models' || request.url === '/backup/models') {
    const model = models[request.url.startsWith('/backup/') ? 1 : 0];
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: model.id, name: model.name }] }));
    return;
  }
  assert.ok(['/v1/chat/completions', '/backup/chat/completions'].includes(request.url));
  const bytes = [];
  for await (const chunk of request) bytes.push(chunk);
  const payload = JSON.parse(Buffer.concat(bytes).toString('utf8'));
  let output;
  if (payload.messages.length === 1) {
    requests.push(['probe', payload.model]);
    assert.doesNotMatch(JSON.stringify(payload), /小猫|蝴蝶/);
    output = { ok: true };
  } else if (JSON.parse(payload.messages.at(-1).content).characters?.[0]?.character_id) {
    const { characters } = JSON.parse(payload.messages.at(-1).content);
    requests.push(['brief', payload.model, characters.length]);
    output = { characters: characters.map(({ character_id, name }) =>
      ({ character_id, tier: 'main', identity: name, intro: '自动生成的人物简介' })), relations: [] };
  } else {
    requests.push(['chapter', payload.model]);
    if (requests.filter(([kind]) => kind === 'chapter').length === 1) {
      // A supplier's explicit retry deadline keeps the cooldown observable while the other account continues.
      response.writeHead(503, { 'Retry-After': '120' }).end();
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
  PBS_AI_ACCOUNTS: JSON.stringify(models.map(({ id, name, account, label }, index) => ({ id: account, label, local: true,
    base_url: `http://127.0.0.1:${upstream.address().port}/${index ? 'backup' : 'v1'}`,
    models: [{ id, label: name, structured: true }] }))),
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
  await openAdminSetting(page, '分析服务');
  await link('分析模型顺序').click();
  for (const model of models) {
    await link(model.label).click();
    await page.getByRole('searchbox', { name: '搜索模型' }).fill(model.id);
    await button(`添加 ${model.id}`).click();
    await button(`已添加 ${model.id}`).waitFor();
    await link('查看分析模型顺序').click();
  }
  await link('返回').click();
  await link('本地测试供应商').click();
  await button('测试连接').click();
  await page.getByText(/^连通 · \d+ ms$/).waitFor();
  const title = '示例 · 儿童短篇';
  await openAdminSection(page, '任务');
  await page.getByRole('tab', { name: '历史记录' }).click();
  const [bookId] = await page.getByRole('combobox', { name: '按书筛选' }).selectOption({ label: title });
  const origin = new URL(page.url()).hash;
  await link('章节分析').click();
  assert.equal(await page.getByRole('combobox', { name: '选择书籍' }).inputValue(), bookId);
  await button('全书').click();
  await button('下一步，核对范围').click();
  await page.getByText(/仅补缺，保留现有录音，不更新音频/).waitFor();
  await page.getByText('首次分析 1 章', { exact: true }).waitFor();
  const accepted = page.waitForResponse(response => new URL(response.url()).pathname === '/api/admin/ai/jobs' && response.request().method() === 'POST');
  await button('确认分析 1 章').click();
  const receipt = await accepted;
  assert.equal(receipt.status(), 202);
  const current = db.prepare('SELECT content_version,content_hash FROM books WHERE id=?').get(bookId);
  const { request_id, ...input } = receipt.request().postDataJSON();
  assert.match(request_id, /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i);
  assert.deepEqual(input, { mode: 'missing', target: {
    book_id: bookId, analysis_base: `${current.content_version}:${current.content_hash}`, ranges: [{ start: 1, end: 1 }],
  } });
  const { job } = await receipt.json();
  assert.equal(job.targeted, true);
  await page.waitForURL(url => url.hash === `#tasks/detail/${encodeURIComponent(`ai:${job.id}`)}?${origin.split('?')[1]}`);
  await page.getByRole('heading', { name: '章节分析', level: 1, exact: true }).waitFor();
  assert.equal(await link('返回任务列表').getAttribute('href'), origin);
  await link('查看人物分析结果').click();
  await page.getByText('小猫在院子里追蝴蝶', { exact: true }).waitFor();
  await page.getByText('分析任务完成', { exact: true }).first().waitFor();
  async function waitForBrief(count) {
    for (let i = 0; i < 200; i++) {
      const row = db.prepare('SELECT status, brief_json FROM book_character_briefs WHERE book_id=?').get(bookId);
      if (row?.status === 'ready' && JSON.parse(row.brief_json).characters.length === count) return;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.fail('automatic character brief did not finish');
  }
  await waitForBrief(2);
  assert.deepEqual(requests, [
    ['probe', 'story-test'], ['chapter', 'story-test'], ['chapter', 'story-backup'], ['brief', 'story-backup', 2],
  ], 'the next chapter call after a 503 must use the second model');
  await link('最近使用 local-backup / story-backup').first().waitFor();
  assert.ok(jobViews.includes('status') && jobViews.includes('page'));
  assert.ok(!jobViews.includes('review') && !jobViews.includes(null));
  await openBookCast(page, title);
  async function editRole(name) {
    await button(`${name}详情`).click();
    const role = page.getByRole('region', { name, exact: true });
    await role.getByRole('button', { name: '别名与合并', exact: true }).click();
    await role.getByRole('tab', { name: '别名', selected: true }).waitFor();
    return role;
  }
  const cat = await editRole('小猫');
  const aliasField = cat.getByRole('textbox', { name: '添加或修改别名' });
  await aliasField.fill('小猫咪');
  await cat.getByRole('tab', { name: '角色合并' }).click();
  await cat.getByRole('button', { name: /^小家伙/, pressed: false }).click();
  await cat.getByText(/别名有未保存的改动/).waitFor();
  assert.ok(await button('确认合并人物').isDisabled());
  await cat.getByRole('tab', { name: '别名', exact: true }).click();
  assert.equal(await aliasField.inputValue(), '小猫咪');
  await button('保存别名').click();
  await page.getByText('别名已保存。', { exact: true }).waitFor();
  await button('全部人物与配音').click();
  await button('小家伙详情').waitFor();
  // Reload before looking up the merge target by its newly persisted alias.
  await page.reload();
  const merged = await editRole('小家伙');
  await merged.getByRole('tab', { name: '角色合并' }).click();
  await merged.getByRole('searchbox', { name: '搜索要保留的人物或别名' }).fill('小猫咪');
  await merged.getByRole('button', { name: /^小猫/, pressed: false }).click();
  await button('确认合并人物').click();
  const confirm = page.getByRole('dialog', { name: '确认角色合并', exact: true });
  await confirm.getByText(/将 小家伙 .*归到 小猫/).waitFor();
  await confirm.getByRole('button', { name: '确认合并', exact: true }).click();
  await page.getByText(/角色合并已保存/).waitFor();
  await page.reload();
  await button('小猫详情').waitFor();
  assert.equal(await button('小家伙详情').count(), 0);
  await waitForBrief(1);
  assert.deepEqual(requests.filter(([kind]) => kind === 'brief'), [
    ['brief', 'story-backup', 2], ['brief', 'story-backup', 1],
  ]);
  const savedAliases = await editRole('小猫');
  const aliases = savedAliases.getByRole('button', { name: /^编辑别名/ });
  assert.deepEqual((await aliases.allTextContents()).sort(), ['小家伙', '小猫咪'].sort());
  await openBookCast(page, title);
  await button('小猫详情').waitFor();
  assert.ok(!jobViews.includes('review') && !jobViews.includes(null), 'editing one role should not fetch the full analysis review');
  await page.screenshot({ path: '/tmp/pbs-ai-analysis.png', fullPage: true });
  await openAdminSetting(page, '分析服务');
  for (const model of models) {
    await link(model.label).click();
    await link('用量与额度').click();
    await page.getByText(model === models[0] ? '20 Token' : '60 Token', { exact: true }).waitFor();
    await link('调用明细').click();
    // Chapter usage records carry attribution and token counts, without a response status.
    const count = model === models[0] ? 2 : 3;
    await page.getByText(`共 ${count} 次调用`, { exact: true }).waitFor();
    await page.getByRole('link', { name: new RegExp(`^${model.id} · 章节分析 · `) }).waitFor();
    if (model === models[0]) await link(`${model.id} · 连接测试 · 成功`).waitFor();
    assert.equal(await page.getByRole('link', { name: new RegExp(`^${model.id} · `) }).count(), count);
    await openAdminSetting(page, '分析服务');
  }
  await link('分析模型顺序').click();
  const modelRow = (id) => page.getByRole('group', { name: `${models.find(model => model.id === id).account} / ${id}`, exact: true });
  await modelRow('story-test').getByText('20 Token · 2 次', { exact: true }).waitFor();
  await modelRow('story-backup').getByText('60 Token · 3 次', { exact: true }).waitFor();
  await modelRow('story-test').getByText('冷却中', { exact: true }).waitFor();
  await modelRow('story-test').getByText('供应商当前不可用。', { exact: true }).waitFor();
  await modelRow('story-backup').getByText('当前生效', { exact: true }).waitFor();
  assert.equal(requests.length, 5, 'viewing results and usage must not dispatch another analysis');
  assert.deepEqual([...origins].sort(), [api, shelf.origin].sort());
  assert.deepEqual(errors, []);
  console.log('[ai] PASS: first model 503, immediate fallback, task attribution, per-model usage, cooldown and saved aliases and role merge');
} finally {
  await browser.close();
  await Promise.all([server, upstream].map((process) => new Promise((resolve) => process.close(resolve))));
  db.close();
  await rm(directory, { recursive: true, force: true });
}
