import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { constants as sqlite } from 'node:sqlite';
import { createBook, updateBook } from '../src/admin.ts';
import { auth, jsonBody, startTestServer, type TestApp } from "./helpers.ts";
import { listBooks } from "../src/db.ts";
import { listVisibleBooks } from "../src/acl.ts";
import { findUserByUsername } from "../src/db.ts";

let app: TestApp;
let adminToken: string;
let kidToken: string;
let guestToken: string;

before(async () => {
  app = await startTestServer();
  adminToken = await app.login("admin", "test-admin-password");
  kidToken = await app.login("kid", "dev-password");
  guestToken = await app.login("guest", "dev-password");
});
after(async () => { await app?.close(); });

const books = () => listBooks(app.db);
const byTitle = (needle: string) => {
  const found = books().find((book) => book.title.includes(needle));
  assert.ok(found);
  return found.id;
};

test("capabilities is public and advertises the AGPL §13 source entry", async () => {
  const res = await app.request("/api/capabilities");
  assert.equal(res.status, 200);
  const body = (await res.json()) as { license: string; source_url: string; capabilities: Record<string, unknown> };
  assert.equal(body.license, "AGPL-3.0-only");
  assert.ok(body.source_url.startsWith("https://"));
  assert.equal(body.capabilities.upstream_sources, false);
  assert.equal(body.capabilities.reader_open_v1, true);
});

test("login rejects wrong password; protected routes require a bearer token", async () => {
  const bad = await app.request("/api/auth/login", jsonBody({ username: "admin", password: "wrong" }));
  assert.equal(bad.status, 401);
  const anonymous = await app.request("/api/books");
  assert.equal(anonymous.status, 401);
  const bogus = await app.request("/api/books", auth("not-a-token"));
  assert.equal(bogus.status, 401);
});

test("refresh rotates tokens and the new access token works", async () => {
  const login = await app.request("/api/auth/login", jsonBody({ username: "admin", password: "test-admin-password" }));
  const { refresh_token } = (await login.json()) as { refresh_token: string };
  const res = await app.request("/api/auth/refresh", jsonBody({ refresh_token }));
  assert.equal(res.status, 200);
  const { access_token } = (await res.json()) as { access_token: string };
  assert.equal((await app.request("/api/books", auth(access_token))).status, 200);
  // Refresh tokens are single-use.
  assert.equal((await app.request("/api/auth/refresh", jsonBody({ refresh_token }))).status, 401);
});

test("GET /api/books is server-side ACL filtered for every policy", async () => {
  const allIds = books().map((b) => b.id).sort();
  const admin = (await (await app.request("/api/books", auth(adminToken))).json()) as { books: Array<{ id: string }> };
  assert.deepEqual(admin.books.map((b) => b.id).sort(), allIds);

  const kid = (await (await app.request("/api/books", auth(kidToken))).json()) as { books: Array<{ id: string }> };
  const kidUser = findUserByUsername(app.db, "kid")!;
  assert.deepEqual(kid.books.map((b) => b.id), listVisibleBooks(app.db, kidUser).map((b) => b.id));
  assert.ok(!kid.books.some((b) => b.id === byTitle("成人随笔")));

  const guest = (await (await app.request("/api/books", auth(guestToken))).json()) as { books: Array<{ id: string }> };
  assert.deepEqual(guest.books.map((b) => b.id), [byTitle("儿童短篇")]);
});

test("book detail, chapters, chapter text, cover and analysis all share the ACL gate", async () => {
  const forbidden = byTitle("成人随笔");
  for (const path of [
    `/api/books/${forbidden}`,
    `/api/books/${forbidden}/chapters`,
    `/api/books/${forbidden}/chapters/1`,
    `/api/books/${forbidden}/cover`,
    `/api/books/${forbidden}/analysis`,
    `/api/books/${forbidden}/analysis/status`,
  ]) {
    const res = await app.request(path, auth(guestToken));
    assert.equal(res.status, 404, `${path} must be hidden from guest`);
  }
  const allowed = byTitle("儿童短篇");
  const projection = app.db.prepare('SELECT id, ordinal, title, word_count FROM chapters WHERE book_id = ? ORDER BY ordinal');
  app.db.setAuthorizer((action, table, column) => action === sqlite.SQLITE_READ && table === 'chapters' &&
    column !== null && !['id', 'ordinal', 'title', 'word_count', 'book_id'].includes(column) ? sqlite.SQLITE_DENY : sqlite.SQLITE_OK);
  try {
    const chapters = await app.request(`/api/books/${allowed}/chapters`, auth(guestToken));
    assert.equal(chapters.status, 200);
    assert.deepEqual(await chapters.json(), { chapters: projection.all(allowed).map((row) => ({ ...row })) });
  } finally {
    app.db.setAuthorizer(null);
  }
  const first = await app.request(`/api/books/${allowed}/chapters/1`, auth(guestToken));
  assert.equal(first.status, 200);
  const chapter = (await first.json()) as { chapter: { text: string } };
  assert.ok(chapter.chapter.text.length > 0);
});

test("voice catalog is sanitized: no endpoint, key, model path or provider voice name", async () => {
  const res = await app.request("/api/voices", auth(kidToken));
  assert.equal(res.status, 200);
  const raw = await res.text();
  const body = JSON.parse(raw) as { voices: Array<Record<string, unknown>> };
  assert.ok(body.voices.length > 0);
  for (const voice of body.voices) {
    assert.deepEqual(Object.keys(voice).sort(), ["enabled", "formats", "gender", "id", "kind", "label", "language", "max_text_codepoints", "provider"]);
    assert.ok(!("provider_voice_id" in voice));
  }
  const forbidden = ["Neural", "tts.speech.microsoft.com", "subscription", "apikey", "endpoint", "token", "qwen3-tts", "PBS_"];
  for (const needle of forbidden) {
    assert.ok(!raw.toLowerCase().includes(needle.toLowerCase()), `voice catalog leaked ${needle}`);
  }
  const female = await app.request("/api/voices?lang=zh&gender=female", auth(kidToken));
  const filtered = (await female.json()) as { voices: Array<{ gender: string; language: string }> };
  assert.ok(filtered.voices.length > 0);
  assert.ok(filtered.voices.every((v) => v.gender === "female" && v.language.startsWith("zh")));
});

test("POST /api/tts/speak returns a decodable WAV and exposes no credentials", async () => {
  const res = await app.request("/api/tts/speak", auth(kidToken, jsonBody({ text: "你好，世界。", voice_id: "zh-female-1" })));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "audio/x-wav");
  const audio = Buffer.from(await res.arrayBuffer());
  assert.equal(audio.toString("ascii", 0, 4), "RIFF");
  assert.equal(audio.toString("ascii", 8, 12), "WAVE");
  assert.equal(audio.readUInt32LE(40), audio.length - 44, "WAV data chunk size must match payload");
  assert.ok(audio.length > 44);
  const responseText = JSON.stringify(Object.fromEntries(res.headers.entries()));
  for (const needle of ["key", "token", "endpoint", "Neural", "microsoft"]) {
    assert.ok(!responseText.toLowerCase().includes(needle), `response leaked ${needle}`);
  }
});

test("POST /api/tts/speak with book_id enforces canRead before synthesis", async () => {
  const forbidden = byTitle("成人随笔");
  const denied = await app.request("/api/tts/speak", auth(kidToken, jsonBody({
    text: "不该被朗读的正文", voice_id: "zh-female-1", book_id: forbidden,
  })));
  assert.equal(denied.status, 404);
  const allowed = byTitle("儿童短篇");
  const ok = await app.request("/api/tts/speak", auth(kidToken, jsonBody({
    text: "可以被朗读的正文", voice_id: "zh-female-1", book_id: allowed,
  })));
  assert.equal(ok.status, 200);
});

test("TTS usage is recorded and admin-only", async () => {
  await app.request("/api/tts/speak", auth(kidToken, jsonBody({ text: "用量统计测试", voice_id: "zh-male-1" })));
  const denied = await app.request("/api/tts/usage", auth(kidToken));
  assert.equal(denied.status, 403);
  const res = await app.request("/api/tts/usage", auth(adminToken));
  assert.equal(res.status, 200);
  const body = (await res.json()) as { usage: Array<{ username: string; chars: number; provider: string }> };
  assert.ok(body.usage.some((row) => row.username === "kid" && row.chars > 0 && row.provider === "mock"));
});

test("analysis is a real per-book worker: ready, cached, ACL-gated, retryable", async () => {
  const allowed = byTitle("儿童短篇");
  const first = await app.request(`/api/books/${allowed}/analysis:ensure`, auth(kidToken, jsonBody({})));
  assert.equal(first.status, 200);
  const a = (await first.json()) as { status: string; job_id: string; analyzer_version: string };
  assert.equal(a.status, "ready", "rule worker completes synchronously");
  assert.ok(a.analyzer_version.length > 0);

  const second = await app.request(`/api/books/${allowed}/analysis:ensure`, auth(guestToken, jsonBody({})));
  const b = (await second.json()) as { job_id: string; status: string };
  assert.equal(b.job_id, a.job_id, "second authorized user reuses the same per-book result");
  assert.equal(b.status, "ready");

  const result = await app.request(`/api/books/${allowed}/analysis`, auth(guestToken));
  assert.equal(result.status, 200);
  const body = (await result.json()) as {
    status: string; characters: Array<{ characterId: string }>;
    segments: Array<{ characterId: string | null; isDialogue: boolean }>;
  };
  assert.equal(body.status, "ready");
  assert.ok(body.characters.length >= 1, "narrator must always exist");
  assert.ok(body.segments.length >= 1, "chapters must be segmented");
  assert.ok(body.segments.some((s) => s.characterId !== null));
  assert.ok(body.segments.some((s) => s.isDialogue));

  const forbidden = byTitle("成人随笔");
  assert.equal((await app.request(`/api/books/${forbidden}/analysis`, auth(guestToken))).status, 404);
  assert.equal((await app.request(`/api/books/${forbidden}/analysis:ensure`, auth(guestToken, jsonBody({})))).status, 404);
  assert.equal((await app.request(`/api/books/${forbidden}/analysis/status`, auth(guestToken))).status, 404);

  // Retry re-runs the job but must not create a second cached ready result.
  const retry = await app.request(`/api/books/${allowed}/analysis:retry`, auth(kidToken, jsonBody({})));
  assert.equal(retry.status, 200);
  const retried = (await retry.json()) as { status: string; job_id: string };
  assert.equal(retried.status, "ready");
  assert.equal(
    (app.db.prepare("SELECT COUNT(*) AS n FROM analysis_jobs WHERE book_id = ? AND status = 'ready'").get(allowed) as { n: number }).n,
    1,
    "cache remains single-valued per book",
  );
});

test("cast and progress are per-user and ACL-gated", async () => {
  const allowed = byTitle("儿童短篇");
  const cast = await app.request(`/api/me/books/${allowed}/cast`, auth(kidToken, jsonBody({
    cast: [{ character_id: "narrator", voice_id: "zh-female-1", rate: 1.1 }],
  }, { method: "PUT" })));
  assert.equal(cast.status, 200);
  const mine = (await (await app.request(`/api/me/books/${allowed}/cast`, auth(kidToken))).json()) as { cast: unknown[] };
  const theirs = (await (await app.request(`/api/me/books/${allowed}/cast`, auth(guestToken))).json()) as { cast: unknown[] };
  assert.equal(mine.cast.length, 1);
  assert.equal(theirs.cast.length, 0, "cast is not shared between users");

  const progress = await app.request(`/api/me/books/${allowed}/progress`, auth(guestToken, jsonBody({
    chapter: 1, position: 0.25,
  }, { method: "PUT" })));
  assert.equal(progress.status, 200);
  const forbidden = byTitle("成人随笔");
  assert.equal((await app.request(`/api/me/books/${forbidden}/cast`, auth(guestToken))).status, 404);
});

test('Reader EPUB and precise progress use the shared book ACL', async () => {
  const allowed = byTitle('儿童短篇');
  const forbidden = byTitle('成人随笔');
  const file = await app.request(`/api/books/${allowed}/file`, auth(guestToken));
  assert.equal(file.status, 200);
  assert.equal(file.headers.get('content-type'), 'application/epub+zip');
  assert.equal(file.headers.get('cache-control'), 'no-store');
  const bytes = Buffer.from(await file.arrayBuffer());
  assert.equal(bytes.readUInt32LE(0), 0x04034b50);
  assert.equal(bytes.subarray(30, 58).toString(), 'mimetypeapplication/epub+zip');
  assert.equal((await app.request(`/api/books/${forbidden}/file`, auth(guestToken))).status, 404);

  const path = `/api/me/books/${allowed}/progress`;
  const guest = findUserByUsername(app.db, 'guest')!;
  app.db.prepare('UPDATE user_progress SET revision = 7, updated_at = ? WHERE user_id = ? AND book_id = ?')
    .run('2000-01-01', guest.id, allowed);
  const location = { chapter: 1, position: 12, cfi: 'epubcfi(/6/2!/4/2:1)', chapter_title: '第一章 · 小猫', book_fraction: 0.4 };
  const put = (body: object) => app.request(path, auth(guestToken, jsonBody(body, { method: 'PUT' })));
  for (const body of [location, { ...location, revision: 0, content_version: 'stale' }]) {
    const saved = await put(body);
    assert.equal(saved.status, 200);
    assert.deepEqual(await saved.json(), { ok: true });
  }
  assert.deepEqual(await (await app.request(path, auth(guestToken))).json(), { progress: location });
  assert.equal((await put({ chapter: 1.5, position: 0 })).status, 400);
  const latest = await put({ chapter: 1, position: 0, cfi: 'broken', chapter_title: '字'.repeat(400), book_fraction: 2 });
  assert.deepEqual(await latest.json(), { ok: true });
  const restored = await app.request(path, auth(guestToken));
  assert.deepEqual(await restored.json(), { progress: { chapter: 1, position: 0, cfi: null, chapter_title: null, book_fraction: null } });
  const stored = app.db.prepare('SELECT revision, updated_at FROM user_progress WHERE user_id = ? AND book_id = ?').get(guest.id, allowed);
  assert.equal(stored?.revision, 7);
  assert.ok(String(stored?.updated_at) > '2000-01-01');
  assert.deepEqual(await (await app.request(path, auth(kidToken))).json(), { progress: null });
  assert.equal((await app.request(`/api/me/books/${forbidden}/progress`, auth(guestToken))).status, 404);
  assert.equal((await app.request(`/api/me/books/${forbidden}/progress`, auth(guestToken, jsonBody(location, { method: 'PUT' })))).status, 404);
});

test('stale reading files can save progress while synthesis still requires current content', async () => {
  const id = byTitle('儿童短篇');
  const prefix = `/api/books/${id}`;
  const progressPath = `/api/me/books/${id}/progress`;
  const file = await app.request(`${prefix}/file`, auth(guestToken));
  const oldVersion = file.headers.get('x-pbs-content-version');
  assert.ok(oldVersion);
  await file.arrayBuffer();
  const setVersion = app.db.prepare('UPDATE books SET content_hash = ? WHERE id = ?');
  const calls = () => app.db.prepare('SELECT COALESCE(SUM(requests), 0) AS count FROM tts_usage').get()?.count;
  setVersion.run('current-version', id);
  try {
    const progressRead = await app.request(`${progressPath}?content_version=${encodeURIComponent(oldVersion)}`, auth(guestToken));
    assert.equal(progressRead.status, 200);
    const progress = await app.request(progressPath, auth(guestToken, jsonBody({
      chapter: 1, position: 0.5, revision: 1, cfi: 'epubcfi(/6/2!/4/2:1)', content_version: oldVersion,
    }, { method: 'PUT' })));
    assert.deepEqual(await progress.json(), { ok: true });
    const before = calls();
    const speech = (contentVersion?: string) => app.request('/api/tts/speak', auth(guestToken, jsonBody({
      text: '正文版本回归。', voice_id: 'zh-female-1', book_id: id, content_version: contentVersion,
    })));
    assert.equal((await speech(oldVersion)).status, 409);
    assert.equal(calls(), before);
    const currentToken = 'v1:current-version';
    const allowed = await speech(currentToken);
    assert.equal(allowed.status, 200);
    await allowed.arrayBuffer();
    assert.equal(calls(), Number(before) + 1);
    const current = await app.request(`${prefix}/file`, auth(guestToken));
    assert.equal(current.headers.get('x-pbs-content-version'), currentToken);
    await current.arrayBuffer();
    app.db.prepare('UPDATE books SET content_version = 2 WHERE id = ?').run(id);
    assert.equal((await speech(currentToken)).status, 409, 'a new publication can retain the same text hash');
    assert.equal((await speech()).status, 409, 'a cached version-blind client must reopen a revised book');
    const versionless = await app.request(progressPath, auth(kidToken, jsonBody({
      chapter: 1, position: 0, revision: 0, cfi: 'epubcfi(/6/2!/4/2:1)',
    }, { method: 'PUT' })));
    assert.deepEqual(await versionless.json(), { ok: true });
  } finally {
    app.db.prepare('UPDATE books SET content_hash = ?, content_version = 1 WHERE id = ?').run(oldVersion.slice(3), id);
  }
});

test('open and resume share chapter resolution and leave saved positions untouched by reads and edits', async () => {
  const chapter = (title: string) => ({ title, text: 'Test content' });
  const initial = createBook(app.db, { title: 'Resume fixture', chapters: ['A', 'B', 'C', 'Move', 'D', 'E'].map(chapter) });
  const path = `/api/me/books/${initial.id}`;
  const get = async (tail: string) => {
    const response = await app.request(`${path}/${tail}`, auth(adminToken));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return response.json();
  };
  const put = (progress: object) => app.request(`${path}/progress`, auth(adminToken, jsonBody(progress, { method: 'PUT' })));
  const { book } = await (await app.request(`/api/books/${initial.id}`, auth(adminToken))).json();
  assert.deepEqual(await get('open'), {
    book, content_version: `v1:${initial.contentHash}`, progress: null,
    state: { preferences: {}, voice_id: null, bookmarks: [] }, state_available: true,
  });
  assert.deepEqual(await get('resume'), { chapter_count: 6, chapter: null, title: null });
  const position = { chapter: 4, position: 22, cfi: 'epubcfi(/6/8!/4/2:1)', chapter_title: '\tMove　', book_fraction: 0.75 };
  assert.deepEqual(await (await put(position)).json(), { ok: true });
  const admin = findUserByUsername(app.db, 'admin')!;
  const stored = () => app.db.prepare('SELECT * FROM user_progress WHERE user_id = ? AND book_id = ?').get(admin.id, initial.id);
  const beforeEdit = stored();
  const revised = updateBook(app.db, initial.id, { title: '', chapters: ['Move', 'B', 'C', 'D', '　Move ', 'E'].map(chapter) });
  const resolved = { ...position, chapter: 5, chapter_title: 'Move', position: 0 };
  const opened = await get('open');
  assert.equal(opened.content_version, `v1:${revised.contentHash}`);
  assert.deepEqual(opened.progress, resolved);
  assert.deepEqual(await get('progress'), { progress: resolved });
  assert.deepEqual(await get('resume'), { chapter_count: 6, chapter: 5, title: '　Move ' });
  assert.deepEqual(stored(), beforeEdit);

  const expectResume = async (expected: number, title: string) => {
    assert.deepEqual(await get('resume'), { chapter_count: 3, chapter: expected, title });
    assert.equal((await get('open')).progress.chapter, expected);
  };
  updateBook(app.db, initial.id, { title: '', chapters: ['First', 'Middle', 'Last'].map(chapter) });
  await expectResume(3, 'Last');
  const fraction = app.db.prepare('UPDATE user_progress SET book_fraction = ? WHERE user_id = ? AND book_id = ?');
  fraction.run(0.5, admin.id, initial.id);
  await expectResume(2, 'Middle');
  fraction.run(null, admin.id, initial.id);
  await expectResume(3, 'Last');
  assert.deepEqual(await (await put({ chapter: 8, position: 22, book_fraction: 0 })).json(), { ok: true });
  assert.deepEqual((await get('progress')).progress, { chapter: 1, position: 0, cfi: null, chapter_title: null, book_fraction: 0 });

  app.db.prepare(`UPDATE user_progress SET chapter = 9223372036854775807 WHERE user_id = ? AND book_id = ?`).run(admin.id, initial.id);
  assert.deepEqual(await get('progress'), { progress: null });
  assert.deepEqual(await get('resume'), { chapter_count: 3, chapter: null, title: null });
  const emptyBook = createBook(app.db, { title: 'Empty fixture' });
  const emptyPath = `/api/me/books/${emptyBook.id}`;
  assert.deepEqual(await (await app.request(`${emptyPath}/resume`, auth(adminToken))).json(), { chapter_count: 0, chapter: null, title: null });
  assert.equal((await app.request(`${emptyPath}/progress`, auth(adminToken, jsonBody(position, { method: 'PUT' })))).status, 404);
  assert.equal(app.db.prepare('SELECT 1 FROM user_progress WHERE book_id = ?').get(emptyBook.id), undefined);
});

test('reader preferences accept versionless and stale writes while bookmarks still require current content', async () => {
  const id = createBook(app.db, { title: 'State fixture', chapters: [{ title: 'First', text: 'Text' }] }).id;
  const path = `/api/me/books/${id}`;
  const open = async () => (await app.request(`${path}/open`, auth(adminToken))).json();
  const put = (patch: object) => app.request(`${path}/reader-state`, auth(adminToken, jsonBody(patch, { method: 'PUT' })));
  const { content_version: oldVersion } = await open();
  const bookmarks = { upsert: [{ id: 'first', chapter: 1, cfi: 'epubcfi(/6/2!/4/2:1)' }], remove: [] };
  assert.equal((await put({ bookmarks })).status, 400);
  assert.equal((await put({ content_version: oldVersion, bookmarks, voice_id: 'zh-neutral-1' })).status, 200);
  app.db.prepare('UPDATE books SET content_version = content_version + 1 WHERE id = ?').run(id);
  assert.equal((await put({ preferences: { defaultFontSize: 20 } })).status, 200);
  assert.equal((await put({ content_version: oldVersion, preferences: { scrolled: true } })).status, 200);
  assert.equal((await put({ content_version: oldVersion, preferences: { defaultFontSize: 25 }, bookmarks })).status, 409);
  assert.equal((await put({ voice_id: 'unavailable-voice' })).status, 400);
  const current = await open();
  assert.deepEqual(current.state.preferences, { defaultFontSize: 20, scrolled: true });
  assert.equal(current.state.voice_id, 'zh-neutral-1');
  assert.deepEqual(current.state.bookmarks.map(({ cfi, status }: { cfi: string | null; status: string }) => ({ cfi, status })),
    [{ cfi: null, status: 'chapter' }]);
  assert.equal((await put({ content_version: current.content_version, bookmarks })).status, 200);
});

test('open degrades for local state read errors and preserves auth and database failures', async (t) => {
  const id = byTitle('儿童短篇');
  const path = `/api/me/books/${id}`;
  const forbiddenPath = `/api/me/books/${byTitle('成人随笔')}`;
  const open = () => app.request(`${path}/open`, auth(guestToken));
  const baseline = await (await open()).json();
  const deniedCount = () => Number(app.db.prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE action = 'book.denied'`).get()?.n);
  const before = deniedCount();
  app.db.exec('ALTER TABLE reader_state RENAME TO saved_reader_state');
  try {
    const degraded = await open();
    assert.equal(degraded.status, 200);
    assert.deepEqual(await degraded.json(), { ...baseline, state: null, state_available: false });
    assert.equal((await app.request(`${path}/open`)).status, 401);
    assert.equal((await app.request(`${forbiddenPath}/open`, auth(guestToken))).status, 404);
    assert.equal((await app.request(`${forbiddenPath}/resume`, auth(guestToken))).status, 404);
    assert.equal(deniedCount(), before + 2);
    assert.equal(app.db.isTransaction, false);
  } finally {
    app.db.exec('ALTER TABLE saved_reader_state RENAME TO reader_state');
  }
  assert.deepEqual(await (await open()).json(), baseline);
  t.mock.method(console, 'error', () => {});
  app.db.exec('ALTER TABLE user_progress RENAME TO saved_progress');
  try {
    assert.equal((await open()).status, 500);
    assert.equal(app.db.isTransaction, false);
  } finally {
    app.db.exec('ALTER TABLE saved_progress RENAME TO user_progress');
  }
});

test('AI provider configuration and job results are admin-only, including for readers of the book', async () => {
  const id = byTitle('儿童短篇');
  for (const path of ['/api/admin/ai/accounts', '/api/admin/ai/settings', `/api/admin/ai/books/${id}/policy`, '/api/admin/ai/jobs']) {
    assert.equal((await app.request(path, auth(guestToken))).status, 403);
  }
  assert.equal((await app.request('/api/admin/ai/jobs', auth(guestToken, jsonBody({ book_id: id })))).status, 403);
  const accounts = await app.request('/api/admin/ai/accounts', auth(adminToken));
  assert.deepEqual(await accounts.json(), { accounts: [] });
});

test("invalid inputs are rejected without leaking internals", async () => {
  const noText = await app.request("/api/tts/speak", auth(kidToken, jsonBody({ voice_id: "zh-female-1" })));
  assert.equal(noText.status, 400);
  const badVoice = await app.request("/api/tts/speak", auth(kidToken, jsonBody({ text: "x", voice_id: "unknown" })));
  assert.equal(badVoice.status, 400);
  const body = (await badVoice.json()) as { error: string };
  assert.ok(!body.error.includes("/Users/") && !body.error.includes("PBS_"));
});
