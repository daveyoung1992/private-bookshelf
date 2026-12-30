import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createBook } from '../../../server/src/admin.ts';
import { startTestServer, auth, jsonBody } from '../../../server/test/helpers.ts';
import { buildSineWav } from '../../../server/src/tts/wav.ts';
import { launchBrowser } from './_launch.mjs';

const shelf = new URL('/readest/', process.env.PBS_READER_ORIGIN || 'http://127.0.0.1:3001');
const pass = randomUUID();
const upstream = 'http://127.0.0.1:55149/v1';
const quote = '「下午好。」';
const original = globalThis.fetch;
let analyses = 0, briefs = 0, syntheses = 0;
const analyzedTitles = [];
globalThis.fetch = async (url, init) => {
  if (String(url) === `${upstream}/chat/completions`) {
    const { passages, characters, title } = JSON.parse(JSON.parse(init.body).messages.at(-1).content);
    if (characters?.[0]?.character_id) {
      briefs++;
      const result = { characters: [{ character_id: characters[0].character_id, tier: 'main', identity: '访客' }] };
      return Response.json({ choices: [{ message: { content: JSON.stringify(result) }, finish_reason: 'stop' }] });
    }
    analyses++;
    analyzedTitles.push(title);
    const passage = passages[0].id;
    const result = { characters: [{ name: '阿青', aliases: [], evidence: [{ passage, quote }] }],
      dialogue: [{ passage, quote, character_name: '阿青' }] };
    return Response.json({ choices: [{ message: { content: JSON.stringify(result) }, finish_reason: 'stop' }] });
  }
  if (String(url) === 'https://api.fish.audio/v1/tts') {
    return new Response(buildSineWav({ sampleRate: 24000, durationMs: 380, frequencyHz: 410 + ++syntheses }),
      { headers: { 'Content-Type': 'audio/wav' } });
  }
  assert.equal(new URL(url).hostname, '127.0.0.1');
  return original(url, init);
};
const app = await startTestServer({ PBS_CORS_ORIGINS: shelf.origin, [['PBS_ADMIN','PASS'+'WORD'].join('_')]: pass,
  PBS_AUDIO_MIN_FREE_BYTES: '0', PBS_AUDIO_MAX_BYTES: '16777216',
  PBS_AI_ACCOUNTS: JSON.stringify([{id:'ai', label:'示例分析',local:true,base_url:upstream,models:[{id:'model',label:'Mock',structured:true}]}]),
  TTS_FIXTURE_KEY: randomUUID(), PBS_TTS_ACCOUNTS: JSON.stringify([{id:'fish',label:'示例合成',provider:'fish',local:false,
    api_key_env:'TTS_FIXTURE_KEY',voices:['旁白声','清风','新声'].map((label,index)=>({id:'voice'+index,label,language:'zh-CN',gender:'neutral',provider_voice_id:'fixture'+index}))}]) });
const browser = await launchBrowser();
const page = await browser.newPage({viewport:{width:390,height:844},hasTouch:true,locale:'zh-CN'});
const errors=[];
page.on('pageerror', e=>errors.push(e.message));
page.setDefaultTimeout(6500);
const click=async (role,name)=>page.getByRole(role,{name,exact:true}).click();
try {
  const admin = await app.login('admin',pass);
  const call = async (path, body, method='POST')=>{
    const res=await app.request(path,auth(admin,body?jsonBody(body,{method}):{}));
    assert.ok(res.ok,`${method} ${path}: ${res.status}`);return res.json();
  };
  async function ready(path){
    for(let i=0;i<150;i++){
      const {job}=await call(path);if(job.status==='ready')return;
      assert.notEqual(job.status,'failed');await delay(30);
    }
    assert.fail('job timed out');
  }
  const book=createBook(app.db,{title:'访客录', language:'zh-CN',chapters:[{title:'第 147 章 午后',text:`阿青笑道。\n${quote}`}]});
  await call('/api/admin/ai/settings',{account_id:'ai',model_id:'model'},'PUT');
  const jobs='/api/admin/ai/jobs';
  const {job}=await call(jobs,{target:{book_id:book.id, analysis_base:`${book.contentVersion}:${book.contentHash}`,
    ranges:[{start:1,end:1}]}, mode:'missing',request_id:randomUUID()});await ready(`${jobs}/${job.id}`);
  const {revision}=await call(`${jobs}/${job.id}/result`,{publish:true,patch:{}},'PUT');
  const character_id=app.bookCast.getAdmin(book.id).characters[0].id;
  app.bookCast.saveDraft(book.id,{analysis_revision_id:revision.id,content_version:1,narration_voice_id:'voice0',fallback:'sentence',assignments:[{character_id,voice_id:'voice1'}]},{publish:true});
  const audio='/api/admin/tts/audio-jobs';
  const seed=await call(audio,{book_id:book.id,selection:{kind:'range',start:1,end:1}});await ready(`${audio}/${seed.job.id}`);
  // Wait for the published analysis's automatic brief before measuring the cost of voice changes.
  const people = `/api/books/${book.id}/characters`;
  for (let i = 0; i < 150 && (await call(people)).brief_status === 'pending'; i++) await delay(30);
  assert.equal((await call(people)).characters[0].identity, '访客');
  assert.equal(analyses, 1);
  const samples = [320, 390].map(width => ({ width, fresh: createBook(app.db, {
    title: `章节范围测试 ${width}`, chapters: ['雨前', '午后访客', '夜航'].map(title => ({ title, text: `阿青笑道。\n${quote}` })),
  }) }));
  const initialBriefs = briefs;
  const baseline=[analyses,syntheses];
  await page.addInitScript(base=>localStorage.setItem('private-bookshelf:base-url',base),app.base);
  await page.goto(shelf.href);await page.getByLabel('用户名',{exact:true}).fill('admin');await page.getByLabel('密码',{exact:true}).fill(pass);
  await click('button','登录');await page.getByRole('link',{name:/后台管理/}).click();
  await page.getByRole('navigation', { name: '后台导航', exact: true }).filter({ visible: true }).getByRole('link', { name: '书库', exact: true }).click();
  // The reader shelf also has a link named after the book while navigation is pending.
  await page.getByRole('searchbox', { name: '搜索书库', exact: true }).waitFor();
  await click('link',book.title);
  await page.getByRole('link',{name:/第 147 章 午后/}).click();
  const clipRead=page.waitForResponse(r=>r.url().includes('/clips/')&&r.ok());
  await click('button','播放音频');await clipRead;
  await click('link','分析');await page.getByText(quote,{exact:true}).waitFor();
  await click('link','角色');
  const originChapter = page.url();
  await click('link','全书人物与配音');
  await page.getByRole('link', { name: '返回本章角色' }).waitFor();
  await page.reload();
  await click('link','返回本章角色');
  await page.waitForURL(originChapter);
  await click('button','为阿青换声');
  await page.getByText('新声',{exact:true}).first().click();
  await page.getByText('仅重录本章',{exact:true}).click();
  assert.deepEqual([analyses,syntheses],baseline);
  const response=page.waitForResponse(r=>r.url().endsWith('/cast/regeneration'));
  await click('button','确认换声重录 1 章');const result=await response;assert.equal(result.status(),202);
  await ready(`${audio}/${(await result.json()).job_id}`);
  await page.getByRole('dialog').waitFor({ state:'hidden' });
  assert.ok(page.url().endsWith('/chapters/1/roles'));
  assert.deepEqual([analyses,syntheses],[baseline[0],baseline[1]+1]);
  await page.reload();await page.getByRole('group',{name:'阿青'}).getByText(/新声/).waitFor();
  for(const width of [320,390,1366]){
    await page.setViewportSize({width,height:780});await delay(350);
    await page.getByRole('button',{name:'为阿青换声'}).waitFor();
    assert.ok(await page.locator('main').evaluate(m=>m.scrollWidth<=m.clientWidth+1));
    await page.screenshot({path:`/tmp/pbs-workspace-${width}.png`});
  }
  await click('link','音频');
  await click('button','删除本章音频');
  await click('button','确认删除音频');
  await page.getByText(/本章录音已回收/).waitFor();
  await click('link','分析');await page.getByText(quote,{exact:true}).waitFor();
  assert.deepEqual([analyses,syntheses],[baseline[0],baseline[1]+1]);
  assert.equal(briefs, initialBriefs, 'voice changes must not regenerate character briefs');
  const writes = [];
  const ids = new Set();
  page.on('request', request => {
    if (request.method() !== 'POST') return;
    const path = new URL(request.url()).pathname;
    if (path === jobs || (path.endsWith('/reprocess') && request.postDataJSON().confirm)) writes.push(path);
  });
  for (const { width, fresh } of samples) {
    await page.setViewportSize({ width, height: width === 320 ? 568 : 844 });
    await page.getByRole('navigation', { name: '后台导航', exact: true }).filter({ visible: true }).getByRole('link', { name: '书库', exact: true }).click();
    await page.getByRole('searchbox', { name: '搜索书库', exact: true }).fill(fresh.title);
    await click('link', fresh.title);
    await page.getByRole('link', { name: /午后访客/ }).click();
    await click('link', '分析');
    const origin = page.url();
    assert.deepEqual((await call(`/api/admin/books/${fresh.id}/analysis-inventory`)).ready, []);
    for (const mode of ['missing', 'rebuild']) {
      const before = writes.length;
      await click('button', mode === 'missing' ? '分析本章' : '重新分析本章');
      await click('button', '下一步，核对范围');
      await page.getByText('单章 · 共 1 章', { exact: true }).waitFor();
      assert.equal(writes.length, before);
      const receipt = page.waitForResponse(r => new URL(r.url()).pathname === jobs && r.request().method() === 'POST');
      await click('button', mode === 'missing' ? '确认分析 1 章' : '确认重新分析 1 章');
      const response = await receipt;
      assert.equal(response.status(), 202);
      const { request_id, ...input } = response.request().postDataJSON();
      assert.match(request_id, /^[\da-f-]{36}$/i);
      ids.add(request_id);
      assert.deepEqual(input, { mode, target: { book_id: fresh.id, analysis_base: `${fresh.contentVersion}:${fresh.contentHash}`,
        ranges: [{ start: 2, end: 2 }] } });
      const { job: created } = await response.json();
      await page.waitForURL(url => url.hash === `#tasks/detail/${encodeURIComponent(`ai:${created.id}`)}`);
      await page.getByText('1 / 1 章', { exact: true }).waitFor();
      await page.getByText('1 / 3 章', { exact: true }).waitFor();
      const chapter = page.getByRole('link', { name: /查看章节分析.*午后访客/ });
      assert.equal(await chapter.getAttribute('href'), `#books/${fresh.id}/chapters/2/analysis`);
      if (mode === 'missing') await page.goBack(); else await chapter.click();
      await page.waitForURL(origin);
      await page.getByText(quote, { exact: true }).waitFor();
      assert.deepEqual(writes.slice(before), [jobs]);
      assert.equal(analyzedTitles.at(-1), '午后访客');
      assert.deepEqual((await call(`/api/admin/books/${fresh.id}/analysis-inventory`)).ready, [2]);
      assert.deepEqual([analyses, syntheses, briefs], [baseline[0] + ids.size, baseline[1] + 1, initialBriefs]);
      const main = page.getByRole('main');
      await main.evaluate(m => Promise.allSettled(m.getAnimations({ subtree: true })
        .filter(animation => animation.effect?.getComputedTiming().endTime < Infinity).map(animation => animation.finished)));
      assert.ok(await main.evaluate(m => m.scrollWidth <= m.clientWidth + 1), `chapter overflow at ${width}px`);
    }
  }
  assert.equal(ids.size, 4);

  // The first book has a human publication. Its replacement must remain a candidate until a decision.
  const decisions = [];
  page.on('request', request => {
    if (request.method() === 'POST' && request.url().endsWith('/action')) decisions.push(request.postDataJSON());
  });
  for (const action of ['discard', 'adopt']) {
    const { job: pending } = await call(jobs, { mode: 'rebuild', request_id: randomUUID(),
      target: { book_id: book.id, analysis_base: `${book.contentVersion}:${book.contentHash}`, ranges: [{ start: 1, end: 1 }] } });
    await page.evaluate(id => { location.hash = `#tasks/detail/${encodeURIComponent(`ai:${id}`)}`; }, pending.id);
    await page.getByText('待核对', { exact: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: /重试任务|取消任务/ }).count(), 0);
    const { job: { review } } = await call(`${jobs}/${pending.id}?view=status`);
    const before = decisions.length;
    const calls = [analyses, syntheses];
    await click('link', '查看候选');
    await page.getByText(quote, { exact: true }).first().waitFor();
    assert.equal(await page.getByRole('button', { name: /重试|开始复核/ }).count(), 0);
    await click('link', '返回任务核对候选');
    await click('button', action === 'adopt' ? '采用本章候选' : '放弃');
    assert.equal(decisions.length, before);
    const response = page.waitForResponse(r => r.url().endsWith(`${jobs}/${pending.id}/action`));
    await click('button', action === 'adopt' ? '确认采用本章候选' : '确认放弃本章候选');
    assert.equal((await response).status(), 200);
    await page.getByText(action === 'adopt' ? '已完成' : '已取消', { exact: true }).waitFor();
    assert.deepEqual(decisions.slice(before), [{ action, resultId: review.resultId, revisionId: review.revisionId }]);
    assert.deepEqual([analyses, syntheses], calls);
  }
  assert.deepEqual(errors,[]);console.log('Chapter playback, 320/390 scoped analysis and return, review decisions, role replacement and reload OK');
} catch(error){console.error(errors,(await page.locator('body').innerText()).slice(-500));throw error;}
finally{await browser.close();await app.close();globalThis.fetch=original;}
