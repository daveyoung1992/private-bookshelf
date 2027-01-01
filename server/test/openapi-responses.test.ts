import assert from 'node:assert/strict';
import test from 'node:test';
import { auth, jsonBody, startTestServer } from './helpers.ts';
import { checkJson } from './openapi.ts';

test('reader and administrator JSON responses match the published schemas', async t => {
  const app = await startTestServer();
  t.after(() => app.close());
  const token = await app.login(app.config.adminUsername, app.config.adminPassword);
  const shelf = await app.request('/api/books', auth(token));
  const { books } = await shelf.json();
  const bookId = encodeURIComponent(books[0].id);
  // Populate the lists so their item schemas are checked as well as their envelopes.
  const writes = [
    ['/api/admin/categories', { name: '示例分类' }, 201],
    ['/api/admin/book-groups', { name: '示例分组' }, 201],
    ['/api/admin/books', { title: '示例书籍', chapters: [{ title: '首章', text: '正文' }] }, 201],
    ['/api/admin/tts/tags', { name: '云间清音' }, 200],
  ] as const;
  for (const [path, input, status] of writes) {
    await t.test(`POST ${path}`, async () => {
      checkJson('POST', path, input);
      const response = await app.request(path, auth(token, jsonBody(input)));
      assert.equal(response.status, status);
      checkJson('POST', path, await response.json(), status);
    });
  }
  await t.test('POST /api/admin/tts/impact accepts a same-voice-only group patch', async () => {
    const created = await app.request('/api/admin/tts/groups', auth(token, jsonBody({
      label: '示例音色組', language: 'zh-CN', gender: 'neutral', routing: 'manual', manual_voice_id: 'test-voice',
      members: [{ voice_id: 'test-voice' }, { voice_id: 'zh-neutral-1' }],
    })));
    assert.equal(created.status, 201);
    const { group } = await created.json();
    const path = '/api/admin/tts/impact';
    const input = { kind: 'group', id: group.id, same_voice: true };
    checkJson('POST', path, input);
    const response = await app.request(path, auth(token, jsonBody(input)));
    assert.equal(response.status, 200);
    const result = await response.json();
    checkJson('POST', path, result, 200);
    assert.equal(result.group_count, 1);
    assert.deepEqual(result.groups.map(({ effect, candidates_before, candidates_after }) =>
      [effect, candidates_before, candidates_after]), [['routing_changed', 1, 1]]);
  });
  // Keep this list explicit: provider probes and refreshes must not run in CI.
  const paths = [
    '/api/capabilities', '/api/books', '/api/books/{bookId}', '/api/books/{bookId}/chapters',
    '/api/voices', '/api/tts/usage', '/api/admin/books', '/api/admin/books/{bookId}/analysis-inventory',
    '/api/admin/books/{bookId}/reprocess', '/api/admin/books/{bookId}/content', '/api/admin/users',
    '/api/admin/audit', '/api/admin/categories', '/api/admin/book-groups', '/api/admin/cleanup-profiles',
    '/api/admin/tasks', '/api/admin/tasks/books', '/api/admin/playback-quality/overview',
    '/api/admin/playback-quality/live', '/api/admin/playback-quality/sessions',
    '/api/admin/playback-quality/incidents', '/api/admin/ai/usage/calls', '/api/admin/ai/accounts',
    '/api/admin/ai/settings', '/api/admin/ai/books/{bookId}/policy', '/api/admin/ai/jobs',
    '/api/admin/tts/books/{bookId}/reading-plan', '/api/admin/tts/accounts', '/api/admin/tts/groups',
    '/api/admin/tts/usage', '/api/admin/tts/inventory', '/api/admin/tts/audio-jobs',
    '/api/admin/tts/accounts/{accountId}/config', '/api/admin/usage/tts/{providerId}',
    '/api/admin/tts/tags?kind=account&id=test-mock',
    '/api/admin/tts/audio-storage', '/api/admin/tts/books/{bookId}/audio',
    '/api/admin/tts/books/{bookId}/cast', '/api/admin/tts/books/{bookId}/cast/preview',
  ];
  for (const path of paths) {
    await t.test(path, async () => {
      const url = path.replace('{bookId}', bookId).replace(/\{(?:accountId|providerId)\}/, 'test-mock');
      const response = await app.request(url, auth(token));
      assert.equal(response.status, 200);
      checkJson('GET', path.split('?')[0], await response.json(), 200);
    });
  }
});

test('TXT upload, confirmation and replay follow the documented request and response schemas', async t => {
  const app = await startTestServer();
  t.after(() => app.close());
  const token = await app.login(app.config.adminUsername, app.config.adminPassword);
  const path = '/api/admin/imports';
  const upload = await app.request(`${path}?filename=sample.txt`, auth(token, {
    method: 'POST', headers: { 'content-type': 'application/octet-stream' },
    body: new TextEncoder().encode('第1章 示例\n测试正文。'),
  }));
  assert.equal(upload.status, 201);
  const result = await upload.json();
  checkJson('POST', path, result, 201);
  const confirm = `${path}/{importId}/confirm`;
  const input = { revision: result.import.revision, title: '示例' };
  checkJson('POST', confirm, input);
  for (const status of [201, 200]) {
    const response = await app.request(confirm.replace('{importId}', result.import.id), auth(token, jsonBody(input)));
    assert.equal(response.status, status);
    checkJson('POST', confirm, await response.json(), status);
  }
});
