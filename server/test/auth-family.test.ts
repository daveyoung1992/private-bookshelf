import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";
import { Sessions, revokeUserSessions } from "../src/auth.ts";
import { loadConfig } from "../src/config.ts";
import { createDatabase, findUserByUsername } from "../src/db.ts";

const config = loadConfig({ PBS_DB_PATH: ":memory:", PBS_TTS_PROVIDER: "mock" });

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function setup(t: { after: (fn: () => void) => void }) {
  const db = createDatabase(config);
  t.after(() => db.close());
  return db;
}

function adminLogin(sessions: Sessions) {
  const issued = sessions.login(config.adminUsername, config.adminPassword);
  assert.ok(issued);
  return issued;
}

function familyRows(db: ReturnType<typeof createDatabase>, family: string) {
  return {
    sessions: (db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE family = ?").get(family) as { n: number }).n,
    consumed: (db.prepare("SELECT COUNT(*) AS n FROM session_consumed_refresh WHERE family = ?").get(family) as { n: number }).n,
    media: (db.prepare("SELECT COUNT(*) AS n FROM session_media_families WHERE family = ?").get(family) as { n: number }).n,
  };
}

test("new logins persist consumed refresh hashes without plaintext tokens", (t) => {
  const db = setup(t);
  const sessions = new Sessions(db);
  const first = adminLogin(sessions);
  const firstMedia = sessions.authenticateMedia(first.accessToken);
  assert.ok(firstMedia);
  assert.equal(firstMedia.user.id, sessions.authenticate(first.accessToken)?.id);
  assert.match(firstMedia.family, /^[a-f0-9]{64}$/);
  assert.equal(sessions.authenticateMedia(undefined), null);
  assert.equal(sessions.authenticateMedia("not-a-token"), null);
  assert.equal(sessions.authenticateMedia(first.refreshToken), null);
  assert.equal(sessions.authenticate(first.refreshToken), null);

  const second = sessions.rotate(first.refreshToken);
  assert.ok(second);
  const third = sessions.rotate(second.refreshToken);
  assert.ok(third);
  assert.equal(sessions.authenticateMedia(third.accessToken)?.family, firstMedia.family);
  assert.equal(sessions.authenticateMedia(first.accessToken)?.family, firstMedia.family);

  const consumed = db.prepare(`SELECT token_hash, family, user_id FROM session_consumed_refresh
    ORDER BY consumed_at, token_hash`).all() as Array<{ token_hash: string; family: string; user_id: string }>;
  assert.equal(consumed.length, 2);
  assert.deepEqual(new Set(consumed.map((row) => row.token_hash)), new Set([
    sha256(first.refreshToken), sha256(second.refreshToken),
  ]));
  for (const row of consumed) {
    assert.equal(row.family, firstMedia.family);
    assert.equal(row.user_id, firstMedia.user.id);
  }
  assert.equal(familyRows(db, firstMedia.family).media, 1);

  const dump = JSON.stringify({
    sessions: db.prepare("SELECT token_hash, rotated_from, family FROM sessions").all(),
    consumed: db.prepare("SELECT token_hash, family, user_id FROM session_consumed_refresh").all(),
    mediaFamilies: db.prepare("SELECT family, user_id FROM session_media_families").all(),
  });
  for (const token of [first.accessToken, first.refreshToken, second.accessToken, second.refreshToken,
    third.accessToken, third.refreshToken]) {
    assert.ok(!dump.includes(token), "plaintext token must never be stored");
  }
});

test("replaying the earliest refresh token after multiple rotations revokes its family only", (t) => {
  const db = setup(t);
  const sessions = new Sessions(db);
  const first = adminLogin(sessions);
  const rotatedOnce = sessions.rotate(first.refreshToken)!;
  const rotatedTwice = sessions.rotate(rotatedOnce.refreshToken)!;
  const firstFamily = sessions.authenticateMedia(rotatedTwice.accessToken)!.family;

  const independent = adminLogin(sessions);
  const independentRotated = sessions.rotate(independent.refreshToken)!;
  const independentFamily = sessions.authenticateMedia(independentRotated.accessToken)!.family;
  assert.notEqual(independentFamily, firstFamily);

  const revoked: string[] = [];
  sessions.onFamilyRevoked = (family) => revoked.push(family);

  assert.equal(sessions.rotate(first.refreshToken), null);
  assert.deepEqual(revoked, [firstFamily]);
  assert.equal(sessions.authenticate(rotatedTwice.accessToken), null);
  assert.equal(sessions.authenticateMedia(rotatedTwice.accessToken), null);
  assert.equal(sessions.authenticate(rotatedOnce.accessToken), null);
  assert.equal(sessions.rotate(rotatedTwice.refreshToken), null);
  assert.deepEqual(familyRows(db, firstFamily), { sessions: 0, consumed: 0, media: 0 });

  // A repeat replay is already revoked and must not fire the callback again.
  assert.equal(sessions.rotate(first.refreshToken), null);
  assert.deepEqual(revoked, [firstFamily]);

  assert.ok(sessions.authenticate(independentRotated.accessToken));
  assert.equal(sessions.authenticateMedia(independentRotated.accessToken)?.family, independentFamily);
  const nextIndependent = sessions.rotate(independentRotated.refreshToken);
  assert.ok(nextIndependent);
  assert.equal(sessions.authenticateMedia(nextIndependent.accessToken)?.family, independentFamily);
  assert.equal(familyRows(db, independentFamily).media, 1);
});

test("logout revokes the whole family, including all rotated successors, atomically", (t) => {
  const db = setup(t);
  const sessions = new Sessions(db);
  const first = adminLogin(sessions);
  const rotatedOnce = sessions.rotate(first.refreshToken)!;
  const rotatedTwice = sessions.rotate(rotatedOnce.refreshToken)!;
  const family = sessions.authenticateMedia(rotatedTwice.accessToken)!.family;

  const independent = adminLogin(sessions);
  const independentFamily = sessions.authenticateMedia(independent.accessToken)!.family;
  assert.notEqual(independentFamily, family);

  const revoked: string[] = [];
  let rowsGoneDuringCallback = false;
  sessions.onFamilyRevoked = (revokedFamily) => {
    revoked.push(revokedFamily);
    if (revokedFamily === family) {
      rowsGoneDuringCallback = familyRows(db, revokedFamily).sessions === 0;
    }
  };

  sessions.logout(first.accessToken);
  assert.deepEqual(revoked, [family]);
  assert.equal(rowsGoneDuringCallback, true, "callback runs after deletes inside the revocation transaction");
  assert.equal(sessions.authenticate(first.accessToken), null);
  assert.equal(sessions.authenticate(rotatedTwice.accessToken), null);
  assert.equal(sessions.authenticateMedia(rotatedTwice.accessToken), null);
  assert.equal(sessions.rotate(rotatedTwice.refreshToken), null);
  assert.deepEqual(familyRows(db, family), { sessions: 0, consumed: 0, media: 0 });

  // Invalid logout tokens and the other login are untouched.
  sessions.logout("not-a-token");
  sessions.logout(undefined);
  assert.deepEqual(revoked, [family]);
  assert.ok(sessions.authenticate(independent.accessToken));
  assert.equal(sessions.authenticateMedia(independent.accessToken)?.family, independentFamily);
  assert.equal(familyRows(db, independentFamily).sessions, 2);
});

test("onFamilyRevoked failures roll back logout and replay revocation", (t) => {
  const db = setup(t);
  const sessions = new Sessions(db);
  const first = adminLogin(sessions);
  const second = sessions.rotate(first.refreshToken)!;
  const family = sessions.authenticateMedia(second.accessToken)!.family;

  sessions.onFamilyRevoked = () => {
    throw new Error("media cleanup failed");
  };
  assert.throws(() => sessions.logout(second.accessToken), /media cleanup failed/);
  assert.equal(sessions.authenticateMedia(second.accessToken)?.family, family);
  assert.ok(familyRows(db, family).sessions > 0);
  assert.equal(familyRows(db, family).media, 1);

  const third = sessions.rotate(second.refreshToken);
  assert.ok(third);
  assert.throws(() => sessions.rotate(first.refreshToken), /media cleanup failed/);
  assert.equal(sessions.authenticateMedia(third.accessToken)?.family, family);
  assert.equal(sessions.rotate(third.refreshToken)?.accessToken !== undefined, true);

  const revoked: string[] = [];
  sessions.onFamilyRevoked = (revokedFamily) => revoked.push(revokedFamily);
  assert.equal(sessions.rotate(first.refreshToken), null);
  assert.deepEqual(revoked, [family]);
  assert.equal(sessions.authenticateMedia(third.accessToken), null);
});

test("prune cleans expired families and consumed rows while keeping active logins usable", (t) => {
  const db = setup(t);
  const sessions = new Sessions(db);
  const expired = adminLogin(sessions);
  const expiredNext = sessions.rotate(expired.refreshToken)!;
  const expiredFamily = sessions.authenticateMedia(expiredNext.accessToken)!.family;

  const active = adminLogin(sessions);
  const activeNext = sessions.rotate(active.refreshToken)!;
  const activeFamily = sessions.authenticateMedia(activeNext.accessToken)!.family;
  assert.notEqual(activeFamily, expiredFamily);

  const revoked: string[] = [];
  sessions.onFamilyRevoked = (family) => revoked.push(family);
  const past = Date.now() - 1000;
  db.prepare("UPDATE sessions SET expires_at = ? WHERE family = ?").run(past, expiredFamily);
  db.prepare("UPDATE session_consumed_refresh SET expires_at = ? WHERE family = ?").run(past, expiredFamily);

  assert.ok(sessions.prune() > 0);
  assert.deepEqual(revoked, [expiredFamily]);
  assert.deepEqual(familyRows(db, expiredFamily), { sessions: 0, consumed: 0, media: 0 });
  assert.equal(sessions.authenticateMedia(expiredNext.accessToken), null);
  assert.equal(sessions.rotate(expiredNext.refreshToken), null);

  assert.equal(sessions.authenticateMedia(activeNext.accessToken)?.family, activeFamily);
  assert.equal(sessions.authenticateMedia(active.accessToken)?.family, activeFamily);

  // Expired consumed rows are cleaned even while the family still authenticates.
  db.prepare("UPDATE session_consumed_refresh SET expires_at = ? WHERE family = ?").run(past, activeFamily);
  assert.ok(sessions.prune() >= 0);
  assert.equal(familyRows(db, activeFamily).consumed, 0);
  assert.equal(sessions.authenticateMedia(activeNext.accessToken)?.family, activeFamily);

  const future = Date.now() + 8 * 24 * 60 * 60 * 1000;
  assert.ok(sessions.prune(future) > 0);
  assert.ok(revoked.includes(activeFamily));
  assert.deepEqual(familyRows(db, activeFamily), { sessions: 0, consumed: 0, media: 0 });
  assert.equal(sessions.authenticate(activeNext.accessToken), null);
  assert.equal(sessions.authenticateMedia(activeNext.accessToken), null);
});

test("historical families keep old authentication but never gain media capability", (t) => {
  const db = setup(t);
  const admin = findUserByUsername(db, config.adminUsername)!;
  const now = Date.now();
  const timestamp = new Date(now).toISOString();
  const insertSession = db.prepare(`INSERT INTO sessions
    (token_hash, user_id, kind, expires_at, created_at, rotated_from, family)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);

  const legacyAccess = randomBytes(32).toString("base64url");
  const legacyRefresh = randomBytes(32).toString("base64url");
  const legacyFamily = sha256(legacyRefresh);
  insertSession.run(sha256(legacyAccess), admin.id, "access", now + 60_000, timestamp, null, legacyFamily);
  insertSession.run(sha256(legacyRefresh), admin.id, "refresh", now + 60_000, timestamp, null, legacyFamily);

  const oldConsumed = randomBytes(32).toString("base64url");
  const oneHopAccess = randomBytes(32).toString("base64url");
  const oneHopRefresh = randomBytes(32).toString("base64url");
  const oneHopFamily = sha256(oneHopRefresh);
  insertSession.run(sha256(oneHopAccess), admin.id, "access", now + 60_000, timestamp, null, oneHopFamily);
  insertSession.run(sha256(oneHopRefresh), admin.id, "refresh", now + 60_000, timestamp, sha256(oldConsumed), oneHopFamily);

  const sessions = new Sessions(db);
  assert.equal(sessions.authenticate(legacyAccess)?.id, admin.id);
  assert.equal(sessions.authenticateMedia(legacyAccess), null);
  assert.equal(sessions.authenticate(oneHopAccess)?.id, admin.id);
  assert.equal(sessions.authenticateMedia(oneHopAccess), null);
  assert.equal(familyRows(db, legacyFamily).media, 0);

  const rotated = sessions.rotate(legacyRefresh);
  assert.ok(rotated);
  assert.equal(sessions.authenticate(rotated.accessToken)?.id, admin.id);
  assert.equal(sessions.authenticateMedia(rotated.accessToken), null, "rotation cannot upgrade a legacy family");
  assert.equal(sessions.authenticateMedia(legacyAccess), null);
  assert.equal(familyRows(db, legacyFamily).media, 0);
  assert.equal(familyRows(db, legacyFamily).consumed, 1);

  const fresh = adminLogin(sessions);
  const freshMedia = sessions.authenticateMedia(fresh.accessToken);
  assert.ok(freshMedia);
  assert.equal(freshMedia.user.id, admin.id);
  assert.notEqual(freshMedia.family, legacyFamily);

  const revoked: string[] = [];
  sessions.onFamilyRevoked = (family) => revoked.push(family);
  assert.equal(sessions.rotate(legacyRefresh), null);
  assert.ok(revoked.includes(legacyFamily));
  assert.equal(sessions.authenticateMedia(rotated.accessToken), null);
  assert.equal(sessions.authenticateMedia(fresh.accessToken)?.family, freshMedia.family);

  // A pre-upgrade single-hop chain can still be revoked via rotated_from.
  assert.equal(sessions.rotate(oldConsumed), null);
  assert.ok(revoked.includes(oneHopFamily));
  assert.equal(sessions.authenticate(oneHopAccess), null);
  assert.equal(sessions.authenticateMedia(fresh.accessToken)?.family, freshMedia.family);
});

test("account-wide revocation deletes every family and invokes the callback", (t) => {
  const db = setup(t);
  const sessions = new Sessions(db);
  const first = adminLogin(sessions);
  const firstNext = sessions.rotate(first.refreshToken)!;
  const second = adminLogin(sessions);
  const firstFamily = sessions.authenticateMedia(firstNext.accessToken)!.family;
  const secondFamily = sessions.authenticateMedia(second.accessToken)!.family;
  assert.notEqual(firstFamily, secondFamily);

  const revoked: string[] = [];
  sessions.onFamilyRevoked = (family) => revoked.push(family);
  const user = sessions.authenticate(firstNext.accessToken)!;
  revokeUserSessions(db, user.id);

  assert.deepEqual(new Set(revoked), new Set([firstFamily, secondFamily]));
  assert.deepEqual(familyRows(db, firstFamily), { sessions: 0, consumed: 0, media: 0 });
  assert.deepEqual(familyRows(db, secondFamily), { sessions: 0, consumed: 0, media: 0 });
  assert.equal(sessions.authenticate(firstNext.accessToken), null);
  assert.equal(sessions.authenticateMedia(second.accessToken), null);
  assert.equal(sessions.rotate(firstNext.refreshToken), null);
});
