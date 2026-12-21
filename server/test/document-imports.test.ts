import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { EpubImports } from '../src/epub-imports.ts';
import { readEpubZip } from '../src/epub-zip.ts';
import { findUserByUsername } from '../src/db.ts';
import { ReadingFileGc } from '../src/reading-file-gc.ts';
import { readReadingFile } from '../src/reading-files.ts';
import { auth, jsonBody, startTestServer } from './helpers.ts';

const route = '/api/admin/epub-imports';

test('document upload keeps the exact source across cleanup and publication', async t => {
  const app = await startTestServer();
  const imports = new EpubImports(app.db, app.config.dbPath);
  t.after(async () => { await imports.close(); await app.close(); });
  const admin = findUserByUsername(app.db, app.config.adminUsername)!;
  const token = await app.login(admin.username, app.config.adminPassword);
  const source = Buffer.from('# 雨天\n\n清早的雨。\n\n<script>alert(1)</script>');
  const upload = (name: string) => app.request(`${route}?filename=${encodeURIComponent(name)}`, auth(token, {
    method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: source,
  }));
  for (const name of ['../book.md', 'book.exe', '.md']) assert.equal((await upload(name)).status, 400);
  const invalid = await upload('fake.pdf');
  assert.equal(invalid.status, 422);
  assert.doesNotMatch(await invalid.text(), /清早|\/tmp|\.ts:/);
  const response = await upload('手记.MD');
  assert.equal(response.status, 201, await response.clone().text());
  const { import: draft } = await response.json();
  assert.match(draft.sample.text, /清早的雨/);
  assert.equal(draft.sha256, createHash('sha256').update(source).digest('hex'));
  const confirm = await app.request(`${route}/${draft.id}/confirm`, auth(token, jsonBody({ title: '手记', author: '小雨' })));
  assert.equal(confirm.status, 201, await confirm.clone().text());
  const { book } = await confirm.json();
  assert.equal(book.enabled, false);
  const list = await (await app.request('/api/admin/books', auth(token))).json();
  assert.equal(list.books.find((entry: { id: string }) => entry.id === book.id).format, 'MD');
  const stored = () => app.db.prepare('SELECT original_hash, original_name, epub_hash FROM reading_files WHERE book_id=?').get(book.id)!;
  const before = stored();
  assert.equal(before.original_name, '手记.MD');
  assert.deepEqual(await readReadingFile(app.config.dbPath, String(before.original_hash)), source);
  const reader = readEpubZip(await readReadingFile(app.config.dbPath, String(before.epub_hash)));
  assert.doesNotMatch(reader.get('EPUB/chapter-1.xhtml')!.toString(), /alert\(1\)|<script/);
  const next = await imports.revise(admin, book.id);
  const preview = await imports.update(admin, next.id, { cleanup_rules: [{
    name: '替换', find: '清早', replacement: '清晨', regex: false, multiline: false, crossline: false,
    enabled: true, target: 'text', chapter_ordinal: 1,
  }] });
  assert.match(preview.sample.text, /清晨的雨/);
  const gc = new ReadingFileGc(app.db, app.config.dbPath, { now: () => Date.now() + 7200000 });
  await assert.rejects(imports.confirm(admin, next.id, { revision: preview.revision }, () => {
    if (gc.queueStatus().pending) throw new Error('publication cancelled');
  }), /publication cancelled/);
  assert.deepEqual(stored(), before);
  assert.equal(gc.collect().removed, 1);
  await imports.confirm(admin, next.id, { revision: preview.revision });
  assert.equal(gc.queueStatus().pending, 1);
  assert.notEqual(stored().epub_hash, before.epub_hash);
  assert.equal(stored().original_hash, before.original_hash);
  assert.equal(gc.collect().removed, 1);
  assert.deepEqual(await readReadingFile(app.config.dbPath, String(before.original_hash)), source);
});
