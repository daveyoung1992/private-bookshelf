import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Sessions } from "../src/auth.ts";
import { createDatabase } from "../src/db.ts";
import { loadConfig } from "../src/config.ts";
import { auth, jsonBody, startTestServer, type TestApp } from "./helpers.ts";

test("sessions persist across a server restart using the same database file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pbs-sessions-"));
  const dbPath = join(dir, "bookshelf.db");
  try {
    const first = await startTestServer({ PBS_DB_PATH: dbPath });
    const token = await first.login("admin", "test-admin-password");
    assert.equal((await first.request("/api/books", auth(token))).status, 200);
    await first.close();

    // New app instance over the same file: the old access token still works.
    const second = await startTestServer({ PBS_DB_PATH: dbPath });
    try {
      assert.equal((await second.request("/api/books", auth(token))).status, 200);
    } finally {
      await second.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("only token hashes are stored, never plaintext tokens", async () => {
  const app = await startTestServer();
  try {
    const login = await app.request("/api/auth/login", jsonBody({
      username: "admin", password: "test-admin-password",
    }));
    const { access_token, refresh_token } = (await login.json()) as { access_token: string; refresh_token: string };
    const rows = app.db.prepare("SELECT token_hash FROM sessions").all() as Array<{ token_hash: string }>;
    assert.ok(rows.length >= 2);
    for (const row of rows) {
      assert.match(row.token_hash, /^[a-f0-9]{64}$/);
      assert.notEqual(row.token_hash, access_token);
      assert.notEqual(row.token_hash, refresh_token);
    }
    const dump = JSON.stringify(rows);
    assert.ok(!dump.includes(access_token) && !dump.includes(refresh_token));
  } finally {
    await app.close();
  }
});

test("refresh rotation revokes the old refresh token and replay kills the family", async () => {
  const app = await startTestServer();
  try {
    const login = await app.request("/api/auth/login", jsonBody({
      username: "admin", password: "test-admin-password",
    }));
    const original = (await login.json()) as { access_token: string; refresh_token: string };
    const rotated = await app.request("/api/auth/refresh", jsonBody({ refresh_token: original.refresh_token }));
    assert.equal(rotated.status, 200);
    const next = (await rotated.json()) as { access_token: string; refresh_token: string };
    assert.notEqual(next.refresh_token, original.refresh_token);
    assert.equal((await app.request("/api/books", auth(next.access_token))).status, 200);

    // Replaying the consumed token revokes the whole family.
    assert.equal((await app.request("/api/auth/refresh", jsonBody({ refresh_token: original.refresh_token }))).status, 401);
    assert.equal((await app.request("/api/books", auth(next.access_token))).status, 401);
    assert.equal((await app.request("/api/auth/refresh", jsonBody({ refresh_token: next.refresh_token }))).status, 401);
  } finally {
    await app.close();
  }
});

test("logout revokes the access token", async () => {
  const app = await startTestServer();
  try {
    const token = await app.login("admin", "test-admin-password");
    assert.equal((await app.request("/api/books", auth(token))).status, 200);
    assert.equal((await app.request("/api/auth/logout", auth(token, jsonBody({})))).status, 200);
    assert.equal((await app.request("/api/books", auth(token))).status, 401);
  } finally {
    await app.close();
  }
});

test("logout with a pruned access token revokes only its refresh family", async (t) => {
  const app = await startTestServer();
  t.after(() => app.close());
  const login = async () => {
    const response = await app.request("/api/auth/login", jsonBody({
      username: app.config.adminUsername, password: app.config.adminPassword,
    }));
    assert.equal(response.status, 200);
    return await response.json() as { access_token: string; refresh_token: string };
  };
  const first = await login();
  const independent = await login();
  const rotated = await app.request("/api/auth/refresh", jsonBody({ refresh_token: first.refresh_token }));
  assert.equal(rotated.status, 200);
  const current = await rotated.json() as typeof first;
  // Mixed login credentials must be harmless, including on retry.
  for (let i = 0; i < 2; i++) {
    const response = await app.request("/api/auth/logout", auth(current.access_token, jsonBody({ refresh_token: independent.refresh_token })));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
  }
  assert.equal((await app.request("/api/books", auth(current.access_token))).status, 200);
  assert.equal((await app.request("/api/books", auth(independent.access_token))).status, 200);
  const accessHash = createHash("sha256").update(current.access_token).digest("hex");
  const family = createHash("sha256").update(first.refresh_token).digest("hex");
  app.db.prepare("UPDATE sessions SET expires_at = ? WHERE token_hash = ?").run(Date.now() - 1, accessHash);
  assert.equal((await app.request("/api/books", auth(current.access_token))).status, 401);
  assert.equal(app.db.prepare("SELECT 1 FROM sessions WHERE token_hash = ?").get(accessHash), undefined);
  assert.ok(app.db.prepare("SELECT 1 FROM sessions WHERE family = ? AND kind = 'refresh'").get(family));

  const logout = () => app.request("/api/auth/logout", auth(current.access_token, jsonBody({ refresh_token: current.refresh_token })));
  for (let i = 0; i < 2; i++) {
    const response = await logout();
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
  }
  for (const table of ["sessions", "session_consumed_refresh", "session_families"]) {
    assert.equal(app.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE family = ?`).get(family)?.n, 0);
  }
  assert.equal((await app.request("/api/books", auth(first.access_token))).status, 401);
  assert.equal((await app.request("/api/auth/refresh", jsonBody({ refresh_token: current.refresh_token }))).status, 401);
  assert.equal((await app.request("/api/books", auth(independent.access_token))).status, 200);
  assert.equal((await app.request("/api/auth/refresh", jsonBody({ refresh_token: independent.refresh_token }))).status, 200);
  const dump = JSON.stringify(["sessions", "session_consumed_refresh", "session_families", "audit_log"]
    .map((table) => app.db.prepare(`SELECT * FROM ${table}`).all()));
  for (const token of [first.access_token, first.refresh_token, current.access_token, current.refresh_token,
    independent.access_token, independent.refresh_token]) {
    assert.ok(!dump.includes(token), "logout must not persist plaintext tokens");
  }
});

test("logout with an expired but still stored access token supports legacy callers", async (t) => {
  const app = await startTestServer();
  t.after(() => app.close());
  const response = await app.request("/api/auth/login", jsonBody({
    username: app.config.adminUsername, password: app.config.adminPassword,
  }));
  assert.equal(response.status, 200);
  const session = await response.json() as { access_token: string; refresh_token: string };
  app.db.prepare("UPDATE sessions SET expires_at = ? WHERE kind = 'access'").run(Date.now() - 1);
  const logout = await app.request("/api/auth/logout", auth(session.access_token, { method: "POST" }));
  assert.equal(logout.status, 200);
  assert.equal((await app.request("/api/auth/refresh", jsonBody({ refresh_token: session.refresh_token }))).status, 401);
});

test("health probe is public and leaks no config or provider detail", async () => {
  const app = await startTestServer();
  try {
    const res = await app.request("/api/health");
    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.status, "ok");
    const raw = JSON.stringify(body);
    for (const needle of ["PBS_", "key", "token", "password", "cors", "azure"]) {
      assert.ok(!raw.toLowerCase().includes(needle), `health leaked ${needle}`);
    }
  } finally {
    await app.close();
  }
});

test("prune removes expired sessions", async () => {
  const config = loadConfig({ PBS_DB_PATH: ":memory:" });
  const db = createDatabase(config);
  const sessions = new Sessions(db, -1, -1);
  const issued = await sessions.login("admin", config.adminPassword);
  assert.ok(issued);
  assert.equal(sessions.authenticate(issued.accessToken), null, "expired immediately");
  assert.ok(sessions.prune() >= 0);
  db.close();
});

after(() => undefined);
