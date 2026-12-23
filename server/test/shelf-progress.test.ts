import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createBook, disableBook, updateBook } from '../src/admin.ts';
import { loadConfig } from '../src/config.ts';
import { createDatabase, findUserByUsername, getReadingProgress, saveReadingProgress, shelfProgress } from '../src/db.ts';
import { ListeningProgress } from '../src/tts/listening-progress.ts';
import { auth, jsonBody, startTestServer } from './helpers.ts';

const journey = { title: 'Journey', chapters: [
  { title: 'Departure', text: 'One' }, { title: 'Arrival', text: 'Two' },
] };
const first = { chapter: 1, position: 1, cfi: 'epubcfi(/6/2!/4/2:1)', chapter_title: 'Departure', book_fraction: 0.2 };

test('playback activity drives inventory without creating or moving the private resume position', () => {
  using db = createDatabase(loadConfig({ PBS_DB_PATH: ':memory:' }));
  assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='user_listening_position'").get(), undefined);
  const user = findUserByUsername(db, 'admin')!;
  const other = findUserByUsername(db, 'kid')!;
  const book = createBook(db, journey);
  const position = () => shelfProgress(db, user.id)(book);
  const states: string[] = [];
  const audio = new ListeningProgress(db, { publish(event) { states.push(event.state); } });
  const target = { user_id: user.id, book_id: book.id, session_id: 'local', content_version: 1, cast_revision_id: 'cast', ordinal: 2 };
  audio.report(target, 'lease', 'paused', { sequence: 1 });
  audio.report(target, 'lease', 'playing', { sequence: 2 });
  assert.equal(position(), undefined);
  saveReadingProgress(db, user.id, book.id, first);
  const before = position()!;
  audio.report({ ...target, ordinal: 1 }, 'lease', 'playing', { sequence: 2 });
  audio.report(target, 'lease', 'playing', { sequence: 3, played_ms: 250 });
  audio.stop(book.id, user.id, target.session_id);
  assert.deepEqual(states, ['paused', 'playing', 'playing', 'stopped']);
  assert.equal(db.prepare('SELECT ordinal FROM listening_progress').get()?.ordinal, 2);
  audio.prune(Date.now() + 1);
  assert.equal(db.prepare('SELECT 1 FROM listening_progress').get(), undefined);
  assert.deepEqual(position(), before);
  assert.deepEqual(getReadingProgress(db, user.id, book.id), first);
  assert.equal(shelfProgress(db, other.id)(book), undefined);
  updateBook(db, book.id, { ...journey, chapters: [...journey.chapters].reverse() });
  assert.deepEqual(position(), { chapter_count: 2, reading: {
    chapter: 2, title: 'Departure', fraction: 0.2, updated_at: before.reading.updated_at,
  } });
});

test('reading and version-checked listening PUTs share the same shelf, open and resume position', async t => {
  const app = await startTestServer();
  t.after(() => app.close());
  const token = await app.login(app.config.adminUsername, app.config.adminPassword);
  const book = createBook(app.db, journey);
  const path = `/api/me/books/${book.id}`;
  const put = (body: object) => app.request(`${path}/progress`, auth(token, jsonBody(body, { method: 'PUT' })));
  const get = async (url: string) => {
    const response = await app.request(url, auth(token));
    assert.equal(response.status, 200);
    return response.json();
  };
  const shelfBook = async () => (await get('/api/books')).books.find((entry: { id: string }) => entry.id === book.id);
  assert.equal(Object.hasOwn(await shelfBook(), 'progress'), false);
  assert.equal((await put(first)).status, 200);
  const second = { chapter: 2, position: 2, cfi: 'epubcfi(/6/4!/4/2:2)', chapter_title: 'Arrival', book_fraction: 0.8 };
  const listening_version = (await get(`${path}/open`)).content_version;
  assert.equal((await put({ ...second, listening_version: null })).status, 400);
  assert.equal((await put({ ...second, listening_version: 'v1:stale' })).status, 409);
  assert.equal((await put({ ...second, listening_version: `v2:${book.contentHash}` })).status, 409);
  assert.equal((await put({ ...second, listening_version, chapter: 3 })).status, 404);
  assert.deepEqual((await get(`${path}/progress`)).progress, first);
  assert.equal((await put({ ...second, listening_version })).status, 200);
  assert.deepEqual((await get(`${path}/open`)).progress, second);
  assert.deepEqual(await get(`${path}/resume`), { chapter_count: 2, chapter: 2, title: 'Arrival' });
  const saved = app.db.prepare('SELECT updated_at FROM user_progress WHERE book_id=?').all(book.id);
  assert.equal(saved.length, 1);
  assert.deepEqual((await shelfBook()).progress, { chapter_count: 2, reading: {
    chapter: 2, title: 'Arrival', fraction: 0.8, updated_at: saved[0].updated_at,
  } });
  assert.equal((await put(first)).status, 200);
  assert.deepEqual((await get(`${path}/open`)).progress, first);
  assert.equal((await shelfBook()).progress.reading.chapter, 1);
  disableBook(app.db, book.id);
  assert.equal((await put({ ...second, listening_version })).status, 404);
  assert.equal(await shelfBook(), undefined);
  assert.equal(app.db.prepare('SELECT chapter FROM user_progress WHERE book_id=?').get(book.id)?.chapter, 1);
});

test('legacy listening positions fill only missing valid progress once, preserving timestamps and precise rows', t => {
  const dir = mkdtempSync(join(tmpdir(), 'pbs-progress-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = loadConfig({ PBS_DB_PATH: join(dir, 'progress.sqlite'), PBS_DEMO_MODE: '1' });
  const updated_at = '2025-01-02T03:04:05.678Z';
  const setup = () => {
    using db = createDatabase(config);
    const user = findUserByUsername(db, 'admin')!;
    const other = findUserByUsername(db, 'kid')!;
    const book = createBook(db, { ...journey, ageMin: 6 });
    saveReadingProgress(db, other.id, book.id, first);
    db.prepare('UPDATE user_progress SET updated_at=?, revision=7').run('2024-01-01T00:00:00.000Z');
    const precise = db.prepare('SELECT * FROM user_progress').get();
    db.exec(`CREATE TABLE user_listening_position (
      user_id TEXT NOT NULL, book_id TEXT NOT NULL, content_version INTEGER NOT NULL,
      ordinal INTEGER NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(user_id, book_id))`);
    const insert = db.prepare('INSERT INTO user_listening_position VALUES (?,?,?,?,?)');
    insert.run(user.id, book.id, 1, 2, updated_at);
    insert.run(other.id, book.id, 1, 2, updated_at);
    insert.run('missing-user', book.id, 1, 2, updated_at);
    insert.run(user.id, createBook(db, journey).id, 2, 2, updated_at);
    insert.run(user.id, createBook(db, journey).id, 1, 3, updated_at);
    insert.run(user.id, createBook(db, journey).id, 1, 2, 'invalid');
    return { user, other, book, precise, legacy: db.prepare('SELECT * FROM user_listening_position').all() };
  };
  const { user, other, book, precise, legacy } = setup();
  {
    using db = createDatabase(config);
    assert.equal(db.prepare('SELECT count(*) AS n FROM user_progress').get()?.n, 2);
    assert.deepEqual(db.prepare('SELECT * FROM user_progress WHERE user_id=?').get(other.id), precise);
    assert.deepEqual(getReadingProgress(db, user.id, book.id), {
      chapter: 2, position: 0, cfi: null, chapter_title: 'Arrival', book_fraction: null,
    });
    assert.deepEqual(shelfProgress(db, user.id)(book), { chapter_count: 2, reading: {
      chapter: 2, title: 'Arrival', fraction: null, updated_at,
    } });
    db.prepare('DELETE FROM user_progress WHERE user_id=?').run(user.id);
    updateBook(db, book.id, { ...journey, chapters: [...journey.chapters].reverse() });
  }
  using db = createDatabase(config);
  assert.equal(shelfProgress(db, user.id)(book), undefined);
  assert.deepEqual(db.prepare('SELECT * FROM user_progress').all(), [precise]);
  assert.deepEqual(db.prepare('SELECT * FROM user_listening_position').all(), legacy);
});
