// Run by verify-plugin-portability.mjs in a fresh Node process for each installation.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { discoverPlugins } from '../../server/src/plugins/discovery.ts';
import { auth, jsonBody, startTestServer } from '../../server/test/helpers.ts';
import { checkJson, main } from '../../server/test/openapi.ts';

const { PROBE_PHASE: phase, PROBE_ID: id, PROBE_OTHER: other, PROBE_STALE: stale } = process.env;
assert.ok(['empty', 'write', 'swap', 'removed', 'restore'].includes(phase) && other);
const endpoint = (plugin, book, resource) => `/api/plugins/${plugin}/books/${book}/${resource}`;

if (phase === 'write') {
  test('installed plugin defaults to disabled', async t => {
    const app = await startTestServer();
    t.after(() => app.close());
    const admin = await app.login(app.config.adminUsername, app.config.adminPassword);
    const book = app.db.prepare('SELECT id FROM books LIMIT 1').get().id;
    assert.deepEqual(await (await app.request('/api/plugins', auth(admin))).json(), { plugins: [] });
    assert.equal((await app.request(endpoint(id, book, 'inspect'), auth(admin))).status, 404);
  });
}

test(`plugin portability / ${phase}`, async t => {
  const ids = id ? [id] : [];
  assert.deepEqual(discoverPlugins().map(plugin => plugin.id), ids);
  const paths = Object.keys(main.paths).filter(path => path.startsWith('/api/plugins/')).sort();
  assert.deepEqual(paths, ids.flatMap(key => ['inspect', 'save'].map(r => endpoint(key, '{bookId}', r))));

  const app = await startTestServer({
    PBS_DEMO_MODE: '1', PBS_DB_PATH: join(process.cwd(), 'portability.sqlite'),
    PBS_PLUGINS: [...ids, other, stale].filter(Boolean).join(','),
  });
  t.after(() => app.close());
  const { db } = app;
  const localFetch = globalThis.fetch;
  let externalCalls = 0;
  t.mock.method(globalThis, 'fetch', (url, init) => {
    if (new URL(url instanceof Request ? url.url : url).origin !== app.base) {
      externalCalls++;
      throw new Error('External request during plugin verification');
    }
    return localFetch(url, { ...init, redirect: 'error' });
  });
  t.after(() => assert.equal(externalCalls, 0));

  const admin = await app.login(app.config.adminUsername, app.config.adminPassword);
  const guest = await app.login('guest', 'dev-password');
  const { book_id: book, user_id: guestId } = db.prepare(`SELECT book_id, user_id FROM allowed_books
    JOIN users ON users.id=allowed_books.user_id WHERE username=? LIMIT 1`).get('guest');
  const second = db.prepare('SELECT id FROM books WHERE id <> ? LIMIT 1').get(book).id;
  async function request(path, token, status, body) {
    const init = body ? jsonBody(body) : {};
    const res = await app.request(path, token ? auth(token, init) : init);
    assert.equal(res.status, status, `${init.method ?? 'GET'} ${path}`);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    return res.json();
  }
  assert.equal((await app.request('/api/health')).status, 200);
  assert.equal((await app.request(`/api/books/${book}`, auth(guest))).status, 200);
  await request('/api/plugins', null, 401);
  assert.deepEqual(await request('/api/plugins', guest, 200), { plugins: ids });
  await request(endpoint(other, book, 'inspect'), guest, 404);
  await request(endpoint(other, book, 'save'), guest, 404, { value: 'missing' });
  if (!id) {
    const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name GLOB 'plugin_*'").all();
    assert.deepEqual(tables.map(row => row.name).filter(name => !['plugin_records', 'plugin_imports'].includes(name)), []);
    return;
  }

  const path = (bookId, resource) => endpoint(id, bookId, resource);
  async function inspect(token, bookId, ...values) {
    const result = await request(path(bookId, 'inspect'), token, 200);
    checkJson('GET', path('{bookId}', 'inspect'), result, 200);
    const { title } = db.prepare('SELECT title FROM books WHERE id=?').get(bookId);
    assert.deepEqual(result, { title, records: values.map(value => ({ value })) });
  }
  async function save(token, bookId, value, extra = {}) {
    const body = { value, ...extra };
    checkJson('POST', path('{bookId}', 'save'), body);
    const result = await request(path(bookId, 'save'), token, 200, body);
    checkJson('POST', path('{bookId}', 'save'), result, 200);
    assert.deepEqual(result, { saved: true });
  }

  if (phase === 'write') {
    await request(path(book, 'inspect'), null, 401);
    await request(path(book, 'save'), null, 401, { value: 'anonymous' });
    await request(path(second, 'inspect'), guest, 404);
    await request(path(second, 'save'), guest, 404, { value: 'denied' });
    // Grant access briefly to observe that the rejected write left no hidden row.
    db.prepare('INSERT INTO allowed_books (user_id, book_id) VALUES (?, ?)').run(guestId, second);
    await inspect(guest, second);
    db.prepare('DELETE FROM allowed_books WHERE user_id=? AND book_id=?').run(guestId, second);
    await request(path(second, 'inspect'), guest, 404);
    await request(path(book, 'unknown'), guest, 404);
    await request(path(book, 'save'), guest, 404);
    await request(path(book, 'inspect'), guest, 404, { value: 'wrong method' });
    await inspect(guest, book);
    await save(guest, book, 'one');
    await save(guest, book, 'two');
    const user = db.prepare('SELECT id FROM users WHERE username=?').get(app.config.adminUsername);
    await save(guest, book, 'three', { user_id: user.id, plugin_id: other, book_id: second });
    await inspect(admin, book);
    await save(admin, book, 'separate user');
    await inspect(admin, second);
    await save(admin, second, 'separate book');
  }
  if (phase === 'swap') {
    await inspect(guest, book);
    await save(guest, book, 'separate plugin');
    await inspect(guest, book, 'separate plugin');
  } else {
    await inspect(guest, book, 'two', 'three');
    await inspect(admin, book, 'separate user');
    await inspect(admin, second, 'separate book');
  }
  for (const table of ['ai_usage_calls', 'ai_usage', 'ai_analysis_usage']) {
    assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 0, table);
  }
});
