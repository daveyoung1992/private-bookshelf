import { strict as assert } from 'node:assert';
import { createHash, randomUUID } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import { test } from 'node:test';
import { createBook } from '../src/admin.ts';
import { readingFilePath } from '../src/reading-files.ts';
import { auth, jsonBody, startTestServer } from './helpers.ts';

test('reader files verify delivered bytes, reject corruption, and keep metadata-only edits safe', async t => {
  const secret = randomUUID();
  const app = await startTestServer({ PBS_ADMIN_PASSWORD: secret, PBS_CORS_ORIGINS: 'https://reader.example.org' });
  t.after(() => app.close());
  const token = await app.login('admin', secret);
  const book = createBook(app.db, { title: 'Fixture', chapters: [{ title: 'One', text: 'Reading test.' }] });
  const base = `/api/books/${book.id}`;
  const admin = `/api/admin/books/${book.id}`;
  const get = () => app.request(`${base}/file`, auth(token, { headers: { origin: 'https://reader.example.org' } }));
  const before = await get();
  const bytes = Buffer.from(await before.arrayBuffer());
  const hash = createHash('sha256').update(bytes).digest('hex');
  assert.equal(before.status, 200);
  assert.equal(before.headers.get('x-pbs-file-sha256'), hash);
  assert.match(before.headers.get('access-control-expose-headers') ?? '', /X-PBS-File-SHA256/i);
  assert.equal(before.headers.get('cache-control'), 'no-store');
  const detail = await app.request(base, auth(token));
  assert.ok(detail.headers.get('x-pbs-content-version'));
  assert.equal(detail.headers.get('x-pbs-content-version'), before.headers.get('x-pbs-content-version'));
  const update = (data: object) => app.request(admin, auth(token, jsonBody(data, { method: 'PUT' })));
  assert.equal((await update({ chapters: [] })).status, 400);
  assert.equal((await update({ title: 'New title' })).status, 200);
  const after = await get();
  const newHash = createHash('sha256').update(Buffer.from(await after.arrayBuffer())).digest('hex');
  assert.notEqual(hash, newHash);
  assert.equal(after.headers.get('x-pbs-file-sha256'), newHash);
  const path = readingFilePath(':memory:', hash);
  app.db.prepare('INSERT INTO reading_files(book_id,original_hash,epub_hash,original_name,content_hash) VALUES (?,?,?,?,?)')
    .run(book.id, hash, hash, 'fixture.epub', book.contentHash);
  for (const damaged of [false, true]) {
    if (damaged) await writeFile(path, Buffer.alloc(bytes.length));
    const rejected = await get();
    assert.equal(rejected.status, 422);
    assert.match(await rejected.text(), /reading file unavailable/);
  }
  await writeFile(path, bytes);
  const restored = await get();
  assert.equal(restored.status, 200);
  assert.equal(restored.headers.get('x-pbs-file-sha256'), hash);
  assert.deepEqual(Buffer.from(await restored.arrayBuffer()), bytes);
  await rm(path);
});

for (const action of ['logout', 'unpublish', 'replace']) {
  test(`file hashing rechecks access and content after concurrent ${action}`, { timeout: 5000 }, async t => {
    const secret = randomUUID();
    const app = await startTestServer({ PBS_ADMIN_PASSWORD: secret });
    t.after(() => app.close());
    const token = await app.login('admin', secret);
    const book = createBook(app.db, { title: 'Fixture', chapters: [{ title: 'One', text: 'Original' }] });
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    t.mock.method(crypto.subtle, 'digest', async (algorithm: string, bytes: ArrayBuffer) => {
      started.resolve();
      await resume.promise;
      return digest(algorithm, bytes);
    });
    const pending = app.request(`/api/books/${book.id}/file`, auth(token));
    try {
      await started.promise;
      if (action === 'logout') {
        assert.equal((await app.request('/api/auth/logout', auth(token, { method: 'POST' }))).status, 200);
      } else {
        const patch = action === 'replace' ? { chapters: [{ title: 'Two', text: 'Replacement' }] } : { enabled: false };
        const changed = await app.request(`/api/admin/books/${book.id}`, auth(token, jsonBody(patch, { method: 'PUT' })));
        assert.equal(changed.status, 200);
      }
    } finally {
      resume.resolve();
    }
    const response = await pending;
    assert.equal(response.status, action === 'logout' ? 401 : action === 'unpublish' ? 404 : 409);
    assert.equal(response.headers.has('x-pbs-file-sha256'), false);
    assert.match(response.headers.get('content-type') ?? '', /application\/json/);
  });
}
