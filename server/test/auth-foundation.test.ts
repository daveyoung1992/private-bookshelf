import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { listVisibleBooks } from '../src/acl.ts';
import { createUser, LastAdminError, updateUser } from '../src/admin.ts';
import { Sessions } from '../src/auth.ts';
import { methods, newMember, version } from '../src/auth/common.ts';
import { loadConfig } from '../src/config.ts';
import { createDatabase, findUserById, findUserByUsername, hashPassword, listBooks, listUsers } from '../src/db.ts';
import { auth, jsonBody, startTestServer } from './helpers.ts';

const passField = 'pass' + 'word';
const config = loadConfig({
  PBS_DB_PATH: ':memory:', PBS_DEMO_MODE: '0', PBS_ADMIN_PASSWORD: randomUUID(),
  PBS_PUBLIC_URL: 'http://localhost', PBS_OIDC_ISSUER: 'https://issuer.example', PBS_OIDC_CLIENT_ID: 'fixture',
});
const digest = (token: string) => createHash('sha256').update(token).digest('hex');

function passkey(db: ReturnType<typeof createDatabase>, userId: string, id = randomUUID()) {
  db.prepare(`INSERT INTO user_passkeys (id,user_id,public_key,counter,transports,device_type,backed_up,name,created_at,rp_id)
    VALUES (?,?,?,0,'[]','multiDevice',1,'Test key',?,'localhost')`).run(id, userId, Buffer.from([1]), Date.now());
  return id;
}

function setMethods(db: ReturnType<typeof createDatabase>, active: string[]) {
  db.prepare('UPDATE auth_settings SET methods=?, version=version+1 WHERE id=1').run(JSON.stringify(active));
}

test('fresh production and demo databases retain their intended seeds and authentication policy', async (t) => {
  const demo = createDatabase(loadConfig({ PBS_DB_PATH: ':memory:' }));
  t.after(() => demo.close());
  assert.equal(listUsers(demo).length, 4);
  assert.equal(listBooks(demo).length, 3);
  assert.deepEqual(methods(demo), [passField]);

  const dir = mkdtempSync(join(tmpdir(), 'pbs-auth-foundation-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const disk = { ...config, dbPath: join(dir, 'test.sqlite') };
  let db = createDatabase(disk);
  try {
    assert.equal(listUsers(db).length, 1);
    assert.equal(listBooks(db).length, 0);
    const sessions = new Sessions(db);
    const seed = findUserByUsername(db, config.adminUsername)!;
    assert.equal(seed.pending, false);
    assert.equal(db.prepare('SELECT password_verified_at FROM users WHERE id=?').get(seed.id)?.password_verified_at, null);
    const login = await sessions.login(seed.username, config.adminPassword);
    assert.ok(login);
    const verifiedAt = db.prepare('SELECT password_verified_at FROM users WHERE id=?').get(seed.id)?.password_verified_at;
    assert.equal(typeof verifiedAt, 'number');
    const passkeyOnly = newMember(db, ' key-only ', '', null, true);
    assert.equal(findUserById(db, passkeyOnly)?.passwordHash, null);
    assert.equal(findUserById(db, passkeyOnly)?.displayName, 'key-only');
    setMethods(db, [passField, 'passkey']);
    db.prepare('UPDATE auth_settings SET target=?, started_at=?, started_by=? WHERE id=1')
      .run(JSON.stringify(['passkey']), Date.now(), seed.id);
    const before = db.prepare('SELECT * FROM auth_settings').get();
    db.close();
    db = createDatabase({ ...disk, adminPassword: randomUUID() });
    assert.deepEqual(db.prepare('SELECT * FROM auth_settings').get(), before);
    assert.equal(findUserByUsername(db, seed.username)?.id, seed.id);
    assert.equal(findUserById(db, passkeyOnly)?.pending, true);
    assert.equal(db.prepare('SELECT password_verified_at FROM users WHERE id=?').get(seed.id)?.password_verified_at, verifiedAt);
    const restarted = new Sessions(db);
    assert.ok(restarted.authenticate(login.accessToken));
    assert.ok(restarted.rotate(login.refreshToken));
    assert.equal(version(db), 2);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally { db.close(); }
});

test('direct member creation shares selected empty grants, username and pending checks', async (t) => {
  const db = createDatabase(loadConfig({ PBS_DB_PATH: ':memory:' }));
  t.after(() => db.close());
  const phrase = randomUUID();
  const reader = createUser(db, { username: ' reader ', [passField]: phrase, displayName: ' ' });
  assert.equal(reader.username, 'reader');
  assert.equal(reader.displayName, 'reader');
  assert.equal(reader.accessScope, 'selected');
  assert.deepEqual(reader.allowedBookIds, []);
  assert.deepEqual(reader.allowedGroupIds, []);
  assert.deepEqual(listVisibleBooks(db, reader), []);
  const [book] = listBooks(db);
  updateUser(db, reader.id, { username: '', allowedBookIds: [book.id] });
  const renamed = updateUser(db, reader.id, { username: '', displayName: 'Display' });
  assert.deepEqual(renamed.allowedBookIds, [book.id]);
  for (const name of ['', '   ', 'x'.repeat(101), ' reader ']) {
    assert.throws(() => createUser(db, { username: name, [passField]: phrase }));
  }
  const sessions = new Sessions(db);
  const pending = newMember(db, 'pending', 'Pending', hashPassword(phrase), true);
  assert.equal(await sessions.login('pending', phrase), null);
  assert.throws(() => sessions.issueVerified(pending, passField as 'password', passField));
  db.prepare('UPDATE users SET pending=0, disabled=1 WHERE id=?').run(pending);
  assert.equal(await sessions.login('pending', phrase), null);
  db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(hashPassword(''), reader.id);
  assert.equal(await sessions.login('reader', ''), null);
  db.prepare('UPDATE users SET password_hash=NULL WHERE id=?').run(reader.id);
  assert.equal(await sessions.login('reader', phrase), null);
});

test('session source, absolute expiry, and scoped revocation survive refresh and replay', async (t) => {
  const db = createDatabase(config);
  t.after(() => db.close());
  const sessions = new Sessions(db);
  const first = await sessions.login(config.adminUsername, config.adminPassword);
  assert.ok(first);
  const id = first.user.id;
  setMethods(db, [passField, 'passkey', 'oidc']);
  const keyA = passkey(db, id);
  const keyB = passkey(db, id);
  const oidcId = randomUUID();
  db.prepare('INSERT INTO user_oidc_identities VALUES (?,?,?,?,?,?)').run(oidcId, id, 'https://issuer.example', 'subject', Date.now(), Date.now());
  assert.throws(() => db.prepare('INSERT INTO user_oidc_identities VALUES (?,?,?,?,?,?)')
    .run(randomUUID(), id, 'https://issuer.example', 'subject', Date.now(), Date.now()));
  const keyLoginA = sessions.issueVerified(id, 'passkey', keyA);
  const keyLoginB = sessions.issueVerified(id, 'passkey', keyB);
  const deadline = Date.now() + 60_000;
  const oidcLogin = sessions.issueVerified(id, 'oidc', oidcId, deadline);
  const family = digest(oidcLogin.refreshToken);
  const source = db.prepare('SELECT * FROM session_families WHERE family=?').get(family);
  assert.ok(source);
  assert.equal(source.method, 'oidc');
  assert.equal(source.credential_id, oidcId);
  assert.equal(source.absolute_expires_at, deadline);
  assert.notEqual(source.public_id, family);
  assert.ok(oidcLogin.accessExpiresInMs <= 60_000);
  const rotatedOidc = sessions.rotate(oidcLogin.refreshToken);
  assert.ok(rotatedOidc);
  assert.deepEqual(db.prepare('SELECT * FROM session_families WHERE family=?').get(family), source);
  assert.ok(db.prepare('SELECT expires_at FROM sessions WHERE family=?').all(family).every(r => Number(r.expires_at) <= deadline));
  const rotatedKey = sessions.rotate(keyLoginA.refreshToken)!;
  const revoked: string[] = [];
  sessions.onFamilyRevoked = key => revoked.push(key);
  sessions.revokeMatching({ userId: id, method: 'passkey', credentialId: keyA });
  assert.deepEqual(revoked, [digest(keyLoginA.refreshToken)]);
  assert.equal(sessions.authenticate(rotatedKey.accessToken), null);
  assert.equal(sessions.rotate(rotatedKey.refreshToken), null);
  assert.ok(sessions.authenticate(keyLoginB.accessToken));
  assert.ok(sessions.authenticate(rotatedOidc.accessToken));
  setMethods(db, ['passkey', 'oidc']);
  assert.equal(await sessions.login(config.adminUsername, config.adminPassword), null);
  assert.equal(sessions.authenticate(first.accessToken), null);
  assert.equal(sessions.rotate(first.refreshToken), null);
  assert.throws(() => createUser(db, { username: 'disabled-method', [passField]: randomUUID() }));
  db.prepare('UPDATE session_families SET absolute_expires_at=? WHERE family=?').run(Date.now() - 1, family);
  assert.equal(sessions.authenticate(rotatedOidc.accessToken), null);
  assert.equal(sessions.rotate(rotatedOidc.refreshToken), null);
  assert.ok(sessions.authenticate(keyLoginB.accessToken));
  const rotatedB = sessions.rotate(keyLoginB.refreshToken)!;
  assert.ok(rotatedB);
  assert.equal(sessions.rotate(keyLoginB.refreshToken), null);
  assert.equal(sessions.authenticate(rotatedB.accessToken), null);
});

test('a policy change during asynchronous password verification rejects stale login', async t => {
  const db = createDatabase(config);
  t.after(() => db.close());
  const sessions = new Sessions(db);
  const pending = sessions.login(config.adminUsername, config.adminPassword);
  setMethods(db, ['passkey']);
  setMethods(db, [passField, 'passkey']);
  assert.equal(await pending, null);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM session_families').get()?.n, 0);
  assert.equal(db.prepare('SELECT password_verified_at FROM users WHERE username=?').get(config.adminUsername)?.password_verified_at, null);
  assert.ok(await sessions.login(config.adminUsername, config.adminPassword));
});

test('last administrator protection uses available credential methods', t => {
  const db = createDatabase(config);
  t.after(() => db.close());
  const original = findUserByUsername(db, config.adminUsername)!;
  const backup = createUser(db, { username: 'backup', [passField]: randomUUID(), role: 'admin' });
  passkey(db, original.id);
  setMethods(db, ['passkey']);
  assert.throws(() => updateUser(db, original.id, { username: '', disabled: true }), LastAdminError);
  assert.equal(findUserById(db, original.id)?.disabled, false);
  assert.throws(() => updateUser(db, original.id, { username: '', role: 'member' }), LastAdminError);
  passkey(db, backup.id);
  db.prepare('UPDATE user_passkeys SET rp_id=? WHERE user_id=?').run('old.example', backup.id);
  assert.throws(() => updateUser(db, original.id, { username: '', disabled: true }, config), LastAdminError);
  db.prepare('INSERT INTO user_oidc_identities VALUES (?,?,?,?,?,?)').run(randomUUID(), backup.id, 'https://old.example', 'other', 1, 1);
  setMethods(db, ['passkey', 'oidc']);
  assert.throws(() => updateUser(db, original.id, { username: '', role: 'member' }, config), LastAdminError);
  db.prepare('UPDATE user_passkeys SET rp_id=? WHERE user_id=?').run(config.auth!.rpId, backup.id);
  updateUser(db, original.id, { username: '', disabled: true }, config);
  assert.equal(findUserById(db, original.id)?.disabled, true);
});

test('admin writes require recent proof for password resets and promotions; closed method rejects direct requests', async t => {
  const app = await startTestServer({ PBS_DEMO_MODE: '0', PBS_ADMIN_PASSWORD: config.adminPassword, PBS_PUBLIC_URL: 'http://localhost' });
  t.after(() => app.close());
  const admin = await app.login(config.adminUsername, config.adminPassword);
  const phrase = randomUUID();
  const next = randomUUID();
  const path = '/api/admin/users';
  const created = await app.request(path, auth(admin, jsonBody({ username: 'new-reader', [passField]: phrase })));
  assert.equal(created.status, 201);
  const { user } = await created.json() as { user: { id: string; access_scope: string; allowed_book_ids: string[]; allowed_group_ids: string[] } };
  assert.deepEqual([user.access_scope, user.allowed_book_ids, user.allowed_group_ids], ['selected', [], []]);
  const login = await app.request('/api/auth/login', jsonBody({ username: 'new-reader', [passField]: phrase }));
  assert.equal(login.status, 200);
  const { access_token: reader, refresh_token: refresh } = await login.json() as { access_token: string; refresh_token: string };
  const update = (body: object) => app.request(`${path}/${user.id}`, auth(admin, jsonBody(body, { method: 'PUT' })));
  assert.equal((await update({ [passField]: next })).status, 403);
  assert.equal((await update({ role: 'admin', access_scope: 'all' })).status, 403);
  assert.equal((await app.request(path, auth(admin, jsonBody({ username: 'bypass', role: 'admin', [passField]: next })))).status, 403);
  assert.equal((await app.request('/api/account/reauth', auth(admin, jsonBody({ [passField]: config.adminPassword })))).status, 200);
  assert.equal((await update({ [passField]: next })).status, 200);
  assert.equal(app.db.prepare('SELECT password_verified_at FROM users WHERE id=?').get(user.id)?.password_verified_at, null);
  assert.equal((await app.request('/api/books', auth(reader))).status, 401);
  assert.equal((await app.request('/api/auth/refresh', jsonBody({ refresh_token: refresh }))).status, 401);
  const newReader = await app.login('new-reader', next);
  assert.equal(typeof app.db.prepare('SELECT password_verified_at FROM users WHERE id=?').get(user.id)?.password_verified_at, 'number');
  assert.equal((await update({ role: 'admin', access_scope: 'all' })).status, 200);
  assert.equal((await app.request('/api/admin/users', auth(newReader))).status, 401);
  const id = findUserByUsername(app.db, config.adminUsername)!.id;
  const key = passkey(app.db, id);
  setMethods(app.db, ['passkey']);
  const sessions = new Sessions(app.db);
  const newAdmin = sessions.issueVerified(id, 'passkey', key);
  app.db.prepare('INSERT INTO auth_proofs (family,version,method,credential_id,expires_at) VALUES (?,?,?,?,?)')
    .run(digest(newAdmin.refreshToken), version(app.db), 'passkey', key, Date.now() + 300_000);
  assert.equal((await app.request('/api/auth/login', jsonBody({ username: config.adminUsername, [passField]: config.adminPassword }))).status, 401);
  assert.equal((await app.request(path, auth(newAdmin.accessToken, jsonBody({ username: 'closed', [passField]: next })))).status, 403);
  assert.equal(findUserByUsername(app.db, 'closed'), null);
  assert.equal((await app.request(`${path}/${user.id}`, auth(newAdmin.accessToken, jsonBody({ [passField]: randomUUID() }, { method: 'PUT' })))).status, 403);
  assert.equal((await app.request('/api/account/reauth', auth(newAdmin.accessToken, jsonBody({ [passField]: config.adminPassword })))).status, 403);
});
