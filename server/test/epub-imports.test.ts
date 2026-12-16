import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { createUser, parseUserInput } from '../src/admin.ts';
import { readEpubZip } from '../src/epub-zip.ts';
import { readReadingFile } from '../src/reading-files.ts';
import { epubFixture } from './epub-fixture.ts';
import { auth, jsonBody, startTestServer } from './helpers.ts';

const importsUrl = '/api/admin/epub-imports';
const adminPassphrase = 'epub-import-demo-admin';
const readerPassphrase = 'epub-import-demo-reader';
const adminEnv = { PBS_ADMIN_PASSWORD: adminPassphrase };

function upload(app: Awaited<ReturnType<typeof startTestServer>>, token: string, source: Uint8Array) {
  return app.request(`${importsUrl}?filename=morning-station.epub`, auth(token, {
    method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: Buffer.from(source),
  }));
}

test('EPUB preview and publish share the imported chapter text, cover and ACL', async (t) => {
  const app = await startTestServer(adminEnv);
  t.after(() => app.close());
  createUser(app.db, parseUserInput({ username: 'epub-reader', password: readerPassphrase, access_scope: 'selected' }, true));
  createUser(app.db, parseUserInput({ username: 'other-admin', password: adminPassphrase, role: 'admin' }, true));
  const admin = await app.login('admin', adminPassphrase);
  const reader = await app.login('epub-reader', readerPassphrase);
  const other = await app.login('other-admin', adminPassphrase);
  const source = epubFixture();
  assert.equal((await upload(app, reader, source)).status, 403);
  const uploaded = await upload(app, admin, source);
  assert.equal(uploaded.status, 201, await uploaded.clone().text());
  const { import: draft } = await uploaded.json() as { import: {
    id: string; suggested_title: string; suggested_author: string; language: string; has_cover: boolean;
    chapter_count: number; chapters: { title: string }[]; sample: { text: string };
  } };
  assert.deepEqual([draft.suggested_title, draft.suggested_author, draft.language, draft.has_cover], ['晨雾站台', '沈青', 'zh-CN', true]);
  assert.deepEqual(draft.chapters.map(({ title }) => title), ['站台', '来信']);
  assert.match(draft.sample.text, /清晨的雾还没有散/);
  const path = `${importsUrl}/${draft.id}`;
  const second = await app.request(`${path}?chapter=2`, auth(admin));
  assert.match((await second.json() as { import: { sample: { text: string } } }).import.sample.text, /他把信交给站长/);
  assert.equal((await app.request(path, auth(other))).status, 404);
  assert.equal((await app.request(`${path}/cover`, auth(reader))).status, 403);
  const draftCover = await app.request(`${path}/cover`, auth(admin));
  assert.equal(draftCover.headers.get('content-type'), 'image/png');
  const png = Buffer.from(await draftCover.arrayBuffer());

  const confirm = () => app.request(`${path}/confirm`, auth(admin, jsonBody({ title: '晨雾站台 · 编辑版' })));
  const results = await Promise.all([confirm(), confirm()]);
  assert.deepEqual(results.map((result) => result.status).sort(), [200, 201]);
  const [{ book }, { book: replay }] = await Promise.all(results.map((result) => result.json())) as { book: { id: string; enabled: boolean } }[];
  assert.deepEqual(book, replay);
  assert.equal(book.enabled, false);
  assert.equal(app.db.prepare('SELECT content_version FROM default_book_cast_pending WHERE book_id=?').get(book.id)?.content_version, 1);
  assert.equal(app.bookCast.getAdmin(book.id).published, undefined);
  const replacement = await app.request(`/api/admin/books/${book.id}`, auth(admin, jsonBody({
    chapters: [{ title: '替换', text: '不应覆盖已导入的章节。' }],
  }, { method: 'PUT' })));
  assert.equal(replacement.status, 400);
  const file = app.db.prepare('SELECT original_hash, epub_hash FROM reading_files WHERE book_id = ?').get(book.id)!;
  assert.equal(file.original_hash, createHash('sha256').update(source).digest('hex'));
  assert.deepEqual(await readReadingFile(app.config.dbPath, String(file.original_hash)), source);
  assert.equal((await app.request(`/api/books/${book.id}/file`, auth(admin))).status, 404);
  const readerId = app.db.prepare("SELECT id FROM users WHERE username = 'epub-reader'").get()!.id;
  await app.request(`/api/admin/users/${readerId}`, auth(admin, jsonBody({ allowed_book_ids: [book.id] }, { method: 'PUT' })));
  await app.request(`/api/admin/books/${book.id}`, auth(admin, jsonBody({ enabled: true }, { method: 'PUT' })));
  const readerCover = await app.request(`/api/books/${book.id}/cover`, auth(reader));
  assert.deepEqual(Buffer.from(await readerCover.arrayBuffer()), png);
  const readerFile = await app.request(`/api/books/${book.id}/file`, auth(reader));
  assert.equal(readerFile.status, 200);
  const retained = readEpubZip(Buffer.from(await readerFile.arrayBuffer()));
  const readerDocuments = [...retained.values()].map((entry) => entry.toString('utf8')).join('\n');
  assert.match(readerDocuments, /他把信交给站长/);
  const chapter = await app.request(`/api/books/${book.id}/chapters/2`, auth(reader));
  assert.match((await chapter.json() as { chapter: { text: string } }).chapter.text, /他把信交给站长/);
});

test('EPUB rejects unsupported editions and discarded previews never publish', async (t) => {
  const app = await startTestServer(adminEnv);
  t.after(() => app.close());
  const admin = await app.login('admin', adminPassphrase);
  assert.equal((await upload(app, admin, epubFixture({ fixedLayout: true }))).status, 422);
  assert.equal((await upload(app, admin, epubFixture({ encrypted: true }))).status, 422);
  assert.equal((await upload(app, admin, Buffer.from('not an EPUB'))).status, 422);
  const res = await upload(app, admin, epubFixture());
  assert.equal(res.status, 201, await res.clone().text());
  const { import: draft } = await res.json() as { import: { id: string } };
  assert.equal((await app.request(`${importsUrl}/${draft.id}`, auth(admin, { method: 'DELETE' }))).status, 200);
  assert.equal((await app.request(`${importsUrl}/${draft.id}/confirm`, auth(admin, jsonBody({})))).status, 404);
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM reading_files').get()?.n, 0);
});
