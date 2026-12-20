import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { AdminInputError, createBook, createUser, parseUserInput } from '../src/admin.ts';
import { listAdminLibrary } from '../src/admin-book-list.ts';
import { loadConfig } from '../src/config.ts';
import { createDatabase, listAdminBooks, withReadTransaction } from '../src/db.ts';
import { auth, startTestServer } from './helpers.ts';

function library(t: TestContext, count = 4) {
  const db = createDatabase({ ...loadConfig({ PBS_DB_PATH: ':memory:' }),
    demoMode: false, adminPassword: randomUUID() });
  t.after(() => db.close());
  db.exec("INSERT INTO book_categories VALUES ('story', '故事')");
  const insert = db.prepare(`INSERT INTO books
    (id,title,author,summary,language,tags,age_min,category_id,cover_ref,chapter_rule,source_type,content_hash,
      content_version,enabled,created_at,updated_at)
    VALUES (?,?,?,'简介','zh-CN','["海港"]',?,?,?,'private-rule','local','book-hash',2,?,'same','today')`);
  const source = db.prepare(`INSERT INTO reading_files VALUES (?, 'private-source', 'private-epub', ?, 'book-hash')`);
  for (let index = 0; index < count; index++) {
    const id = index === 0 ? '书/1 #+%' : `b${index}`;
    insert.run(id, index === 0 ? '雾港 100%_晴' : `书目 ${index}`, index % 2 ? '林舟' : 'Émile',
      [6, null, 16, 0][index % 4]!, index % 2 ? null : 'story', index === 0 ? 'private-cover' : null, index % 2 ? 0 : 1);
    const name = ['private.book.TXt', 'private.EPUB', 'private.txt.pdf', null][index % 4];
    if (name) source.run(id, name);
  }
  db.exec('PRAGMA query_only = ON');
  const list = (params: Record<string, string> = {}) => listAdminLibrary(db, new URLSearchParams(params));
  return { db, list, ids: (params: Record<string, string>) => list(params).books.map((book) => book.id) };
}

test('library pages follow the admin order including ties, with totals independent of the slice', (t) => {
  const { db, list } = library(t, 75);
  const expected = listAdminBooks(db).map((book) => book.id);
  const first = list();
  assert.equal(first.page, 1);
  assert.equal(first.per_page, 32);
  assert.equal(first.total, 75);
  assert.equal(first.books.length, 32);
  const second = list({ page: '2' });
  const last = list({ page: '3' });
  assert.deepEqual([...first.books, ...second.books, ...last.books].map((book) => book.id), expected);
  assert.deepEqual(list({ page: '4' }), { page: 4, per_page: 32, total: 75, books: [] });
  const filtered = list({ status: 'unlisted', page: '2', per_page: '10' });
  assert.equal(filtered.total, 37);
  assert.deepEqual(filtered.books.map((book) => book.id), expected.filter((_, i) => i % 2).slice(10, 20));
  assert.deepEqual(withReadTransaction(db, () => list({ q: '书目 74' })).books.map((book) => book.id), ['b74']);
});

test('exact id uses the same safe admin fields, even for disabled books and escaped route ids', (t) => {
  const { list, ids } = library(t, 15);
  const id = '书/1 #+%';
  assert.deepEqual(list({ id }), { total: 1, page: 1, per_page: 32, books: [{
    id, title: '雾港 100%_晴', author: 'Émile', summary: '简介', language: 'zh-CN', tags: ['海港'], age_min: 6,
    category_id: 'story', category_name: '故事', has_cover: true, enabled: true, format: 'TXT',
    content_version: 2, content_hash: 'book-hash', chapter_count: 0, created_at: 'same', updated_at: 'today',
  }] });
  assert.deepEqual(ids({ id: 'b1' }), ['b1']);
  assert.deepEqual(ids({ id: 'b1', status: 'listed' }), []);
  assert.deepEqual(ids({ id: 'b%' }), []);
  assert.deepEqual(list({ id: 'missing' }), { total: 0, page: 1, per_page: 32, books: [] });
  assert.doesNotMatch(JSON.stringify(list()), /private-|original_name|cover_ref|chapter_rule|source_type|group_ids/);
});

test('title and author search is literal and case-insensitive, and combines with every filter', (t) => {
  const { list, ids } = library(t);
  assert.deepEqual(ids({ q: '  éMILE ', age: '6', category: 'story', status: 'listed', format: 'txt' }), ['书/1 #+%']);
  assert.deepEqual(ids({ q: '%_' }), ['书/1 #+%']);
  assert.deepEqual(ids({ age: '0' }), ['b3']);
  assert.deepEqual(ids({ age: 'unknown', category: 'uncategorized', q: '林舟', format: 'epub' }), ['b1']);
  assert.deepEqual(ids({ category: 'uncategorized' }), ['b1', 'b3']);
  assert.deepEqual(ids({ format: 'PDF' }), ['b2']);
  assert.deepEqual(list().books.map((book) => book.format), ['TXT', 'EPUB', 'PDF', null]);
  for (const field of ['id', 'q', 'category']) assert.deepEqual(ids({ [field]: "' OR 1=1 --" }), []);
});

test('HTTP single-book lookup stays admin-only and matches the existing management list projection', async (t) => {
  const app = await startTestServer();
  t.after(() => app.close());
  const { db, config } = app;
  const created = createBook(db, { title: '下架书', enabled: false, chapters: [{ title: '初见', text: '正文片段' }] });
  const secret = randomUUID();
  const member = createUser(db, parseUserInput({ username: 'library-member', ['pass' + 'word']: secret }, true));
  const admin = auth(await app.login(config.adminUsername, config.adminPassword));
  const path = `/api/admin/books?page=1&per_page=1&id=${encodeURIComponent(created.id)}`;
  assert.equal((await app.request(path)).status, 401);
  assert.equal((await app.request(path, auth(await app.login(member.username, secret)))).status, 403);
  assert.equal((await app.request('/api/admin/books?page=0', admin)).status, 400);
  const full = await (await app.request('/api/admin/books', admin)).json();
  const expected = full.books.find((entry: { id: string }) => entry.id === created.id);
  assert.equal(expected.enabled, false);
  const result = await app.request(path, admin);
  assert.equal(result.status, 200);
  assert.match(result.headers.get('cache-control') ?? '', /no-store/);
  assert.deepEqual(await result.json(), { books: [{ ...expected, chapter_count: 1 }], total: 1, page: 1, per_page: 1 });
});

test('rejects malformed paging, ids and filters before reading the library', (t) => {
  const { db, list } = library(t, 0);
  assert.deepEqual(list({ per_page: '100' }), { books: [], page: 1, per_page: 100, total: 0 });
  for (const query of ['id=', 'id=one&id=two', 'page=0', 'page=1.5', 'page=10000000', 'per_page=0', 'per_page=101',
    'per_page=1e2', 'age=-1', 'age=121', 'age=3.5', 'status=enabled', 'format=zip', 'format=txt.pdf', `q=${'a'.repeat(301)}`]) {
    assert.throws(() => listAdminLibrary(db, new URLSearchParams(query)), AdminInputError, query);
  }
});
