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
import { chooseLockScreenTitle } from './_lock-screen.mjs';
import { openAdminSetting, openAdminSection, openBookCast, openBookChapters, openBookImport, openVoiceGroups } from './_admin-navigation.mjs';

const shelf = new URL('/readest/', process.env.PBS_READER_ORIGIN || 'http://127.0.0.1:3001');
const directory = await mkdtemp(join(tmpdir(), 'pbs-cast-browser-'));
const title = '站台寻人';
const chapterText = '雨水沿着屋檐滴落。\n林舟说：请把信交给我。\n林舟又说：别弄丢了。\n小秋答：请跟我来。';
const novel = `第一章 站台\n${chapterText}\n第二章 来信\n石板路上响起了脚步。\n守夜人说：门外冷。\n`;
const letBackupFinish = Promise.withResolvers();
const letChapterTwoFinish = Promise.withResolvers();
const calls = [];
const wave = buildSineWav({ sampleRate: 24_000, durationMs: 1200, frequencyHz: 440 });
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
    if (material.characters?.[0]?.character_id) {
      const characters = material.characters.map(({ character_id }) => ({ character_id, tier: 'main' }));
      response.writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ characters, relations: [] }) } }] }));
      return;
    }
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
  id, label, provider: 'qwen', local: true, base_url: `${base}/${id}`,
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
  await page.getByTestId('pbs-dockbar').waitFor();
  return page;
}

try {
  const admin = await login('admin', 'dev-admin-change-me', 'zh-CN');
  const link = (name) => admin.getByRole('link', { name, exact: true });
  const button = (name) => admin.getByRole('button', { name, exact: true });
  const openStock = () => openBookChapters(admin, title);
  const roleRow = (name) => admin.getByRole('group', { name, exact: true });
  const roleDetail = (name) => admin.getByRole('region', { name, exact: true });
  const picker = (role) => admin.getByRole('dialog', { name: `为${role}选择音色`, exact: true });
  const confirmation = (role) => admin.getByRole('dialog', { name: `${role}换声`, exact: true });
  const selectVoice = async (role, voice, group = false) => {
    await button(`为${role}换声`).click();
    const dialog = picker(role);
    await dialog.getByRole('button', { name: group ? '绑定音色组' : '单个音色', exact: true }).click();
    await dialog.getByRole('combobox', { name: `搜索${role}的${group ? '音色组' : '音色'}`, exact: true }).fill(voice);
    await dialog.getByRole('option', { name: new RegExp(voice) }).click();
  };
  const save = async (role, voice, group = false) => {
    await selectVoice(role, voice, group);
    const dialog = confirmation(role);
    await dialog.getByRole('radio', { name: '仅今后生效' }).click();
    await dialog.getByRole('button', { name: '保存配音，不重录', exact: true }).click();
    await admin.getByRole('status').filter({ hasText: `${role}的配音已保存。` }).waitFor();
    await roleRow(role).getByText(new RegExp(voice)).waitFor();
  };
  await link('后台管理（书籍 / 用户）').click();
  await openAdminSetting(admin, '分析模型顺序');
  await link('故事分析').click();
  await admin.getByRole('searchbox', { name: '搜索模型' }).fill('story');
  await button('添加 story').click();
  await button('已添加 story').waitFor();
  await link('查看分析模型顺序').click();
  await admin.getByRole('group', { name: 'model-account / story', exact: true }).getByText('当前生效', { exact: true }).waitFor();
  await openVoiceGroups(admin);
  await link('新建音色组').click();
  await admin.getByLabel('组名', { exact: true }).fill('林舟音色组');
  await admin.getByLabel('语言', { exact: true }).fill('zh-CN');
  await admin.getByLabel('在读者音色列表显示').uncheck();
  await admin.getByRole('combobox', { name: /分组路由/ }).selectOption('order');
  await button('加入 男声主选 · 男声主选').click();
  await button('加入 男声替补 · 男声替补').click();
  await button('保存音色组').click();
  await admin.getByRole('heading', { name: '林舟音色组', exact: true }).waitFor();

  await openBookImport(admin);
  await admin.getByLabel('书籍文件').setInputFiles({ name: `${title}.txt`, mimeType: 'text/plain', buffer: Buffer.from(novel) });
  await button('上传并预览').click();
  await admin.getByLabel('入库后上架', { exact: true }).check();
  await button('确认入库').click();
  await link(`已入库 · ${title}`).waitFor();
  const importedBook = db.prepare('SELECT id, enabled FROM books WHERE title = ?').get(title);
  assert.equal(importedBook.enabled, 1);
  await openBookChapters(admin, title);
  const firstChapter = () => admin.getByRole('list', { name: '章节', exact: true }).getByRole('link', { name: /第一章 站台/ });
  await firstChapter().click();
  await admin.getByRole('navigation', { name: '章节内容' }).getByRole('link', { name: '分析', exact: true }).click();
  await admin.getByText('请把信交给我。', { exact: true }).first().waitFor();
  assert.equal(calls.length, 0, 'an existing manual book must wait for confirmation');
  await openBookCast(admin, title);
  const castRow = roleRow('林舟');
  await castRow.waitFor();
  assert.ok(await castRow.getByRole('button', { name: '为林舟换声' }).isVisible());
  // Only the selected character fetches tags. An existing alias must not initiate AI creation.
  const tagCalls = [];
  const trackTags = request => {
    const url = new URL(request.url());
    if (url.pathname.startsWith('/api/admin/tts/tags')) {
      tagCalls.push({ method: request.method(), target: request.method() === 'GET'
        ? { kind: url.searchParams.get('kind'), id: url.searchParams.get('id') }
        : request.postDataJSON()?.target });
    }
  };
  admin.on('request', trackTags);
  const detailTags = admin.waitForResponse(r => new URL(r.url()).pathname === '/api/admin/tts/tags' && r.ok());
  await button('林舟详情').click();
  assert.ok(await roleDetail('林舟').getByRole('button', { name: '试听林舟', exact: true }).evaluate(button => button.offsetWidth >= 44));
  const characterId = new URL((await detailTags).url()).searchParams.get('id');
  await roleDetail('林舟').getByRole('button', { name: '人物标签', exact: true }).click();
  const tags = roleDetail('林舟的人物标签');
  await tags.getByRole('textbox', { name: '人物标签', exact: true }).fill('温和');
  const savedTags = admin.waitForResponse(r => new URL(r.url()).pathname.endsWith('/tags/bindings') && r.request().method() === 'PUT');
  await tags.getByRole('button', { name: '保存人物标签', exact: true }).click();
  assert.equal((await savedTags).status(), 200);
  await admin.getByRole('status').filter({ hasText: '人物标签已保存，重新匹配时使用。' }).waitFor();
  await roleDetail('林舟').getByRole('button', { name: '人物标签', exact: true }).waitFor();
  // Revisit from the book list to verify persisted tags with a fresh page read.
  await openBookCast(admin, title);
  await button('林舟详情').click();
  await admin.setViewportSize({ width: 390, height: 844 });
  assert.ok(await roleDetail('林舟').getByRole('button', { name: '试听林舟', exact: true }).evaluate(button => button.offsetWidth >= 44));
  await roleDetail('林舟').getByRole('button', { name: '人物标签', exact: true }).click();
  await tags.getByRole('button', { name: '温柔', exact: true, pressed: true }).waitFor();
  assert.equal(await tags.evaluate(node => node.scrollWidth <= node.clientWidth + 1), true);
  await openBookCast(admin, title);
  await admin.setViewportSize({ width: 900, height: 740 });
  admin.off('request', trackTags);
  assert.deepEqual(tagCalls.filter(({ method }) => method !== 'GET').map(({ method }) => method), ['PUT'],
    'saving an existing alias must write bindings once without creating a new tag');
  assert.ok(characterId && tagCalls.every(({ target }) => target?.kind === 'character' && target.id === characterId),
    'only the selected character should fetch tags');
  await save('旁白', '温和旁白');
  await save('林舟', '林舟音色组', true);
  await save('小秋', '清亮女声');

  await admin.setViewportSize({ width: 390, height: 844 });
  const swapHandle = await castRow.getByRole('button', { name: '为林舟换声', exact: true }).elementHandle();
  assert.ok(swapHandle);
  await admin.waitForFunction((button) => button.offsetWidth >= 44, swapHandle);
  const castSnapshot = () => db.prepare('SELECT * FROM book_cast_revisions ORDER BY id').all();
  const beforeCancel = castSnapshot();
  await selectVoice('小秋', '温和旁白');
  assert.equal(await confirmation('小秋').evaluate(node => node.scrollWidth <= node.clientWidth + 1), true);
  assert.equal(await admin.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await admin.screenshot({ path: '/tmp/pbs-admin-cast-preview-390.png' });
  await confirmation('小秋').getByRole('button', { name: '重新选声', exact: true }).click();
  await picker('小秋').getByRole('button', { name: '取消', exact: true }).click();
  await roleRow('小秋').getByText(/清亮女声/).waitFor();
  assert.deepEqual(castSnapshot(), beforeCancel, 'canceling a voice change must leave the stored cast intact');
  assert.equal(calls.length, 0, 'opening a voice selection alone must not synthesize');
  await admin.setViewportSize({ width: 900, height: 740 });

  const previewResponse = (method) => (response) => new URL(response.url()).pathname.endsWith('/cast/preview') && response.request().method() === method;
  const defaultLine = admin.waitForResponse(previewResponse('GET'));
  await button('为小秋换声').click();
  const sampleResponse = await defaultLine;
  assert.equal(sampleResponse.status(), 200);
  assert.deepEqual(await sampleResponse.json(), { text: '请跟我来。', source: 'dialogue' });
  const audition = picker('小秋');
  await audition.getByRole('combobox', { name: '搜索小秋的音色' }).fill('清亮女声');
  await audition.getByRole('button', { name: '编辑试听文本' }).click();
  const sample = audition.getByRole('textbox', { name: '试听文本' });
  await sample.waitFor();
  assert.equal(await sample.inputValue(), '请跟我来。');
  for (const text of ['', '请在门口等我。']) {
    await sample.fill(text);
    const audio = admin.waitForResponse(previewResponse('POST'));
    await audition.getByRole('button', { name: '试听候选 · 清亮女声', exact: true }).click();
    assert.equal((await audio).status(), 200);
    assert.equal(await audition.locator('audio[controls]').count(), 0);
    await audition.getByText('正在生成试听', { exact: true }).waitFor({ state: 'hidden' });
  }
  assert.deepEqual(calls.splice(0).map(({ speaker, text }) => [speaker, text]), [
    ['internal-support', '请跟我来。'], ['internal-support', '请在门口等我。'],
  ]);
  assert.equal(db.prepare('SELECT count(*) AS n FROM audio_jobs').get().n, 0);
  await audition.getByRole('button', { name: '取消', exact: true }).click();
  assert.deepEqual(castSnapshot(), beforeCancel, 'auditions must not modify the stored cast');
  await button('启用分角色朗读').click();
  await admin.getByRole('dialog', { name: '启用分角色朗读', exact: true }).getByRole('button', { name: '确认', exact: true }).click();
  await admin.getByRole('status').filter({ hasText: /^分角色朗读已启用/ }).waitFor();
  await admin.screenshot({ path: '/tmp/pbs-book-cast.png', fullPage: true });
  await openStock();
  const stock = admin.getByRole('region', { name: '任务与库存总览' });
  await stock.getByRole('article').filter({ hasText: '自动补货' }).getByText('第一章 站台 · 共 1 章', { exact: true }).waitFor();
  letChapterTwoFinish.resolve();
  letBackupFinish.resolve();
  await stock.getByRole('link', { name: '第一章 站台', exact: true }).and(stock.locator('dt:text-is("音频已备至") + dd a')).waitFor();
  assert.ok(!calls.some(({ text }) => text.includes('石板路')), 'publication only stocks the first chapter');
  assert.equal(await button('创建预生成任务').count(), 0);

  for (const [label, action, paused] of [['暂停库存', 'pause', true], ['恢复库存', 'resume', false]]) {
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
  await stock.getByRole('button', { name: '暂停库存', exact: true }).waitFor();

  // Explicitly stock the second chapter for the later handover and cache-reuse checks.
  await stock.getByRole('link', { name: '补齐章节音频', exact: true }).click();
  assert.equal(await admin.getByRole('combobox', { name: '选择书籍', exact: true }).inputValue(), importedBook.id);
  await button('连续章节').click();
  await admin.getByRole('button', { name: /^选择起始章节/ }).click();
  const startPicker = admin.getByRole('dialog', { name: '选择起始章节' });
  await startPicker.getByRole('searchbox', { name: '搜索章节标题' }).fill('来信');
  await startPicker.getByRole('button', { name: '第二章 来信', exact: true }).click();
  await admin.getByRole('button', { name: /^选择结束章节/ }).click();
  const endPicker = admin.getByRole('dialog', { name: '选择结束章节' });
  await endPicker.getByRole('button', { name: /^第二章 来信(?:\s|$)/ }).click();
  await admin.getByText('需补齐 1 章', { exact: true }).waitFor();
  const filled = admin.waitForResponse((response) => response.url().endsWith('/api/admin/tts/audio-jobs') &&
    response.request().method() === 'POST');
  await button('确认补齐 1 章').click();
  const fillResponse = await filled;
  assert.equal(fillResponse.status(), 202);
  assert.deepEqual(fillResponse.request().postDataJSON().selection, { kind: 'range', start: 2, end: 2 });
  const { job: fillJob } = await fillResponse.json();
  await admin.getByRole('tab', { name: '进行中', selected: true }).waitFor();
  await admin.getByText('暂无进行中的任务。').waitFor();
  await admin.getByRole('tab', { name: '历史记录' }).click();
  const history = admin.getByRole('region', { name: '任务记录', exact: true });
  const fillTask = history.getByRole('link').and(history.locator(`a[href^="#tasks/detail/${encodeURIComponent(`audio:${fillJob.id}`)}?"]`));
  await fillTask.click();
  await admin.getByRole('heading', { name: '补齐章节音频', level: 1, exact: true }).waitFor();
  await admin.getByRole('region', { name: '任务详情' }).getByText('已完成', { exact: true }).waitFor();
  await openStock();
  assert.deepEqual(calls.filter(({ path }) => path === '/backup/api/synthesis').map(({ text }) => text),
    ['请把信交给我。', '别弄丢了。']);
  const generationCalls = calls.length;
  assert.ok(generationCalls > 2);
  assert.ok(calls.some(({ path, text }) => path === '/narrator/api/synthesis' && text === '门外冷。'),
    'a newly found character uses narration without holding the next chapter');
  await admin.screenshot({ path: '/tmp/pbs-audio-jobs.png', fullPage: true });

  const reader = await login('cast-reader', passphrase, 'en-US');
  await chooseLockScreenTitle(reader, '逐句');
  const readButton = (name) => reader.getByRole('button', { name, exact: true });
  async function pauseAndExpand(page) {
    const dock = page.getByTestId('global-player');
    // Pause active playback, after preparation has completed, before opening the sheet.
    await page.waitForFunction(() => navigator.mediaSession.playbackState === 'playing');
    await dock.getByRole('button', { name: '暂停朗读', exact: true }).click();
    await dock.getByRole('button', { name: '继续朗读', exact: true }).waitFor();
    await dock.getByRole('button', { name: /^展开播放器 ·/ }).press('Enter');
    const sheet = page.getByRole('dialog', { name: 'Read Aloud', exact: true });
    await sheet.getByRole('button', { name: 'Play', exact: true }).waitFor();
    return sheet;
  }
  await reader.getByRole('link', { name: title, exact: true }).click();
  await reader.waitForFunction(() => document.querySelector('foliate-view')?.lastLocation?.cfi);
  await reader.mouse.move(450, 732);
  const isLastDialogue = (response) => {
    if (!response.url().endsWith('/book-cast/speak') || response.status() !== 200) return false;
    const { source, start, end, chapter_ordinal } = response.request().postDataJSON();
    return chapter_ordinal === 1 && source === 'text' && chapterText.slice(start, end) === '请跟我来。';
  };
  const castResponses = [];
  reader.on('response', (response) => {
    if (/\/book-cast|\/playback-sessions|\/cast\/prepare/.test(response.url())) {
      castResponses.push([new URL(response.url()).pathname.split('/').at(-1), response.status(), response.headers()['x-playback-error']]);
    }
  });
  // The first Foliate CFI can precede the footer's committed reading progress.
  await reader.getByRole('textbox', { name: 'Go to Page', exact: true }).waitFor();
  const heardBoth = reader.waitForResponse(isLastDialogue, { timeout: 25_000 });
  void heardBoth.catch(() => {});
  const initialAudio = reader.waitForResponse(response => response.url().endsWith('/book-cast/speak') &&
    response.status() === 200 && response.headers()['x-pbs-audio-source'] === 'shared');
  await readButton('Speak').press('Enter');
  await initialAudio;
  const player = await pauseAndExpand(reader).catch(async error => {
    console.error('[book-cast] responses:', castResponses, 'dialog:', await reader.getByRole('dialog').allTextContents());
    await reader.screenshot({ path: '/tmp/pbs-cast-player-debug.png' });
    throw error;
  });
  await readButton('Voice').click();
  assert.equal(await readButton('林舟音色组').count(), 0);
  assert.equal(await reader.getByRole('option', { name: /林舟音色组/ }).count(), 0);
  await reader.screenshot({ path: '/tmp/pbs-book-cast-reader.png', fullPage: true });
  await readButton('分角色朗读（书籍配音）').click();
  await readButton('应用音色').click();
  const callsBeforeCast = calls.length;
  assert.equal(callsBeforeCast, generationCalls, 'initial playback should choose the published cast and use shared audio');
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
  const listeningLink = new URL(reader.url());
  listeningLink.searchParams.set('listenChapter', '2');
  await reader.close();

  const otherReader = await login('cast-reader-two', passphrase, 'en-US');
  await chooseLockScreenTitle(otherReader, '章节');
  await otherReader.evaluate(() => {
    const session = navigator.mediaSession;
    const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(session), 'metadata');
    window.castLockTitles = [];
    Object.defineProperty(session, 'metadata', {
      configurable: true,
      get() { return descriptor.get.call(this); },
      set(metadata) {
        descriptor.set.call(this, metadata);
        if (metadata) window.castLockTitles.push({ title: metadata.title, album: metadata.album });
      },
    });
  });
  await otherReader.getByRole('link', { name: title, exact: true }).click();
  await otherReader.waitForFunction(() => document.querySelector('foliate-view')?.lastLocation?.cfi);
  await otherReader.mouse.move(450, 732);
  const otherButton = (name) => otherReader.getByRole('button', { name, exact: true });
  await otherReader.getByRole('textbox', { name: 'Go to Page', exact: true }).waitFor();
  const replayed = otherReader.waitForResponse(isLastDialogue, { timeout: 35_000 });
  void replayed.catch(() => {});
  const otherInitialAudio = otherReader.waitForResponse((response) => response.url().endsWith('/book-cast/speak') &&
    response.status() === 200 && response.headers()['x-pbs-audio-source'] === 'shared');
  await otherButton('Speak').press('Enter');
  await otherInitialAudio;
  const otherPlayer = await pauseAndExpand(otherReader);
  await otherButton('Voice').click();
  await otherButton('分角色朗读（书籍配音）').click();
  await otherButton('应用音色').click();
  const chapterAudio = (ordinal) => (response) => response.url().endsWith('/book-cast/speak') &&
    response.status() === 200 && response.request().postDataJSON().chapter_ordinal === ordinal;
  const previousCast = (await otherInitialAudio).request().postDataJSON().cast_revision_id;
  await otherPlayer.getByRole('button', { name: 'Play', exact: true }).click();
  await otherPlayer.getByRole('button', { name: 'Pause', exact: true }).click();

  await openBookCast(admin, title);
  const jobsBeforeVoiceChanges = db.prepare('SELECT count(*) AS n FROM audio_jobs').get().n;
  const callsBeforeVoiceChanges = calls.length;
  await save('旁白', '清亮女声');
  await save('小秋', '温和旁白');
  await roleRow('旁白').getByText(/清亮女声/).waitFor();
  await roleRow('小秋').getByText(/温和旁白/).waitFor();
  assert.equal(db.prepare('SELECT count(*) AS n FROM audio_jobs').get().n, jobsBeforeVoiceChanges);
  assert.equal(calls.length, callsBeforeVoiceChanges, 'future-only voice changes must preserve existing recordings without synthesis');
  await admin.screenshot({ path: '/tmp/pbs-cast-chapter-handover.png', fullPage: true });

  // Read the protection report while the other reader still holds the first chapter.
  const storageResponse = admin.waitForResponse(response => response.url().endsWith('/api/admin/tts/audio-storage') && response.ok());
  await openAdminSetting(admin, '存储空间');
  const storage = await (await storageResponse).json();
  const protectedBookId = db.prepare('SELECT id FROM books WHERE title = ?').get(title).id;
  const protectedChapter = storage.protected.find(item => item.book_id === protectedBookId && item.chapter_ordinal === 1 &&
    item.cast_revision_id === previousCast);
  assert.ok(protectedChapter, 'an existing recording held by the reader must remain protected');
  await admin.getByRole('link', { name: /^章节保护/ }).click();
  const protectedSection = admin.getByRole('list', { name: '受保护的章节', exact: true });
  const protectedRow = protectedSection.getByRole('listitem', { name: `${title} · ${protectedChapter.chapter_title}`, exact: true });
  const protectedLink = protectedRow.getByRole('link', { name: protectedChapter.chapter_title, exact: true })
    .and(protectedRow.locator('a[href$="/chapters/1/audio"]'));
  await protectedLink.first().waitFor();
  assert.ok(await protectedLink.first().isVisible());
  assert.ok(!storage.candidates.some(item => item.book_id === protectedBookId && item.chapter_ordinal === 1 &&
    item.cast_revision_id === protectedChapter.cast_revision_id));
  await admin.screenshot({ path: '/tmp/pbs-audio-storage.png', fullPage: true });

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
  // The response can precede audio. Wait until chapter two is audible, then
  // inspect every Media Session assignment during the default-mode playback.
  await otherReader.waitForFunction(() => window.castLockTitles.some(card => card.title === '第二章 来信'));
  const lockCards = await otherReader.evaluate(() => window.castLockTitles);
  assert.ok(lockCards.some(card => card.title === '第一章 站台'));
  assert.ok(lockCards.every(card => card.title === card.album && [title, '第一章 站台', '第二章 来信'].includes(card.title)),
    'the default lock-screen mode must never publish a dialogue or narration sentence');
  assert.ok(calls.some(({ text, path }) => text === '第二章 来信' && path === '/narrator/api/synthesis'));
  assert.ok(!calls.some(({ text, path }) => text === '第二章 来信' && path === '/support/api/synthesis'),
    'publishing a cast change must leave completed speech alone');
  await openBookChapters(admin, title);
  await firstChapter().click();
  await admin.getByRole('navigation', { name: '章节内容' }).getByRole('link', { name: '角色', exact: true }).click();
  await button('小秋详情').click();
  const chapterPreview = admin.waitForResponse(response => response.url().endsWith('/cast/regeneration/preview') &&
    response.request().postDataJSON()?.scope === 'chapter');
  const allPreview = admin.waitForResponse(response => response.url().endsWith('/cast/regeneration/preview') &&
    response.request().postDataJSON()?.scope === 'all');
  await roleDetail('小秋').getByRole('button', { name: '更新已有录音', exact: true }).click();
  const regeneration = admin.getByRole('dialog', { name: '小秋 · 换声后更新录音', exact: true });
  const chapterResponse = await chapterPreview;
  assert.equal(chapterResponse.status(), 200);
  assert.equal(chapterResponse.request().postDataJSON().chapter_ordinal, 1);
  const scope = await chapterResponse.json();
  assert.equal(scope.chapter_count, 1);
  assert.equal(scope.segment_count, 1);
  const allResponse = await allPreview;
  assert.equal(allResponse.status(), 200);
  assert.equal((await allResponse.json()).chapter_count, 1, 'all recordings must exclude chapters without this role');
  await regeneration.getByRole('radio', { name: '仅重录本章', exact: true }).click().catch(async error => {
    console.error('[book-cast] regeneration dialogs:', await admin.getByRole('dialog').allTextContents());
    console.error('[book-cast] role page:', await admin.getByRole('main').innerText());
    throw error;
  });
  const beforeManual = calls.length;
  const queued = admin.waitForResponse((response) => response.url().endsWith('/cast/regeneration') && response.status() === 202);
  await regeneration.getByRole('button', { name: '确认换声重录 1 章', exact: true }).click();
  const regenerationResponse = await queued;
  assert.equal(regenerationResponse.request().postDataJSON().diff_id, scope.diff_id);
  const { job_id: jobId } = await regenerationResponse.json();
  await admin.getByRole('link', { name: /小秋 · 录音更新/ }).and(admin.locator(`a[href$="/${encodeURIComponent(jobId)}"]`)).click();
  await admin.getByRole('heading', { name: '角色重录', level: 1, exact: true }).waitFor();
  await admin.getByRole('region', { name: '任务详情' }).getByText('已完成', { exact: true }).waitFor();
  await admin.screenshot({ path: '/tmp/pbs-admin-cast-regeneration-task.png' });
  assert.deepEqual(calls.slice(beforeManual).map(({ path, text }) => [path, text]), [['/narrator/api/synthesis', '请跟我来。']],
    'manual regeneration synthesizes only the selected role in the selected chapter');
  const ungranted = await login('cast-ungranted', passphrase, 'en-US');
  await ungranted.getByText('暂无可读书籍。', { exact: true }).waitFor();
  assert.equal(await ungranted.getByRole('link', { name: title, exact: true }).count(), 0);

  const linked = await login('cast-reader', passphrase, 'en-US');
  const callsBeforeLink = calls.length;
  await linked.goto(listeningLink.href);
  await linked.waitForFunction(() => document.querySelector('foliate-view')?.lastLocation?.section?.current === 1, null, { timeout: 12000 });
  await linked.mouse.move(450, 732);
  await linked.getByRole('textbox', { name: 'Go to Page', exact: true }).waitFor();
  const linkedAudio = linked.waitForResponse(chapterAudio(2), { timeout: 15000 });
  await linked.getByRole('button', { name: 'Speak', exact: true }).press('Enter');
  assert.equal((await linkedAudio).headers()['x-pbs-audio-source'], 'shared');
  assert.equal(calls.length, callsBeforeLink, 'linked chapter should reuse the published recording');
  await linked.close();
  assert.deepEqual(errors.filter((message) => !message.startsWith('Transition was aborted')), []);
  console.log('[book-cast] PASS: unassigned characters use narration, cast changes reuse audio, and manual regeneration is scoped');
} catch (error) {
  console.error('[book-cast] failed:', error);
  throw error;
} finally {
  letChapterTwoFinish.resolve();
  letBackupFinish.resolve();
  await browser.close();
  await Promise.all([server, upstream].map((item) => new Promise((resolve) => item.close(resolve))));
  db.close();
  await rm(directory, { recursive: true, force: true });
}
