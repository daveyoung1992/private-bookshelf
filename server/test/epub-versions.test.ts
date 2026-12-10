import assert from 'node:assert/strict';
import { readdir, rm, writeFile } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { Readable } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { readChapterText } from '../src/admin.ts';
import { findUserByUsername } from '../src/db.ts';
import { EpubImports } from '../src/epub-imports.ts';
import { readEpubZip, writeEpubZip } from '../src/epub-zip.ts';
import { ImportError } from '../src/import-staging.ts';
import { readReadingFile, readingFileDirectory, readingFilePath, saveReadingFile } from '../src/reading-files.ts';
import type { CleanupRule } from '../src/txt-cleanup.ts';
import { TxtImports } from '../src/txt-imports.ts';
import { epubFixture } from './epub-fixture.ts';
import { startTestServer } from './helpers.ts';

const rule = (find: string, replacement: string, overrides: Partial<CleanupRule> = {}): CleanupRule => ({
  name: '清理', find, replacement, regex: false, multiline: false, crossline: false,
  enabled: true, target: 'text', chapter_ordinal: 1, ...overrides,
});
const status = (expected: number) => (error: unknown) => error instanceof ImportError && error.status === expected;
const code = (expected: string) => (error: unknown) => error instanceof ImportError && error.code === expected;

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

test('EPUB republishes cleanup from the original and archives the old reading file', async (t) => {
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
  assert.deepEqual(versions.listVersions(book.id).versions.map(({ version, can_download }) => [version, can_download]), [[2, true], [1, true]]);
  assert.equal(versions.versionFile(book.id, 1).hash, before.epub_hash);
  assert.ok(imports.versionPublishedAt(book.id));
  const saved = db.prepare('SELECT rules_json FROM epub_rule_sets WHERE book_id = ? AND version = 2').get(book.id);
  assert.deepEqual(JSON.parse(String(saved?.rules_json)), rules);
  const reading = db.prepare('SELECT chapter, position, cfi, revision FROM user_progress WHERE user_id = ? AND book_id = ?');
  assert.deepEqual(Object.values(reading.get('changed', book.id)!), [1, 0, null, 8]);
  assert.deepEqual(Object.values(reading.get('unchanged', book.id)!), [2, 0.5, 'epubcfi(/6/2)', 7]);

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
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM txt_book_versions WHERE book_id = ?').get(book.id)?.n, 1);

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

async function publishCleanup(imports: EpubImports, admin: Awaited<ReturnType<typeof setup>>['admin'], bookId: string, rules: CleanupRule[]) {
  const draft = await imports.revise(admin, bookId);
  const preview = await imports.update(admin, draft.id, { cleanup_rules: rules });
  return imports.confirm(admin, draft.id, { revision: preview.revision });
}

test('EPUB restores legacy and cleaned versions with their complete reading files and records the source', async (t) => {
  const { db, config, imports, admin, book, files } = await setup(t);
  // Legacy databases lacked both restored_from and the initial rule snapshot.
  db.exec('ALTER TABLE epub_rule_sets DROP COLUMN restored_from');
  db.prepare('DELETE FROM epub_rule_sets WHERE book_id = ?').run(book.id);
  const migrated = new EpubImports(db, config.dbPath);
  t.after(() => migrated.close());
  const originalHash = String(files().epub_hash);
  const originalChapters = readChapterText(db, book.id);
  const rules = [rule('雾还没有散', '雾散了'), rule('站台', '月台', { target: 'title' })];
  await publishCleanup(migrated, admin, book.id, rules);
  const cleanedHash = String(files().epub_hash);
  const cleanedChapters = readChapterText(db, book.id);
  const storedFiles = await readdir(readingFileDirectory(config.dbPath));
  const versionHistory = new TxtImports(db, config.dbPath);
  const initial = migrated.versionDetails(book.id);
  assert.deepEqual(initial, [
    { version: 2, can_restore: false, restored_from: null }, { version: 1, can_restore: true, restored_from: null },
  ]);
  assert.equal(migrated.isEpubBook(book.id), true);
  db.prepare('UPDATE books SET enabled = 1, title = ? WHERE id = ?').run('新的馆藏标题', book.id);
  const progress = db.prepare(`INSERT INTO user_progress (user_id, book_id, chapter, position, updated_at, cfi, revision)
    VALUES (?, ?, ?, 0.5, '2026-05-01', 'epubcfi(/6/2)', 7)`);
  progress.run('changed', book.id, 1);
  progress.run('unchanged', book.id, 2);
  assert.deepEqual(await migrated.restoreVersion(admin, book.id, 1, 2), {
    id: book.id, title: '新的馆藏标题', enabled: true, version: 3,
  });
  assert.deepEqual(readChapterText(db, book.id), originalChapters);
  assert.equal(files().epub_hash, originalHash);
  const reading = db.prepare('SELECT chapter, position, cfi, revision FROM user_progress WHERE user_id = ? AND book_id = ?');
  assert.deepEqual(Object.values(reading.get('changed', book.id)!), [1, 0, null, 8]);
  assert.deepEqual(Object.values(reading.get('unchanged', book.id)!), [2, 0.5, 'epubcfi(/6/2)', 7]);
  assert.deepEqual(await migrated.restoreVersion(admin, book.id, 2, 3), {
    id: book.id, title: '新的馆藏标题', enabled: true, version: 4,
  });

  assert.deepEqual(await readdir(readingFileDirectory(config.dbPath)), storedFiles);
  assert.deepEqual(readChapterText(db, book.id), cleanedChapters);
  assert.equal(files().epub_hash, cleanedHash);
  assert.deepEqual([1, 2, 3, 4].map((version) => versionHistory.versionFile(book.id, version).hash),
    [originalHash, cleanedHash, originalHash, cleanedHash]);
  assert.deepEqual(imports.versionDetails(book.id), [
    { version: 4, can_restore: false, restored_from: 2 }, { version: 3, can_restore: true, restored_from: 1 },
    { version: 2, can_restore: true, restored_from: null }, { version: 1, can_restore: true, restored_from: null },
  ]);
  const latest = db.prepare('SELECT created_at, rules_json FROM epub_rule_sets WHERE book_id = ? AND version = 4').get(book.id);
  assert.equal(migrated.versionPublishedAt(book.id), latest?.created_at);
  assert.deepEqual(JSON.parse(String(latest?.rules_json)), rules);
  const audit = db.prepare(`SELECT detail FROM audit_log
    WHERE target = ? AND action = 'admin.epub.restore_version' ORDER BY detail`).all(book.id);
  assert.deepEqual(audit.map(({ detail }) => detail), ['version=3 chapters=2 source_version=1', 'version=4 chapters=2 source_version=2']);
  const next = await migrated.revise(admin, book.id);
  assert.deepEqual(next.cleanup_rules, rules);
  await migrated.discard(admin, next.id);
});

test('EPUB restore rejects stale versions and releases revision capacity after authorization or transaction failure', async (t) => {
  const { db, config, imports, admin, book, files } = await setup(t);
  await publishCleanup(imports, admin, book.id, [rule('雾还没有散', '雾散了')]);
  db.prepare(`INSERT INTO user_progress (user_id, book_id, chapter, position, updated_at, cfi, revision)
    VALUES (?, ?, 1, 0.5, '2026-05-01', 'epubcfi(/6/2)', 7)`).run(admin.id, book.id);
  const snapshot = () => ({
    files: files(), chapters: readChapterText(db, book.id),
    book: db.prepare('SELECT * FROM books WHERE id = ?').get(book.id),
    progress: db.prepare('SELECT * FROM user_progress WHERE book_id = ?').all(book.id),
    versions: db.prepare('SELECT * FROM txt_book_versions WHERE book_id = ? ORDER BY version').all(book.id),
    rules: db.prepare('SELECT * FROM epub_rule_sets WHERE book_id = ? ORDER BY version').all(book.id),
    audit: db.prepare(`SELECT * FROM audit_log WHERE target = ? AND action = 'admin.epub.restore_version'`).all(book.id),
  });
  const before = snapshot();
  const storedFiles = await readdir(readingFileDirectory(config.dbPath));
  const unused = () => assert.fail('stale or invalid version reached beforeCommit');
  await assert.rejects(imports.restoreVersion(admin, book.id, 1, 1, unused), /content version changed/);
  await assert.rejects(imports.restoreVersion(admin, book.id, 2, 2, unused), /already current/);
  await assert.rejects(imports.restoreVersion(admin, book.id, 3, 2, unused), status(404));

  const one = await imports.revise(admin, book.id);
  const two = await imports.revise(admin, book.id);
  await assert.rejects(imports.restoreVersion(admin, book.id, 1, 2, unused), status(429));
  await imports.discard(admin, two.id);
  const denied = assert.rejects(imports.restoreVersion(admin, book.id, 1, 2, () => {
    throw new ImportError(403, 'admin role changed');
  }), status(403));
  await assert.rejects(imports.revise(admin, book.id), status(429));
  await assert.rejects(imports.restoreVersion(admin, book.id, 1, 2, unused), /restore is busy/);
  await denied;
  assert.deepEqual(snapshot(), before);

  db.exec(`CREATE TRIGGER reject_epub_restore BEFORE INSERT ON audit_log
    WHEN NEW.action = 'admin.epub.restore_version' BEGIN SELECT RAISE(ABORT, 'restore write failed'); END`);
  await assert.rejects(imports.restoreVersion(admin, book.id, 1, 2), /restore write failed/);
  assert.deepEqual(snapshot(), before);
  assert.deepEqual(await readdir(readingFileDirectory(config.dbPath)), storedFiles);
  db.exec('DROP TRIGGER reject_epub_restore');
  await imports.discard(admin, one.id);

  await assert.rejects(imports.restoreVersion(admin, book.id, 1, 2, () => {
    db.prepare('UPDATE books SET content_version = 3 WHERE id = ?').run(book.id);
  }), /content version changed/);
  db.prepare('UPDATE books SET content_version = 2 WHERE id = ?').run(book.id);
  assert.deepEqual(snapshot(), before);
  assert.equal((await imports.restoreVersion(admin, book.id, 1, 2)).version, 3);
});

test('EPUB restore requires an intact archive, matching rules and all original reading assets', async (t) => {
  const { db, config, imports, admin, book, files } = await setup(t);
  const hash = String(files().epub_hash);
  const path = readingFilePath(config.dbPath, hash);
  const archive = await readReadingFile(config.dbPath, hash);
  await publishCleanup(imports, admin, book.id, [rule('雾还没有散', '雾散了')]);
  const current = files();
  const unused = () => assert.fail('invalid archive reached beforeCommit');
  const restore = () => imports.restoreVersion(admin, book.id, 1, 2, unused);
  const badArchive = code('EPUB_RESTORE_ARCHIVE_INVALID');
  const badRules = code('EPUB_RESTORE_RULES_INVALID');

  const originalPath = readingFilePath(config.dbPath, String(current.original_hash));
  const original = await readReadingFile(config.dbPath, String(current.original_hash));
  await rm(originalPath);
  assert.equal(imports.isEpubBook(book.id), true);
  assert.equal(imports.canRevise(book.id), false);
  await assert.rejects(restore(), badArchive);
  await writeFile(originalPath, 'changed original');
  assert.equal(imports.isEpubBook(book.id), true);
  await assert.rejects(restore(), badArchive);
  await writeFile(originalPath, original);

  await rm(path);
  assert.equal(imports.versionDetails(book.id)[1].can_restore, false);
  await assert.rejects(restore(), badArchive);
  await writeFile(path, 'changed archive');
  await assert.rejects(restore(), badArchive);
  await writeFile(path, archive);

  const rules = db.prepare('UPDATE epub_rule_sets SET rules_json = ? WHERE book_id = ? AND version = 1');
  rules.run('invalid JSON', book.id);
  assert.equal(imports.versionDetails(book.id)[1].can_restore, false);
  await assert.rejects(restore(), badRules);
  rules.run(JSON.stringify([rule('(', '', { regex: true })]), book.id);
  await assert.rejects(restore(), badRules);
  db.prepare('DELETE FROM epub_rule_sets WHERE book_id = ? AND version = 1').run(book.id);
  await assert.rejects(restore(), badRules);
  db.prepare(`INSERT INTO epub_rule_sets (book_id, version, source_hash, rules_json, created_at)
    SELECT book_id, version, original_hash, '[]', created_at FROM txt_book_versions WHERE book_id = ? AND version = 1`).run(book.id);

  const updateArchive = db.prepare('UPDATE txt_book_versions SET epub_hash = ? WHERE book_id = ? AND version = 1');
  const entries = readEpubZip(archive);
  const stylesheet = [...entries.keys()].find((path) => path.endsWith('.css'))!;
  entries.set(stylesheet, Buffer.from('.opening { font-style: italic; }'));
  updateArchive.run(await saveReadingFile(config.dbPath, writeEpubZip(entries)), book.id);
  await assert.rejects(restore(), badArchive);
  assert.deepEqual(files(), current);
  assert.match(readChapterText(db, book.id)[0].text, /雾散了/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM txt_book_versions WHERE book_id = ?').get(book.id)?.n, 1);

  // Different ZIP headers can carry byte-identical XHTML, navigation and assets.
  const repacked = Buffer.from(archive);
  const directory = repacked.readUInt32LE(repacked.length - 22 + 16);
  repacked.writeUInt16LE(34, 12);
  repacked.writeUInt16LE(34, directory + 14);
  const repackedHash = await saveReadingFile(config.dbPath, repacked);
  updateArchive.run(repackedHash, book.id);
  assert.equal((await imports.restoreVersion(admin, book.id, 1, 2)).version, 3);
  assert.equal(files().epub_hash, repackedHash);
  assert.deepEqual(await readReadingFile(config.dbPath, repackedHash), repacked);
});
