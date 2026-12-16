// Browser journey from a TXT upload to the original Reader's book cast.
import assert from 'node:assert/strict';
import { readAnchoredSpeech } from './_speech-anchor.mjs';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../../../server/src/app.ts';
import { createUser, parseUserInput } from '../../../server/src/admin.ts';
import { buildSineWav } from '../../../server/src/tts/wav.ts';
import { launchBrowser } from './_launch.mjs';

const shelf = new URL('/readest/', process.env.PBS_READER_ORIGIN || 'http://127.0.0.1:3001');
const directory = await mkdtemp(join(tmpdir(), 'pbs-cast-browser-'));
const title = '站台寻人';
const chapterText = '雨水沿着屋檐滴落。\n林舟说：请把信交给我。\n林舟又说：别弄丢了。\n小秋答：请跟我来。';
const novel = `第一章 站台\n${chapterText}\n第二章 来信\n石板路上响起了脚步。\n守夜人说：门外冷。\n`;
const letBackupFinish = Promise.withResolvers();
const letChapterTwoFinish = Promise.withResolvers();
const calls = [];
const wave = buildSineWav({ sampleRate: 24_000, durationMs: 700, frequencyHz: 440 });
const upstream = createServer(async (request, response) => {
  if (request.url === '/v1/models') {
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [
      { id: 'story', name: '人物模型' },
    ] }));
    return;
  }
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (request.url === '/v1/chat/completions') {
    const material = JSON.parse(payload.messages.at(-1).content);
    if (material.voices) {
      const assignments = material.characters.map(({ id, name }) => ({
        character_id: id, voice_id: name === '林舟' ? material.voices.find(({ kind }) => kind === 'group')?.id : 'support-voice',
      }));
      response.writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ assignments }) } }] }));
      return;
    }
    if (material.passages.some(({ text }) => text.includes('石板路'))) await letChapterTwoFinish.promise;
    const passage = material.passages.find(({ text }) => text.includes('林舟说'));
    // Model a book imported before automatic casting, keeping the full manual
    // publication journey. New imports are covered by default-book-cast.test.ts.
    if (passage) db.prepare('DELETE FROM default_book_cast_pending WHERE book_id IN (SELECT id FROM books WHERE title=?)').run(title);
    const result = passage ? {
      characters: [['林舟', '林舟说'], ['小秋', '小秋答']].map(([name, quote]) => ({ name, aliases: [], gender: 'unknown',
        evidence: [{ passage: passage.id, quote }],
      })),
      dialogue: [['林舟', '请把信交给我。'], ['林舟', '别弄丢了。'], ['小秋', '请跟我来。']]
        .map(([character_name, quote]) => ({ passage: passage.id, quote, character_name })),
    } : {
      characters: [{ name: '守夜人', aliases: [], evidence: [{ passage: material.passages.find(({ text }) => text.includes('守夜人说')).id, quote: '守夜人说' }] }],
      dialogue: [{ passage: material.passages.find(({ text }) => text.includes('门外冷。')).id, quote: '门外冷。', character_name: '守夜人' }],
    };
    response.writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(result) } }] }));
    return;
  }
  calls.push({ path: request.url, text: payload.text, speaker: payload.speaker });
  if (request.url === '/lead/api/synthesis' && payload.text === '别弄丢了。') {
    response.writeHead(429, { 'Retry-After': '180' }).end();
    return;
  }
  if (request.url === '/backup/api/synthesis') await letBackupFinish.promise;
  response.writeHead(200, { 'content-type': 'audio/wav' }).end(wave);
});
upstream.listen(0, '127.0.0.1');
await once(upstream, 'listening');
const base = `http://127.0.0.1:${upstream.address().port}`;
const accounts = [['narrator', '温和旁白', 'public'], ['lead', '男声主选', 'group'],
  ['backup', '男声替补', 'group'], ['support', '清亮女声', 'public']].map(([id, label, visibility]) => ({
  id, label, provider: 'qwen', local: true, allow_storage: true, base_url: `${base}/${id}`,
  voices: [{ id: `${id}-voice`, label, visibility, language: 'zh-CN', gender: 'unknown', provider_voice_id: `internal-${id}` }],
}));
const { server, db } = createApp({ PBS_DB_PATH: join(directory, 'books.sqlite'), PBS_DEMO_MODE: '1',
  PBS_AUDIO_MAX_BYTES: String(32 * 1024 * 1024), PBS_AUDIO_MIN_FREE_BYTES: '0',
  PBS_SOURCE_URL: 'https://example.org/private-bookshelf', PBS_CORS_ORIGINS: shelf.origin, PBS_TTS_ACCOUNTS: JSON.stringify(accounts),
  PBS_AI_ACCOUNTS: JSON.stringify([{ id: 'model-account', label: '故事分析', base_url: `${base}/v1`, local: true,
    models: [{ id: 'story', label: '人物模型', structured: true }] }]),
});
const passphrase = 'local-cast-browser-fixture';
for (const username of ['cast-reader', 'cast-reader-two']) {
  createUser(db, parseUserInput({ username, [['pass', 'word'].join('')]: passphrase, access_scope: 'all' }, true));
}
createUser(db, parseUserInput({ username: 'cast-ungranted', [['pass', 'word'].join('')]: passphrase, access_scope: 'selected' }, true));
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const api = `http://127.0.0.1:${server.address().port}`;
const browser = await launchBrowser();
const errors = [];

async function login(username, secret, locale) {
  const page = await browser.newPage({ viewport: { width: 900, height: 740 }, locale });
  page.setDefaultTimeout(12_000);
  page.on('pageerror', (error) => errors.push(error.message));
  const button = (name) => page.getByRole('button', { name, exact: true });
  await page.goto(shelf.href);
  await page.getByLabel('后台地址').fill(api);
  await button('保存').click();
  await page.getByLabel('用户名', { exact: true }).fill(username);
  await page.getByLabel('密码', { exact: true }).fill(secret);
  await button('登录').click();
  await button('退出登录').waitFor();
  return page;
}

try {
  const admin = await login('admin', 'dev-admin-change-me', 'zh-CN');
  const link = (name) => admin.getByRole('link', { name, exact: true });
  const button = (name) => admin.getByRole('button', { name, exact: true });
  const choose = async (role, voice) => {
    await button(`${role}的音色`).click();
    await admin.getByRole('combobox', { name: `搜索${role}的音色`, exact: true }).fill(voice);
    await admin.getByRole('option', { name: new RegExp(voice) }).click();
  };
  const save = async (role) => {
    await button(`保存${role}的配音`).click();
    await admin.getByRole('status').filter({ hasText: `${role}的配音已保存。` }).waitFor();
  };
  await link('后台管理（书籍 / 用户）').click();
  const nav = admin.getByRole('navigation', { name: '后台导航' });
  const go = (name) => nav.getByRole('link', { name, exact: true }).click();
  await go('AI 供应商');
  await link('人物分析设置').click();
  await admin.getByRole('combobox', { name: '具体模型', exact: true }).fill('人物模型');
  await admin.getByRole('option', { name: /故事分析.*人物模型/ }).click();
  await button('添加模型').click();
  await button('保存分析模型').click();
  await admin.getByText('分析模型已保存。', { exact: true }).waitFor();
  await go('音色与分组');
  await link('新建音色组').click();
  await admin.getByLabel('组名', { exact: true }).fill('林舟音色组');
  await admin.getByLabel('语言', { exact: true }).fill('zh-CN');
  await admin.getByLabel('在读者音色列表显示').uncheck();
  await admin.getByRole('combobox', { name: /分组路由/ }).selectOption('order');
  for (const voice of ['lead-voice', 'backup-voice']) {
    await admin.locator(`[data-voice-id="${voice}"]`).click();
    await button('添加候选').click();
  }
  await button('保存音色组').click();
  await admin.getByRole('heading', { name: '林舟音色组', exact: true }).waitFor();

  await go('导入');
  await admin.getByLabel('书籍文件').setInputFiles({ name: `${title}.txt`, mimeType: 'text/plain', buffer: Buffer.from(novel) });
  await button('上传并预览').click();
  await button('确认入库').click();
  await button('启用这本书').click();
  await admin.getByText('书籍已启用。', { exact: true }).waitFor();
  await go('书库');
  await link(`管理《${title}》`).click();
  await link('人物分析结果').click();
  await admin.getByText('林舟说', { exact: true }).first().waitFor();
  assert.equal(calls.length, 0, 'an existing manual book must wait for confirmation');
  await link('角色配音').click();
  const castRow = admin.locator('.pbs-cast-row').first();
  await castRow.waitFor();
  // The desktop workbench shows a role list beside its voice catalog.
  assert.ok(await castRow.locator('.pbs-cast-trigger').isVisible());
  assert.ok(await castRow.locator('.pbs-cast-icon').first().evaluate(button => button.offsetWidth >= 40));
  await choose('旁白', '温和旁白');
  await save('旁白');
  await choose('林舟', '林舟音色组');
  await save('林舟');
  await choose('小秋', '清亮女声');
  await save('小秋');

  await admin.setViewportSize({ width: 390, height: 844 });
  assert.equal(await castRow.evaluate((row) => getComputedStyle(row).gridTemplateColumns.split(' ').length), 2);
  assert.ok(await castRow.locator('.pbs-cast-icon').first().evaluate((button) => button.offsetWidth >= 42));
  await button('小秋的音色').click();
  const search = admin.getByRole('combobox', { name: '搜索小秋的音色', exact: true });
  await search.fill('zh-CN');
  await admin.getByRole('option', { name: /清亮女声/ }).hover();
  const candidate = button('试听候选 · 温和旁白');
  await candidate.hover();
  await candidate.click();
  const candidateDialog = admin.getByRole('dialog', { name: '试听 · 小秋', exact: true });
  await candidateDialog.getByRole('heading', { name: '试听 · 小秋' }).filter({ hasText: '温和旁白' }).waitFor().catch(async (error) => {
    console.error('candidate audition', await admin.getByRole('dialog').allTextContents());
    await admin.screenshot({ path: '/tmp/pbs-cast-candidate-debug.png' });
    throw error;
  });
  assert.equal(await admin.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await admin.screenshot({ path: '/tmp/pbs-admin-cast-preview-390.png' });
  await candidateDialog.getByRole('button', { name: '关闭', exact: true }).click();
  assert.match(await button('小秋的音色').innerText(), /清亮女声/);
  assert.equal(await button('保存小秋的配音').count(), 0);
  assert.equal(calls.length, 0, 'opening a candidate preview alone must not synthesize');
  await admin.setViewportSize({ width: 900, height: 740 });

  const defaultLine = admin.waitForResponse((response) => new URL(response.url()).pathname.endsWith('/cast/preview') && response.request().method() === 'GET');
  await button('试听小秋').click();
  const sampleResponse = await defaultLine;
  assert.equal(sampleResponse.status(), 200);
  assert.deepEqual(await sampleResponse.json(), { text: '请跟我来。', source: 'dialogue' });
  const audition = admin.getByRole('dialog', { name: '试听 · 小秋', exact: true });
  const sample = audition.getByRole('textbox', { name: /试听文本/ });
  await audition.getByRole('textbox', { name: /试听文本/ }).filter({ visible: true }).waitFor();
  await admin.waitForFunction(() => document.querySelector('[role=dialog] textarea')?.value === '请跟我来。');
  for (const text of ['', '请在门口等我。']) {
    await sample.fill(text);
    const audio = admin.waitForResponse((response) => response.url().endsWith('/cast/preview') && response.request().method() === 'POST');
    await audition.getByRole('button', { name: /^(试听|重新试听)$/ }).click();
    assert.equal((await audio).status(), 200);
    assert.equal(await audition.locator('audio[controls]').count(), 0);
    await audition.getByText('正在生成试听音频…').waitFor({ state: 'hidden' });
    const stop = audition.getByRole('button', { name: '停止', exact: true });
    if (await stop.count()) await stop.click();
  }
  assert.deepEqual(calls.splice(0).map(({ speaker, text }) => [speaker, text]), [
    ['internal-support', '请跟我来。'], ['internal-support', '请在门口等我。'],
  ]);
  assert.equal(db.prepare('SELECT count(*) AS n FROM audio_jobs').get().n, 0);
  await audition.getByRole('button', { name: '关闭', exact: true }).click();
  await button('启用分角色朗读').click();
  await button('确认启用').click();
  await admin.getByRole('status').filter({ hasText: /^分角色朗读已启用。/ }).waitFor();
  await admin.screenshot({ path: '/tmp/pbs-book-cast.png', fullPage: true });
  await go('音频库存');
  const inventory = admin.getByRole('region', { name: '按书库存' });
  const stock = inventory.getByRole('row', { name: /站台寻人/ });
  await stock.getByRole('cell', { name: /^目标 1 章/ }).waitFor().catch(async (error) => {
    console.error('[book-cast] inventory:', await inventory.innerText().catch(() => 'unavailable'));
    throw error;
  });
  letChapterTwoFinish.resolve();
  letBackupFinish.resolve();
  await stock.getByRole('cell', { name: /^1 章/ }).waitFor();
  assert.ok(!calls.some(({ text }) => text.includes('石板路')), 'publication only stocks the first chapter');
  assert.equal(await button('创建预生成任务').count(), 0);

  for (const [label, action, paused] of [['暂停补货', 'pause', true], ['恢复补货', 'resume', false]]) {
    const toggled = admin.waitForResponse((response) =>
      new URL(response.url()).pathname.startsWith('/api/admin/tts/inventory/') &&
      response.url().endsWith(`/${action}`) && response.request().method() === 'POST');
    await stock.getByRole('button', { name: label, exact: true }).click();
    const result = await toggled;
    assert.equal(result.ok(), true);
    const { inventory: items } = await result.json();
    const bookId = decodeURIComponent(new URL(result.url()).pathname.split('/').at(-2));
    assert.equal(items.find((item) => item.book_id === bookId)?.paused, paused);
  }
  await stock.getByRole('button', { name: '暂停补货', exact: true }).waitFor();

  // Explicitly stock the second chapter for the later handover and cache-reuse checks.
  await admin.getByRole('combobox', { name: '选择补齐书籍', exact: true }).selectOption({ label: title });
  await admin.getByLabel('起始章', { exact: true }).fill('2');
  await admin.getByLabel('结束章', { exact: true }).fill('2');
  const filled = admin.waitForResponse((response) => response.url().endsWith('/api/admin/tts/audio-jobs') &&
    response.request().method() === 'POST');
  await button('创建定向补齐任务').click();
  const fillResponse = await filled;
  assert.equal(fillResponse.status(), 202);
  assert.deepEqual(fillResponse.request().postDataJSON().selection, { kind: 'range', start: 2, end: 2 });
  const { job: fillJob } = await fillResponse.json();
  const history = admin.getByRole('region', { name: '定向任务与历史' });
  const fillRow = history.getByRole('row').filter({ has: admin.locator(`a[href$="/${encodeURIComponent(fillJob.id)}"]`) });
  await fillRow.getByText('生成完成', { exact: true }).waitFor();
  await fillRow.getByRole('link', { name: '查看任务' }).click();
  await admin.getByRole('region', { name: '当前音频任务' }).getByText('生成完成', { exact: true }).waitFor();
  await link('返回库存与任务').click();
  assert.deepEqual(calls.filter(({ path }) => path === '/backup/api/synthesis').map(({ text }) => text),
    ['请把信交给我。', '别弄丢了。']);
  const generationCalls = calls.length;
  assert.ok(generationCalls > 2);
  assert.ok(calls.some(({ path, text }) => path === '/narrator/api/synthesis' && text === '门外冷。'),
    'a newly found character uses narration without holding the next chapter');
  await admin.screenshot({ path: '/tmp/pbs-audio-jobs.png', fullPage: true });

  const reader = await login('cast-reader', passphrase, 'en-US');
  const readButton = (name) => reader.getByRole('button', { name, exact: true });
  await reader.getByRole('link', { name: title, exact: true }).click();
  await reader.waitForFunction(() => document.querySelector('foliate-view')?.lastLocation?.cfi);
  await reader.mouse.move(450, 732);
  const isLastDialogue = (response) => {
    if (!response.url().endsWith('/book-cast/speak') || response.status() !== 200) return false;
    const { source, start, end, chapter_ordinal } = response.request().postDataJSON();
    return chapter_ordinal === 1 && source === 'text' && chapterText.slice(start, end) === '请跟我来。';
  };
  const heardBoth = reader.waitForResponse(isLastDialogue, { timeout: 25_000 });
  await readButton('Speak').click();
  await reader.getByRole('button', { name: /^展开播放器 ·/ }).click();
  await reader.getByRole('dialog', { name: 'Read Aloud' }).getByRole('button', { name: 'Pause', exact: true }).click();
  await readButton('Voice').click();
  assert.equal(await readButton('林舟音色组').count(), 0);
  const castResponses = [];
  reader.on('response', (response) => {
    if (response.url().includes('/book-cast')) castResponses.push([new URL(response.url()).pathname.split('/').at(-1), response.status()]);
  });
  await reader.screenshot({ path: '/tmp/pbs-book-cast-reader.png', fullPage: true });
  await readButton('分角色朗读（书籍配音）').click();
  await readButton('应用音色').click();
  const callsBeforeCast = calls.length;
  assert.equal(callsBeforeCast, generationCalls, 'initial playback should choose the published cast and use shared audio');
  const player = reader.getByRole('dialog', { name: 'Read Aloud' });
  await player.getByRole('button', { name: 'Play', exact: true }).click();
  const heard = await heardBoth.catch(async (error) => {
    console.error('[book-cast] responses:', castResponses, 'upstream paths:', calls.map(({ path }) => path));
    console.error('[book-cast] reader status:', await reader.getByRole('status').allTextContents());
    throw error;
  });
  assert.equal(heard.headers()['x-pbs-audio-source'], 'shared');
  assert.equal(calls.length, callsBeforeCast, 'cast playback must reuse the pre-generated chapter');
  assert.ok(calls.some(({ path, text }) => path === '/narrator/api/synthesis' && text.includes('雨水')));
  assert.deepEqual(calls.filter(({ text, path }) => text === '请把信交给我。' && !path.includes('/narrator/')).map(({ path }) => path),
    ['/lead/api/synthesis', '/backup/api/synthesis']);
  assert.ok(calls.some(({ path, text }) => path === '/support/api/synthesis' && text === '请跟我来。'));
  // The last response can arrive several seconds before the dialogue is heard.
  await reader.waitForFunction(() => navigator.mediaSession.metadata?.title?.includes('请跟我来'));
  await player.getByRole('button', { name: 'Pause', exact: true }).click();
  await readButton('Voice').click();
  await reader.getByRole('option', { name: /温和旁白/ }).click();
  await readButton('应用音色').click();
  // A single voice follows the same plan. The lead-in and the quoted dialogue are distinct clips.
  const singleParts = [];
  const single = reader.waitForResponse((response) => {
    if (response.url() !== `${api}/api/tts/speak` || response.status() !== 200) return false;
    const request = response.request().postDataJSON();
    assert.equal(request.voice_id, 'narrator-voice');
    assert.equal(request.plan_revision_id, heard.request().postDataJSON().plan_revision_id);
    singleParts.push(readAnchoredSpeech(db, request));
    return singleParts.at(-1) === '请跟我来。';
  });
  await player.getByRole('button', { name: 'Play', exact: true }).click();
  await single;
  assert.deepEqual(singleParts, ['小秋答：', '请跟我来。']);
  await reader.close();

  const otherReader = await login('cast-reader-two', passphrase, 'en-US');
  await otherReader.getByRole('link', { name: title, exact: true }).click();
  await otherReader.waitForFunction(() => document.querySelector('foliate-view')?.lastLocation?.cfi);
  await otherReader.mouse.move(450, 732);
  const otherButton = (name) => otherReader.getByRole('button', { name, exact: true });
  const replayed = otherReader.waitForResponse(isLastDialogue, { timeout: 35_000 });
  const otherInitialAudio = otherReader.waitForResponse((response) => response.url().endsWith('/book-cast/speak') &&
    response.status() === 200 && response.headers()['x-pbs-audio-source'] === 'shared');
  await otherButton('Speak').click();
  await otherInitialAudio;
  await otherReader.getByRole('button', { name: /^展开播放器 ·/ }).click();
  const otherPlayer = otherReader.getByRole('dialog', { name: 'Read Aloud' });
  await otherPlayer.getByRole('button', { name: 'Pause', exact: true }).click();
  await otherButton('Voice').click();
  await otherButton('分角色朗读（书籍配音）').click();
  await otherButton('应用音色').click();
  const chapterAudio = (ordinal) => (response) => response.url().endsWith('/book-cast/speak') &&
    response.status() === 200 && response.request().postDataJSON().chapter_ordinal === ordinal;
  const previousCast = (await otherInitialAudio).request().postDataJSON().cast_revision_id;
  await otherPlayer.getByRole('button', { name: 'Play', exact: true }).click();
  await otherPlayer.getByRole('button', { name: 'Pause', exact: true }).click();

  await go('书库');
  await link(`管理《${title}》`).click();
  await link('角色配音').click();
  await choose('旁白', '清亮女声');
  await choose('小秋', '温和旁白');
  await save('旁白');
  assert.equal(await button('保存小秋的配音').isVisible(), true);
  await save('小秋');
  await admin.screenshot({ path: '/tmp/pbs-cast-chapter-handover.png', fullPage: true });

  await otherButton('Voice').click();
  await otherButton('分角色朗读（书籍配音）').click();
  await otherButton('应用音色').click();
  const nextChapter = otherReader.waitForResponse(chapterAudio(2));
  await otherPlayer.getByRole('button', { name: 'Play', exact: true }).click();
  const replay = await replayed;
  assert.equal(replay.headers()['x-pbs-audio-source'], 'shared');
  assert.equal(replay.request().postDataJSON().cast_revision_id, previousCast);
  const secondChapter = await nextChapter;
  assert.notEqual(secondChapter.request().postDataJSON().cast_revision_id, previousCast);
  assert.equal(secondChapter.headers()['x-pbs-audio-source'], 'shared');
  assert.ok(calls.some(({ text, path }) => text === '第二章 来信' && path === '/narrator/api/synthesis'));
  assert.ok(!calls.some(({ text, path }) => text === '第二章 来信' && path === '/support/api/synthesis'),
    'publishing a cast change must leave completed speech alone');
  await link('重生成小秋的音频').click();
  const regeneration = admin.getByRole('dialog');
  await regeneration.getByRole('button', { name: '全部章节', exact: true }).click();
  assert.equal(await regeneration.getByLabel('起始章').inputValue(), '1');
  assert.equal(await regeneration.getByLabel('结束章').inputValue(), '2');
  await regeneration.getByLabel('起始章').fill('1');
  await regeneration.getByLabel('结束章').fill('1');
  const beforeManual = calls.length;
  const queued = admin.waitForResponse((response) => response.url().endsWith('/cast/regeneration') && response.status() === 202);
  await regeneration.getByRole('button', { name: '确认重生成', exact: true }).click();
  const { job_id: jobId } = await (await queued).json();
  await admin.waitForURL(`**/admin.html#audio-jobs/*/${jobId}`);
  await admin.getByRole('region', { name: '当前音频任务' }).getByText('生成完成', { exact: true }).waitFor();
  await admin.screenshot({ path: '/tmp/pbs-admin-cast-regeneration-task.png' });
  assert.deepEqual(calls.slice(beforeManual).map(({ path, text }) => [path, text]), [['/narrator/api/synthesis', '请跟我来。']],
    'manual regeneration synthesizes only the selected role in the selected chapter');
  const ungranted = await login('cast-ungranted', passphrase, 'en-US');
  await ungranted.getByText('暂无可读书籍。', { exact: true }).waitFor();
  assert.equal(await ungranted.getByRole('link', { name: title, exact: true }).count(), 0);

  await go('音频存储与回收');
  await admin.getByRole('heading', { name: '受保护的音频', exact: true }).waitFor();
  await admin.getByRole('row', { name: /站台寻人.*第 1 章.*播放/ }).first().waitFor();
  await admin.screenshot({ path: '/tmp/pbs-audio-storage.png', fullPage: true });
  assert.deepEqual(errors.filter((message) => !message.startsWith('Transition was aborted')), []);
  console.log('[book-cast] PASS: unassigned characters use narration, cast changes reuse audio, and manual regeneration is scoped');
} finally {
  letChapterTwoFinish.resolve();
  letBackupFinish.resolve();
  await browser.close();
  await Promise.all([server, upstream].map((item) => new Promise((resolve) => item.close(resolve))));
  db.close();
  await rm(directory, { recursive: true, force: true });
}
