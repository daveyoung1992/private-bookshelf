import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { createBook, createUser, updateBook } from '../src/admin.ts';
import { findUserByUsername, getAdminBook, getBookContentIdentity, listChapters } from '../src/db.ts';
import { ReadingFileGc } from '../src/reading-file-gc.ts';
import { hasReadingFile, readingFileDirectory, readingFilePath } from '../src/reading-files.ts';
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
  return { ...app, directory, dbPath, imports, admin, id: book.id as string, initialTask: preview.id as string, credential, token };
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

test('publishes current TXT from its original and restores archived data and receipts from a backup', async (t) => {
  const { db, dbPath, directory, imports, admin, id, credential } = await fixture(t, { start_ordinal: 2 });
  const original = readingFiles(db, id);
  const oldEpub = await readFile(readingFilePath(dbPath, original.epub_hash));
  db.prepare(`INSERT INTO txt_book_versions
    (book_id, version, content_hash, original_hash, epub_hash, chapter_count, created_at, analysis_json)
    VALUES (?, 1, ?, ?, ?, 3, 'old-release', '{}')`).run(id, original.content_hash, original.original_hash, original.epub_hash);
  const archived = () => db.prepare('SELECT * FROM txt_book_versions WHERE book_id = ?').all(id);
  const history = archived();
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
  const savedProgress = progress(db, id);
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
  assert.deepEqual(progress(db, id), savedProgress);
  const state = imports.currentContent(id);
  assert.deepEqual(state, { content_version: 2, chapter_count: 3, can_download: true, can_revise_txt: true });
  assert.deepEqual(imports.currentFile(id), { hash: current.epub_hash, version: 2 });
  assert.deepEqual(archived(), history);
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
    assert.deepEqual(restoredImports.currentContent(id), state);
    assert.deepEqual(restored.db.prepare('SELECT * FROM txt_book_versions WHERE book_id = ?').all(id), history);
    assert.match(listChapters(restored.db, id)[1].text, /^正文\s*$/);
    const loaded = await restoredImports.revise(admin, id);
    assert.deepEqual(loaded.cleanup_rules, [RULE]);
    assert.equal(loaded.start_ordinal, 2);
    await restoredImports.close();
  } finally {
    await restored.close();
  }

  const backupGrace = new ReadingFileGc(db, dbPath, { now: () => Date.now() + 2 * 60 * 60_000 });
  assert.equal(backupGrace.collect().referenced, 1);
  assert.deepEqual(archived(), history);
  assert.deepEqual(await readFile(readingFilePath(dbPath, original.epub_hash)), oldEpub);
});

test('reconstructs the legacy receipt baseline and remaps a removed start chapter after re-splitting', async (t) => {
  const { db, dbPath, imports, admin, id, initialTask } = await fixture(t, { start_ordinal: 2 });
  db.prepare('DELETE FROM txt_import_rule_sets WHERE book_id = ?').run(id);
  db.exec('ALTER TABLE txt_import_rule_sets DROP COLUMN restored_from');
  await new TxtImports(db, dbPath).close();
  setProgress(db, 'a', id, 1, 0);
  setProgress(db, 'b', id, 2, 3);
  const savedProgress = progress(db, id);
  const preview = await imports.revise(admin, id);
  assert.equal(preview.sample?.title, '第1章 开始');
  assert.equal(preview.start_ordinal, 2);
  const edited = await imports.update(admin, preview.id, { chapter_rule: { pattern: '^第[23]章' } });
  assert.equal(edited.start_ordinal, 1);
  assert.equal(edited.chapter_count, 3);
  const result = await imports.confirm(admin, preview.id, { revision: edited.revision, start_ordinal: 2 });
  assert.equal(result.book.version, 2);
  assert.deepEqual(listChapters(db, id).map(({ ordinal, title }) => [ordinal, title]), [[1, '第2章 中间'], [2, '第3章 结尾']]);
  assert.deepEqual(progress(db, id), savedProgress);
  assert.deepEqual(db.prepare(`SELECT version, preview_revision, start_ordinal FROM txt_import_rule_sets WHERE book_id = ? ORDER BY version`)
    .all(id).map((row) => ({ ...row })), [
    { version: 2, preview_revision: edited.revision, start_ordinal: 2 },
  ]);
  const legacyReplay = await imports.confirm(admin, initialTask, {});
  assert.equal(legacyReplay.book.id, id);
  assert.equal(legacyReplay.book.version, undefined);
  assert.equal(imports.currentContent(id).content_version, 2);
});

test('rolls back on a publication failure and allows only one publication from a shared base', async (t) => {
  const { db, imports, admin, id } = await fixture(t);
  const previous = readingFiles(db, id);
  const chapters = listChapters(db, id);
  const originalContent = imports.currentContent(id);
  setProgress(db, 'reader', id, 1, 0);
  db.prepare(`INSERT INTO analysis_jobs (id, book_id, content_hash, analyzer_version, status, requested_by, created_at)
    VALUES ('still-ready', ?, ?, 'rules-1', 'ready', ?, 'creation')`).run(id, previous.content_hash, admin.id);
  const one = await imports.revise(admin, id);
  const two = await imports.revise(admin, id);
  const changed = await imports.update(admin, one.id, { cleanup_rules: [RULE] });
  db.exec(`CREATE TRIGGER abort_publication BEFORE INSERT ON audit_log
    WHEN NEW.action = 'admin.import.publish_revision' BEGIN SELECT RAISE(ABORT, 'forced rollback'); END`);
  await assert.rejects(imports.confirm(admin, one.id, { revision: changed.revision }), /forced rollback/);
  db.exec('DROP TRIGGER abort_publication');
  assert.deepEqual(readingFiles(db, id), previous);
  assert.deepEqual(listChapters(db, id), chapters);
  assert.deepEqual(imports.currentContent(id), originalContent);
  assert.equal(db.prepare('SELECT 1 FROM reading_file_gc_queue WHERE hash = ?').get(previous.epub_hash), undefined);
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
  assert.equal(progress(db, id)[0].revision, 0);
  await assert.rejects(imports.confirm(admin, one.id, { revision: changed.revision }), conflict);
  await assert.rejects(imports.get(admin, one.id, null), { status: 404 });
});

test('requires an intact original and a reproducible legacy baseline', async (t) => {
  const { db, dbPath, imports, admin, id } = await fixture(t);
  const manual = createBook(db, { title: '手工书', chapters: [{ title: '序', text: '录入正文' }] });
  assert.deepEqual(imports.currentContent(manual.id), {
    content_version: 1, chapter_count: 1, can_download: false, can_revise_txt: false,
  });
  assert.throws(() => imports.currentFile(manual.id), { status: 404 });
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
  assert.equal(imports.currentContent(id).can_revise_txt, false);
  assert.equal(imports.currentContent(id).can_download, true);
});

test('downloads only complete published TXT EPUBs and reclaims the superseded file after the grace period', async (t) => {
  const { db, dbPath, directory, request, token, id } = await fixture(t);
  const base = `/api/admin/books/${id}`;
  const imports = '/api/admin/imports';
  const previous = readingFiles(db, id);
  const oldBytes = await readFile(readingFilePath(dbPath, previous.epub_hash));
  const downloaded = async () => {
    const response = await request(`${base}/content/file`, auth(token));
    assert.equal(response.status, 200);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(Number(response.headers.get('content-length')), bytes.length);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return bytes;
  };
  const opened = await request(`${base}/txt-revision`, auth(token, { method: 'POST' }));
  assert.equal(opened.status, 201);
  const { import: draft } = await opened.json();
  const trial = await request(`${imports}/${draft.id}/preview`, auth(token, jsonBody({ cleanup_rules: [RULE] }, { method: 'PUT' })));
  assert.equal(trial.status, 200);
  const { import: ready } = await trial.json();
  assert.deepEqual(await downloaded(), oldBytes);
  const snapshot = join(directory, 'in-flight.db');
  db.prepare('VACUUM INTO ?').run(snapshot);
  const [publication, during] = await Promise.all([
    request(`${imports}/${draft.id}/confirm`, auth(token, jsonBody({ revision: ready.revision }))), downloaded(),
  ]);
  assert.equal(publication.status, 200);
  const current = readingFiles(db, id);
  const currentBytes = await readFile(readingFilePath(dbPath, current.epub_hash));
  assert.ok(during.equals(oldBytes) || during.equals(currentBytes));
  assert.deepEqual(await downloaded(), currentBytes);
  assert.equal(db.prepare('SELECT 1 FROM txt_book_versions WHERE book_id = ?').get(id), undefined);
  assert.ok(db.prepare("SELECT 1 FROM audit_log WHERE action = 'admin.book.content.download' AND target = ?").get(id));
  for (const [path, init] of [
    ['/versions', {}], ['/versions', { method: 'POST' }], ['/versions/1/file', {}],
    ['/versions/1/restore', jsonBody({ expected_current_version: 2 })],
  ] as [string, RequestInit][]) {
    assert.equal((await request(`${base}${path}`, auth(token, init))).status, 404);
  }

  const queue = db.prepare('SELECT collect_after FROM reading_file_gc_queue WHERE hash = ?');
  const due = Number(queue.get(previous.epub_hash)?.collect_after);
  assert.ok(due > Date.now() + 59 * 60_000);
  let now = due - 1;
  const gc = new ReadingFileGc(db, dbPath, { now: () => now });
  assert.equal(gc.collect().removed, 0);
  const inFlight = new DatabaseSync(snapshot, { readOnly: true });
  try {
    const refs = readingFiles(inFlight, id);
    assert.equal(refs.epub_hash, previous.epub_hash);
    await mkdir(readingFileDirectory(snapshot));
    for (const hash of new Set([refs.original_hash, refs.epub_hash])) {
      await copyFile(readingFilePath(dbPath, hash), readingFilePath(snapshot, hash));
    }
  } finally {
    inFlight.close();
  }
  now = due;
  assert.equal(gc.collect().removed, 1);
  assert.equal(hasReadingFile(dbPath, previous.epub_hash), false);
  assert.ok(hasReadingFile(dbPath, current.epub_hash));
  assert.deepEqual(await readFile(readingFilePath(snapshot, previous.epub_hash)), oldBytes);
  assert.equal(await readFile(readingFilePath(dbPath, current.original_hash), 'utf8'), INPUT);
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
