import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBook, updateBook } from '../src/admin.ts';
import { listChapters } from '../src/db.ts';
import { readerCharacterId } from '../src/analysis/reader-character-id.ts';
import { auth, startTestServer } from './helpers.ts';
import { checkJson } from './openapi.ts';
import { seedCharacterBook } from './reader-characters-fixture.ts';

const chapters = [{ title: '一', text: '甲乙丙丁' }, { title: '二', text: '戊己庚辛' }];

test('character reads gate even invalid chapters, do not schedule work and honor live reader ACL', async t => {
  const app = await startTestServer();
  t.after(() => app.close());
  const reader = await app.login('teen', 'dev-password');
  const book = createBook(app.db, { title: '示例', chapters, ageMin: 0 });
  const path = `/api/books/${book.id}/characters`;
  const get = (query = '') => app.request(path + query, auth(reader));
  assert.equal((await (await app.request('/api/capabilities')).json()).capabilities.characters_v1, true);
  assert.equal((await app.request(path)).status, 401);
  for (const value of ['', '0', '-1', '1.5', '1e0', '9007199254740992', '1&chapter=2']) {
    assert.equal((await get(`?chapter=${value}`)).status, 400);
  }
  assert.equal((await get('?chapter=3')).status, 404);
  assert.equal((await app.request(path, auth(reader, { method: 'POST' }))).status, 404);
  const before = app.db.prepare('SELECT total_changes() AS n').get()!.n;
  const response = await get('?chapter=1');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), {
    view: 'chapter', chapter: 1, brief_status: 'not_triggered', analysis_incomplete: true,
    brief_updated_at: null, characters: [], relations: [], cast: { total: 0, voiced: 0 },
  });
  assert.equal(app.db.prepare('SELECT total_changes() AS n').get()!.n, before);
  updateBook(app.db, book.id, { title: book.title, ageMin: 18 });
  const denied = await get('?chapter=0');
  assert.equal(denied.status, 404);
  assert.deepEqual(await denied.json(), await (await app.request('/api/books/missing/characters', auth(reader))).json());
  updateBook(app.db, book.id, { title: book.title, ageMin: 0, enabled: false });
  assert.equal((await get()).status, 404);
});

test('only current analysis and public catalog targets leave the reader endpoint', async t => {
  const app = await startTestServer();
  t.after(() => app.close());
  const reader = await app.login('teen', 'dev-password');
  const { db } = app;
  const book = createBook(db, { title: '人物示例', ageMin: 0, chapters });
  const [one, two] = listChapters(db, book.id);
  const path = `/api/books/${book.id}/characters`;
  const get = async (query = '') => {
    const response = await app.request(path + query, auth(reader));
    assert.equal(response.status, 200);
    const data = await response.json();
    checkJson('GET', '/api/books/{bookId}/characters', data, 200);
    assert.doesNotMatch(JSON.stringify(data), /private-|quote|personality|evidence|confidence|content_hash|revision_id/);
    return data;
  };
  // Existing analysis fixtures only. Do not start an analysis or speech job.
  db.prepare(`INSERT INTO ai_analysis_jobs (id, book_id, content_hash, content_version, account_id, model_id,
    config_id, status, requested_by, created_at, updated_at, chapter_count)
    SELECT 'private-job', id, content_hash, content_version, 'private-account', 'private-model', '', 'ready',
      'private-user', '', '', 2 FROM books WHERE id = ?`).run(book.id);
  const span = (chapterId: string, start = 0) => ({ chapterId, start, end: start + 1, quote: 'private-quote',
    paragraphIndex: 0, endParagraphIndex: 0 });
  const role = (name: string) => ({ name, aliases: [], age: null, gender: 'unknown', confidence: null,
    personality: ['private-tag'], evidence: [] });
  const insert = db.prepare(`INSERT INTO ai_analysis_chapters (job_id, chapter_id, ordinal, content_hash, candidate_json)
    SELECT 'private-job', id, ordinal, content_hash, ? FROM chapters WHERE id = ?`);
  insert.run(JSON.stringify({ characters: [{ ...role('小雨'), aliases: ['雨儿'] }, { ...role('林叔'), evidence: [span(one.id)] }],
    dialogue: [{ ...span(one.id), speaker: '雨儿' }] }), one.id);
  assert.deepEqual((await get('?chapter=2')).characters, []);
  insert.run(JSON.stringify({ characters: [role('林叔'), role('小雨')], dialogue: [
    { ...span(two.id), speaker: '林叔' }, { ...span(two.id, 1), speaker: '林叔' },
    { ...span(two.id, 2), speaker: '林叔' }, { ...span(two.id, 3), speaker: '小雨' },
  ] }), two.id);
  const cast = db.prepare(`INSERT INTO book_cast_revisions (book_id, state, id, content_hash, content_version,
    analysis_revision_id, narration_voice_id, assignments_json, fallback, updated_at)
    SELECT id, ?, ?, content_hash, content_version, 'progressive:private-job', 'private-narrator', ?, 'sentence', ''
    FROM books WHERE id = ?`);
  cast.run('draft', 'private-draft', JSON.stringify([{ character_id: 'private-job:1', voice_id: 'private-draft-voice' }]), book.id);
  assert.deepEqual((await get()).cast, { total: 2, voiced: 0 });
  cast.run('published', 'private-cast', JSON.stringify([
    { character_id: 'private-job:1', voice_id: 'test-voice' },
    { character_id: 'private-job:2', voice_id: 'private-group' },
  ]), book.id);
  const all = await get();
  assert.deepEqual(all.cast, { total: 2, voiced: 2 });
  assert.equal(all.relations.length, 1);
  assert.equal(all.relations[0].label, '同章对白');
  assert.equal(all.characters[0].name, '林叔');
  assert.equal(all.characters[0].voice_id, null);
  assert.equal(all.characters[0].has_voice, true);
  assert.equal(all.characters[0].first_chapter, 1);
  assert.equal(all.characters[0].gender, null);
  assert.equal(readerCharacterId('book-示例', 'role:1'), 'Xn21YaGHR-qT5MPDbpKK6hQlIivZmM2zHnaYPp7ccc4');
  assert.equal(all.characters[1].id, readerCharacterId(book.id, 'private-job:1'));
  assert.equal(all.characters[1].voice_id, 'test-voice');
  assert.deepEqual(all.characters[1].aliases, ['雨儿']);
  const first = await get('?chapter=1');
  assert.deepEqual(first.relations, [], 'evidence without dialogue must not create a link');
  assert.equal(first.characters[0].id, all.characters[1].id);
  assert.equal(first.characters[0].dialogue_count, 1);
  assert.equal(first.characters[0].total_dialogue_count, 2);
  assert.equal(first.characters[1].dialogue_count, 0);
  const second = await get('?chapter=2');
  assert.deepEqual(second.cast, { total: 2, voiced: 2 });
  assert.deepEqual(second.relations, all.relations, 'a single attributed line still establishes co-occurrence');
  db.prepare("UPDATE book_cast_revisions SET analysis_revision_id = 'stale' WHERE book_id = ?").run(book.id);
  assert.deepEqual((await get()).cast, { total: 2, voiced: 0 });
  updateBook(db, book.id, { title: book.title, chapters: [{ title: '新', text: '新版本' }] });
  assert.deepEqual((await get()).characters, []);
});

test('screenshot fixture produces scoped co-occurrence edges with no duplicates or inferred roles', async t => {
  const app = await startTestServer();
  t.after(() => app.close());
  const book = seedCharacterBook(app.db);
  const reader = await app.login('teen', 'dev-password');
  const path = `/api/books/${book.id}/characters`;
  for (const [query, count, edges] of [['', 5, 6], ['?chapter=1', 3, 3], ['?chapter=2', 3, 3], ['?chapter=3', 2, 1]] as const) {
    const response = await app.request(path + query, auth(reader));
    assert.equal(response.status, 200);
    const data = await response.json();
    checkJson('GET', '/api/books/{bookId}/characters', data, 200);
    assert.equal(data.cast.total, count);
    if (!query) assert.equal(data.cast.voiced, 4);
    const people = new Map(data.characters.map(({ id, name }: { id: string; name: string }) => [id, name]));
    const pairs = new Set<string>();
    for (const { from_id, to_id, label } of data.relations) {
      assert.equal(label, '同章对白');
      assert.ok(people.has(from_id) && people.has(to_id) && from_id !== to_id);
      pairs.add([people.get(from_id), people.get(to_id)].sort().join('+'));
    }
    assert.equal(data.relations.length, edges);
    assert.equal(pairs.size, edges);
    assert.equal(pairs.has(['周屿', '阿婆'].sort().join('+')), false);
    assert.equal(pairs.has(['周屿', '林小满'].sort().join('+')), query !== '?chapter=2');
  }
});
