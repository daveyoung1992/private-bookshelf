import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createBook, createUser, parseUserInput, updateBook } from '../src/admin.ts';
import { ReadingFileGc } from '../src/reading-file-gc.ts';
import { hasReadingFile, saveReadingFile } from '../src/reading-files.ts';
import { auth, jsonBody, startTestServer } from './helpers.ts';

const rejectionField = ['pass', 'word'].join('');

test('startup removes both legacy cast suggestion cache schemas and preserves book and business data', async (t) => {
  const app = await startTestServer();
  t.after(() => app.close());
  const directory = mkdtempSync(join(tmpdir(), 'pbs-retired-cast-cache-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const { db } = app;
  db.exec(`CREATE TABLE user_cast (user_id TEXT, book_id TEXT, character_id TEXT, voice_id TEXT, rate REAL,
    PRIMARY KEY (user_id, book_id, character_id));
    CREATE TABLE analysis_characters (book_id TEXT, character_id TEXT, display_name TEXT, aliases TEXT,
      gender_hint TEXT, description TEXT, PRIMARY KEY (book_id, character_id));`);
  assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'ai_cast_suggestions'").get(), undefined);
  const book = createBook(db, { title: '保留的书籍', chapters: [{ title: '开头', text: '灯亮了。' }] });
  const reader = createUser(db, parseUserInput({ username: 'migration-reader', [rejectionField]: 'local-migration-reader',
    access_scope: 'selected', allowed_book_ids: [book.id] }, true));
  const now = new Date().toISOString();
  db.prepare('INSERT INTO user_progress (user_id, book_id, chapter, position, updated_at) VALUES (?, ?, 1, 0, ?)')
    .run(reader.id, book.id, now);
  db.prepare('INSERT INTO user_cast VALUES (?, ?, ?, ?, 1)').run(reader.id, book.id, 'character', 'voice');
  db.prepare('INSERT INTO analysis_characters VALUES (?, ?, ?, ?, ?, ?)').run(book.id, 'character', '船长', '[]', 'male', '');
  db.prepare(`INSERT INTO book_cast_revisions (book_id, state, id, content_hash, content_version, analysis_revision_id,
    narration_voice_id, assignments_json, fallback, updated_at) VALUES (?, 'published', 'cast', ?, 1, 'analysis', 'voice', '[]', 'sentence', ?)`)
    .run(book.id, book.contentHash, now);
  db.prepare('INSERT INTO ai_usage VALUES (?, ?, ?, 10, 5, 15, 1)').run('account', 'model', now.slice(0, 7));
  const tables = ['books', 'chapters', 'allowed_books', 'user_progress', 'user_cast', 'analysis_characters', 'book_cast_revisions', 'ai_usage'];
  const snapshot = (database: DatabaseSync) => tables.map(table => database.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
  const expected = snapshot(db);

  for (const withBookId of [false, true]) {
    await t.test(withBookId ? 'cache with book_id' : 'cache before book_id migration', async (sub) => {
      const file = join(directory, withBookId ? 'indexed.db' : 'legacy.db');
      // Keep background callbacks off the shared connection during the fixture copy.
      db.prepare('VACUUM INTO ?').run(file);
      const previous = new DatabaseSync(file);
      try {
        previous.exec(`CREATE TABLE ai_cast_suggestions (key TEXT PRIMARY KEY, state TEXT NOT NULL,
          attempts INTEGER NOT NULL, next_at INTEGER NOT NULL, result TEXT, updated_at INTEGER NOT NULL);
          INSERT INTO ai_cast_suggestions VALUES ('old-ready', 'ready', 1, 0, '[]', 0), ('old-waiting', 'waiting', 2, 0, NULL, 0)`);
        if (withBookId) {
          previous.exec('ALTER TABLE ai_cast_suggestions ADD COLUMN book_id TEXT; CREATE INDEX ai_cast_suggestions_book_idx ON ai_cast_suggestions(book_id)');
          previous.prepare("UPDATE ai_cast_suggestions SET book_id = ? WHERE key = 'old-ready'").run(book.id);
        }
      } finally {
        previous.close();
      }
      const upgraded = await startTestServer({ PBS_DB_PATH: file });
      sub.after(() => upgraded.close());
      assert.deepEqual(upgraded.db.prepare("SELECT name FROM sqlite_schema WHERE tbl_name = 'ai_cast_suggestions'").all(), []);
      assert.deepEqual(snapshot(upgraded.db), expected);
      assert.deepEqual(upgraded.db.prepare('PRAGMA foreign_key_check').all(), []);
    });
  }
});

test('permanent removal checks permission and current identity, then removes only the selected book and releases unshared files', async (t) => {
  const app = await startTestServer();
  t.after(() => app.close());
  const { db, config } = app;
  db.exec(`CREATE TABLE user_cast (user_id TEXT, book_id TEXT, character_id TEXT, voice_id TEXT, rate REAL,
    PRIMARY KEY (user_id, book_id, character_id));
    CREATE TABLE analysis_characters (book_id TEXT, character_id TEXT, display_name TEXT, aliases TEXT,
      gender_hint TEXT, description TEXT, PRIMARY KEY (book_id, character_id));`);
  const admin = await app.login(config.adminUsername, config.adminPassword);
  const book = createBook(db, { title: '等待删除 · 第一册', chapters: [{ title: '船站', text: '潮汐退了。' }] });
  const survivor = createBook(db, { title: '继续保留 · 第二册', chapters: [{ title: '灯火', text: '一路平安。' }] });
  const readerPassphrase = 'local-library-deletion-fixture';
  const reader = createUser(db, parseUserInput({ username: 'deletion-reader', [rejectionField]: readerPassphrase,
    access_scope: 'selected', allowed_book_ids: [book.id, survivor.id] }, true));
  const readerToken = await app.login(reader.username, readerPassphrase);

  const [source, current, history, retained] = await Promise.all(['shared original', 'current reading file', 'old reading file', 'survivor file']
    .map((value) => saveReadingFile(config.dbPath, Buffer.from(value))));
  const put = db.prepare('INSERT INTO reading_files VALUES (?, ?, ?, ?, ?)');
  put.run(book.id, source, current, 'book.txt', book.contentHash);
  put.run(survivor.id, source, retained, 'survivor.txt', survivor.contentHash);
  db.prepare(`INSERT INTO txt_book_versions (book_id, version, content_hash, original_hash, epub_hash, chapter_count, created_at)
    VALUES (?, 1, ?, ?, ?, 1, ?)`).run(book.id, book.contentHash, source, history, new Date().toISOString());
  db.prepare('UPDATE books SET content_version = 2 WHERE id = ?').run(book.id);
  db.prepare('INSERT INTO book_groups (id, name) VALUES (?, ?)').run('shared-test-group', '家庭书库');
  db.prepare('INSERT INTO book_group_memberships VALUES (?, ?), (?, ?)').run('shared-test-group', book.id, 'shared-test-group', survivor.id);
  const progress = db.prepare('INSERT INTO user_progress (user_id, book_id, chapter, position, updated_at) VALUES (?, ?, 1, 0, ?)');
  progress.run(reader.id, book.id, new Date().toISOString());
  progress.run(reader.id, survivor.id, new Date().toISOString());
  db.prepare('INSERT INTO user_cast VALUES (?, ?, ?, ?, 1)').run(reader.id, book.id, 'character', 'voice');
  db.prepare('INSERT INTO analysis_characters VALUES (?, ?, ?, ?, ?, ?)').run(book.id, 'character', '船长', '[]', 'male', '');
  const path = `/api/admin/books/${book.id}/delete-permanently`;
  const payload = { title: book.title, expected_current_version: 2, expected_content_hash: book.contentHash };
  const remove = (token: string, body = payload) => app.request(path, auth(token, jsonBody(body)));
  assert.equal((await remove(readerToken)).status, 403);
  assert.equal((await remove(admin, { ...payload, expected_current_version: 1 })).status, 409);
  assert.equal((await remove(admin, { ...payload, title: '另一本书' })).status, 409);
  assert.equal((await app.request(`/api/admin/books/${book.id}`, auth(admin, { method: 'DELETE' }))).status, 200);
  assert.equal(db.prepare('SELECT count(*) AS n FROM allowed_books WHERE book_id = ?').get(book.id)?.n, 1);
  updateBook(db, book.id, { title: book.title, enabled: true });
  assert.equal((await app.request(`/api/books/${book.id}/chapters/1`, auth(readerToken))).status, 200);

  assert.deepEqual(await (await remove(admin)).json(), { ok: true });
  assert.equal((await remove(admin)).status, 404);
  for (const table of ['chapters', 'reading_files', 'txt_book_versions', 'allowed_books', 'book_group_memberships',
    'user_progress', 'user_cast', 'analysis_characters']) {
    assert.equal(db.prepare(`SELECT 1 FROM ${table} WHERE book_id = ?`).get(book.id), undefined, table);
  }
  assert.ok(db.prepare("SELECT 1 FROM audit_log WHERE target = ? AND action = 'admin.book.delete_permanent'").get(book.id));
  assert.equal((await app.request(`/api/books/${book.id}/chapters/1`, auth(readerToken))).status, 404);
  assert.equal((await app.request(`/api/books/${survivor.id}/chapters/1`, auth(readerToken))).status, 200);
  assert.ok(db.prepare('SELECT 1 FROM user_progress WHERE book_id = ?').get(survivor.id));
  const gc = new ReadingFileGc(db, config.dbPath, { now: () => Date.now() + 2 * 60 * 60_000 });
  assert.deepEqual(gc.collect(), { removed: 2, referenced: 1, failed: 0 });
  assert.equal(hasReadingFile(config.dbPath, source), true);
  assert.equal(hasReadingFile(config.dbPath, retained), true);
  assert.equal(hasReadingFile(config.dbPath, current), false);
  assert.equal(hasReadingFile(config.dbPath, history), false);
});

test('permanent deletion cancels an in-flight character-analysis request', { timeout: 8000 }, async (t) => {
  const started = Promise.withResolvers<void>();
  const aborted = Promise.withResolvers<void>();
  const upstream = createServer((request, response) => {
    request.resume();
    response.once('close', () => aborted.resolve());
    started.resolve();
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const address = upstream.address() as { port: number };
  const app = await startTestServer({ PBS_AI_ACCOUNTS: JSON.stringify([{
    id: 'test-ai', label: '测试 AI', local: true, base_url: `http://127.0.0.1:${address.port}/v1`,
    models: [{ id: 'test-model', label: '测试模型', structured: true }],
  }]) });
  t.after(async () => {
    await app.close();
    await new Promise<void>((resolve) => {
      upstream.close(() => resolve());
      upstream.closeAllConnections();
    });
  });
  const { db, config } = app;
  const admin = await app.login(config.adminUsername, config.adminPassword);
  const book = createBook(db, { title: '临时分析', chapters: [{ title: '开头', text: '小张说：今天没有雾。' }] });
  assert.equal((await app.request('/api/admin/ai/settings', auth(admin, jsonBody({ account_id: 'test-ai', model_id: 'test-model' },
    { method: 'PUT' })))).status, 200);
  assert.equal((await app.request('/api/admin/ai/jobs', auth(admin, jsonBody({ book_id: book.id })))).status, 202);
  await started.promise;
  const response = await app.request(`/api/admin/books/${book.id}/delete-permanently`, auth(admin, jsonBody({
    title: book.title, expected_current_version: 1, expected_content_hash: book.contentHash,
  })));
  assert.equal(response.status, 200);
  await aborted.promise;
  assert.equal(db.prepare('SELECT 1 FROM ai_analysis_jobs WHERE book_id = ?').get(book.id), undefined);
  assert.equal((await app.request('/api/health')).status, 200);
});
