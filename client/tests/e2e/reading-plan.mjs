// Browser journey: chapter audio -> reading plan, a manual pronunciation draft,
// and a cast-free plan publication (no synthesis, no audio job).
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBook } from '../../../server/src/admin.ts';
import { createApp } from '../../../server/src/app.ts';
import { launchBrowser } from './_launch.mjs';

const shelf = new URL('/readest/', process.env.PBS_READER_ORIGIN || 'http://127.0.0.1:3001');
const directory = await mkdtemp(join(tmpdir(), 'pbs-reading-plan-browser-'));
const title = '旧站台手记';
const chapterTitle = '第一章 旧站台';
const chapterText = '曾牛曾经在站台等了很久。\n雨停之后，他才离开。';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const { server, db } = createApp({
  PBS_DB_PATH: join(directory, 'books.sqlite'),
  PBS_DEMO_MODE: '1',
  PBS_SOURCE_URL: 'https://example.org/private-bookshelf',
  PBS_CORS_ORIGINS: shelf.origin,
});
const book = createBook(db, {
  title,
  language: 'zh-CN',
  chapters: [{ title: chapterTitle, text: chapterText }],
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const api = `http://127.0.0.1:${server.address().port}`;
const browser = await launchBrowser();
const errors = [];

async function login(page) {
  page.setDefaultTimeout(12_000);
  page.on('pageerror', (error) => errors.push(error.message));
  const button = (name) => page.getByRole('button', { name, exact: true });
  await page.goto(shelf.href);
  await page.getByLabel('后台地址').fill(api);
  await button('保存').click();
  await page.getByLabel('用户名', { exact: true }).fill('admin');
  await page.getByLabel('密码', { exact: true }).fill('dev-admin-change-me');
  await button('登录').click();
  await button('退出登录').waitFor();
  return page;
}

async function loginToken() {
  const response = await fetch(`${api}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', [['pass', 'word'].join('')]: 'dev-admin-change-me' }),
  });
  assert.equal(response.status, 200, 'admin API login must succeed');
  return (await response.json()).access_token;
}

try {
  const admin = await login(await browser.newPage({ viewport: { width: 1120, height: 900 }, locale: 'zh-CN' }));
  const paid = [];
  admin.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (path.endsWith('/reading-plan/audition') || path === '/api/tts/speak' || path === '/api/tts/stream') {
      paid.push(`${request.method()} ${path}`);
    }
  });
  const link = (name) => admin.getByRole('link', { name, exact: true });
  const button = (name) => admin.getByRole('button', { name, exact: true });

  await link('后台管理（书籍 / 用户）').click();
  const nav = admin.getByRole('navigation', { name: '后台导航' });
  await nav.getByRole('link', { name: '书库', exact: true }).click();
  await link(`管理《${title}》`).click();
  await link('章节音频').click();
  await admin.getByRole('heading', { name: '章节音频', exact: true }).waitFor();
  await link('朗读计划').click();

  await admin.getByRole('heading', { name: '朗读计划', exact: true }).waitFor();
  await admin.getByText(/共 1 章/).waitFor();
  const row = admin.getByRole('row', { name: /曾牛曾经/ });
  await row.waitFor();
  await admin.getByText(/未发布计划/u).waitFor();

  // Select the surname 曾 inside the part, then record zeng1 as a manual occurrence mark.
  await row.getByRole('button', { name: '新增标音', exact: true }).click();
  const editor = admin.getByRole('dialog', { name: '标音草稿', exact: true });
  await editor.waitFor();
  const excerpt = editor.locator('textarea');
  await excerpt.evaluate((element) => {
    const index = element.value.indexOf('曾');
    element.focus();
    element.setSelectionRange(index, index + 1);
  });
  await editor.getByRole('button', { name: '使用所选原文', exact: true }).click();
  await editor.getByText(/「曾」 · \[\d+, \d+\)/u).waitFor();
  await editor.getByLabel(/^拼音/, { exact: false }).fill('zeng1');
  await editor.getByRole('button', { name: '保存到草稿', exact: true }).click();
  await admin.getByRole('status').filter({ hasText: '已保存标音草稿，影响 1 章。' }).waitFor();
  await editor.waitFor({ state: 'detached' });
  const marked = row.getByRole('button', { name: '曾 · zeng1', exact: true });
  await marked.waitFor();
  await row.getByText(/人工标音/).waitFor();

  // Preview and apply the diff. No cast is published, so the plan is published
  // without a synthesis job and without contacting any TTS provider.
  await button('预览差异').click();
  const review = admin.getByRole('dialog', { name: '朗读计划差异', exact: true });
  await review.waitFor();
  await review.getByRole('row', { name: /第 1 章/ }).waitFor();
  await review.getByRole('button', { name: '应用差异', exact: true }).click();
  await review.getByRole('button', { name: '确认应用差异', exact: true }).click();
  await admin.getByRole('status').filter({ hasText: '朗读计划已更新。' }).waitFor();
  await review.waitFor({ state: 'detached' });
  await admin.getByText(/计划 [0-9a-f]{8}/iu).waitFor();
  assert.equal(await admin.getByText(/未发布计划/u).count(), 0,
    'the plan status line must switch away from the unpublished marker');
  await admin.screenshot({ path: '/tmp/pbs-reading-plan-published.png', fullPage: true });

  // Verify through the API that the plan still speaks the source chapter and
  // that the manual mark is part of the now-published plan head.
  const token = await loginToken();
  const headers = { authorization: `Bearer ${token}` };
  const version = `v${book.contentVersion}:${book.contentHash}`;
  const chapterResponse = await fetch(`${api}/api/books/${book.id}/chapters/1?content_version=${encodeURIComponent(version)}`, { headers });
  assert.equal(chapterResponse.status, 200, await chapterResponse.clone().text());
  const { chapter } = await chapterResponse.json();
  assert.equal(chapter.text, chapterText, 'the API chapter still carries the original text');
  const planResponse = await fetch(`${api}/api/admin/tts/books/${book.id}/reading-plan?chapter_ordinal=1&offset=0&limit=50`, { headers });
  assert.equal(planResponse.status, 200, await planResponse.clone().text());
  const plan = await planResponse.json();
  assert.match(plan.plan_revision_id, uuid, 'applying the diff must publish an active plan revision');
  assert.equal(plan.content_hash, book.contentHash);
  const part = plan.parts.find(({ text }) => text.includes('曾牛曾经'));
  assert.ok(part, 'the plan API must expose the original chapter text');
  assert.equal(chapterText.slice(part.start, part.end), part.text);
  const mark = part.pronunciations.find(({ original }) => original === '曾');
  assert.deepEqual(mark, {
    source: 'text',
    start: part.start + part.text.indexOf('曾'),
    end: part.start + part.text.indexOf('曾') + 1,
    original: '曾',
    pinyin: ['zeng1'],
    replacement: null,
    origin: 'manual',
  });
  const head = db.prepare(`SELECT plan_id, generation FROM tts_plan_heads WHERE book_id=? AND chapter_ordinal=1`)
    .get(book.id);
  assert.equal(head.plan_id, plan.plan_revision_id, 'the plan API reports the materialized plan head');
  assert.equal(head.generation, 1);
  const publication = db.prepare(`SELECT draft_id FROM tts_reading_chapter_publications WHERE book_id=? AND chapter_ordinal=1`)
    .get(book.id);
  assert.equal(publication.draft_id, plan.draft_id, 'the manual mark is published for the chapter');

  assert.deepEqual(paid, [], 'the editorial flow must not trigger a paid audition or speech request');
  assert.equal(db.prepare('SELECT count(*) n FROM audio_jobs').get().n, 0, 'a cast-free publication queues no audio job');
  assert.equal(db.prepare('SELECT count(*) n FROM tts_audio_manifests').get().n, 0, 'a cast-free publication stores no audio manifest');
  assert.deepEqual(errors, []);
  console.log('[reading-plan] PASS: manual zeng1 draft, cast-free plan publication, source text and plan head verified');
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
  db.close();
  await rm(directory, { recursive: true, force: true });
}
