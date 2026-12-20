import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createBook, createUser, parseUserInput } from '../src/admin.ts';
import { buildSineWav } from '../src/tts/wav.ts';
import { auth, jsonBody, startTestServer } from './helpers.ts';

const preview = '这是私有书架的语音试听。';

test('managed catalog, quota and fallback are wired through the authenticated speech endpoint', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'pbs-tts-accounts-'));
  const quotaPath = join(directory, 'primary-quota.json');
  const calls: Array<{ path: string | undefined; speaker: string; text: string }> = [];
  const wave = buildSineWav({ sampleRate: 24_000, durationMs: 50, frequencyHz: 340 });
  const upstream = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const { speaker, text } = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { speaker: string; text: string };
    calls.push({ path: request.url, speaker, text });
    if (request.url === '/primary/api/synthesis') {
      response.writeHead(429, { 'Retry-After': '45' }).end('diagnostics from the primary');
    } else {
      response.writeHead(200, { 'Content-Type': 'audio/wav' }).end(wave);
    }
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(async () => {
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  });
  const window = (used: number) => ({ period: '5h', unit: 'characters', used, limit: 1_000,
    reset_at: new Date(Date.now() + 3_600_000).toISOString() });
  const writeQuota = (used: number) => writeFile(quotaPath, JSON.stringify({ as_of: new Date().toISOString(), windows: [window(used)] }));
  await writeQuota(1_000);
  const base = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
  const makeAccount = (id: string, voiceId: string, visibility: 'group' | 'public') => ({
    id, label: id, provider: 'qwen', local: true, base_url: `${base}/${id}`,
    voices: [{ id: voiceId, label: voiceId, language: 'zh-CN', gender: 'female', provider_voice_id: `private-${voiceId}`, visibility }],
  });
  const adminPassword = 'managed-admin-test-pass';
  const memberPassword = 'managed-member-test-pass';
  const app = await startTestServer({
    PBS_ADMIN_PASSWORD: adminPassword,
    PBS_CORS_ORIGINS: 'https://admin.example.test',
    PBS_TTS_ACCOUNTS: JSON.stringify([
      { ...makeAccount('primary', 'warm-1', 'group'), billing: 'plan', quota_file: quotaPath },
      { ...makeAccount('backup', 'warm-2', 'public'), billing: 'payg' },
    ]),
  });
  t.after(() => app.close());
  createUser(app.db, parseUserInput({ username: 'voice-reader', password: memberPassword, access_scope: 'all' }, true));
  const admin = await app.login('admin', adminPassword);
  const member = await app.login('voice-reader', memberPassword);
  const accountPath = '/api/admin/tts/accounts';
  assert.equal((await app.request(accountPath, auth(member))).status, 403);
  const accountDto = await (await app.request(accountPath, auth(admin))).text();
  assert.match(accountDto, /"managed":true/);
  assert.doesNotMatch(accountDto, /127\.0\.0\.1|private-warm|quota\.json/);
  const groupPayload = {
    label: '温柔旁白', language: 'zh-CN', gender: 'female', routing: 'order', enabled: true, listed: true,
    members: [{ voice_id: 'warm-1', weight: 1 }, { voice_id: 'warm-2', weight: 1 }], manual_voice_id: null,
  };
  const created = await app.request('/api/admin/tts/groups', auth(admin, jsonBody(groupPayload)));
  assert.equal(created.status, 201, await created.clone().text());
  const { group } = await created.json() as { group: { id: string } };
  const catalog = await (await app.request('/api/voices', auth(member))).json() as {
    voices: { id: string; kind: string; max_text_codepoints: number }[];
  };
  assert.deepEqual(new Set(catalog.voices.map(({ id }) => id)), new Set(['warm-2', group.id]));
  assert.equal(catalog.voices.find(({ id }) => id === group.id)?.max_text_codepoints, 240);
  assert.equal(catalog.voices.find(({ id }) => id === group.id)?.kind, 'group');

  const chapterText = '前言。 先看这本书。 🌙结尾。';
  const book = createBook(app.db, { title: '托管试听测试', chapters: [{ title: '序 第二句。 尾', text: chapterText }] });
  const hiddenBook = createBook(app.db, { title: '未发布', enabled: false,
    chapters: [{ title: '不可读', text: '不可读正文。' }] });
  const request = (body: Record<string, unknown>) => app.request('/api/tts/speak', auth(member, jsonBody(body)));
  const anchor = { book_id: book.id, voice_id: group.id, content_version: `v${book.contentVersion}:${book.contentHash}`,
    chapter_ordinal: 1, source: 'text', start: 3, end: chapterText.indexOf('🌙') };
  const capabilities = await (await app.request('/api/capabilities')).json();
  assert.equal(capabilities.capabilities.anchor_speech, true);
  assert.equal((await request({ voice_id: 'warm-1', text: preview })).status, 400);
  assert.equal((await request({ voice_id: group.id, text: '任意试听文本' })).status, 200);
  assert.equal((await request({ voice_id: group.id, text: '任意带书文本', book_id: book.id })).status, 200);
  assert.equal((await request({ ...anchor, text: '混合文本' })).status, 400);
  assert.equal((await request({ ...anchor, content_version: 'v0:stale' })).status, 409);
  assert.equal((await request({ ...anchor, book_id: hiddenBook.id,
    content_version: `v${hiddenBook.contentVersion}:${hiddenBook.contentHash}` })).status, 404);
  assert.ok(calls.length >= 2);

  const first = await request(anchor);
  assert.equal(first.status, 200, await first.clone().text());
  assert.equal(first.headers.get('x-pbs-preview-voice-label'), null, 'reader speech must not expose the actual member');
  assert.deepEqual(Buffer.from(await first.arrayBuffer()), wave);
  assert.deepEqual(calls.map(({ path, text }) => [path, text]), [
    ['/backup/api/synthesis', '任意试听文本'], ['/backup/api/synthesis', '任意带书文本'], ['/backup/api/synthesis', ' 先看这本书。 '],
  ]);
  await writeQuota(0);
  const second = await request({ ...anchor, source: 'heading', start: 2, end: 6 });
  assert.equal(second.status, 200, await second.clone().text());
  await second.arrayBuffer();
  assert.deepEqual(calls.slice(3).map(({ path, text }) => [path, text]), [
    ['/primary/api/synthesis', '第二句。'], ['/backup/api/synthesis', '第二句。'],
  ]);

  const report = await (await app.request('/api/admin/tts/usage', auth(admin))).json() as {
    accounts: { account_id: string; status: string; windows: { period: string }[] }[];
    attempts: { account_id: string; status: string; group_id: string }[];
  };
  assert.ok(report.accounts.some((account) => account.account_id === 'primary' && account.windows[0]?.period === '5h'));
  assert.deepEqual(report.attempts.filter(({ status }) => status === 'succeeded').map(({ account_id }) => account_id), ['backup', 'backup', 'backup', 'backup']);
  assert.ok(report.attempts.every(({ group_id }) => group_id === group.id));
  await app.request(`/api/admin/tts/groups/${encodeURIComponent(group.id)}`, auth(admin, jsonBody({ listed: false }, { method: 'PUT' })));
  assert.equal((await request({ voice_id: group.id, text: preview })).status, 400, 'a hidden group is no longer directly selectable');
  const publicPreview = await request({ voice_id: 'warm-2', text: preview });
  assert.equal(publicPreview.status, 200);
  await publicPreview.arrayBuffer();
  const adminPreview = await app.request('/api/admin/tts/preview', auth(admin, jsonBody({ voice_id: group.id }, {
    headers: { Origin: 'https://admin.example.test' },
  })));
  assert.equal(adminPreview.status, 200);
  assert.equal(decodeURIComponent(adminPreview.headers.get('x-pbs-preview-voice-label') ?? ''), 'warm-2');
  assert.match(adminPreview.headers.get('access-control-expose-headers') ?? '', /X-PBS-Preview-Voice-Label/);
  await adminPreview.arrayBuffer();
  const cors = await app.request('/api/admin/tts/preview', {
    method: 'OPTIONS', headers: { Origin: 'https://admin.example.test', 'Access-Control-Request-Headers': 'authorization,content-type' },
  });
  assert.equal(cors.status, 204);
  assert.equal(cors.headers.get('access-control-allow-origin'), 'https://admin.example.test');
  assert.match(cors.headers.get('access-control-expose-headers') ?? '', /X-PBS-Preview-Voice-Label/);
  assert.deepEqual(calls.slice(-2).map(({ text }) => text), [preview, preview]);

  const castPreviewPath = `/api/admin/tts/books/${hiddenBook.id}/cast/preview`;
  const previewCast = (token: string, body: Record<string, unknown>) => app.request(castPreviewPath, auth(token, jsonBody(body, {
    headers: { Origin: 'https://admin.example.test' },
  })));
  assert.equal((await app.request(castPreviewPath, auth(member))).status, 403);
  assert.equal((await previewCast(member, { voice_id: 'warm-2', text: '不应发送。' })).status, 403);
  assert.equal((await previewCast(admin, { voice_id: 'warm-1' })).status, 400);
  assert.equal((await previewCast(admin, { voice_id: group.id, text: '字'.repeat(121) })).status, 400);
  assert.equal((await previewCast(admin, { voice_id: group.id, character_id: 'missing' })).status, 404);
  assert.deepEqual(await (await app.request(castPreviewPath, auth(admin))).json(), { text: '不可读正文。', source: 'narration' });
  for (const text of [undefined, '请慢些说。']) {
    const audition = await previewCast(admin, { voice_id: group.id, text });
    assert.equal(audition.status, 200, await audition.clone().text().then((body) => audition.ok ? '' : body));
    assert.equal(decodeURIComponent(audition.headers.get('x-pbs-preview-voice-label') ?? ''), 'warm-2');
    assert.match(audition.headers.get('access-control-expose-headers') ?? '', /X-PBS-Preview-Voice-Label/);
    assert.deepEqual(Buffer.from(await audition.arrayBuffer()), wave);
  }
  assert.deepEqual(calls.slice(-2).map(({ text }) => text), ['不可读正文。', '请慢些说。']);
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM book_cast_revisions').get()?.n, 0);
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM audio_jobs').get()?.n, 0);
});
