import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { basename } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Worker } from 'node:worker_threads';
import { createBook } from '../src/admin.ts';
import { AiSettings } from '../src/analysis/ai-settings.ts';
import { revokeUserSessions } from '../src/auth.ts';
import { EpubImports } from '../src/epub-imports.ts';
import { ReadingFileGc } from '../src/reading-file-gc.ts';
import { TxtImports } from '../src/txt-imports.ts';
import { ManagedTtsRouter } from '../src/tts/managed-router.ts';
import { epubFixture } from './epub-fixture.ts';
import { auth, jsonBody, startTestServer } from './helpers.ts';

async function fixture(t: TestContext) {
  const app = await startTestServer();
  t.after(() => app.close());
  const token = await app.login(app.config.adminUsername, app.config.adminPassword);
  const setRole = (role: 'member' | 'admin') => {
    app.db.prepare('UPDATE users SET role = ? WHERE username = ?').run(role, app.config.adminUsername);
  };
  return { app, token, setRole };
}

async function expectError(response: Response, status: number, message: string) {
  assert.equal(response.status, status, response.url);
  assert.equal((await response.json()).error, message, response.url);
}

test('admin task filters run only after the current session and role have been checked', async t => {
  const { app, token, setRole } = await fixture(t);
  for (const path of ['/api/admin/tasks?limit=0', '/api/admin/tasks/books?limit=0']) {
    await expectError(await app.request(path), 401, 'authentication required');
    setRole('member');
    await expectError(await app.request(path, auth(token)), 403, 'admin only');
    setRole('admin');
    await expectError(await app.request(path, auth(token)), 400, 'invalid task filters');
  }
});

test('admin routes preserve the ordering of URL decoding, JSON parsing and authorization', async t => {
  const { app, token, setRole } = await fixture(t);
  setRole('member');
  for (const path of ['/api/admin/books/%/cover', '/api/admin/usage/ai/%', '/api/admin/cleanup-profiles/%']) {
    await expectError(await app.request(path, auth(token)), 400, 'invalid URL encoding');
  }
  for (const path of ['/api/admin/ai/%', '/api/admin/tts/%', '/api/admin/books/%/content', '/api/admin/categories/%']) {
    await expectError(await app.request(path, auth(token)), 403, 'admin only');
  }
  const malformed = auth(token, { method: 'POST', body: '{' });
  await expectError(await app.request('/api/admin/books', malformed), 400, 'invalid JSON body');
  await expectError(await app.request('/api/admin/imports/id/confirm', malformed), 403, 'admin only');
});

test('admin writes recheck the session after reading JSON, uploads and DELETE bodies', async t => {
  const { app, token, setRole } = await fixture(t);
  const book = createBook(app.db, { title: 'Fixture' });
  for (const [method, path] of [
    ['POST', '/api/admin/books'],
    ['POST', '/api/admin/imports/id/confirm'],
    ['PUT', '/api/admin/epub-imports/id/preview'],
    ['PUT', `/api/admin/books/${book.id}/cover`],
    ['DELETE', `/api/admin/tts/books/${book.id}/audio/1`],
  ] as const) {
    setRole('admin');
    // The server's handler runs first and yields while reading the body.
    app.server.once('request', () => setRole('member'));
    await expectError(await app.request(path, auth(token, jsonBody({}, { method }))), 403, 'admin only');
  }
});

function interruptWorker(t: TestContext, interrupt: () => void) {
  const emit = Worker.prototype.emit;
  const hook = t.mock.method(Worker.prototype, 'emit', function (this: Worker, event: string | symbol, ...args: unknown[]) {
    if (event === 'message') {
      hook.mock.restore();
      interrupt();
    }
    return emit.call(this, event, ...args);
  });
}

async function importFixture(t: TestContext, format: 'txt' | 'epub') {
  const { app, token, setRole } = await fixture(t);
  let activeToken = token;
  const userId = String(app.db.prepare('SELECT id FROM users WHERE username = ?').get(app.config.adminUsername)?.id);
  const root = format === 'txt' ? '/api/admin/imports' : '/api/admin/epub-imports';
  const source = format === 'txt' ? Buffer.from('第1章 站台\n清晨的雾还没有散。\n第2章 来信\n第二章正文。') : epubFixture();
  const cleanup = { cleanup_rules: [{ name: '清理', find: '还没有散', replacement: '已散', enabled: true, target: 'text',
    regex: false, multiline: false, crossline: false, chapter_ordinal: null }] };
  return {
    app, root, setRole, cleanup,
    revoke: () => revokeUserSessions(app.db, userId),
    async relogin() {
      activeToken = await app.login(app.config.adminUsername, app.config.adminPassword);
    },
    upload: () => app.request(`${root}?filename=fixture.${format}`, auth(activeToken, {
      method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: source,
    })),
    request: (path: string, init?: RequestInit) => app.request(`${root}/${path}`, auth(activeToken, init)),
    revise: (id: string) => app.request(`/api/admin/books/${id}/${format}-revision`, auth(activeToken, { method: 'POST' })),
  };
}

async function expectImportDenied(response: Response) {
  assert.equal(response.status, 403, await response.clone().text());
  assert.deepEqual(await response.json(), { error: 'admin session no longer valid', code: 'forbidden' });
}

for (const format of ['txt', 'epub'] as const) {
  test(`${format} rechecks admin after staging, updating and generating a preview trial`, async t => {
    const { app, setRole, cleanup, revoke, relogin, upload, request, revise } = await importFixture(t, format);
    const directories: string[] = [];
    const mkdtemp = fs.mkdtemp;
    const hook = t.mock.method(fs, 'mkdtemp', async (prefix: string) => {
      const directory = await mkdtemp(prefix);
      if (basename(prefix) === `pbs-${format}-import-`) directories.push(directory);
      return directory;
    });
    syncBuiltinESMExports();
    t.after(() => { hook.mock.restore(); syncBuiltinESMExports(); });
    const audit = () => app.db.prepare("SELECT action, target FROM audit_log WHERE action GLOB 'admin.import.*' OR action GLOB 'admin.epub.*' ORDER BY rowid").all();

    interruptWorker(t, revoke);
    await expectImportDenied(await upload());
    assert.deepEqual(audit(), []);
    assert.equal(directories.length, 1);
    await assert.rejects(fs.stat(directories[0]), { code: 'ENOENT' });
    await relogin();

    const uploaded = await upload();
    assert.equal(uploaded.status, 201, await uploaded.clone().text());
    const { import: draft } = await uploaded.json();
    assert.match(draft.sample.text, /清晨的雾还没有散/);
    const files = await fs.readdir(directories[1]);
    const beforeUpdate = audit();
    const preview = () => request(`${draft.id}/preview`, jsonBody(cleanup, { method: 'PUT' }));
    interruptWorker(t, () => setRole('member'));
    await expectImportDenied(await preview());
    assert.deepEqual(audit(), beforeUpdate);
    assert.deepEqual(await fs.readdir(directories[1]), files);
    setRole('admin');
    assert.deepEqual((await (await request(draft.id)).json()).import, draft);

    const updated = await preview();
    assert.equal(updated.status, 200, await updated.clone().text());
    const { import: ready } = await updated.json();
    assert.equal(ready.revision, draft.revision + 1);
    assert.match(ready.sample.text, /清晨的雾已散/);
    const trial = `${draft.id}?chapter=1&rule=1`;
    interruptWorker(t, revoke);
    await expectImportDenied(await request(trial));
    await relogin();
    assert.match((await (await request(trial)).json()).import.sample.trial.sample.text, /清晨的雾已散/);

    const confirmed = await request(`${draft.id}/confirm`, jsonBody({ revision: ready.revision }));
    assert.equal(confirmed.status, 201, await confirmed.clone().text());
    const { book } = await confirmed.json();
    const beforeRevise = audit();
    interruptWorker(t, () => setRole('member'));
    await expectImportDenied(await revise(book.id));
    assert.deepEqual(audit(), beforeRevise);
    assert.equal(directories.length, 3);
    await assert.rejects(fs.stat(directories[2]), { code: 'ENOENT' });
    setRole('admin');
    const opened = await revise(book.id);
    assert.equal(opened.status, 201, await opened.clone().text());
    assert.match((await opened.json()).import.sample.text, /清晨的雾已散/);
  });

  test(`${format} confirm rechecks admin before writing and after saving reading files`, async t => {
    const { app, setRole, cleanup, revoke, relogin, upload, request, revise } = await importFixture(t, format);
    const uploaded = await upload();
    assert.equal(uploaded.status, 201, await uploaded.clone().text());
    const { import: draft } = await uploaded.json();
    const confirm = (preview: { id: string; revision: number }) => request(`${preview.id}/confirm`, jsonBody({ revision: preview.revision }));
    const snapshot = () => ['books', 'chapters', 'reading_files', 'book_covers', 'txt_import_receipts', 'epub_import_receipts',
      'txt_import_rule_sets', 'epub_rule_sets', 'default_book_cast_pending', 'ai_analysis_jobs'].map(
      table => app.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
    const importAudit = () => app.db.prepare("SELECT * FROM audit_log WHERE action GLOB 'admin.import.*' OR action GLOB 'admin.epub.*' ORDER BY rowid").all();
    const gc = new ReadingFileGc(app.db, app.config.dbPath, { now: () => Date.now() + 7200000 });
    const beforeImport = snapshot();
    const beforeAudit = importAudit();

    if (format === 'txt') {
      interruptWorker(t, revoke);
      await expectImportDenied(await confirm(draft));
    } else {
      const readFile = fs.readFile;
      const hook = t.mock.method(fs, 'readFile', async (path: string) => {
        const bytes = await readFile(path);
        if (basename(path) === 'reader.epub') revoke();
        return bytes;
      });
      syncBuiltinESMExports();
      try { await expectImportDenied(await confirm(draft)); }
      finally { hook.mock.restore(); syncBuiltinESMExports(); }
    }
    assert.deepEqual(snapshot(), beforeImport);
    assert.deepEqual(importAudit(), beforeAudit);
    assert.equal(gc.queueStatus().pending, 0);
    await relogin();

    const denyAfterSave = async (preview: { id: string; revision: number }, interrupt: () => void) => {
      const rename = fs.rename;
      const hook = t.mock.method(fs, 'rename', async (from: string, to: string) => {
        await rename(from, to);
        if (/^[a-f0-9]{64}$/.test(basename(to))) interrupt();
      });
      syncBuiltinESMExports();
      try { await expectImportDenied(await confirm(preview)); }
      finally { hook.mock.restore(); syncBuiltinESMExports(); }
      assert.ok(hook.mock.callCount() > 0);
    };
    await denyAfterSave(draft, () => setRole('member'));
    assert.deepEqual(snapshot(), beforeImport);
    assert.deepEqual(importAudit(), beforeAudit);
    assert.equal(gc.collect().removed, 2);
    setRole('admin');
    const published = await confirm(draft);
    assert.equal(published.status, 201, await published.clone().text());
    const { book } = await published.json();
    assert.equal((await confirm(draft)).status, 200);
    assert.equal(gc.queueStatus().pending, 0);

    const { import: revision } = await (await revise(book.id)).json();
    const updated = await request(`${revision.id}/preview`, jsonBody(cleanup, { method: 'PUT' }));
    assert.equal(updated.status, 200, await updated.clone().text());
    const { import: ready } = await updated.json();
    const beforeRevision = snapshot();
    const beforeRevisionAudit = importAudit();
    await denyAfterSave(ready, revoke);
    assert.deepEqual(snapshot(), beforeRevision);
    assert.deepEqual(importAudit(), beforeRevisionAudit);
    assert.equal(gc.collect().removed, 1);
    await relogin();
    const revised = await confirm(ready);
    assert.equal(revised.status, 200, await revised.clone().text());
    assert.equal((await revised.json()).book.version, 2);
  });

  test(`${format} a revoked session cannot receive the result of a concurrent confirm`, { timeout: 10_000 }, async t => {
    const { app, root, upload, request } = await importFixture(t, format);
    const response = await upload();
    assert.equal(response.status, 201, await response.clone().text());
    const { import: draft } = await response.json();
    const secondToken = await app.login(app.config.adminUsername, app.config.adminPassword);
    const body = { revision: draft.revision };
    const publisherStarted = Promise.withResolvers<void>();
    const waiterStarted = Promise.withResolvers<void>();
    const resumeSave = Promise.withResolvers<void>();
    const importer = format === 'txt' ? TxtImports.prototype : EpubImports.prototype;
    const confirm = importer.confirm;
    let calls = 0;
    t.mock.method(importer, 'confirm', function (this: TxtImports | EpubImports, ...args: Parameters<typeof confirm>) {
      const result: ReturnType<typeof confirm> = Reflect.apply(confirm, this, args);
      if (++calls === 1) publisherStarted.resolve();
      else waiterStarted.resolve();
      return result;
    });
    const rename = fs.rename;
    const hook = t.mock.method(fs, 'rename', async (from: string, to: string) => {
      if (/^[a-f0-9]{64}$/.test(basename(to))) await resumeSave.promise;
      await rename(from, to);
    });
    syncBuiltinESMExports();
    t.after(() => { hook.mock.restore(); syncBuiltinESMExports(); });

    const path = `${draft.id}/confirm`;
    const first = request(path, jsonBody(body));
    let second: Promise<Response>;
    try {
      await Promise.race([publisherStarted.promise, first.then(r => assert.fail(`early confirmation: ${r.status}`))]);
      second = app.request(`${root}/${path}`, auth(secondToken, jsonBody(body)));
      await Promise.race([waiterStarted.promise, second.then(r => assert.fail(`early confirmation: ${r.status}`))]);
      // Revoke the waiting request's session while the publisher is still saving its files.
      const logout = await app.request('/api/auth/logout', auth(secondToken, jsonBody({})));
      assert.equal(logout.status, 200);
    } finally {
      resumeSave.resolve();
    }
    const result = await first;
    assert.equal(result.status, 201, await result.clone().text());
    await expectImportDenied(await second);
  });
}

test('AI catalog and voice preview recheck admin rights before returning provider results', async t => {
  const { app, token, setRole } = await fixture(t);
  t.mock.method(AiSettings.prototype, 'catalog', async () => {
    setRole('member');
    return [];
  });
  await expectError(await app.request('/api/admin/ai/catalog', auth(token)), 403, 'admin only');

  setRole('admin');
  t.mock.method(ManagedTtsRouter.prototype, 'speak', async () => {
    setRole('member');
    return { audio: Buffer.alloc(2), contentType: 'audio/wav', provider: 'mock' };
  });
  const preview = await app.request('/api/admin/tts/preview', auth(token, jsonBody({ voice_id: 'test-voice' })));
  await expectError(preview, 403, 'admin session no longer valid');
  assert.equal(preview.headers.has('x-tts-provider'), false);
});
