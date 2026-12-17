import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createBook, updateBook } from '../src/admin.ts';
import { loadConfig } from '../src/config.ts';
import { createDatabase, findUserByUsername, getAdminBook, getReadingProgress } from '../src/db.ts';
import { ReaderState, ReaderStateError } from '../src/reader-state.ts';

const config = loadConfig({ PBS_DB_PATH: ':memory:', PBS_TTS_PROVIDER: 'mock' });
const firstChapter = { title: 'First', text: 'Original chapter text.' };
const cfi = 'epubcfi(/6/2!/4/2/1:7)';
const empty = { preferences: {}, voice_id: null, bookmarks: [] };

function bookmark(id: string, chapter = 1) {
  return { id, chapter, cfi, text: `Excerpt for ${id}`, created_at: 1234 };
}

function stateError(status: number, code: ReaderStateError['code']) {
  return (error: unknown) => error instanceof ReaderStateError && error.status === status && error.code === code;
}

const invalid = stateError(400, 'invalid_reader_state');
const changed = stateError(409, 'content_changed');

test('reader state persists across connections and merges preferences and bookmarks by key', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'pbs-reader-state-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'books.db');
  using db = createDatabase({ ...config, dbPath: path });
  using otherDb = new DatabaseSync(path);
  const first = new ReaderState(db);
  const second = new ReaderState(otherDb);
  const user = findUserByUsername(db, 'admin')!;
  const otherUser = findUserByUsername(db, 'kid')!;
  const book = createBook(db, { title: 'Book', chapters: [firstChapter] });
  const otherBook = createBook(db, { title: 'Other', chapters: [firstChapter] });
  assert.deepEqual(first.get(user.id, book), empty);
  assert.deepEqual(second.get(user.id, book), empty);
  const initial = first.update(user.id, book, {
    preferences: { defaultFontSize: 22, theme: 'sepia', overrideFont: true, marginTopPx: -8 },
    voice_id: 'group:shared', bookmarks: { upsert: [bookmark('first')], remove: [] },
  });
  assert.deepEqual(initial, {
    preferences: { defaultFontSize: 22, theme: 'sepia', overrideFont: true, marginTopPx: -8 },
    voice_id: 'group:shared', bookmarks: [{ ...bookmark('first'), title: 'First', status: 'exact' }],
  });
  assert.deepEqual(second.get(otherUser.id, book), empty);
  assert.deepEqual(second.get(user.id, otherBook), empty);
  const merged = second.update(user.id, book, {
    preferences: { scrolled: true }, voice_id: '@private-bookshelf/book-cast',
    bookmarks: { upsert: [bookmark('second')], remove: [] },
  });
  assert.deepEqual(merged.preferences, { ...initial.preferences, scrolled: true });
  assert.equal(merged.voice_id, '@private-bookshelf/book-cast');
  assert.deepEqual(merged.bookmarks.map(({ id }) => id), ['first', 'second']);
  const patched = first.update(user.id, book, {
    voice_id: null,
    bookmarks: { upsert: [{ id: 'first', cfi: null, chapter: 1, created_at: 9999 }], remove: ['missing'] },
  });
  assert.deepEqual(patched.bookmarks, [
    { ...bookmark('first'), cfi: null, title: 'First', status: 'chapter' },
    merged.bookmarks[1],
  ]);
  assert.equal(patched.voice_id, null);
  const saved = first.update(user.id, book, { bookmarks: { upsert: [], remove: ['first'] } });
  assert.deepEqual(saved.bookmarks, [merged.bookmarks[1]]);
  db.close();
  otherDb.close();
  using reopened = new DatabaseSync(path);
  assert.deepEqual(new ReaderState(reopened).get(user.id, book), saved);
});

test('bookmarks retain their saved chapter and reconcile conservatively after content changes', () => {
  using db = createDatabase(config);
  const state = new ReaderState(db);
  const user = findUserByUsername(db, 'admin')!;
  const book = createBook(db, { title: 'Book', chapters: [firstChapter, ...['Move', 'Duplicate', 'Missing'].map((title) => ({
    title, text: `Original text for ${title}`,
  }))] });
  const saved = state.update(user.id, book, { preferences: { ttsRate: 1.75 }, bookmarks: { upsert: [
    bookmark('same', 1), bookmark('moved', 2), bookmark('ambiguous', 3), bookmark('missing', 4),
  ], remove: [] } });
  const revised = updateBook(db, book.id, { title: '', chapters: [
    firstChapter, { title: 'Duplicate', text: 'New text' }, { title: 'Move', text: 'New text' },
    { title: 'Duplicate', text: 'Other new text' },
  ] });
  assert.equal(revised.contentVersion, book.contentVersion, 'local edits can change only the hash');
  const savedPreferences = state.update(user.id, book, { preferences: { ttsRate: 2 } });
  assert.throws(() => state.get(user.id, book), changed);
  const mapped = state.get(user.id, revised);
  assert.deepEqual(mapped, savedPreferences);
  assert.deepEqual(mapped.preferences, { ttsRate: 2 });
  assert.deepEqual(mapped.bookmarks, [
    { ...saved.bookmarks[0], cfi: null, status: 'chapter' },
    { ...saved.bookmarks[1], cfi: null, chapter: 3, status: 'chapter' },
    { ...saved.bookmarks[2], cfi: null, status: 'stale' },
    { ...saved.bookmarks[3], cfi: null, status: 'stale' },
  ]);
  const retained = state.update(user.id, revised, { voice_id: 'voice:public' });
  assert.deepEqual(retained.bookmarks, mapped.bookmarks);

  db.prepare('UPDATE books SET content_version = content_version + 1 WHERE id = ?').run(book.id);
  const published = getAdminBook(db, book.id)!;
  assert.equal(published.contentHash, revised.contentHash);
  assert.throws(() => state.update(user.id, revised, { bookmarks: { upsert: [], remove: ['moved'] } }), changed);
  const reanchored = state.update(user.id, published, { bookmarks: { upsert: [{ id: 'moved', chapter: 3, cfi }], remove: [] } });
  assert.deepEqual(reanchored.bookmarks[1], { ...saved.bookmarks[1], chapter: 3 });

  const later = updateBook(db, book.id, { title: '', chapters: [{ title: 'Missing', text: 'Now available' }] });
  assert.deepEqual(state.get(user.id, later).bookmarks[3], {
    ...saved.bookmarks[3], cfi: null, chapter: 1, status: 'chapter',
  });
});

test('invalid and oversized state patches leave previous preferences and bookmarks intact', () => {
  using db = createDatabase(config);
  const state = new ReaderState(db);
  const user = findUserByUsername(db, 'admin')!;
  const book = createBook(db, { title: 'Book', chapters: [firstChapter] });
  const previous = state.update(user.id, book, { preferences: { overrideLayout: true }, voice_id: 'group:public',
    bookmarks: { upsert: [bookmark('saved')], remove: [] } });
  const valid = bookmark('new');
  for (const input of [
    { content_version: 'stripped by HTTP' },
    { preferences: { css: 'color:red' } },
    { preferences: JSON.parse('{"__proto__":{"theme":"light"}}') },
    { preferences: { defaultFontSize: '18' } },
    { preferences: { marginRightPx: -4 } },
    { preferences: { ttsSentenceGap: Infinity } },
    { preferences: { overrideFont: 1 } },
    { preferences: { theme: 'p; color:red' } },
    { voice_id: 'x'.repeat(129) },
    { bookmarks: [{ id: 'saved' }] },
    { bookmarks: { upsert: [valid, valid], remove: [] } },
    { bookmarks: { upsert: [valid], remove: ['new'] } },
    { bookmarks: { upsert: [], remove: ['saved', 'saved'] } },
    { bookmarks: { upsert: [{ ...valid, cfi: 'invalid' }], remove: [] } },
    { bookmarks: { upsert: [{ ...valid, cfi: `epubcfi(/6[${'字'.repeat(1366)}])` }], remove: [] } },
    { bookmarks: { upsert: [{ ...valid, chapter: 99 }], remove: [] } },
    { bookmarks: { upsert: [{ ...valid, text: '字'.repeat(342) }], remove: [] } },
    { bookmarks: { upsert: [{ ...valid, created_at: -10 }], remove: [] } },
    { bookmarks: { upsert: [{ ...valid, title: 'forged' }], remove: [] } },
    { voice_id: null, preferences: { scrolled: true },
      bookmarks: { upsert: [valid, { ...valid, id: 'bad-chapter', chapter: 2 }], remove: ['saved'] } },
  ]) {
    assert.throws(() => state.update(user.id, book, input), invalid);
    assert.deepEqual(state.get(user.id, book), previous);
  }

  const newBookmarks = Array.from({ length: 200 }, (_, i) => bookmark(`bookmark-${i}`));
  assert.throws(() => state.update(user.id, book, { bookmarks: { upsert: newBookmarks, remove: [] } }), invalid);
  const longCfi = `epubcfi(/6[${'a'.repeat(4000)}])`;
  const largeBookmarks = newBookmarks.map((entry) => ({ ...entry, cfi: longCfi }));
  assert.throws(() => state.update(user.id, book, { bookmarks: { upsert: largeBookmarks, remove: ['saved'] } }), invalid);
  assert.deepEqual(state.get(user.id, book), previous);
  const full = state.update(user.id, book, { bookmarks: { upsert: newBookmarks, remove: ['saved'] } });
  assert.equal(full.bookmarks.length, 200);
});

test('progress schema upgrades an old row without rewriting its location or timestamp', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'pbs-progress-migration-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const dbPath = join(directory, 'books.db');
  const legacy = createDatabase({ ...config, dbPath });
  const book = createBook(legacy, { title: 'Old book', chapters: [firstChapter] });
  const user = findUserByUsername(legacy, 'admin')!;
  legacy.exec('ALTER TABLE user_progress DROP COLUMN chapter_title; ALTER TABLE user_progress DROP COLUMN book_fraction');
  legacy.prepare(`INSERT INTO user_progress (user_id, book_id, chapter, position, updated_at, cfi, revision)
    VALUES (?, ?, 1, 42, '2000-01-01', ?, 9)`).run(user.id, book.id, cfi);
  legacy.close();

  for (let attempt = 0; attempt < 2; attempt++) {
    using db = createDatabase({ ...config, dbPath });
    const row = db.prepare('SELECT * FROM user_progress WHERE user_id = ? AND book_id = ?').get(user.id, book.id);
    assert.deepEqual({ ...row }, { user_id: user.id, book_id: book.id, chapter: 1, position: 42, cfi,
      updated_at: '2000-01-01', revision: 9, chapter_title: null, book_fraction: null });
    assert.deepEqual(getReadingProgress(db, user.id, book.id), { chapter: 1, position: 42, cfi, chapter_title: null, book_fraction: null });
  }
});

test('reader state is deleted by user and book foreign-key cascades', () => {
  using db = createDatabase(config);
  const state = new ReaderState(db);
  const user = findUserByUsername(db, 'admin')!;
  const otherUser = findUserByUsername(db, 'kid')!;
  const first = createBook(db, { title: 'First book', chapters: [firstChapter] });
  const second = createBook(db, { title: 'Second book', chapters: [firstChapter] });
  const patch = { voice_id: 'group:public', bookmarks: { upsert: [bookmark('same')], remove: [] } };
  state.update(user.id, first, patch);
  state.update(otherUser.id, first, patch);
  const remaining = state.update(otherUser.id, second, patch);

  db.prepare('DELETE FROM users WHERE id = ?').run(user.id);
  assert.deepEqual(state.get(user.id, first), empty);
  db.prepare('DELETE FROM books WHERE id = ?').run(first.id);
  assert.throws(() => state.get(otherUser.id, first), stateError(404, 'book_not_found'));
  assert.equal(db.prepare('SELECT count(*) AS n FROM reader_state').get()?.n, 1);
  assert.deepEqual(state.get(otherUser.id, second), remaining);
});
