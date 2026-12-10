import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { createBook } from '../src/admin.ts';
import { loadConfig } from '../src/config.ts';
import { createDatabase, withImmediateTransaction } from '../src/db.ts';
import { ReadingFileGc, type ReadingFileGcOptions } from '../src/reading-file-gc.ts';
import { hasReadingFile, readingFilePath, saveReadingFile } from '../src/reading-files.ts';

const HOUR = 60 * 60 * 1000;
const MINUTE = 60 * 1000;
const EMPTY = { removed: 0, referenced: 0, failed: 0 };

async function fixture(t: TestContext, options: Omit<ReadingFileGcOptions, 'now'> = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'pbs-reading-file-gc-'));
  const dbPath = join(directory, 'bookshelf.db');
  const config = { ...loadConfig({ PBS_DB_PATH: dbPath }), adminPassword: randomUUID() };
  let db = createDatabase(config);
  let now = 1_000_000;
  let gc = new ReadingFileGc(db, dbPath, { ...options, now: () => now });
  t.after(async () => {
    gc.close();
    db.close();
    await rm(directory, { recursive: true, force: true });
  });

  return {
    get db() { return db; },
    get gc() { return gc; },
    dbPath,
    directory,
    save: (text: string) => saveReadingFile(dbPath, Buffer.from(text)),
    path: (hash: string) => readingFilePath(dbPath, hash),
    exists: (hash: string) => hasReadingFile(dbPath, hash),
    addBook: (...hashes: [originalHash: string, epubHash?: string]) => addBook(db, ...hashes),
    deleteBook: (id: string) => withImmediateTransaction(db, () => {
      gc.enqueueBook(id);
      db.prepare('DELETE FROM books WHERE id = ?').run(id);
    }),
    advance: (ms: number) => { now += ms; },
    restart: () => {
      gc.close();
      db.close();
      db = createDatabase(config);
      gc = new ReadingFileGc(db, dbPath, { ...options, now: () => now });
    },
  };
}

function addBook(db: DatabaseSync, originalHash: string, epubHash = originalHash, beforePublish?: () => void) {
  return createBook(db, { title: 'GC test book' }, {
    id: randomUUID(), now: new Date().toISOString(),
    onCreate: (book) => {
      beforePublish?.();
      db.prepare(`INSERT INTO reading_files (book_id, original_hash, epub_hash, original_name, content_hash)
        VALUES (?, ?, ?, 'source.txt', ?)`).run(book.id, originalHash, epubHash, book.contentHash);
    },
  }).id;
}

function archive(db: DatabaseSync, bookId: string, originalHash: string, epubHash: string) {
  db.prepare(`INSERT INTO txt_book_versions
    (book_id, version, content_hash, original_hash, epub_hash, chapter_count, created_at)
    VALUES (?, 1, 'old-content', ?, ?, 1, 'old-version')`).run(bookId, originalHash, epubHash);
}

test('enqueue requires a transaction and rolls back with book deletion', async (t) => {
  const f = await fixture(t, { cooldownMs: 0 });
  const hash = await f.save('original');
  const book = f.addBook(hash);
  assert.throws(() => f.gc.enqueueBook(book), /requires a book-deletion transaction/);
  assert.throws(() => withImmediateTransaction(f.db, () => {
    f.gc.enqueueBook(book);
    f.db.prepare('DELETE FROM books WHERE id = ?').run(book);
    throw new Error('abort deletion');
  }), /abort deletion/);
  assert.ok(f.db.prepare('SELECT 1 FROM reading_files WHERE book_id = ?').get(book));
  assert.deepEqual(f.gc.collect(), EMPTY);
  assert.ok(f.exists(hash));
});

test('queue survives restart and leaves time to copy files referenced by an older backup snapshot', async (t) => {
  const f = await fixture(t);
  const original = await f.save('original');
  const reader = await f.save('current EPUB');
  const unrelated = await f.save('unqueued orphan');
  const book = f.addBook(original, reader);
  const snapshot = join(f.directory, 'snapshot.db');
  f.db.prepare('VACUUM INTO ?').run(snapshot);
  f.deleteBook(book);
  f.restart();

  f.advance(HOUR - 1);
  assert.deepEqual(f.gc.collect(), EMPTY);
  const backupDb = new DatabaseSync(snapshot, { readOnly: true });
  try {
    const refs = backupDb.prepare('SELECT original_hash, epub_hash FROM reading_files WHERE book_id = ?').get(book)!;
    assert.equal(refs.original_hash, original);
    assert.equal(refs.epub_hash, reader);
    for (const hash of [original, reader]) {
      const target = readingFilePath(snapshot, hash);
      await mkdir(dirname(target), { recursive: true });
      await copyFile(f.path(hash), target);
    }
  } finally {
    backupDb.close();
  }

  f.advance(1);
  assert.deepEqual(f.gc.collect(), { ...EMPTY, removed: 2 });
  assert.equal(f.exists(original), false);
  assert.equal(f.exists(reader), false);
  assert.equal(await readFile(readingFilePath(snapshot, original), 'utf8'), 'original');
  assert.equal(await readFile(readingFilePath(snapshot, reader), 'utf8'), 'current EPUB');
  assert.ok(f.exists(unrelated));
});

test('shared hashes in current books and archived versions are retained and requeued on the last deletion', async (t) => {
  const f = await fixture(t, { cooldownMs: 0 });
  const currentRef = await f.save('shared by a current row');
  const archiveRef = await f.save('shared by an archive row only');
  const oldOriginal = await f.save('original unique to the deleted archive');
  const oldEpub = await f.save('EPUB unique to the deleted archive');
  const keeperHash = await f.save('current of kept book');
  const deletedBook = f.addBook(currentRef, archiveRef);
  const currentBook = f.addBook(keeperHash, currentRef);
  const archiveBook = f.addBook(keeperHash);
  archive(f.db, deletedBook, oldOriginal, oldEpub);
  archive(f.db, archiveBook, archiveRef, keeperHash);

  f.deleteBook(deletedBook);
  assert.deepEqual(f.gc.collect(), { removed: 2, referenced: 2, failed: 0 });
  assert.deepEqual(f.gc.collect(), EMPTY);
  assert.ok(f.exists(currentRef));
  assert.ok(f.exists(archiveRef));
  assert.equal(f.exists(oldOriginal), false);
  assert.equal(f.exists(oldEpub), false);

  f.deleteBook(currentBook);
  assert.deepEqual(f.gc.collect(), { ...EMPTY, removed: 1, referenced: 1 });
  assert.equal(f.exists(currentRef), false);
  f.deleteBook(archiveBook);
  assert.deepEqual(f.gc.collect(), { ...EMPTY, removed: 2 });
  assert.equal(f.exists(archiveRef), false);
  assert.equal(f.exists(keeperHash), false);
});

test('each deletion extends the cooldown for a hash already in the queue', async (t) => {
  const f = await fixture(t, { cooldownMs: 100 });
  const hash = await f.save('same bytes for both books');
  const first = f.addBook(hash);
  const second = f.addBook(hash);
  f.deleteBook(first);
  f.advance(75);
  f.deleteBook(second);
  f.advance(25);
  assert.deepEqual(f.gc.collect(), EMPTY);
  assert.ok(f.exists(hash));
  f.advance(75);
  assert.deepEqual(f.gc.collect(), { ...EMPTY, removed: 1 });
  assert.equal(f.exists(hash), false);
});

test('collect bounds each batch, accepts absent paths and retries a real unlink failure after restart', async (t) => {
  const f = await fixture(t, { cooldownMs: 0, batchSize: 1 });
  const blocked = await f.save('blocked file');
  const absent = await f.save('already absent');
  const ready = await f.save('later file');
  await unlink(f.path(blocked));
  await mkdir(f.path(blocked)); // unlink must fail on a directory, even with elevated permissions.
  await unlink(f.path(absent));
  f.deleteBook(f.addBook(blocked));
  f.advance(1);
  f.deleteBook(f.addBook(absent, ready));

  assert.deepEqual(f.gc.collect(), { ...EMPTY, failed: 1 });
  assert.ok(f.exists(ready));
  assert.deepEqual(f.gc.collect(), { ...EMPTY, removed: 1 });
  assert.deepEqual(f.gc.collect(), { ...EMPTY, removed: 1 });
  assert.deepEqual(f.gc.collect(), EMPTY);
  assert.equal(f.exists(ready), false);
  f.restart();
  await rmdir(f.path(blocked));
  assert.equal(await f.save('blocked file'), blocked);
  f.advance(MINUTE);
  assert.deepEqual(f.gc.collect(), { ...EMPTY, removed: 1 });
  assert.equal(f.exists(blocked), false);
});

test('a publisher holding the SQLite write lock finishes before GC can recheck references', async (t) => {
  const f = await fixture(t, { cooldownMs: 0 });
  const shared = await f.save('reused original');
  f.deleteBook(f.addBook(shared));
  const writer = new DatabaseSync(f.dbPath);
  try {
    addBook(writer, shared, shared, () => {
      assert.throws(() => f.gc.collect(), /database is locked/);
      assert.ok(f.exists(shared));
    });
  } finally {
    writer.close();
  }
  assert.deepEqual(f.gc.collect(), { ...EMPTY, referenced: 1 });
  assert.ok(f.exists(shared));
});

test('a publisher that prepared a hash before GC must confirm the file still exists under its write lock', async (t) => {
  const f = await fixture(t, { cooldownMs: 0 });
  const original = await f.save('reused original');
  const removedBook = f.addBook(original);
  const prepared = await f.save('reused original');
  f.deleteBook(removedBook);
  assert.deepEqual(f.gc.collect(), { ...EMPTY, removed: 1 });

  const writer = new DatabaseSync(f.dbPath);
  try {
    assert.throws(() => addBook(writer, prepared, prepared, () => {
      assert.ok(writer.isTransaction);
      if (!f.exists(prepared)) throw new Error('prepared reading file is missing');
    }), /prepared reading file is missing/);
    assert.equal(writer.prepare('SELECT 1 FROM books').get(), undefined);
    assert.equal(writer.prepare('SELECT 1 FROM reading_files').get(), undefined);
  } finally {
    writer.close();
  }
});

test('start collects immediately and periodically until close', async (t) => {
  const f = await fixture(t, { cooldownMs: 0 });
  const startup = await f.save('due at startup');
  const periodic = await f.save('due after startup');
  const afterClose = await f.save('due after close');
  f.deleteBook(f.addBook(startup));
  t.mock.timers.enable({ apis: ['setInterval'] });

  f.gc.start();
  assert.equal(f.exists(startup), false);
  f.deleteBook(f.addBook(periodic));
  f.gc.start();
  assert.ok(f.exists(periodic));
  t.mock.timers.tick(MINUTE);
  assert.equal(f.exists(periodic), false);

  f.gc.close();
  f.deleteBook(f.addBook(afterClose));
  t.mock.timers.tick(MINUTE);
  assert.ok(f.exists(afterClose));
});
