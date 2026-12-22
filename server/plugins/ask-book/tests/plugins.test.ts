import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { auth, jsonBody, startTestServer } from '../../../test/helpers.ts';
import { askBookFixture } from './plugin-fixture.ts';
import { checkJson } from '../../../test/openapi.ts';

const chatPath = '/api/plugins/ask-book/books/{bookId}/chat';

async function fixture(t: TestContext) {
  const { app, admin, guest, prompts, resume } = await askBookFixture(t);
  const { db } = app;
  const id = String(db.prepare('SELECT book_id FROM allowed_books LIMIT 1').get()!.book_id);
  const other = String(db.prepare('SELECT id FROM books WHERE id<>? LIMIT 1').get(id)!.id);
  const chat = (book: string) => chatPath.replace('{bookId}', encodeURIComponent(book));
  const url = chat(id);
  const ask = (body: unknown) => app.request(url, auth(guest, jsonBody(body)));
  const history = async () => {
    const response = await app.request(url, auth(guest));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const data = await response.json();
    checkJson('GET', chatPath, data, 200);
    return data;
  };
  return { app, admin, guest, id, url, ask, history, otherUrl: chat(other), prompts, resume };
}

test('bundled plugins default off and require authentication', async t => {
  const app = await startTestServer();
  t.after(() => app.close());
  assert.equal((await app.request('/api/plugins')).status, 401);
  const token = await app.login('admin', app.config.adminPassword);
  assert.deepEqual(await (await app.request('/api/plugins', auth(token))).json(), { plugins: [] });
  assert.equal((await app.request('/api/plugins/ask-book/books/a/chat', auth(token))).status, 404);
});

test('ask-book streams before completion, isolates accounts/books and uses current text across edits', async t => {
  const { app, guest, admin, id, ask, history, url, otherUrl, prompts, resume } = await fixture(t);
  assert.deepEqual(await (await app.request('/api/plugins', auth(guest))).json(), { plugins: ['ask-book'] });
  assert.equal((await app.request(otherUrl, auth(guest, jsonBody({ question: '不可读' })))).status, 404);
  for (const body of [{ question: ' ' }, { question: 'x', messages: [] }, { question: 'x', selection: 'x'.repeat(4001) }]) {
    const rejection = await ask(body);
    assert.equal(rejection.status, 400);
    checkJson('POST', chatPath, await rejection.json(), 400);
  }
  assert.equal(prompts.length, 0);
  const { db } = app;
  db.prepare('UPDATE chapters SET text=? WHERE book_id=?').run('最后星舟飞回了月球。', id);
  const question = { question: '结局如何？', selection: '星舟' };
  checkJson('POST', chatPath, question);
  const res = await ask(question);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.match(res.headers.get('content-type')!, /^application\/x-ndjson/);
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
  assert.deepEqual(JSON.parse((await reader.read()).value!), { delta: '第一段' });
  assert.deepEqual(await history(), { turns: [] });
  assert.equal((await ask({ question: '重复' })).status, 409);
  resume.resolve();
  let rest = '';
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    rest += next.value;
  }
  assert.deepEqual(rest.trim().split('\n').map(s => JSON.parse(s)), [{ delta: '第二段' }, { done: true }]);
  assert.match(prompts[0], /飞回了月球/);
  assert.deepEqual(await history(), { turns: [{ question: '「星舟」\n结局如何？', answer: '第一段第二段' }] });
  assert.deepEqual(await (await app.request(url, auth(admin))).json(), { turns: [] });
  assert.deepEqual(await (await app.request(otherUrl, auth(admin))).json(), { turns: [] });
  db.prepare('UPDATE chapters SET text=? WHERE book_id=?').run('星舟停在了火星。', id);
  db.prepare('UPDATE books SET content_version=content_version+1 WHERE id=?').run(id);
  assert.match(await (await ask({ question: '它停在哪？' })).text(), /"done":true/);
  assert.match(prompts[1], /第一段第二段/);
  assert.match(prompts[1], /星舟停在了火星/);
  assert.doesNotMatch(prompts[1], /飞回了月球/);
  assert.equal(db.prepare("SELECT sum(total_tokens) AS n FROM ai_usage_calls WHERE source='plugin' AND plugin_id='ask-book' AND operation='POST chat'").get()!.n, 28);
});

test('a long quote does not displace the prior question in retrieval or model history', async t => {
  const { app, id, ask, resume, prompts } = await fixture(t);
  const quote = '潮'.repeat(2500);
  const { db } = app;
  db.prepare(`INSERT INTO plugin_records(plugin,user_id,book_id,data)
    VALUES('ask-book',(SELECT id FROM users WHERE username='guest'),?,json_object('question',?,'answer',?))`)
    .run(id, `「${quote}」\n小满是谁？`, '一位旅客。');
  db.prepare('UPDATE chapters SET text=? WHERE book_id=?')
    .run('山'.repeat(5000) + '小满从此定居雾港。' + '水'.repeat(8000) + quote.repeat(5), id);
  resume.resolve();
  assert.match(await (await ask({ question: '她最后呢？' })).text(), /"done":true/);
  assert.match(prompts[0], /小满是谁/);
  assert.match(prompts[0], /小满从此定居雾港/);
});

test('history returns the latest 50 complete turns only for the active account and book', async t => {
  const { app, admin, id, otherUrl, url, prompts } = await fixture(t);
  const { db } = app;
  const insert = db.prepare(`INSERT INTO plugin_records(plugin,user_id,book_id,data)
    VALUES('ask-book',(SELECT id FROM users WHERE username='admin'),?,json_object('question',?,'answer',?))`);
  for (let n = 1; n <= 55; n++) insert.run(id, `${n}`, '答');
  const response = await app.request(url, auth(admin));
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const { turns } = await response.json();
  assert.equal(turns.length, 50);
  assert.equal(turns[0].question, '6');
  assert.equal(turns.at(-1).question, '55');
  assert.deepEqual(await (await app.request(otherUrl, auth(admin))).json(), { turns: [] });
  db.prepare('UPDATE books SET enabled=0 WHERE id=?').run(id);
  assert.equal((await app.request(url, auth(admin))).status, 404);
  db.prepare('DELETE FROM books WHERE id=?').run(id);
  assert.equal(db.prepare('SELECT count(*) AS n FROM plugin_records').get()!.n, 0);
  assert.deepEqual(prompts, []);
});

test('revocation during generation stops delivery and prevents history writes', async t => {
  const { app, ask, resume, url, guest } = await fixture(t);
  const res = await ask({ question: '结局？' });
  assert.equal(res.status, 200);
  app.db.exec('DELETE FROM allowed_books');
  resume.resolve();
  const text = await res.text();
  assert.match(text, /stream_interrupted/);
  assert.doesNotMatch(text, /第二段|done/);
  assert.equal((await app.request(url, auth(guest))).status, 404);
  assert.equal(app.db.prepare('SELECT count(*) AS n FROM plugin_records').get()!.n, 0);
});
