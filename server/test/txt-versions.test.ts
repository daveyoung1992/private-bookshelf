import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { createBook, createUser, updateBook } from '../src/admin.ts';
import { findUserByUsername, getAdminBook, getBookContentIdentity, listChapters } from '../src/db.ts';
import { readingFilePath } from '../src/reading-files.ts';
import { TxtImports } from '../src/txt-imports.ts';
import { ImportError } from '../src/import-staging.ts';
import { auth, jsonBody, startTestServer } from './helpers.ts';

const INPUT = '简介\n第1章 开始\n第一段\n\n第二段\n第2章 中间\n正文 广告\n第3章 结尾\n结尾正文';
const RULE = {
  name: '去广告', find: ' 广告', replacement: '', regex: false, multiline: false,
  crossline: false, enabled: true, target: 'text', chapter_ordinal: null,
};
const CFI = 'epubcfi(/6/4!/4/4:2)';

async function fixture(t: TestContext, initial: Record<string, unknown> = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'pbs-txt-version-'));
  const dbPath = join(directory, 'bookshelf.db');
  const credential = randomUUID();
  const app = await startTestServer({ PBS_DB_PATH: dbPath, PBS_ADMIN_PASSWORD: credential });
  const imports = new TxtImports(app.db, dbPath);
  t.after(async () => {
    await imports.close();
    await app.close();
    await rm(directory, { recursive: true, force: true });
  });
  const admin = findUserByUsername(app.db, 'admin')!;
  const token = await app.login('admin', credential);
  const root = '/api/admin/imports';
  const uploaded = await app.request(`${root}?filename=source.txt`, auth(token, {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: INPUT,
  }));
  assert.equal(uploaded.status, 201);
  const { import: preview } = await uploaded.json();
  const response = await app.request(`${root}/${preview.id}/confirm`, auth(token, jsonBody({
    title: '原始书名', author: '作者', age_min: 12, enabled: true, ...initial, revision: preview.revision,
  })));
  assert.equal(response.status, 201);
  const { book } = await response.json();
  return { ...app, directory, dbPath, imports, admin, id: book.id as string, initialTask: preview.id as string, credential };
}

function readingFiles(db: Awaited<ReturnType<typeof fixture>>['db'], bookId: string) {
  return db.prepare('SELECT * FROM reading_files WHERE book_id = ?').get(bookId) as
    { book_id: string; content_hash: string; original_hash: string; epub_hash: string; original_name: string };
}

function setProgress(db: Awaited<ReturnType<typeof fixture>>['db'], userId: string, bookId: string, chapter: number, revision: number) {
  db.prepare(`INSERT OR REPLACE INTO user_progress (user_id, book_id, chapter, position, cfi, revision, updated_at)
    VALUES (?, ?, ?, 0.4, ?, ?, 'last-read')`).run(userId, bookId, chapter, CFI, revision);
}

function progress(db: Awaited<ReturnType<typeof fixture>>['db'], bookId: string) {
  return db.prepare(`SELECT user_id, chapter, position, cfi, revision, updated_at FROM user_progress
    WHERE book_id = ? ORDER BY user_id`).all(bookId).map((row) => ({ ...row }));
}

function conflict(error: unknown) {
  return error instanceof ImportError && error.status === 409;
}

test('revises and restores the same book, migrates progress, archives analysis and backs up both EPUBs', async (t) => {
  const { db, dbPath, directory, imports, admin, id, credential } = await fixture(t, { start_ordinal: 2 });
  const original = readingFiles(db, id);
  const oldEpub = await readFile(readingFilePath(dbPath, original.epub_hash));
  const first = imports.listVersions(id).versions[0];
  const granted = createUser(db, { username: 'granted', password: credential, policy: 'allowlist', allowedBookIds: [id] });
  db.prepare("INSERT INTO user_cast VALUES (?, ?, 'narrator', 'zh-neutral-1', 1)").run(granted.id, id);
  db.prepare(`INSERT INTO analysis_jobs (id, book_id, content_hash, analyzer_version, status, requested_by, created_at)
    VALUES ('job', ?, ?, 'rules-1', 'ready', ?, 'creation')`).run(id, original.content_hash, admin.id);
  db.prepare("INSERT INTO analysis_characters VALUES (?, 'narrator', '旁白', '[]', 'unknown', '')").run(id);
  db.prepare("INSERT INTO analysis_segments VALUES (?, ?, 1, 0, 2, 'narrator', 'fragment', 0)")
    .run(id, listChapters(db, id)[1].id);
  setProgress(db, 'a', id, 1, 2);
  setProgress(db, 'b', id, 2, 5);
  const preview = await imports.revise(admin, id);
  assert.equal(preview.book_id, id);
  assert.equal(preview.base_version, 1);
  assert.equal(preview.start_ordinal, 2);
  const edited = await imports.update(admin, preview.id, { cleanup_rules: [RULE], chapter: 3 });
  assert.equal(edited.sample?.text, '正文\n');
  await assert.rejects(imports.confirm(admin, preview.id, { revision: preview.revision }), conflict);
  assert.throws(() => updateBook(db, id, { title: '', chapters: [{ title: '直接修改', text: '新正文' }] }), /revise the TXT import/);
  updateBook(db, id, { title: '已编辑书名', summary: '更新简介', enabled: false });

  const pending = imports.confirm(admin, edited.id, { revision: edited.revision, title: '试图覆盖', enabled: true });
  // This reader writes after confirm begins and before the EPUB worker finishes.
  setProgress(db, 'b', id, 2, 6);
  const receipt = await pending;
  assert.deepEqual(receipt, {
    created: false, book: { id, title: '已编辑书名', enabled: false, start_ordinal: 2, version: 2 },
  });
  assert.deepEqual(await imports.confirm(admin, edited.id, { revision: edited.revision }), receipt);
  assert.equal(getAdminBook(db, id)?.summary, '更新简介');
  assert.equal(getAdminBook(db, id)?.ageMin, 12);
  assert.deepEqual(findUserByUsername(db, 'granted')?.allowedBookIds, [id]);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM user_cast WHERE book_id = ?').get(id)?.n, 1);
  const current = readingFiles(db, id);
  assert.deepEqual(getBookContentIdentity(db, id), { content_version: 2, content_hash: current.content_hash });
  assert.equal(current.original_hash, original.original_hash);
  assert.notEqual(current.content_hash, original.content_hash);
  assert.notEqual(current.epub_hash, original.epub_hash);
  assert.deepEqual(progress(db, id), [
    { user_id: 'a', chapter: 1, position: 0.4, cfi: CFI, revision: 3, updated_at: 'last-read' },
    { user_id: 'b', chapter: 2, position: 0, cfi: null, revision: 7, updated_at: 'last-read' },
  ]);
  const state = imports.listVersions(id);
  assert.equal(state.can_revise, true);
  assert.deepEqual(state.versions[1], { ...first, current: false, can_restore: true });
  assert.deepEqual(state.versions[0], { version: 2, content_hash: current.content_hash,
    chapter_count: 3, current: true, created_at: state.versions[0].created_at, can_download: true, can_restore: false });
  assert.deepEqual(imports.versionFile(id, 1), { hash: original.epub_hash, title: '已编辑书名' });
  assert.deepEqual(imports.versionFile(id, 2), { hash: current.epub_hash, title: '已编辑书名' });
  const history = db.prepare('SELECT * FROM txt_book_versions WHERE book_id = ? AND version = 1').get(id)!;
  assert.equal(history.epub_hash, original.epub_hash);
  const analysis = JSON.parse(String(history.analysis_json));
  assert.equal(analysis.jobs[0].analyzer_version, 'rules-1');
  assert.equal(analysis.characters[0].character_id, 'narrator');
  assert.equal(analysis.segments[0].text_hash, 'fragment');
  for (const table of ['analysis_jobs', 'analysis_characters', 'analysis_segments']) {
    assert.equal(db.prepare(`SELECT 1 FROM ${table} WHERE book_id = ?`).get(id), undefined);
  }

  const output = join(directory, 'snapshots');
  await promisify(execFile)(process.execPath, [new URL('../scripts/backup.mjs', import.meta.url).pathname, dbPath, output]);
  const snapshot = join(output, (await readdir(output)).find((name) => name.endsWith('.db'))!);
  assert.deepEqual(await readFile(readingFilePath(snapshot, original.epub_hash)), oldEpub);
  assert.deepEqual(await readFile(readingFilePath(snapshot, current.epub_hash)), await readFile(readingFilePath(dbPath, current.epub_hash)));
  assert.equal(await readFile(readingFilePath(snapshot, original.original_hash), 'utf8'), INPUT);
  const restored = await startTestServer({ PBS_DB_PATH: snapshot });
  try {
    const restoredImports = new TxtImports(restored.db, snapshot);
    assert.deepEqual(await restoredImports.confirm(admin, edited.id, { revision: edited.revision }), receipt);
    assert.deepEqual(restoredImports.listVersions(id), state);
    const loaded = await restoredImports.revise(admin, id);
    assert.deepEqual(loaded.cleanup_rules, [RULE]);
    assert.equal(loaded.start_ordinal, 2);
    await restoredImports.close();
  } finally {
    await restored.close();
  }

  db.prepare("INSERT INTO analysis_characters VALUES (?, 'residue', '旧数据', '[]', 'unknown', '')").run(id);
  const restoredBook = await imports.restoreVersion(admin, id, 1, 2, () => setProgress(db, 'b', id, 2, 8));
  assert.deepEqual(restoredBook, { id, title: '已编辑书名', enabled: false, start_ordinal: 2, version: 3 });
  assert.deepEqual(progress(db, id), [
    { user_id: 'a', chapter: 1, position: 0.4, cfi: CFI, revision: 4, updated_at: 'last-read' },
    { user_id: 'b', chapter: 2, position: 0, cfi: null, revision: 9, updated_at: 'last-read' },
  ]);
  assert.equal(readingFiles(db, id).original_hash, original.original_hash);
  assert.deepEqual(findUserByUsername(db, 'granted')?.allowedBookIds, [id]);
  assert.equal(getAdminBook(db, id)?.summary, '更新简介');
  const versions = imports.listVersions(id).versions;
  assert.equal(versions[0].restored_from, 1);
  assert.equal(versions[0].can_restore, false);
  assert.equal(imports.versionFile(id, 2).hash, current.epub_hash);
  const reverted = getBookContentIdentity(db, id)!;
  assert.equal(reverted.content_version, 3);
  assert.notEqual(reverted.content_hash, original.content_hash);
  assert.notEqual(reverted.content_hash, current.content_hash);
  assert.match(listChapters(db, id)[1].text, /广告/);
  assert.equal(db.prepare('SELECT analysis_json FROM txt_book_versions WHERE book_id = ? AND version = 2').get(id)?.analysis_json, null);
  assert.match(String(db.prepare("SELECT detail FROM audit_log WHERE action = 'admin.import.restore_version' AND target = ?").get(id)?.detail),
    /version=3 chapters=3 source_version=1/);
  const restoredPreview = await imports.revise(admin, id);
  assert.equal(restoredPreview.start_ordinal, 2);
  assert.deepEqual(restoredPreview.cleanup_rules, []);
  await imports.confirm(admin, restoredPreview.id, { revision: restoredPreview.revision });
  assert.equal(imports.listVersions(id).versions[1].restored_from, 1);
});

test('reconstructs the legacy receipt baseline and remaps a removed start chapter after re-splitting', async (t) => {
  const { db, dbPath, imports, admin, id, initialTask } = await fixture(t, { start_ordinal: 2 });
  db.prepare('DELETE FROM txt_import_rule_sets WHERE book_id = ?').run(id);
  db.exec('ALTER TABLE txt_import_rule_sets DROP COLUMN restored_from');
  await new TxtImports(db, dbPath).close();
  setProgress(db, 'a', id, 1, 0);
  setProgress(db, 'b', id, 2, 3);
  const preview = await imports.revise(admin, id);
  assert.equal(preview.sample?.title, '第1章 开始');
  assert.equal(preview.start_ordinal, 2);
  const edited = await imports.update(admin, preview.id, { chapter_rule: { pattern: '^第[23]章' } });
  assert.equal(edited.start_ordinal, 1);
  assert.equal(edited.chapter_count, 3);
  const result = await imports.confirm(admin, preview.id, { revision: edited.revision, start_ordinal: 2 });
  assert.equal(result.book.version, 2);
  assert.deepEqual(listChapters(db, id).map(({ ordinal, title }) => [ordinal, title]), [[1, '第2章 中间'], [2, '第3章 结尾']]);
  assert.deepEqual(progress(db, id).map(({ chapter, position, cfi, revision }) => [chapter, position, cfi, revision]),
    [[1, 0, null, 1], [1, 0, null, 4]]);
  assert.deepEqual(db.prepare(`SELECT version, preview_revision, start_ordinal FROM txt_import_rule_sets WHERE book_id = ? ORDER BY version`)
    .all(id).map((row) => ({ ...row })), [
    { version: 1, preview_revision: 0, start_ordinal: 2 },
    { version: 2, preview_revision: edited.revision, start_ordinal: 2 },
  ]);
  const legacyReplay = await imports.confirm(admin, initialTask, {});
  assert.equal(legacyReplay.book.id, id);
  assert.equal(legacyReplay.book.version, undefined);
  assert.equal(imports.listVersions(id).versions[1].can_restore, true);
  const restored = await imports.restoreVersion(admin, id, 1, 2);
  assert.equal(restored.start_ordinal, 2);
  assert.deepEqual(listChapters(db, id).map(({ title }) => title), ['第1章 开始', '第2章 中间', '第3章 结尾']);
});

test('rolls back on a progress failure and allows only one publication from a shared base', async (t) => {
  const { db, imports, admin, id } = await fixture(t);
  const previous = readingFiles(db, id);
  const chapters = listChapters(db, id);
  const originalVersion = imports.listVersions(id);
  setProgress(db, 'reader', id, 1, 0);
  db.prepare(`INSERT INTO analysis_jobs (id, book_id, content_hash, analyzer_version, status, requested_by, created_at)
    VALUES ('still-ready', ?, ?, 'rules-1', 'ready', ?, 'creation')`).run(id, previous.content_hash, admin.id);
  const one = await imports.revise(admin, id);
  const two = await imports.revise(admin, id);
  const changed = await imports.update(admin, one.id, { cleanup_rules: [RULE] });
  db.exec(`CREATE TRIGGER abort_progress BEFORE UPDATE ON user_progress BEGIN SELECT RAISE(ABORT, 'forced rollback'); END`);
  await assert.rejects(imports.confirm(admin, one.id, { revision: changed.revision }), /forced rollback/);
  db.exec('DROP TRIGGER abort_progress');
  assert.deepEqual(readingFiles(db, id), previous);
  assert.deepEqual(listChapters(db, id), chapters);
  assert.deepEqual(imports.listVersions(id), originalVersion);
  assert.equal(progress(db, id)[0].revision, 0);
  const three = await imports.revise(admin, id);
  // Both unchanged previews use the same content hash, so only the version CAS distinguishes them.
  const results = await Promise.allSettled([imports.confirm(admin, two.id, { revision: two.revision }),
    imports.confirm(admin, three.id, { revision: three.revision })]);
  const committed = results.filter((result) => result.status === 'fulfilled');
  const stale = results.find((result) => result.status === 'rejected');
  assert.equal(committed.length, 1);
  assert.equal(committed[0].value.book.version, 2);
  assert.ok(stale && conflict(stale.reason));
  assert.deepEqual(getBookContentIdentity(db, id), { content_version: 2, content_hash: previous.content_hash });
  assert.deepEqual(listChapters(db, id), chapters);
  assert.equal(db.prepare('SELECT id FROM analysis_jobs WHERE book_id = ?').get(id)?.id, 'still-ready');
  assert.equal(progress(db, id)[0].revision, 1);
  await assert.rejects(imports.confirm(admin, one.id, { revision: changed.revision }), conflict);
  await assert.rejects(imports.get(admin, one.id, null), { status: 404 });
});

test('requires an intact original and a reproducible legacy baseline', async (t) => {
  const { db, dbPath, imports, admin, id } = await fixture(t);
  const manual = createBook(db, { title: '手工书', chapters: [{ title: '序', text: '录入正文' }] });
  const manualVersions = imports.listVersions(manual.id);
  assert.equal(manualVersions.can_revise, false);
  assert.equal(manualVersions.versions[0].can_download, false);
  assert.equal(manualVersions.versions[0].can_restore, false);
  assert.throws(() => imports.versionFile(manual.id, 1), { status: 404 });
  await assert.rejects(imports.revise(admin, manual.id), conflict);
  const original = readingFiles(db, id);
  const preview = await imports.revise(admin, id);
  const path = readingFilePath(dbPath, original.original_hash);
  await writeFile(path, '篡改原件');
  await assert.rejects(imports.revise(admin, id), /original TXT is missing or damaged/);
  await assert.rejects(imports.confirm(admin, preview.id, { revision: preview.revision }), /original TXT is missing or damaged/);
  await writeFile(path, INPUT);
  db.prepare('DELETE FROM txt_import_rule_sets WHERE book_id = ?').run(id);
  db.prepare("UPDATE chapters SET text = '与原件不符' WHERE book_id = ? AND ordinal = 1").run(id);
  await assert.rejects(imports.revise(admin, id), /cannot reproduce the current chapters/);
  await rm(path);
  assert.equal(imports.listVersions(id).can_revise, false);
  assert.equal(imports.listVersions(id).versions.length, 1);
});

test('rejects missing or mismatched archives before publishing a restore', async (t) => {
  const { db, dbPath, imports, admin, id } = await fixture(t);
  const original = readingFiles(db, id);
  const preview = await imports.revise(admin, id);
  const edited = await imports.update(admin, preview.id, { cleanup_rules: [RULE] });
  await imports.confirm(admin, edited.id, { revision: edited.revision });
  const current = readingFiles(db, id);
  const replaceRules = db.prepare('UPDATE txt_import_rule_sets SET cleanup_rules_json = ? WHERE book_id = ? AND version = 1');
  replaceRules.run('{broken', id);
  assert.equal(imports.listVersions(id).versions[1].can_restore, false);
  assert.equal(imports.listVersions(id).versions[1].can_download, true);
  await assert.rejects(imports.restoreVersion(admin, id, 1, 2), conflict);
  replaceRules.run(JSON.stringify([{ ...RULE, find: '结尾正文', replacement: '篡改末章' }]), id);
  await assert.rejects(imports.restoreVersion(admin, id, 1, 2), /rebuilt chapters differ from the historical EPUB/);
  replaceRules.run('[]', id);
  const changeCount = db.prepare('UPDATE txt_book_versions SET chapter_count = ? WHERE book_id = ? AND version = 1');
  changeCount.run(1, id);
  await assert.rejects(imports.restoreVersion(admin, id, 1, 2), /cannot reproduce the historical chapters/);
  changeCount.run(4, id);
  const changeEpub = db.prepare('UPDATE txt_book_versions SET epub_hash = ? WHERE book_id = ? AND version = 1');
  changeEpub.run(current.epub_hash, id);
  await assert.rejects(imports.restoreVersion(admin, id, 1, 2), /rebuilt chapters differ from the historical EPUB/);
  changeEpub.run(original.epub_hash, id);
  const path = readingFilePath(dbPath, original.epub_hash);
  await writeFile(path, 'damaged');
  await assert.rejects(imports.restoreVersion(admin, id, 1, 2), /historical EPUB is missing or damaged/);
  await rm(path);
  assert.equal(imports.listVersions(id).versions[1].can_download, false);
  assert.equal(imports.listVersions(id).versions[1].can_restore, false);
  assert.throws(() => imports.versionFile(id, 1), { status: 404 });
  assert.throws(() => imports.versionFile(id, 3), { status: 404 });
  await assert.rejects(imports.restoreVersion(admin, id, 1, 2), /historical EPUB is missing or damaged/);
  assert.deepEqual(readingFiles(db, id), current);
  assert.deepEqual(getBookContentIdentity(db, id), { content_version: 2, content_hash: current.content_hash });
});

test('bounds simultaneous restores and checks the version and content token after the commit hook', async (t) => {
  const { db, dbPath, imports, admin, id } = await fixture(t);
  const preview = await imports.revise(admin, id);
  await imports.confirm(admin, preview.id, { revision: preview.revision });
  const base = getBookContentIdentity(db, id)!;
  const writer = new DatabaseSync(dbPath);
  t.after(() => writer.close());
  const changeToken = writer.prepare('UPDATE books SET content_hash = ? WHERE id = ?');
  const pending = imports.restoreVersion(admin, id, 1, 2, () => changeToken.run('concurrent-token', id));
  await assert.rejects(imports.restoreVersion(admin, id, 1, 2), /restore is busy/);
  await assert.rejects(pending, conflict);
  assert.deepEqual(getBookContentIdentity(db, id), { ...base, content_hash: 'concurrent-token' });
  assert.equal(imports.listVersions(id).versions.length, 2);
  const fileDirectory = `${dbPath}.files`;
  const filesAfterConflict = await readdir(fileDirectory);
  changeToken.run(base.content_hash, id);
  await assert.rejects(imports.restoreVersion(admin, id, 1, 1, () => assert.fail('hook ran for stale request')), conflict);
  await assert.rejects(imports.restoreVersion(admin, id, 2, 2), /already current/);
  await assert.rejects(imports.restoreVersion(admin, id, 1, 2, () => { throw new Error('access revoked'); }), /access revoked/);
  assert.deepEqual(await readdir(fileDirectory), filesAfterConflict);
  assert.deepEqual(getBookContentIdentity(db, id), base);
  const [one, two] = await Promise.allSettled([imports.restoreVersion(admin, id, 1, 2), imports.restoreVersion(admin, id, 1, 2)]);
  assert.equal(one.status === 'fulfilled' && one.value.version, 3);
  assert.ok(two.status === 'rejected' && conflict(two.reason));
  assert.deepEqual(getBookContentIdentity(db, id), { ...base, content_version: 3 });
  await assert.rejects(imports.restoreVersion(admin, id, 1, 2), conflict);
});

test('discard is owner-only, refuses busy drafts and frees an import slot', async (t) => {
  const { imports, admin, id } = await fixture(t);
  const drafts = await Promise.all(Array.from({ length: 4 }, () => imports.revise(admin, id)));
  const draft = drafts[0];
  await assert.rejects(imports.revise(admin, id), { status: 429 });
  await assert.rejects(imports.discard({ ...admin, id: 'other-admin' }, draft.id), { status: 404 });
  const update = imports.update(admin, draft.id, { cleanup_rules: [RULE] });
  await assert.rejects(imports.discard(admin, draft.id), { status: 409 });
  await update;
  const trial = imports.get(admin, draft.id, '3', '1');
  await assert.rejects(imports.discard(admin, draft.id), { status: 409 });
  await trial;
  await imports.discard(admin, draft.id);
  await assert.rejects(imports.get(admin, draft.id, null), { status: 404 });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const replacement = await imports.revise(admin, id);
  assert.equal(replacement.base_version, 1);
  t.mock.timers.tick(60 * 60 * 1000);
  await assert.rejects(imports.get(admin, replacement.id, null), { status: 404 });
  assert.equal((await imports.revise(admin, id)).base_version, 1);
});
