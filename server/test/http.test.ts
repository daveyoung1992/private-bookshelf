import { after, before, test } from "node:test";
import assert from "node:assert/strict";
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
  const chapters = await app.request(`/api/books/${allowed}/chapters`, auth(guestToken));
  assert.equal(chapters.status, 200);
  const list = (await chapters.json()) as { chapters: Array<{ ordinal: number }> };
  assert.ok(list.chapters.length >= 1);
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
    assert.deepEqual(Object.keys(voice).sort(), ["enabled", "formats", "gender", "id", "label", "language", "provider"]);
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
  const location = { chapter: 1, position: 0.4, cfi: 'epubcfi(/6/2!/4/2:1)', revision: 0 };
  const put = (body: object) => app.request(path, auth(guestToken, jsonBody(body, { method: 'PUT' })));
  const saved = await put(location);
  assert.equal(saved.status, 200);
  assert.deepEqual(await saved.json(), { ok: true, revision: 1 });
  assert.equal((await put(location)).status, 409);
  assert.equal((await put({ chapter: 1, position: 0 })).status, 200);
  const restored = await app.request(path, auth(guestToken));
  assert.deepEqual(await restored.json(), { progress: { ...location, revision: 1 } });
  assert.deepEqual(await (await app.request(path, auth(kidToken))).json(), { progress: null });
  assert.equal((await app.request(`/api/me/books/${forbidden}/progress`, auth(guestToken))).status, 404);
});

test('stale reading files cannot produce a new progress write or synthesis request', async () => {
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
    const resume = await app.request(`${progressPath}?content_version=${encodeURIComponent(oldVersion)}`, auth(guestToken));
    assert.equal(resume.status, 409);
    assert.deepEqual(await resume.json(), { error: 'book content version changed' });
    const progress = await app.request(progressPath, auth(guestToken, jsonBody({
      chapter: 1, position: 0.5, revision: 1, cfi: 'epubcfi(/6/2!/4/2:1)', content_version: oldVersion,
    }, { method: 'PUT' })));
    assert.equal(progress.status, 409);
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
    assert.equal(versionless.status, 409, 'the first progress write also needs the current book version');
  } finally {
    app.db.prepare('UPDATE books SET content_hash = ?, content_version = 1 WHERE id = ?').run(oldVersion.slice(3), id);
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
