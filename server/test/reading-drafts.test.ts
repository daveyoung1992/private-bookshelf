import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { initReadingHints, readingSourceDigest, saveReadingHint } from '../src/analysis/reading-hints.ts';
import { ReadingDraftError, ReadingDrafts } from '../src/tts/reading-drafts.ts';

function fixture(t: TestContext, path = ':memory:') {
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  db.exec(`CREATE TABLE books (id TEXT PRIMARY KEY, content_version INTEGER, content_hash TEXT);
    CREATE TABLE chapters (id TEXT PRIMARY KEY, book_id TEXT REFERENCES books(id) ON DELETE CASCADE,
      ordinal INTEGER, title TEXT, text TEXT, content_hash TEXT, UNIQUE (book_id, ordinal));
    CREATE TABLE reading_files (book_id TEXT PRIMARY KEY REFERENCES books(id) ON DELETE CASCADE,
      original_hash TEXT NOT NULL, content_hash TEXT NOT NULL);
    INSERT INTO books VALUES ('book', 1, 'v1'), ('other', 1, 'v1');
    INSERT INTO chapters VALUES
      ('c1', 'book', 1, '曾', '曾牛曾经来过，重重迷雾中，他重重地摔了一跤。', 'c1'),
      ('c2', 'book', 2, '曾牛', '曾牛来过，曾牛市也来过。', 'c2'),
      ('c3', 'book', 3, '第三章', '他走了。', 'c3'),
      ('other1', 'other', 1, '曾', '曾牛曾经', 'other1');`);
  return { db, drafts: new ReadingDrafts(db) };
}

const name = {
  op: 'set', scope: 'book', chapter_ordinal: 1, source: 'text', start: 0, end: 2,
  original: '曾牛', pinyin: ['zeng1', 'niu2'], replacement: null,
};
const occurrence = {
  ...name, scope: 'occurrence', end: 1, original: '曾', pinyin: ['ceng2'],
};

function error(code: string, status: number) {
  return (value: unknown) => value instanceof ReadingDraftError && value.code === code && value.status === status;
}

test('旧草稿升级保留纠音，表达按章节发布并允许局部撤销', (t) => {
  const { db, drafts } = fixture(t);
  const first = drafts.save('book', 'editor', null, [occurrence]);
  db.exec('ALTER TABLE tts_reading_drafts DROP COLUMN expressions_json');
  const upgraded = new ReadingDrafts(db);
  const set = { op: 'set', scope: 'expression', chapter_ordinal: 1, source: 'text', start: 0, end: 4,
    original: '曾牛曾经', expression: { speed: 'slow' } };
  const second = upgraded.save('book', 'editor', first.draft_id, [set]);
  assert.deepEqual(second.affected_chapters, [1]);
  assert.equal(upgraded.input('book', 1, null).expressions, undefined);
  upgraded.publish('book', 1, second.draft_id, null);
  assert.equal(upgraded.input('book', 1, null).pronunciations[0]?.origin, 'manual');
  assert.equal(upgraded.input('book', 2, null).expressions, undefined);
  const third = upgraded.save('book', 'editor', second.draft_id,
    [{ ...set, op: 'remove', start: 1, end: 3, original: '牛曾' }]);
  assert.deepEqual(upgraded.input('book', 1, null, third.draft_id).expressions?.map(e => [e.start, e.end]), [[0, 1], [3, 4]]);
  assert.deepEqual(upgraded.input('book', 1, null).expressions, [
    { start: 0, end: 4, origin: 'manual', expression: { speed: 'slow' } },
  ]);
  assert.throws(() => upgraded.save('book', 'editor', second.draft_id, [set]), error('diff_stale', 409));
});

test('草稿使用完整词，标题与正文隔离，单字手工标注覆盖书级词条', (t) => {
  const { db, drafts } = fixture(t);
  const chapter = db.prepare("SELECT id, title, text, ordinal, content_hash FROM chapters WHERE id = 'c1'").get() as
    { id: string; title: string; text: string; ordinal: number; content_hash: string };
  initReadingHints(db);
  saveReadingHint(db, 'analysis', { id: 'task', book_id: 'book', content_version: 1, content_hash: 'v1', base_analysis_id: null }, chapter, {
    digest: 'test', sourceDigest: readingSourceDigest(chapter), index: 0, status: 'ready', ranges: [],
    breaks: [{ source: 'text', start: 4, offset: 7, kind: 'pause', quote: '来过，' }],
    pronunciations: [
      { source: 'text', start: 0, end: 1, original: '曾', pinyin: ['zeng1'], replacement: null, origin: 'ai' },
      { source: 'text', start: 2, end: 3, original: '曾', pinyin: ['ceng2'], replacement: null, origin: 'ai' },
    ],
    diagnostics: { missing: 0, invalid: 0, rejected: 0, unverifiedReplacements: 0 },
  }, {});
  const { draft_id } = drafts.save('book', 'admin', null, [name, occurrence, { ...occurrence, source: 'heading', pinyin: ['zeng1'] }]);
  const draft = drafts.input('book', 1, null, draft_id);
  assert.equal(draft.status, 'ready');
  assert.deepEqual(draft.breaks, [{ source: 'text', offset: 7, kind: 'pause' }]);
  assert.deepEqual(draft.pronunciations.map(({ source, start, end, pinyin }) => [source, start, end, pinyin]), [
    ['heading', 0, 1, ['zeng1']], ['text', 0, 1, ['ceng2']], ['text', 2, 3, ['ceng2']],
  ]);
  assert.deepEqual(draft.protected_ranges, [{ source: 'text', start: 0, end: 2 }]);
  assert.deepEqual(drafts.input('book', 2, null, draft_id).pronunciations.map(({ source, start, end }) => [source, start, end]), [
    ['heading', 0, 2], ['text', 0, 2],
  ]);
  assert.deepEqual(drafts.input('book', 1, null).pronunciations.map(({ pinyin }) => pinyin), [['zeng1'], ['ceng2']]);
  assert.throws(() => drafts.input('other', 1, null, draft_id), error('diff_stale', 409));
});

test('词典分章发布，同一草稿可继续推进，撤销产生独立历史', (t) => {
  const { db, drafts } = fixture(t);
  const first = drafts.save('book', 'admin', null, [name, occurrence]);
  assert.deepEqual(first.affected_chapters, [1, 2]);
  assert.deepEqual(drafts.heads('book'), { draft_id: first.draft_id, dictionary_revision_id: null });
  const dictionary = drafts.input('book', 1, null, first.draft_id).dictionary_revision_id;
  assert.ok(dictionary);
  db.exec('BEGIN IMMEDIATE');
  drafts.publish('book', 1, first.draft_id, null);
  db.exec('ROLLBACK');
  assert.equal(drafts.input('book', 1, null).dictionary_revision_id, null);
  db.exec('BEGIN IMMEDIATE');
  drafts.publish('book', 1, first.draft_id, null);
  db.exec('COMMIT');
  assert.equal(drafts.heads('book').dictionary_revision_id, dictionary);
  assert.equal(drafts.input('book', 1, null).dictionary_revision_id, dictionary);
  assert.equal(drafts.input('book', 2, null).dictionary_revision_id, null);
  drafts.publish('book', 2, null, dictionary);
  assert.equal(drafts.input('book', 2, null).dictionary_revision_id, null);
  drafts.publish('book', 2, first.draft_id, null);
  drafts.publish('book', 2, first.draft_id, null);
  assert.equal(drafts.input('book', 2, null).dictionary_revision_id, dictionary);
  assert.equal(drafts.input('book', 3, null).dictionary_revision_id, null);

  const second = drafts.save('book', 'admin', first.draft_id, [
    { ...name, op: 'remove' }, { ...occurrence, op: 'remove' },
  ]);
  assert.deepEqual(second.affected_chapters, [1, 2]);
  assert.throws(() => drafts.publish('book', 1, first.draft_id, dictionary), error('diff_stale', 409));
  assert.throws(() => drafts.publish('book', 1, second.draft_id, null), error('diff_stale', 409));
  drafts.publish('book', 1, second.draft_id, dictionary);
  assert.deepEqual(drafts.input('book', 1, null).pronunciations, []);
  assert.equal(drafts.input('book', 2, null).dictionary_revision_id, dictionary);
  assert.equal(drafts.input('book', 1, null, first.draft_id).pronunciations[0]?.original, '曾');
  drafts.publish('book', 2, second.draft_id, dictionary);
  assert.deepEqual(drafts.input('book', 2, null).pronunciations, []);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.equal(db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
  db.exec("DELETE FROM books WHERE id = 'book'");
  assert.equal(db.prepare('SELECT count(*) AS total FROM tts_reading_drafts').get()?.total, 0);
  assert.equal(db.prepare('SELECT count(*) AS total FROM tts_pronunciation_edits').get()?.total, 0);
});

test('批量保存校验原文、词界、读音和并发，支持外层事务及回滚', (t) => {
  const { db, drafts } = fixture(t);
  db.exec("UPDATE chapters SET text = '𠀀曾︀。' WHERE id = 'c3'");
  db.exec('BEGIN IMMEDIATE');
  assert.throws(() => drafts.save('book', 'admin', null, [occurrence, { ...name, original: '林青' }]), error('invalid_anchor', 400));
  assert.equal(db.isTransaction, true);
  assert.equal(db.prepare('SELECT count(*) AS total FROM tts_pronunciation_edits').get()?.total, 0);
  assert.deepEqual(drafts.heads('book'), { draft_id: null, dictionary_revision_id: null });
  assert.throws(() => drafts.save('book', 'admin', null, [{ ...occurrence, scope: 'book' }]), error('invalid_annotation', 400));
  assert.throws(() => drafts.save('book', 'admin', null, [{ ...name, chapter_ordinal: 2, start: 5, end: 7 }]), error('invalid_annotation', 400));
  assert.throws(() => drafts.save('book', 'admin', null, [{ ...occurrence, pinyin: ['zeng6'] }]), error('invalid_annotation', 400));
  for (const start of [1, 2]) {
    assert.throws(() => drafts.save('book', 'admin', null, [{ ...occurrence, chapter_ordinal: 3, start, end: start + 1 }]), error('invalid_anchor', 400));
  }
  const { draft_id } = drafts.save('book', 'admin', null, [occurrence]);
  assert.throws(() => drafts.save('book', 'admin', null, [occurrence]), error('diff_stale', 409));
  assert.equal(drafts.heads('book').draft_id, draft_id);
  db.exec('ROLLBACK');
  assert.equal(drafts.heads('book').draft_id, null);
});

test('同级重叠无法判定时保留原文，完整的较长词优先', (t) => {
  const { db, drafts } = fixture(t);
  db.exec("UPDATE chapters SET text = '曾牛曾。' WHERE id = 'c1'");
  const next = { ...name, start: 1, end: 3, original: '牛曾', pinyin: ['niu2', 'ceng2'] };
  const first = drafts.save('book', 'admin', null, [name, next]);
  assert.deepEqual(drafts.input('book', 1, null, first.draft_id).pronunciations, []);
  const second = drafts.save('book', 'admin', first.draft_id, [
    { ...name, end: 3, original: '曾牛曾', pinyin: ['zeng1', 'niu2', 'ceng2'] },
  ]);
  assert.deepEqual(drafts.input('book', 1, null, second.draft_id).pronunciations.map(({ original }) => original), ['曾牛曾']);
});

test('正文变更后旧草稿不能发布，书级词条仅在原证据仍匹配时沿用', (t) => {
  const { db, drafts } = fixture(t);
  const first = drafts.save('book', 'admin', null, [name, occurrence]);
  drafts.publish('book', 1, first.draft_id, null);
  const dictionary = drafts.heads('book').dictionary_revision_id;
  db.exec("UPDATE books SET content_version = 2, content_hash = 'v2' WHERE id = 'book'");
  assert.deepEqual(drafts.heads('book'), { draft_id: null, dictionary_revision_id: dictionary });
  assert.throws(() => drafts.publish('book', 1, first.draft_id, dictionary), error('diff_stale', 409));
  assert.deepEqual(drafts.input('book', 1, null).pronunciations, []);
  const second = drafts.save('book', 'admin', null, [{ ...occurrence, source: 'heading' }]);
  assert.equal(drafts.input('book', 2, null, second.draft_id).pronunciations.length, 2);
  assert.equal(drafts.input('book', 1, null, second.draft_id).pronunciations.find(({ source }) => source === 'text')?.original, '曾牛');
  db.exec("UPDATE chapters SET text = '旅客到了。' WHERE id = 'c1'");
  assert.deepEqual(drafts.input('book', 2, null, second.draft_id).pronunciations, []);
});

test('语境词条只匹配指定语境，撤销手工标注后恢复词条读音', (t) => {
  const { drafts } = fixture(t);
  const contextual = { ...name, start: 7, end: 9, original: '重重', pinyin: ['chong2', 'chong2'],
    context: { before: '', after: '迷雾' } };
  const manual = { ...contextual, scope: 'occurrence', context: null, pinyin: ['zhong4', 'zhong4'] };
  const first = drafts.save('book', 'admin', null, [contextual, manual]);
  assert.deepEqual(drafts.input('book', 1, null, first.draft_id).pronunciations.map(({ start, pinyin }) => [start, pinyin]),
    [[7, ['zhong4', 'zhong4']]]);
  const second = drafts.save('book', 'admin', first.draft_id, [{ ...manual, op: 'remove', pinyin: [] }]);
  assert.deepEqual(drafts.input('book', 1, null, second.draft_id).pronunciations.map(({ start, pinyin, origin }) => [start, pinyin, origin]),
    [[7, ['chong2', 'chong2'], 'fixed']]);
  const third = drafts.save('book', 'admin', second.draft_id, [{ ...contextual, context: null, pinyin: ['zhong4', 'zhong4'] }]);
  const marks = drafts.input('book', 1, null, third.draft_id).pronunciations;
  assert.equal(marks.length, 2);
  assert.ok(marks.every(({ origin, pinyin }) => origin === 'confirmed' && pinyin.join(' ') === 'zhong4 zhong4'));
});

test('跨连接拒绝旧草稿基准，重新打开数据库可继续同一草稿的分章发布', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'pbs-reading-drafts-'));
  const path = join(directory, 'test.sqlite');
  const { drafts } = fixture(t, path);
  const first = drafts.save('book', 'admin', null, [name]);
  drafts.publish('book', 1, first.draft_id, null);
  const reopened = new DatabaseSync(path);
  t.after(() => {
    reopened.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const otherConnection = new ReadingDrafts(reopened);
  assert.throws(() => otherConnection.save('book', 'admin', null, [occurrence]), error('diff_stale', 409));
  otherConnection.publish('book', 2, first.draft_id, null);
  assert.equal(drafts.input('book', 2, null).dictionary_revision_id, drafts.heads('book').dictionary_revision_id);
  assert.deepEqual(reopened.prepare('PRAGMA foreign_key_check').all(), []);
  assert.equal(reopened.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
});
