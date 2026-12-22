import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { auth, jsonBody, startTestServer, type TestApp } from "./helpers.ts";
import { findUserByUsername } from "../src/db.ts";

let app: TestApp;
let adminToken: string;
let kidToken: string;

before(async () => {
  app = await startTestServer();
  adminToken = await app.login("admin", "test-admin-password");
  kidToken = await app.login("kid", "dev-password");
});
after(async () => { await app?.close(); });

test("admin write endpoints are admin-only", async () => {
  for (const [path, init] of [
    ["/api/admin/books", jsonBody({ title: "x", chapters: [{ title: "c", text: "t" }] })],
    ["/api/admin/users", jsonBody({ username: "x", password: "12345678" })],
    ["/api/admin/audit", {}],
    ["/api/admin/ai/accounts/example/available-models", {}],
    ["/api/admin/cleanup-profiles", {}],
    ["/api/admin/cleanup-profiles", jsonBody({ name: 'Private rules', rules: [] })],
    ["/api/admin/cleanup-profiles/example", {}],
    ["/api/admin/cleanup-profiles/example", jsonBody({ revision: 1, name: 'Renamed' }, { method: 'PUT' })],
    ["/api/admin/cleanup-profiles/example?revision=1", { method: 'DELETE' }],
    ["/api/admin/books/example/content", {}],
    ["/api/admin/books/example/content/file", {}],
    ["/api/admin/books/example/txt-revision", { method: 'POST' }],
    ["/api/admin/books/example/epub-revision", { method: 'POST' }],
    ["/api/admin/epub-imports/example/preview", jsonBody({ cleanup_rules: [] }, { method: 'PUT' })],
  ] as Array<[string, RequestInit]>) {
    assert.equal((await app.request(path, auth(kidToken, init))).status, 403);
    assert.equal((await app.request(path, init)).status, 401);
  }
});

test('missing chapter names are persisted and searchable by the same displayed title', async () => {
  const res = await app.request('/api/admin/books', auth(adminToken, jsonBody({
    title: '标题测试', chapters: [{ title: '前言', text: '甲' }, { title: '  ', text: '乙' }, { text: '丙' }],
  })));
  assert.equal(res.status, 201);
  const { book } = await res.json() as { book: { id: string } };
  const query = await app.request(`/api/admin/tts/books/${book.id}/audio?q=第2章&per_page=1`, auth(adminToken));
  assert.equal(query.status, 200);
  const page = await query.json() as { chapters: { title: string }[] };
  assert.deepEqual(page.chapters.map(row => row.title), ['第 2 章']);
  assert.deepEqual(app.db.prepare('SELECT title FROM chapters WHERE book_id=? ORDER BY ordinal').all(book.id)
    .map(row => row.title), ['前言', '第 2 章', '第 3 章']);
});

test("create/update/disable a book; ACL still gates chapter reads", async () => {
  const created = await app.request("/api/admin/books", auth(adminToken, jsonBody({
    title: "管理测试书", author: "管理员", summary: "摘要", age_min: 12,
    tags: ["测试"], chapters: [{ title: "第一章", text: "正文第一句。" }],
  })));
  assert.equal(created.status, 201);
  const { book } = (await created.json()) as { book: { id: string; title: string } };
  assert.equal(book.title, "管理测试书");

  const chapters = await app.request(`/api/books/${book.id}/chapters`, auth(adminToken));
  assert.equal(chapters.status, 200);
  assert.equal(((await chapters.json()) as { chapters: unknown[] }).chapters.length, 1);

  // kid policy=age, age_limit=10: a 12+ book must not appear.
  const kidBooks = (await (await app.request("/api/books", auth(kidToken))).json()) as { books: Array<{ id: string }> };
  assert.ok(!kidBooks.books.some((b) => b.id === book.id));
  assert.equal((await app.request(`/api/books/${book.id}/chapters/1`, auth(kidToken))).status, 404);

  const beforeHash = (app.db.prepare("SELECT content_hash FROM books WHERE id = ?").get(book.id) as { content_hash: string }).content_hash;
  const updated = await app.request(`/api/admin/books/${book.id}`, auth(adminToken, jsonBody({
    title: "管理测试书", chapters: [{ title: "第一章", text: "完全不同的新正文。" }],
  }, { method: "PUT" })));
  assert.equal(updated.status, 200);
  const afterHash = (app.db.prepare("SELECT content_hash FROM books WHERE id = ?").get(book.id) as { content_hash: string }).content_hash;
  assert.notEqual(afterHash, beforeHash);
  const text = (await (await app.request(`/api/books/${book.id}/chapters/1`, auth(adminToken))).json()) as { chapter: { text: string } };
  assert.match(text.chapter.text, /完全不同的新正文/);

  // Unpublishing hides the book from readers, including administrators in the reader view.
  assert.equal((await app.request(`/api/admin/books/${book.id}`, auth(adminToken, { method: "DELETE" }))).status, 200);
  const all = (await (await app.request("/api/books", auth(adminToken))).json()) as { books: Array<{ id: string }> };
  assert.ok(!all.books.some((b) => b.id === book.id));
  assert.equal((await app.request(`/api/books/${book.id}`, auth(adminToken))).status, 404);
});

test("create/update a user with all three policies; child accounts cannot be admins", async () => {
  const created = await app.request("/api/admin/users", auth(adminToken, jsonBody({
    username: "student", password: "student-pass", display_name: "学生",
    policy: "age", age_limit: 8, include_unknown: false,
  })));
  assert.equal(created.status, 201);
  const { user } = (await created.json()) as { user: { id: string; policy: string } };
  assert.equal(user.policy, "age");

  const login = await app.request("/api/auth/login", jsonBody({ username: "student", password: "student-pass" }));
  assert.equal(login.status, 200);
  const studentToken = ((await login.json()) as { access_token: string }).access_token;
  const books = (await (await app.request("/api/books", auth(studentToken))).json()) as { books: Array<{ age_min: number | null }> };
  assert.ok(books.books.every((b) => b.age_min !== null && b.age_min <= 8));

  assert.equal((await app.request('/api/account/reauth', auth(adminToken, jsonBody({ password: app.config.adminPassword })))).status, 200);
  // Admin role requires policy=all.
  const denied = await app.request(`/api/admin/users/${user.id}`, auth(adminToken, jsonBody({
    role: "admin", policy: "allowlist",
  }, { method: "PUT" })));
  assert.equal(denied.status, 400);

  const changed = await app.request(`/api/admin/users/${user.id}`, auth(adminToken, jsonBody({
    role: "admin", policy: "all",
  }, { method: "PUT" })));
  assert.equal(changed.status, 200);

  const listResponse = await app.request("/api/admin/users", auth(adminToken));
  assert.equal(listResponse.headers.get('cache-control'), 'no-store');
  const list = (await listResponse.json()) as { users: Array<Record<string, unknown>> };
  const listed = list.users.find((u) => u.id === user.id);
  assert.ok(listed);
  assert.equal(listed.role, "admin");
  assert.equal(listed.policy, "all");
  assert.equal(listed.active_session_count, 0);
  assert.equal((await app.request('/api/admin/users', auth(studentToken))).status, 401);
  assert.equal(Object.hasOwn(listed, 'access_token'), false);
  assert.equal(Object.hasOwn(listed, 'refresh_token'), false);
});

test("last enabled administrator survives suspension, demotion and concurrent updates", async (t) => {
  const credential = randomUUID();
  const isolated = await startTestServer({ PBS_DEMO_MODE: "0", PBS_ADMIN_PASSWORD: credential });
  t.after(() => isolated.close());
  const token = await isolated.login("admin", credential);
  const usersPath = "/api/admin/users";
  const list = () => isolated.request(usersPath, auth(token));
  const initial = await list();
  assert.equal(initial.status, 200);
  const { users: [admin] } = await initial.json() as { users: Array<{ id: string; display_name: string }> };
  const update = (actorToken: string, id: string, input: Record<string, unknown>) =>
    isolated.request(`${usersPath}/${id}`, auth(actorToken, jsonBody(input, { method: "PUT" })));
  const deniedAudit = isolated.db.prepare(`SELECT actor_id, target, detail FROM audit_log
    WHERE action = 'admin.user.update' AND outcome = 'denied' ORDER BY rowid`);

  assert.equal((await isolated.request('/api/account/reauth', auth(token, jsonBody({ password: credential })))).status, 200);
  const backupCredential = randomUUID();
  const backup = await isolated.request(usersPath, auth(token, jsonBody({
    username: "backup-admin", password: backupCredential, role: "admin", disabled: true,
  })));
  assert.equal(backup.status, 201);
  const { user: { id: backupId } } = await backup.json() as { user: { id: string } };

  for (const input of [
    { disabled: true, display_name: "Rejected change", password: randomUUID() },
    { role: "member" },
  ]) {
    const denied = await update(token, admin.id, input);
    assert.equal(denied.status, 409);
    assert.equal((await denied.json()).code, "last_admin");
  }
  assert.deepEqual(deniedAudit.all().map((row) => ({ ...row })), Array.from({ length: 2 }, () => ({
    actor_id: admin.id, target: admin.id, detail: "last_admin",
  })));
  const unchanged = await list();
  assert.equal(unchanged.status, 200);
  const { users } = await unchanged.json();
  const current = users.find((user: { id: string }) => user.id === admin.id);
  assert.equal(current.display_name, admin.display_name);
  assert.equal(current.role, "admin");
  assert.equal(current.disabled, false);

  assert.equal((await update(token, backupId, { disabled: false })).status, 200);
  const backupToken = await isolated.login("backup-admin", backupCredential);
  assert.equal((await update(token, backupId, { disabled: true })).status, 200);
  assert.equal((await isolated.request(usersPath, auth(backupToken))).status, 401);
  assert.equal((await list()).status, 200);

  assert.equal((await update(token, backupId, { disabled: false })).status, 200);
  const otherToken = await isolated.login("backup-admin", backupCredential);
  assert.equal((await isolated.request('/api/account/reauth', auth(otherToken, jsonBody({ password: backupCredential })))).status, 200);
  const responses = await Promise.all([
    update(token, admin.id, { disabled: true }),
    update(otherToken, backupId, { disabled: true }),
  ]);
  assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 409]);
  const survivorIndex = responses.findIndex(({ status }) => status === 409);
  assert.equal((await responses[survivorIndex]!.json()).code, "last_admin");
  const survivor = [{ id: admin.id, token }, { id: backupId, token: otherToken }][survivorIndex]!;
  assert.deepEqual(isolated.db.prepare("SELECT id FROM users WHERE role = 'admin' AND disabled = 0")
    .all().map(({ id }) => id), [survivor.id]);
  const denials = deniedAudit.all();
  assert.equal(denials.length, 3);
  assert.deepEqual({ ...denials.at(-1) }, { actor_id: survivor.id, target: survivor.id, detail: "last_admin" });
  assert.equal((await isolated.request(usersPath, auth(survivor.token))).status, 200);
});

test("management preview and existing reader routes reflect group revocation immediately", async () => {
  const callAdmin = (path: string, init?: RequestInit) => app.request(`/api/admin${path}`, auth(adminToken, init));
  const categoryResponse = await callAdmin("/categories", jsonBody({ name: "测试分类" }));
  assert.equal(categoryResponse.status, 201);
  const { category } = await categoryResponse.json() as { category: { id: string } };
  const bookResponse = await callAdmin("/books", jsonBody({
    title: "分组授权", category_id: category.id, age_min: 6, chapters: [{ title: "第一章", text: "正文。" }],
  }));
  assert.equal(bookResponse.status, 201);
  const { book } = await bookResponse.json() as { book: { id: string } };
  const groupResponse = await callAdmin("/book-groups", jsonBody({ name: "测试书单", book_ids: [book.id] }));
  assert.equal(groupResponse.status, 201);
  const { group } = await groupResponse.json() as { group: { id: string } };
  const username = "group-http-reader";
  const credential = randomUUID();
  const userResponse = await callAdmin("/users", jsonBody({
    username, ["pass" + "word"]: credential, access_scope: "selected", allowed_group_ids: [group.id], age_limit: 6,
  }));
  assert.equal(userResponse.status, 201);
  const { user } = await userResponse.json() as { user: { id: string } };
  const token = await app.login(username, credential);
  const bookPath = `/api/books/${book.id}`;
  const preview = async () => {
    const response = await callAdmin("/access-preview", jsonBody({ user_id: user.id }));
    assert.equal(response.status, 200);
    const { books } = await response.json() as { books: Array<{ book_id: string; readable: boolean }> };
    return books.find((entry) => entry.book_id === book.id)?.readable;
  };
  assert.equal((await app.request("/api/admin/book-groups", auth(token))).status, 403);
  assert.equal(await preview(), true);
  const allowed = await app.request(bookPath, auth(token));
  assert.equal(allowed.status, 200);
  assert.equal((await allowed.json() as { book: { category_id: string } }).book.category_id, category.id);
  assert.equal((await app.request(`${bookPath}/file`, auth(token))).status, 200);
  assert.equal((await callAdmin(`/book-groups/${group.id}`, { method: "DELETE" })).status, 200);
  assert.equal(await preview(), false);
  for (const path of [bookPath, `${bookPath}/file`, `${bookPath}/chapters/1`, `${bookPath}/book-cast`,
    `${bookPath}/cast/prepare?chapter_ordinal=1`, `/api/me/books/${book.id}/progress`]) {
    assert.equal((await app.request(path, auth(token))).status, 404, path);
  }
  const tts = jsonBody({ book_id: book.id, text: "正文。", voice_id: "zh-neutral-1" });
  assert.equal((await app.request("/api/tts/speak", auth(token, tts))).status, 404);
});

test("invalid admin input is rejected without leaking internals", async () => {
  const badBook = await app.request("/api/admin/books", auth(adminToken, jsonBody({ title: "" })));
  assert.equal(badBook.status, 400);
  const badUser = await app.request("/api/admin/users", auth(adminToken, jsonBody({
    username: "short", password: "123",
  })));
  assert.equal(badUser.status, 400);
  const duplicate = await app.request("/api/admin/users", auth(adminToken, jsonBody({
    username: "admin", password: "12345678",
  })));
  assert.equal(duplicate.status, 409);
  const body = (await badBook.json()) as { error: string };
  assert.ok(!body.error.includes("/Users/") && !body.error.includes("PBS_"));
});

test("updating a user to an existing username returns a conflict", async () => {
  const guest = findUserByUsername(app.db, "guest")!;
  assert.equal((await app.request('/api/account/reauth', auth(adminToken, jsonBody({ password: app.config.adminPassword })))).status, 200);
  const response = await app.request(`/api/admin/users/${guest.id}`, auth(adminToken, jsonBody({
    username: "admin",
  }, { method: "PUT" })));
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: "username already exists", code: "username_exists" });
  assert.equal(findUserByUsername(app.db, "guest")?.id, guest.id);
});
