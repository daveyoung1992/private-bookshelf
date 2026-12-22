import assert from 'node:assert/strict';
import test from 'node:test';
import { createPluginHost } from '../../../src/plugins/host.ts';
import { startTestServer } from '../../../test/helpers.ts';

test('an existing conversation is imported once, preserving account and book ownership', async t => {
  const app = await startTestServer();
  t.after(() => app.close());
  const { db } = app;
  const tables = () => db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name LIKE 'plugin_%'").all();
  assert.deepEqual(tables(), []);
  db.exec(`CREATE TABLE plugin_chat_turns (id INTEGER PRIMARY KEY, plugin TEXT, user_id TEXT,
    book_id TEXT, question TEXT, answer TEXT);
    INSERT INTO plugin_chat_turns(plugin,user_id,book_id,question,answer)
      SELECT 'ask-book',user_id,book_id,'问','答' FROM allowed_books LIMIT 1;
    INSERT INTO plugin_chat_turns(plugin,user_id,book_id,question,answer)
      SELECT 'unrelated',user_id,book_id,'other','other' FROM allowed_books LIMIT 1;`);
  createPluginHost(db, []);
  assert.equal(tables().length, 1);
  createPluginHost(db, ['ask-book']);
  createPluginHost(db, ['ask-book']);
  const rows = db.prepare('SELECT * FROM plugin_records').all();
  assert.equal(rows.length, 1);
  const old = db.prepare("SELECT * FROM plugin_chat_turns WHERE plugin='ask-book'").get()!;
  assert.equal(rows[0].user_id, old.user_id);
  assert.equal(rows[0].book_id, old.book_id);
  assert.deepEqual(JSON.parse(String(rows[0].data)), { question: '问', answer: '答' });
  assert.equal(db.prepare('SELECT count(*) AS n FROM plugin_chat_turns').get()!.n, 2);
});
