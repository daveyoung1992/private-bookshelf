import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { Sessions } from "../src/auth.ts";
import { loadConfig } from "../src/config.ts";
import { createDatabase, hashPassword, verifyPassword } from "../src/db.ts";
import { clientIp, LoginGuard } from "../src/login-guard.ts";
import { jsonBody, startTestServer } from "./helpers.ts";

const config = loadConfig({ PBS_DB_PATH: ":memory:" });
const sourceA = "198.51.100.1";
const sourceB = "198.51.100.2";

test("verification is asynchronous and keeps the existing scrypt format", async () => {
  const passphrase = "local-verification-fixture";
  const stored = hashPassword(passphrase);
  const pending = verifyPassword(passphrase, stored);
  assert.ok(pending instanceof Promise);
  assert.equal(await pending, true);
  assert.equal(await verifyPassword("wrong", stored), false);
  for (const invalid of [undefined, "not-a-hash", "scrypt$salt$", "scrypt$salt$00", `scrypt$salt$${"z".repeat(128)}`]) {
    assert.equal(await verifyPassword(passphrase, invalid), false);
  }
});

test("unknown, disabled and malformed accounts yield during verification and cannot login", async (t) => {
  const db = createDatabase(config);
  t.after(() => db.close());
  const sessions = new Sessions(db);
  db.prepare("UPDATE users SET disabled = 1 WHERE username = 'kid'").run();
  db.prepare("UPDATE users SET password_hash = 'invalid' WHERE username = 'guest'").run();
  for (const [username, passphrase] of [["unknown", "wrong"], ["kid", "dev-password"], ["guest", "wrong"], ["admin", "wrong"]]) {
    const pending = sessions.login(username, passphrase);
    const yielded = Symbol("yielded");
    assert.equal(await Promise.race([pending, setImmediate(yielded)]), yielded);
    assert.equal(await pending, null);
  }
  const pending = Array.from({ length: 4 }, () => sessions.login(config.adminUsername, config.adminPassword));
  await setImmediate();
  for (const session of await Promise.all(pending)) {
    assert.ok(session && sessions.authenticate(session.accessToken));
  }
});

test("an account changed during verification cannot issue a stale session", async (t) => {
  const db = createDatabase(config);
  t.after(() => db.close());
  const sessions = new Sessions(db);
  const pending = sessions.login(config.adminUsername, config.adminPassword);
  const replacement = "replacement-fixture";
  db.prepare("UPDATE users SET password_hash = ? WHERE username = ?").run(hashPassword(replacement), config.adminUsername);
  assert.equal(await pending, null);
  const disabling = sessions.login(config.adminUsername, replacement);
  db.prepare("UPDATE users SET disabled = 1 WHERE username = ?").run(config.adminUsername);
  assert.equal(await disabling, null);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sessions").get()?.n, 0);
});

test("only explicit proxy peers can supply a canonical reader address", () => {
  const headers = { "x-real-ip": sourceA, "x-forwarded-for": `192.0.2.9, ${sourceB}` };
  assert.equal(clientIp("127.0.0.1", headers, []), "127.0.0.1");
  assert.equal(clientIp("172.18.0.3", headers, ["172.18.0.2"]), "172.18.0.3");
  assert.equal(clientIp("::ffff:172.18.0.2", headers, ["172.18.0.2"]), sourceA);
  assert.equal(clientIp("::1", { "x-forwarded-for": headers["x-forwarded-for"] }, ["::1"]), sourceB);
  assert.equal(clientIp("::1", { "x-forwarded-for": `${sourceA}, invalid` }, ["::1"]), "::1");
  assert.equal(clientIp("::1", { "x-real-ip": "2001:0DB8:0:0::1" }, ["::1"]), "2001:db8::1");
  assert.equal(clientIp(undefined, headers, ["::1"]), "unknown");
  assert.deepEqual(loadConfig({ PBS_TRUSTED_PROXIES: "172.18.0.2, 0:0:0:0:0:0:0:1, ::ffff:192.0.2.2" }).trustedProxies,
    ["172.18.0.2", "::1", "192.0.2.2"]);
  assert.deepEqual(loadConfig({}).trustedProxies, []);
  for (const invalid of ["*", "10.0.0.0/8", "proxy.example.org", "127.0.0.1:8787"]) {
    assert.throws(() => loadConfig({ PBS_TRUSTED_PROXIES: invalid }), /PBS_TRUSTED_PROXIES/);
  }
});

test("failure windows isolate pairs, clear on success and still limit spraying", async () => {
  let now = 0;
  const guard = new LoginGuard(() => now);
  const fail = async () => null;
  const succeed = async () => true;
  for (let i = 0; i < 4; i++) assert.deepEqual(await guard.attempt(sourceA, "admin", fail), { result: null });
  assert.deepEqual(await guard.attempt(sourceA, "admin", succeed), { result: true });
  for (let i = 0; i < 5; i++) assert.deepEqual(await guard.attempt(sourceA, "admin", fail), { result: null });
  assert.deepEqual(await guard.attempt(sourceA, "admin", succeed), { retryAfter: 300 });
  assert.deepEqual(await guard.attempt(sourceA, "Admin", succeed), { result: true });
  assert.deepEqual(await guard.attempt(sourceB, "admin", succeed), { result: true });
  assert.deepEqual(await guard.attempt(sourceA, "kid", succeed), { result: true });
  for (let i = 0; i < 21; i++) assert.deepEqual(await guard.attempt(sourceA, `user-${i}`, fail), { result: null });
  assert.deepEqual(await guard.attempt(sourceA, "kid", succeed), { retryAfter: 300 });
  assert.deepEqual(await guard.attempt(sourceB, "kid", succeed), { result: true });
  now += 299_001;
  assert.deepEqual(await guard.attempt(sourceA, "admin", succeed), { retryAfter: 1 });
  now += 999;
  assert.deepEqual(await guard.attempt(sourceA, "admin", succeed), { result: true });
});

test("rotating account names cannot evict the source failure limit", async () => {
  const guard = new LoginGuard();
  for (let i = 0; i < 30; i++) {
    assert.deepEqual(await guard.attempt(sourceA, `failed-${i}`, async () => null), { result: null });
  }
  for (let i = 0; i < 4200; i++) {
    assert.deepEqual(await guard.attempt(sourceB, `other-${i}`, async () => true), { result: true });
  }
  assert.ok("retryAfter" in await guard.attempt(sourceA, "new", async () => true));
});

test("pending verifications reserve pair and global capacity and release on errors", async () => {
  const guard = new LoginGuard();
  const hold = Promise.withResolvers<null>();
  const verify = () => hold.promise;
  const attempts = Array.from({ length: 5 }, () => guard.attempt(sourceA, "admin", verify));
  const unexpected = async () => { assert.fail("throttled attempt ran verification"); };
  assert.deepEqual(await guard.attempt(sourceA, "admin", unexpected), { retryAfter: 1 });
  for (let i = 0; i < 3; i++) attempts.push(guard.attempt(sourceB, `user-${i}`, verify));
  assert.deepEqual(await guard.attempt("198.51.100.3", "admin", unexpected), { retryAfter: 1 });
  hold.resolve(null);
  assert.deepEqual(await Promise.all(attempts), Array.from({ length: 8 }, () => ({ result: null })));
  assert.ok("retryAfter" in await guard.attempt(sourceA, "admin", unexpected));
  // Verification errors release reservations without claiming a credential failure.
  for (let i = 0; i < 10; i++) {
    await assert.rejects(guard.attempt(sourceB, "other", async () => { throw new Error("verification failed"); }), /verification failed/);
  }
  assert.deepEqual(await guard.attempt(sourceB, "other", async () => true), { result: true });
});

test("HTTP login isolates readers behind a trusted proxy and preserves audit history", async (t) => {
  const app = await startTestServer({ PBS_TRUSTED_PROXIES: "127.0.0.1" });
  t.after(() => app.close());
  app.db.prepare("INSERT INTO audit_log (id, at, action, outcome) VALUES (?, ?, ?, ?)")
    .run("old-login", "2020-01-01T00:00:00.000Z", "auth.login", "success");
  const asReader = (ip: string, username: string, password: string) => app.request("/api/auth/login",
    jsonBody({ username, password }, { headers: { "x-real-ip": ip } }));
  const fail = await asReader(sourceA, "unknown-fixture", "wrong");
  assert.equal(fail.status, 401);
  const failureBody = await fail.json();
  assert.deepEqual(failureBody, { error: 'invalid credentials', code: 'unauthorized' });
  const attempts = await Promise.all(Array.from({ length: 9 }, () => asReader(sourceA, "admin", "wrong")));
  assert.equal(attempts.filter((res) => res.status === 401).length, 5);
  assert.equal(attempts.filter((res) => res.status === 429).length, 4);
  for (const res of attempts.filter((res) => res.status === 401)) assert.deepEqual(await res.json(), failureBody);
  const blocked = await asReader(sourceA, "admin", app.config.adminPassword);
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers.get("retry-after")) > 0);
  assert.deepEqual(await blocked.json(), { error: 'too many login attempts', code: 'too_many_requests' });
  const failures = app.db.prepare("SELECT actor_id, actor_username, detail FROM audit_log WHERE action = 'auth.login' AND outcome = 'failure'").all();
  assert.equal(failures.length, 6);
  for (const row of failures) {
    assert.equal(row.actor_id, null);
    assert.equal(row.actor_username, null);
    assert.match(String(row.detail), /^attempted_username_sha256=[0-9a-f]{16}$/);
  }
  assert.ok(app.db.prepare("SELECT id FROM audit_log WHERE id = 'old-login'").get());
  assert.equal((await asReader(sourceB, "admin", app.config.adminPassword)).status, 200);
  assert.equal((await asReader(sourceA, "kid", "dev-password")).status, 200);
  assert.equal((await asReader(sourceA, "admin", app.config.adminPassword)).status, 429);
});

test("HTTP direct clients cannot evade failure limits with forged headers", async (t) => {
  const app = await startTestServer();
  t.after(() => app.close());
  for (let i = 0; i < 6; i++) {
    const address = `198.51.100.${i + 1}`;
    const response = await app.request("/api/auth/login", jsonBody({ username: "admin", password: "wrong" }, {
      headers: { "x-real-ip": address, "x-forwarded-for": address },
    }));
    assert.equal(response.status, i < 5 ? 401 : 429);
  }
});
