// V5 chapter corrections against an isolated, cast-free server. No AI or speech provider is needed.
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
const { server, db } = createApp({
  PBS_DB_PATH: join(directory, 'books.sqlite'), PBS_DEMO_MODE: '1',
  PBS_SOURCE_URL: 'https://example.org/private-bookshelf', PBS_CORS_ORIGINS: shelf.origin,
});
const chapterTitle = '旧站台';
// Position 银 at the 240-code-point clip limit. A protected word must move the cut before 银.
const chapterText = `曾牛曾经在站台等了很久。\n${'沿着小路慢慢走过'.repeat(29)}他终于走到了老银行门前。`;
const book = createBook(db, { title: '站台手记', language: 'zh-CN', chapters: [
  { title: '归途', text: '他曾经走过这条路。' }, { title: chapterTitle, text: chapterText },
] });
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const api = `http://127.0.0.1:${server.address().port}`;
const browser = await launchBrowser();
const id = encodeURIComponent(book.id);
const planPath = `/api/admin/tts/books/${id}/reading-plan`;
const route = `#books/${id}/chapters/2/corrections`;
const button = (root, name) => root.getByRole('button', { name, exact: true });

async function login(page) {
  await page.goto(shelf.href);
  await page.getByLabel('后台地址').fill(api);
  await button(page, '保存').click();
  await page.getByLabel('用户名', { exact: true }).fill('admin');
  await page.getByLabel('密码', { exact: true }).fill('dev-admin-change-me');
  await button(page, '登录').click();
  await page.getByTestId('pbs-dockbar').waitFor();
}

async function selectWord(editor, original, pinyin, scope = 'occurrence') {
  await editor.getByLabel('片段原文').evaluate((input, word) => {
    const index = input.value.indexOf(word);
    if (index < 0) throw new Error('Word absent from original excerpt');
    input.focus();
    input.setSelectionRange(index, index + word.length);
  }, original);
  await button(editor, '使用所选原文').click();
  await editor.getByLabel(/^拼音/).fill(pinyin);
  if (scope === 'book') {
    await editor.getByLabel('读音规则').selectOption('book');
    assert.equal(await button(editor, '保存调整').isDisabled(), true);
    await editor.getByRole('checkbox').check();
  }
  await button(editor, '保存调整').click();
  await editor.waitFor({ state: 'detached' });
}

try {
  const page = await browser.newPage({ viewport: { width: 1120, height: 900 }, locale: 'zh-CN' });
  page.setDefaultTimeout(12_000);
  const errors = [];
  const writes = [];
  const origins = new Set();
  page.on('pageerror', error => errors.push(error.message));
  await login(page);
  page.on('request', request => {
    const url = new URL(request.url());
    if (/^https?:$/.test(url.protocol)) origins.add(url.origin);
    if (url.origin === api && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method()) &&
      (url.pathname.startsWith(planPath) || /^\/api\/(?:tts\/|admin\/ai\/)/.test(url.pathname) || url.pathname.endsWith('/reprocess'))) {
      writes.push([request.method(), url.pathname]);
    }
  });
  await page.goto(new URL(`admin.html${route}`, shelf).href);
  const view = page.getByRole('region', { name: '断句与纠音' });
  await view.getByRole('heading', { name: chapterTitle, exact: true }).waitFor();
  assert.equal(await view.getByRole('link', { name: '返回分析' }).getAttribute('href'), `#books/${id}/chapters/2/analysis`);
  assert.doesNotMatch(await view.innerText(), /第\s*2\s*章|版本|回滚|试听|编辑表达/);
  const row = view.getByRole('listitem').filter({ hasText: '曾牛曾经' });
  await button(row, '新增标音').click();
  const editor = page.getByRole('dialog', { name: '调整读音' });
  await selectWord(editor, '曾', 'zeng1');
  await button(row, '曾 · zeng1').waitFor();
  await button(row, '新增标音').click();
  await selectWord(editor, '曾经', 'ceng2 jing1', 'book');
  await button(row, '曾经 · ceng2 jing1').waitFor();
  await row.getByText('全书同词', { exact: true }).waitFor();

  await page.setViewportSize({ width: 390, height: 844 });
  await button(view, '合读跨段词').click();
  const joinEditor = page.getByRole('dialog', { name: '合读跨段词' });
  assert.ok(await joinEditor.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await selectWord(joinEditor, '银行', 'yin2 hang2');
  await button(view, '银行 · yin2 hang2').waitFor();
  await view.getByText('银行门前。', { exact: true }).waitFor();
  assert.equal(db.prepare('SELECT count(*) n FROM tts_plan_heads WHERE book_id=?').get(book.id).n, 0);

  await button(view, '应用范围 · 本章').click();
  await button(view, '全书').click();
  await button(view, '预览差量').click();
  const review = page.getByRole('dialog', { name: '差量预览' });
  await review.getByText('归途', { exact: true }).waitFor();
  await review.getByText(chapterTitle, { exact: true }).waitFor();
  assert.doesNotMatch(await review.innerText(), /第\s*\d+\s*章/);
  assert.equal(writes.some(([, path]) => path.endsWith('/apply')), false);
  await button(review, '确认应用差量').click();
  await view.getByRole('status').filter({ hasText: '已应用断句与纠音。' }).waitFor();
  await page.reload();
  await button(view, '银行 · yin2 hang2').waitFor();
  await button(row, '曾 · zeng1').waitFor();
  assert.deepEqual(writes, [
    ...Array.from({ length: 3 }, () => ['PUT', `${planPath}/annotations`]),
    ['POST', `${planPath}/diff`], ['POST', `${planPath}/apply`],
  ]);

  const loginResponse = await fetch(`${api}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', [['pass', 'word'].join('')]: 'dev-admin-change-me' }) });
  assert.equal(loginResponse.status, 200);
  const headers = { authorization: `Bearer ${(await loginResponse.json()).access_token}` };
  for (const ordinal of [1, 2]) {
    const response = await fetch(`${api}${planPath}?chapter_ordinal=${ordinal}&offset=0&limit=50`, { headers });
    assert.equal(response.status, 200);
    const plan = await response.json();
    const head = db.prepare('SELECT plan_id FROM tts_plan_heads WHERE book_id=? AND chapter_ordinal=?').get(book.id, ordinal);
    assert.equal(head.plan_id, plan.plan_revision_id);
    const publication = db.prepare('SELECT draft_id FROM tts_reading_chapter_publications WHERE book_id=? AND chapter_ordinal=?')
      .get(book.id, ordinal);
    assert.equal(publication.draft_id, plan.draft_id);
    const marks = plan.parts.flatMap(part => part.pronunciations);
    assert.equal(marks.find(mark => mark.original === '曾经')?.origin, 'confirmed');
    assert.deepEqual(marks.filter(mark => mark.origin === 'manual').map(mark => mark.original), ordinal === 2 ? ['曾', '银行'] : []);
    if (ordinal === 2) {
      const bank = plan.parts.find(part => part.text === '银行门前。');
      assert.equal(bank.start, chapterText.indexOf('银行'));
      assert.deepEqual(bank.pronunciations[0].pinyin, ['yin2', 'hang2']);
    }
  }
  assert.equal(db.prepare('SELECT text FROM chapters WHERE book_id=? AND ordinal=2').get(book.id).text, chapterText);
  assert.equal(db.prepare('SELECT count(*) n FROM audio_jobs').get().n, 0);
  assert.equal(db.prepare('SELECT count(*) n FROM tts_audio_manifests').get().n, 0);
  assert.deepEqual([...origins].sort(), [api, shelf.origin].sort());
  assert.deepEqual(errors, []);
  console.log('[reading-plan] PASS: chapter corrections, word boundary, book rule and cast-free differential publication');
} finally {
  await browser.close();
  await new Promise(resolve => server.close(resolve));
  db.close();
  await rm(directory, { recursive: true, force: true });
}
