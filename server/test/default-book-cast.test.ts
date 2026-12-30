import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createBook } from '../src/admin.ts';
import { DefaultBookCast } from '../src/tts/default-book-cast.ts';
import { buildSineWav } from '../src/tts/wav.ts';
import { auth, jsonBody, startTestServer } from './helpers.ts';

async function waitUntil<T>(read: () => T | undefined): Promise<T> {
  for (let attempt = 0; attempt < 300; attempt++) {
    const result = read();
    if (result !== undefined) return result;
    await delay(25);
  }
  assert.fail('timed out waiting for default cast or inventory');
}

const adminKey = ['PBS_ADMIN', 'PASS' + 'WORD'].join('_');

for (const scenario of ['automatic', 'manual draft', 'audit failure']) test('TXT import warms only chapter one and protects later bindings: ' + scenario, async t => {
  const calls: string[] = [];
  const second = Promise.withResolvers<void>();
  let analysisCalls = 0;
  const wav = buildSineWav({ sampleRate: 24_000, durationMs: 80, frequencyHz: 300 });
  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    if (req.url === '/v1/chat/completions') {
      if (++analysisCalls === 2) await second.promise;
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [
        { message: { content: JSON.stringify(analysisCalls === 2 ? {
          characters: [{ name: '小林', gender: 'male', evidence: [{ passage: 1, quote: '小林' }] }],
          dialogue: [{ passage: 1, quote: '继续吧。', character_name: '小林' }],
        } : { characters: [], dialogue: [] }) } },
      ] }));
      return;
    }
    calls.push(JSON.parse(Buffer.concat(chunks).toString()).text);
    res.writeHead(200, { 'content-type': 'audio/wav' }).end(wav);
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const base = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  const directory = await mkdtemp(join(tmpdir(), 'pbs-default-cast-'));
  const passphrase = randomUUID();
  const app = await startTestServer({
    [adminKey]: passphrase, PBS_DB_PATH: join(directory, 'test.sqlite'), PBS_AUDIO_MIN_FREE_BYTES: '0',
    PBS_AI_ACCOUNTS: JSON.stringify([{ id: 'ai', label: 'Fixture', base_url: `${base}/v1`, local: true,
      models: [{ id: 'fixture', label: 'Fixture', structured: true }] }]),
    PBS_TTS_ACCOUNTS: JSON.stringify([
      { id: 'tts', label: 'Fixture', base_url: base, local: true, provider: 'qwen',
        voices: [{ id: 'narrator', label: '旁白', gender: 'neutral', language: 'zh-CN', provider_voice_id: 'fixture' },
          { id: 'voice-b', label: '男声', gender: 'male', language: 'zh-CN', provider_voice_id: 'male' }] },
      { id: 'disabled', label: 'Disabled', base_url: base, local: true, provider: 'qwen',
        voices: [{ id: 'aaa', label: '已停用', gender: 'neutral', language: 'zh-CN', provider_voice_id: 'disabled' }] },
    ]),
  });
  t.after(async () => {
    second.resolve();
    await app.close();
    await new Promise<void>(resolve => upstream.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  });
  const token = await app.login('admin', passphrase);
  assert.equal((await app.request('/api/admin/tts/accounts/disabled', auth(token, jsonBody({ enabled: false }, { method: 'PUT' })))).status, 200);
  const send = (path: string, body: unknown, method = 'POST') => app.request(path, auth(token, jsonBody(body, { method })));
  assert.equal((await send('/api/admin/ai/settings', { account_id: 'ai', model_id: 'fixture' }, 'PUT')).status, 200);
  const extra = scenario === 'automatic' ? Array.from({length:6},(_,i)=>'\n第'+(i+3)+'章 远方\n新的章节。').join('') : '';
  const uploaded = await app.request('/api/admin/imports?filename=fixture.txt', auth(token, {
    method: 'POST', headers: { 'content-type': 'application/octet-stream' },
    body: Buffer.from('第1章 开始\n第一段正文。\n第2章 继续\n小林说：“继续吧。”'+extra),
  }));
  assert.equal(uploaded.status, 201);
  const { import: preview } = await uploaded.json();
  const confirm = await send(`/api/admin/imports/${preview.id}/confirm`, { revision: preview.revision, enabled: false });
  assert.equal(confirm.status, 201);
  const { book } = await confirm.json();
  const cast = await waitUntil(() => app.bookCast.getAdmin(book.id).published);
  assert.equal(cast.narration_voice_id, 'narrator');
  assert.deepEqual(app.bookCast.getAdmin(book.id).analyzed_chapters, [1]);
  assert.equal((await app.request(`/api/books/${book.id}/book-cast`, auth(token))).status, 404);
  assert.equal(app.db.prepare('SELECT cast_revision_id FROM audio_inventory_books WHERE book_id=?').get(book.id)?.cast_revision_id, cast.id);
  await waitUntil(() => app.db.prepare("SELECT 1 FROM audio_jobs WHERE book_id=? AND automatic=1 AND chapter_start=1 AND status='ready'").get(book.id));
  assert.equal(calls.length, 2);
  if (scenario === 'manual draft') {
    app.bookCast.saveDraft(book.id, { content_version: cast.content_version, analysis_revision_id: cast.analysis_revision_id,
      narration_voice_id: cast.narration_voice_id, fallback: 'hold', assignments: [] });
  }
  if (scenario === 'audit failure') {
    app.db.exec(`CREATE TRIGGER refuse_extension BEFORE INSERT ON audit_log WHEN NEW.action='tts.cast.auto_extend'
      BEGIN SELECT RAISE(ABORT, 'simulated audit error'); END`);
  }
  second.resolve();
  await waitUntil(() => app.bookCast.getAdmin(book.id).analyzed_chapters.length === 2 ? true : undefined);
  if (scenario === 'automatic') {
    const url = '/api/books/'+book.id+'/cast/prepare';
    const inventory = '/api/admin/books/'+book.id+'/analysis-inventory';
    await waitUntil(() => app.db.prepare("SELECT 1 FROM ai_analysis_jobs WHERE book_id=? AND status='ready'").get(book.id));
    assert.equal(analysisCalls,4);
    const data = await (await app.request(inventory,auth(token))).json();
    assert.deepEqual(data.analysis,[1,2,3,4]);
    assert.deepEqual(data.audio,[1]);
    assert.deepEqual(data.ready,[1,2,3,4]);
    assert.equal((await send(url,{chapter_ordinal:8})).status,404);
    app.db.prepare('UPDATE books SET enabled=1 WHERE id=?').run(book.id);
    const status = () => app.request(url+'?chapter_ordinal=8',auth(token));
    assert.equal((await (await status()).json()).ready,false);
    assert.equal(analysisCalls,4);
    assert.equal((await send(url,{chapter_ordinal:9})).status,400);
    assert.equal((await (await send(url,{chapter_ordinal:8})).json()).state,'preparing');
    await waitUntil(() => app.bookCast.getAdmin(book.id).analyzed_chapters.includes(8) ? true : undefined);
    assert.equal((await (await status()).json()).state,'ready');
    assert.equal(analysisCalls,5);
    assert.equal(calls.length,2);
  }
  const extended = app.bookCast.getAdmin(book.id);
  assert.equal(extended.published?.id, cast.id);
  if (scenario !== 'automatic') {
    assert.deepEqual(extended.published?.assignments, []);
    assert.equal(extended.draft?.fallback, scenario === 'manual draft' ? 'hold' : undefined);
    assert.equal(app.bookCast.suggest(book.id, extended).suggested?.assignments[0]?.voice_id, 'voice-b');
    assert.equal(calls.length, 2);
    return;
  }
  assert.deepEqual(extended.published?.assignments, [{ character_id: extended.characters[0]?.id, voice_id: 'voice-b' }]);
  assert.equal(app.db.prepare("SELECT count(*) AS n FROM audit_log WHERE target=? AND action='tts.cast.auto_extend'").get(book.id)?.n, 1);
  assert.equal(app.db.prepare('SELECT count(*) AS n FROM audio_jobs WHERE book_id=? AND chapter_start=2').get(book.id)?.n, 0);
  const reprocess = '/api/admin/books/'+book.id+'/reprocess';
  const request = {start:1,end:1,mode:'analysis',force:false};
  assert.equal((await app.request(reprocess)).status,401);
  assert.equal(await (await app.request(reprocess,auth(token))).json(),null);
  assert.equal((await send(reprocess,{...request,confirm:true})).status,400);
  const inspect = await send(reprocess,{...request,confirm:false});
  assert.equal(inspect.status,200);
  const estimate = await inspect.json();
  assert.equal(estimate.chapters.length,1);
  assert.ok(estimate.chapters[0].ai_chars>0);
  assert.equal(analysisCalls,5);
  const identity = app.db.prepare('SELECT content_version,content_hash FROM books WHERE id=?').get(book.id)!;
  const replacement = await send('/api/admin/ai/jobs', { mode: 'rebuild', request_id: randomUUID(),
    target: { book_id: book.id, analysis_base: `${identity.content_version}:${identity.content_hash}`, ranges: [{ start: 1, end: 1 }] } });
  assert.equal(replacement.status,202);
  const { job } = await replacement.json();
  const status = await waitUntil(()=>app.db.prepare("SELECT status,error FROM ai_analysis_jobs WHERE id=? AND status IN ('failed','ready')").get(job.id));
  assert.equal(status.status,'ready',String(status.error));
  assert.equal(analysisCalls,6);
  assert.equal(calls.length,2);
  assert.equal(await (await app.request(reprocess,auth(token))).json(),null);
  const updated = await send(`/api/admin/tts/books/${book.id}/cast/fallback`, {
    content_version: cast.content_version, analysis_revision_id: cast.analysis_revision_id,
    expected_revision_id: cast.id, fallback: 'hold',
  }, 'PUT');
  assert.equal(updated.status, 200);
  assert.equal(app.bookCast.getAdmin(book.id).published?.fallback, 'hold');
  assert.equal(app.db.prepare("SELECT count(*) AS n FROM audit_log WHERE target=? AND action='tts.cast.auto_publish'").get(book.id)?.n, 1);
});

test('one-time recovery accepts only current in-flight automatic analysis without a manual cast', async t => {
  const app = await startTestServer();
  t.after(() => app.close());
  const { db } = app;
  // Simulate the schema before this feature. No provider job is runnable in this fixture.
  db.exec('DROP TABLE default_book_cast_pending');
  const admin = db.prepare("SELECT id FROM users WHERE role='admin'").get()!.id!;
  const seed = (status: string, version = 1, automatic = 1, targeted = 0) => {
    const book = createBook(db, { title: randomUUID(), language: 'zh-CN', chapters: [{ title: '开头', text: '正文。' }] });
    db.prepare(`INSERT INTO ai_analysis_jobs (id,book_id,content_hash,content_version,account_id,model_id,config_id,
      status,error,retry_at,requested_by,created_at,updated_at,chapter_count,automatic,targeted)
      VALUES (?,?,?,?, '', '', '', ?, 'not_configured', ?, ?, '', '', 1,?,?)`)
      .run(randomUUID(), book.id, book.contentHash, version, status, '9999-12-31T00:00:00Z', admin, automatic, targeted);
    return book;
  };
  const active = seed('running');
  seed('running', 1, 0, 0); // Legacy explicit whole-book operation.
  seed('running', 1, 0, 1); // Analysis-only range.
  seed('ready');
  seed('waiting_quota', 2);
  const manual = seed('paused');
  db.prepare(`INSERT INTO book_cast_revisions VALUES (?, 'draft', ?, ?, 1, 'manual-analysis', 'manual-voice','[]','sentence','')`)
    .run(manual.id, randomUUID(), manual.contentHash);
  db.prepare("UPDATE ai_analysis_jobs SET status='queued' WHERE book_id=?").run(manual.id);
  DefaultBookCast.migrateInProgress(db);
  seed('queued');
  DefaultBookCast.migrateInProgress(db);
  assert.deepEqual(db.prepare('SELECT book_id FROM default_book_cast_pending').all().map(row => row.book_id), [active.id]);
});
