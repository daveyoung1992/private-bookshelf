import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { Readable } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { readChapterText } from '../src/admin.ts';
import { findUserByUsername } from '../src/db.ts';
import { EpubImports } from '../src/epub-imports.ts';
import { readEpubZip } from '../src/epub-zip.ts';
import { ImportError } from '../src/import-staging.ts';
import { readReadingFile, readingFilePath } from '../src/reading-files.ts';
import type { CleanupRule } from '../src/txt-cleanup.ts';
import { TxtImports } from '../src/txt-imports.ts';
import { epubFixture } from './epub-fixture.ts';
import { startTestServer } from './helpers.ts';

const rule = (find: string, replacement: string, overrides: Partial<CleanupRule> = {}): CleanupRule => ({
  name: '清理', find, replacement, regex: false, multiline: false, crossline: false,
  enabled: true, target: 'text', chapter_ordinal: 1, ...overrides,
});
const status = (expected: number) => (error: unknown) => error instanceof ImportError && error.status === expected;

async function setup(t: TestContext) {
  const app = await startTestServer();
  const imports = new EpubImports(app.db, app.config.dbPath);
  t.after(async () => {
    await imports.close();
    await app.close();
  });
  const admin = findUserByUsername(app.db, app.config.adminUsername)!;
  const source = epubFixture();
  const req = Object.assign(Readable.from([source]), { headers: { 'content-type': 'application/octet-stream' } });
  const uploaded = await imports.upload(req as unknown as IncomingMessage, new URL('http://localhost/?filename=original.epub'), admin);
  const { book } = await imports.confirm(admin, uploaded.id, { title: '馆藏标题', author: '馆藏作者' });
  const files = () => app.db.prepare('SELECT * FROM reading_files WHERE book_id = ?').get(book.id)!;
  return { ...app, imports, admin, source, book, files };
}

test('EPUB publishes cleanup from the original and queues the replaced EPUB without a new archive', async (t) => {
  const { db, config, imports, admin, source, book, files } = await setup(t);
  const before = files();
  // Previously imported EPUBs have a receipt, but no stored rules for version 1.
  db.prepare('DELETE FROM epub_rule_sets WHERE book_id = ?').run(book.id);
  db.prepare('UPDATE books SET enabled = 1 WHERE id = ?').run(book.id);
  const cover = db.prepare('SELECT * FROM book_covers WHERE book_id = ?');
  const originalCover = cover.get(book.id);
  assert.ok(originalCover);
  db.prepare('INSERT INTO allowed_books (user_id, book_id) VALUES (?, ?)').run(admin.id, book.id);
  const progress = db.prepare(`INSERT INTO user_progress (user_id, book_id, chapter, position, updated_at, cfi, revision)
    VALUES (?, ?, ?, 0.5, '2026-05-01', 'epubcfi(/6/2)', 7)`);
  progress.run('changed', book.id, 1);
  progress.run('unchanged', book.id, 2);
  const reading = db.prepare('SELECT * FROM user_progress WHERE book_id = ? ORDER BY user_id');
  const savedProgress = reading.all(book.id);

  assert.equal(imports.canRevise(book.id), true);
  const draft = await imports.revise(admin, book.id);
  assert.deepEqual([draft.book_id, draft.base_version, draft.trial_required], [book.id, 1, true]);
  await assert.rejects(imports.confirm(admin, draft.id, { revision: draft.revision }), status(409));
  const invalid = await imports.update(admin, draft.id, { cleanup_rules: [rule('(', '', { regex: true })] });
  assert.equal(invalid.status, 'invalid');
  assert.match(invalid.cleanup_error!, /regex/);
  await assert.rejects(imports.confirm(admin, draft.id, { revision: invalid.revision }), status(422));
  assert.deepEqual(files(), before);
  assert.match(readChapterText(db, book.id)[0].text, /雾还没有散/);

  const rules = [rule('雾还没有散', '雾散了'), rule('站台', '月台', { target: 'title' })];
  const preview = await imports.update(admin, draft.id, { cleanup_rules: rules });
  assert.equal(preview.status, 'ready');
  assert.equal(preview.trial_required, false);
  assert.equal(preview.sample.original_title, '站台');
  assert.match(preview.sample.original_text, /雾还没有散/);
  assert.equal(preview.sample.title, '月台');
  assert.match(preview.sample.text, /雾散了/);
  assert.deepEqual(preview.cleanup_stats.map(({ matches }) => matches), [1, 1]);
  const second = await imports.get(admin, draft.id, '2');
  assert.deepEqual(second.sample.cleanup_trace.map(({ matches }) => matches), [0, 0]);
  const trial = await imports.get(admin, draft.id, '1', '1');
  assert.equal(trial.sample.trial?.sample?.title, '站台');
  assert.match(trial.sample.trial?.sample?.text ?? '', /雾散了/);
  await assert.rejects(imports.confirm(admin, draft.id, { revision: invalid.revision }), status(409));

  const result = await imports.confirm(admin, draft.id, { revision: preview.revision, title: '无需改动馆藏元数据', use_cover: false });
  assert.deepEqual(result, { created: false, book: { id: book.id, title: '馆藏标题', enabled: true, version: 2 } });
  assert.deepEqual(await imports.confirm(admin, draft.id, { revision: preview.revision }), result);
  assert.equal(db.prepare('SELECT author FROM books WHERE id = ?').get(book.id)?.author, '馆藏作者');
  assert.deepEqual(cover.get(book.id), originalCover);
  assert.ok(db.prepare('SELECT 1 FROM allowed_books WHERE user_id = ? AND book_id = ?').get(admin.id, book.id));
  assert.deepEqual(readChapterText(db, book.id)[0], { title: preview.sample.title, text: preview.sample.text });
  assert.notEqual(files().content_hash, before.content_hash);
  assert.equal(files().original_hash, before.original_hash);
  assert.deepEqual(await readReadingFile(config.dbPath, String(before.original_hash)), source);
  const reader = readEpubZip(await readReadingFile(config.dbPath, String(files().epub_hash)));
  assert.match(reader.get('EPUB/chapter-1.xhtml')!.toString(), /雾散了/);
  assert.match(reader.get('EPUB/nav.xhtml')!.toString(), /月台/);
  const versions = new TxtImports(db, config.dbPath);
  assert.deepEqual(versions.currentFile(book.id), { hash: files().epub_hash, version: 2 });
  assert.equal(db.prepare('SELECT 1 FROM txt_book_versions WHERE book_id = ?').get(book.id), undefined);
  assert.ok(Number(db.prepare('SELECT collect_after FROM reading_file_gc_queue WHERE hash = ?')
    .get(before.epub_hash)?.collect_after) > Date.now() + 59 * 60_000);
  const saved = db.prepare('SELECT rules_json FROM epub_rule_sets WHERE book_id = ? AND version = 2').get(book.id);
  assert.deepEqual(JSON.parse(String(saved?.rules_json)), rules);
  assert.deepEqual(reading.all(book.id), savedProgress);

  const next = await imports.revise(admin, book.id);
  assert.deepEqual(next.cleanup_rules, rules);
  assert.match(next.sample.original_text, /雾还没有散/);
  const cleared = await imports.update(admin, next.id, { cleanup_rules: [] });
  assert.match(cleared.sample.text, /雾还没有散/);
  await imports.discard(admin, next.id);
});

test('EPUB revision rechecks authorization and content CAS, and discarded previews release capacity', async (t) => {
  const { db, imports, admin, book, files } = await setup(t);
  const before = files();
  const rules = [rule('雾还没有散', '雾散了')];
  const first = await imports.revise(admin, book.id);
  const second = await imports.revise(admin, book.id);
  await assert.rejects(imports.revise(admin, book.id), status(429));
  const ready = await imports.update(admin, first.id, { cleanup_rules: rules });
  const competing = await imports.update(admin, second.id, { cleanup_rules: rules });
  await assert.rejects(imports.confirm(admin, first.id, { revision: ready.revision }, () => {
    throw new ImportError(403, 'admin role changed');
  }), status(403));
  assert.deepEqual(files(), before);
  assert.equal(db.prepare('SELECT content_version FROM books WHERE id = ?').get(book.id)?.content_version, 1);

  const results = await Promise.allSettled([
    imports.confirm(admin, first.id, { revision: ready.revision }),
    imports.confirm(admin, second.id, { revision: competing.revision }),
  ]);
  assert.equal(results.filter(({ status }) => status === 'fulfilled').length, 1);
  const stale = results.find((result) => result.status === 'rejected');
  assert.ok(stale?.status === 'rejected' && status(409)(stale.reason));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM txt_book_versions WHERE book_id = ?').get(book.id)?.n, 0);

  for (let attempt = 0; attempt < 3; attempt++) {
    const one = await imports.revise(admin, book.id);
    const two = await imports.revise(admin, book.id);
    await imports.discard(admin, one.id);
    await imports.discard(admin, two.id);
    await assert.rejects(imports.get(admin, one.id, null), status(404));
  }
});

test('EPUB rejects an original or current reading file whose bytes no longer match its hash', async (t) => {
  const { config, imports, admin, book, files } = await setup(t);
  const before = files();
  const originalHash = String(before.original_hash);
  const original = await readReadingFile(config.dbPath, originalHash);
  const originalPath = readingFilePath(config.dbPath, originalHash);
  await writeFile(originalPath, 'changed original');
  try {
    await assert.rejects(imports.revise(admin, book.id), /stored original EPUB is missing or damaged/);
  } finally {
    await writeFile(originalPath, original);
  }

  const draft = await imports.revise(admin, book.id);
  const preview = await imports.update(admin, draft.id, { cleanup_rules: [rule('雾还没有散', '雾散了')] });
  const readerHash = String(before.epub_hash);
  const reader = await readReadingFile(config.dbPath, readerHash);
  const readerPath = readingFilePath(config.dbPath, readerHash);
  await writeFile(readerPath, 'changed reading file');
  try {
    await assert.rejects(imports.confirm(admin, draft.id, { revision: preview.revision }), /current reading file is damaged/);
    assert.deepEqual(files(), before);
  } finally {
    await writeFile(readerPath, reader);
  }
  assert.equal((await imports.confirm(admin, draft.id, { revision: preview.revision })).book.version, 2);
});

test('EPUB publication rolls back the file pointer and receipts after a write failure and can be retried', async (t) => {
  const { db, imports, admin, book, files } = await setup(t);
  const draft = await imports.revise(admin, book.id);
  const ready = await imports.update(admin, draft.id, { cleanup_rules: [rule('雾还没有散', '雾散了')] });
  const snapshot = () => ({
    file: files(), chapters: readChapterText(db, book.id),
    book: db.prepare('SELECT * FROM books WHERE id = ?').get(book.id),
    rules: db.prepare('SELECT * FROM epub_rule_sets WHERE book_id = ? ORDER BY version').all(book.id),
    receipt: db.prepare('SELECT * FROM epub_import_receipts WHERE id = ?').get(draft.id),
  });
  const before = snapshot();
  db.exec(`CREATE TRIGGER reject_epub_publish BEFORE INSERT ON audit_log
    WHEN NEW.action = 'admin.epub.publish_revision' BEGIN SELECT RAISE(ABORT, 'publication write failed'); END`);
  await assert.rejects(imports.confirm(admin, draft.id, { revision: ready.revision }), /publication write failed/);
  assert.deepEqual(snapshot(), before);
  assert.equal(db.prepare('SELECT 1 FROM reading_file_gc_queue WHERE hash = ?').get(before.file.epub_hash), undefined);
  db.exec('DROP TRIGGER reject_epub_publish');
  const [first, replay] = await Promise.all([
    imports.confirm(admin, draft.id, { revision: ready.revision }),
    imports.confirm(admin, draft.id, { revision: ready.revision }),
  ]);
  assert.deepEqual(first, replay);
  assert.equal(first.book.version, 2);
  assert.deepEqual(await imports.confirm(admin, draft.id, { revision: ready.revision }), first);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM txt_book_versions WHERE book_id = ?').get(book.id)?.n, 0);
});
