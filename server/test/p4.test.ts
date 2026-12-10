import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { stat, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { auth, jsonBody, startTestServer, type TestApp } from "./helpers.ts";
import { AUDIT_ACTIONS, auditReport, pruneAudit, recordAudit } from "../src/audit.ts";
import { usageSummary } from "../src/tts/usage.ts";
import { readReadingFile, saveReadingFile } from '../src/reading-files.ts';

let app: TestApp;
let adminToken: string;
let kidToken: string;

before(async () => {
  app = await startTestServer();
  adminToken = await app.login("admin", "test-admin-password");
  kidToken = await app.login("kid", "dev-password");
});
after(async () => { await app?.close(); });

test("audit log records logins, denials and synthesis without secrets", async () => {
  await app.request("/api/auth/login", jsonBody({ username: "admin", password: "wrong" }));
  await app.request("/api/tts/speak", auth(kidToken, jsonBody({ text: "审计测试", voice_id: "zh-female-1" })));
  const res = await app.request("/api/admin/audit", auth(adminToken));
  assert.equal(res.status, 200);
  const { entries } = (await res.json()) as { entries: Array<{ action: string; outcome: string; detail: string | null }> };
  assert.ok(entries.some((e) => e.action === AUDIT_ACTIONS.login && e.outcome === "failure"));
  assert.ok(entries.some((e) => e.action === AUDIT_ACTIONS.login && e.outcome === "success"));
  assert.ok(entries.some((e) => e.action === AUDIT_ACTIONS.speak && e.outcome === "success"));
  const raw = JSON.stringify(entries);
  for (const needle of ["password", "access_token", "refresh_token", "PBS_AZURE", "Bearer "]) {
    assert.ok(!raw.includes(needle), `audit leaked ${needle}`);
  }
});

test("audit read is admin-only and book denials are recorded", async () => {
  assert.equal((await app.request("/api/admin/audit", auth(kidToken))).status, 403);
  const forbidden = (await (await app.request("/api/books", auth(adminToken))).json()) as { books: Array<{ id: string }> };
  const adult = forbidden.books.find((b) => b.id)?.id;
  void adult;
  // A denied book read must appear as a denial entry.
  const all = (await (await app.request("/api/books", auth(kidToken))).json()) as { books: Array<{ id: string }> };
  const adminBooks = (await (await app.request("/api/books", auth(adminToken))).json()) as { books: Array<{ id: string }> };
  const hidden = adminBooks.books.find((b) => !all.books.some((v) => v.id === b.id));
  if (hidden) {
    await app.request(`/api/books/${hidden.id}`, auth(kidToken));
    const entries = auditReport(app.db);
    assert.ok(entries.some((e) => e.action === AUDIT_ACTIONS.bookDenied && e.outcome === "denied"));
  }
});

test('paged audit filters existing rows and continues through tied times after new writes', async () => {
  const at = '2026-05-10T12:00:00.000Z';
  for (const target of ['test-literal[%]-1', 'test-literal[%]-2', 'test-literal[%]-3']) {
    recordAudit(app.db, { at, action: 'admin.book.update', actor_username: 'Auditor', target, outcome: 'success' });
  }
  recordAudit(app.db, { at, action: 'admin.ai.settings.update', actor_username: 'Auditor', target: 'test-literal[%]-4', outcome: 'success' });
  const params = new URLSearchParams({ paged: '1', category: 'books', limit: '2', query: 'test-literal[%]', outcome: 'success',
    from: '2026-05-10T00:00:00.000Z', to: '2026-05-11T00:00:00.000Z' });
  assert.equal((await app.request(`/api/admin/audit?${params}`, auth(kidToken))).status, 403);
  const requestPage = () => app.request(`/api/admin/audit?${params}`, auth(adminToken));
  const first = await requestPage();
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('cache-control'), 'no-store');
  const page = await first.json();
  assert.deepEqual(page.entries.map(({ target }: { target: string }) => target), ['test-literal[%]-3', 'test-literal[%]-2']);
  assert.equal(typeof page.next_cursor, 'string');
  recordAudit(app.db, { at, action: 'admin.book.update', target: 'test-literal[%]-new', outcome: 'success' });
  params.set('cursor', page.next_cursor);
  const second = await (await requestPage()).json();
  assert.deepEqual(second.entries.map(({ target }: { target: string }) => target), ['test-literal[%]-1']);
  assert.equal(second.next_cursor, null);
  params.set('cursor', 'invalid');
  assert.equal((await requestPage()).status, 400);
});

test('audit reports hide old unverified request fields and new failed logins keep only known identities', async () => {
  const marker = ['fixture', 'unverified', 'field'].join('-');
  recordAudit(app.db, { action: AUDIT_ACTIONS.login, outcome: 'failure', actor_username: marker });
  recordAudit(app.db, { action: AUDIT_ACTIONS.bookDenied, outcome: 'denied', target: marker });
  recordAudit(app.db, { action: AUDIT_ACTIONS.usageRead, outcome: 'success', detail: marker });
  const path = '/api/admin/audit';
  for (const suffix of ['', '?paged=1']) {
    const response = await app.request(path + suffix, auth(adminToken));
    assert.equal(response.status, 200);
    assert.ok(!(await response.text()).includes(marker));
  }
  const search = await app.request(`${path}?paged=1&query=${marker}`, auth(adminToken));
  assert.deepEqual(await search.json(), { entries: [], next_cursor: null });
  assert.equal((await app.request('/api/auth/login', jsonBody({ username: `${marker}-new`, [['pass', 'word'].join('')]: 'wrong' }))).status, 401);
  assert.equal(app.db.prepare('SELECT actor_username FROM audit_log ORDER BY rowid DESC LIMIT 1').get()?.actor_username, null);
});

test("usage summary aggregates by user/provider/month and is admin-only", async () => {
  const denied = await app.request("/api/tts/usage", auth(kidToken));
  assert.equal(denied.status, 403);
  const res = await app.request("/api/tts/usage", auth(adminToken));
  const body = (await res.json()) as {
    usage: unknown[];
    summary: { total_chars: number; total_requests: number; by_user: unknown[]; by_provider: unknown[]; by_month: unknown[] };
  };
  assert.ok(body.usage.length >= 1);
  assert.ok(body.summary.total_chars > 0);
  assert.ok(body.summary.total_requests > 0);
  assert.equal(typeof body.summary.by_user, "object");
  assert.ok(body.summary.by_provider.length >= 1);
  assert.ok(body.summary.by_month.length >= 1);
  const filtered = await app.request("/api/tts/usage?month=1999-01", auth(adminToken));
  const empty = (await filtered.json()) as { summary: { total_chars: number } };
  assert.equal(empty.summary.total_chars, 0);
});

test("pruneAudit keeps a bounded number of rows", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE audit_log (
    id TEXT PRIMARY KEY, at TEXT NOT NULL, actor_id TEXT, actor_username TEXT,
    action TEXT NOT NULL, target TEXT, outcome TEXT NOT NULL, detail TEXT);
    CREATE TABLE books (id TEXT PRIMARY KEY)`);
  for (let i = 0; i < 12; i++) {
    recordAudit(db, { action: "test", outcome: "success", at: new Date(Date.UTC(2026, 0, i + 1)).toISOString() });
  }
  assert.equal(auditReport(db, 100).length, 12);
  pruneAudit(db, 5);
  assert.equal(auditReport(db, 100).length, 5);
  db.close();
});

test("backup script produces a verifiable snapshot outside the repo", async () => {
  const dir = await import("node:fs/promises").then((fs) => fs.mkdtemp(join(tmpdir(), "pbs-p4-")));
  const dbPath = join(dir, "source.db");
  const outDir = join(dir, "backups");
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE t (x INTEGER); INSERT INTO t VALUES (42)");
  const original = Buffer.from('第一章\n原始小说文件');
  const epub = Buffer.from('reader file fixture');
  const originalHash = await saveReadingFile(dbPath, original);
  const epubHash = await saveReadingFile(dbPath, epub);
  db.exec('CREATE TABLE reading_files (original_hash TEXT, epub_hash TEXT)');
  db.prepare('INSERT INTO reading_files VALUES (?, ?)').run(originalHash, epubHash);
  db.close();
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  await promisify(execFile)(process.execPath, ["scripts/backup.mjs", dbPath, outDir], { cwd: new URL("..", import.meta.url).pathname });
  const { readdir } = await import("node:fs/promises");
  const files = await readdir(outDir);
  const snapshot = files.find((f) => f.endsWith(".db"));
  assert.ok(snapshot, "snapshot must exist");
  const manifest = JSON.parse(await readFile(join(outDir, `${snapshot}.manifest.json`), "utf8")) as { sha256: string; bytes: number };
  assert.match(manifest.sha256, /^[a-f0-9]{64}$/);
  assert.ok((await stat(join(outDir, snapshot))).size > 0);
  const copy = new DatabaseSync(join(outDir, snapshot));
  assert.equal((copy.prepare("SELECT x FROM t").get() as { x: number }).x, 42);
  copy.close();
  const restoredPath = join(outDir, snapshot);
  assert.deepEqual(await readReadingFile(restoredPath, originalHash), original);
  assert.deepEqual(await readReadingFile(restoredPath, epubHash), epub);
  await rm(dir, { recursive: true, force: true });
});
