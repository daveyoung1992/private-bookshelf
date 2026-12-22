import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { isoCBOR } from '@simplewebauthn/server/helpers';
import { Sessions } from '../src/auth.ts';
import { atomic, ensureCommon, newMember, reauth } from '../src/auth/common.ts';
import { passkeyRoute, registrationOptions, storePasskey, verifyRegistration } from '../src/auth/passkeys.ts';
import { loadConfig } from '../src/config.ts';
import { createDatabase } from '../src/db.ts';
import type { Ctx } from '../src/routes/context.ts';
import { auth, jsonBody, startTestServer } from './helpers.ts';

const rpId = 'shelf.example';
const origin = `https://${rpId}`;
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest();
const encode = (value: Uint8Array) => Buffer.from(value).toString('base64url');
type Options = { challenge: string; user: { id: string } };
type Overrides = { origin?: string; rpId?: string; type?: string; flags?: number; counter?: number;
  crossOrigin?: boolean; challenge?: string; handle?: string };

// A local ES256 authenticator. Exercise the real verifier, including RP hash, flags, COSE key and signature.
function authenticator() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const { x, y } = publicKey.export({ format: 'jwk' });
  const cose = isoCBOR.encode(new Map<number, number | Uint8Array>([
    [1, 2], [3, -7], [-1, 1], [-2, Buffer.from(x!, 'base64url')], [-3, Buffer.from(y!, 'base64url')],
  ]));
  const raw = randomBytes(32);
  const id = encode(raw);
  const base = { id, rawId: id, type: 'public-key', clientExtensionResults: {} };
  let handle: string;
  function data(options: Options, type: string, flags: number, overrides: Overrides) {
    const client = Buffer.from(JSON.stringify({ type: overrides.type ?? type, origin: overrides.origin ?? origin,
      challenge: overrides.challenge ?? options.challenge, crossOrigin: overrides.crossOrigin ?? false }));
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(overrides.counter ?? 0);
    const auth = Buffer.concat([hash(overrides.rpId ?? rpId), Buffer.of(overrides.flags ?? flags), counter]);
    return { client, auth };
  }
  return {
    id,
    register(options: Options, overrides: Overrides = {}) {
      handle = options.user.id;
      const { client, auth } = data(options, 'webauthn.create', 0x4d, overrides);
      const authData = Buffer.concat([auth, Buffer.alloc(16), Buffer.of(0, raw.length), raw, cose]);
      const attestationObject = isoCBOR.encode(new Map<string, string | Uint8Array | Map<never, never>>([
        ['fmt', 'none'], ['attStmt', new Map<never, never>()], ['authData', authData],
      ]));
      return { ...base, response: { clientDataJSON: encode(client), attestationObject: encode(attestationObject),
        transports: ['internal'] }, clientExtensionResults: { credProps: { rk: true } } };
    },
    assert(options: Options, overrides: Overrides = {}) {
      const { client, auth } = data(options, 'webauthn.get', 0x1d, overrides);
      const signature = sign('sha256', Buffer.concat([auth, hash(client)]), privateKey);
      return { ...base, response: { clientDataJSON: encode(client), authenticatorData: encode(auth),
        signature: encode(signature), userHandle: overrides.handle ?? handle } };
    },
  };
}

async function setup(t: TestContext) {
  const config = loadConfig({ PBS_DB_PATH: ':memory:', PBS_PUBLIC_URL: origin,
    PBS_OIDC_ISSUER: 'https://issuer.example', PBS_OIDC_CLIENT_ID: 'test' });
  const db = createDatabase(config);
  t.after(() => db.close());
  const sessions = new Sessions(db);
  ensureCommon(db);
  const admin = (await sessions.login(config.adminUsername, config.adminPassword))!;
  const token = admin.accessToken;
  function policy(...methods: string[]) {
    db.prepare('UPDATE auth_settings SET methods=?,version=version+1').run(JSON.stringify(methods));
  }
  policy('password', 'passkey');
  function context(access?: string): Ctx {
    return { config, db, sessions, user: sessions.authenticate(access),
      req: { headers: { authorization: access && `Bearer ${access}` } } } as Ctx;
  }
  function recent(access = token) { reauth(context(access), 'password', 'password'); }
  async function run(action: string, body: object, access?: string) {
    let payload = '';
    const res = { writeHead(status: number) { assert.equal(status, 200); }, end(data: string) { payload = data; } };
    await passkeyRoute({ ...context(access), res, body } as Ctx, action);
    return JSON.parse(payload);
  }
  const options = (purpose: string, access?: string) => run('options', { purpose }, access);
  const verify = (transaction: string, response: unknown, access?: string) => run('verify', { transaction, response }, access);
  async function add(access = token) {
    const key = authenticator();
    const start = await options('register', access);
    assert.deepEqual(await verify(start.transaction, key.register(start.options), access), { ok: true });
    return key;
  }
  async function login(key: ReturnType<typeof authenticator>, overrides?: Overrides, access?: string) {
    const start = await options(access ? 'reauth' : 'login', access);
    assert.equal(start.options.userVerification, 'required');
    assert.equal(start.options.rpId, rpId);
    assert.equal(start.options.allowCredentials?.length ?? 0, 0);
    return verify(start.transaction, key.assert(start.options, overrides), access);
  }
  function oidcSession(userId = admin.user.id) {
    db.prepare(`INSERT INTO user_oidc_identities(id,user_id,issuer,subject,created_at,last_used_at)
      VALUES(?,?,?,?,1,1)`).run(userId, userId, config.auth!.issuer, userId);
    return sessions.issueVerified(userId, 'oidc', userId).accessToken;
  }
  return { config, db, sessions, admin, token, policy, context, recent, run, options, verify, add, login, oidcSession };
}

test('registration binds a stable handle, username, family and recent proof, and never verifies a key by registering it', async t => {
  const { config, db, sessions, token, recent, options, verify, run, login } = await setup(t);
  await assert.rejects(options('register'), { status: 401 });
  await assert.rejects(options('register', token), { status: 403 });
  await assert.rejects(options('unknown'), { status: 400 });
  recent();
  const cancelled = await options('register', token);
  const start = await options('register', token);
  assert.notEqual(start.options.challenge, cancelled.options.challenge);
  assert.equal(start.options.user.id, cancelled.options.user.id);
  assert.equal(start.options.user.name, config.adminUsername);
  assert.equal(start.options.rp.id, rpId);
  assert.equal(start.options.attestation, 'none');
  assert.equal(start.options.authenticatorSelection.residentKey, 'required');
  assert.equal(start.options.authenticatorSelection.userVerification, 'required');
  const key = authenticator();
  const response = key.register(start.options);
  const other = (await sessions.login(config.adminUsername, config.adminPassword))!;
  recent(other.accessToken);
  await assert.rejects(verify(start.transaction, response, other.accessToken), { status: 401 });
  await assert.rejects(verify(start.transaction, response, token), { status: 400 });
  db.exec('DELETE FROM auth_proofs');
  await assert.rejects(verify(cancelled.transaction, key.register(cancelled.options), token), { status: 403 });
  assert.equal(db.prepare('SELECT 1 FROM user_passkeys').get(), undefined);
  recent();
  const retry = await options('register', token);
  await run('verify', { transaction: retry.transaction, response: key.register(retry.options), name: ' Laptop ' }, token);
  const row = db.prepare('SELECT * FROM user_passkeys').get()!;
  assert.equal(row.name, 'Laptop');
  assert.equal(row.last_used_at, null);
  assert.equal(row.rp_id, rpId);
  assert.equal(row.device_type, 'multiDevice');
  assert.deepEqual(JSON.parse(String(row.transports)), ['internal']);
  await assert.rejects(options('register', token), { status: 403 });
  await login(key, {}, token);
  const duplicate = await options('register', token);
  assert.equal(duplicate.options.excludeCredentials[0].id, key.id);
  await assert.rejects(verify(duplicate.transaction, key.register(duplicate.options), token), { status: 409 });
  assert.equal(db.prepare('SELECT name FROM user_passkeys').get()?.name, 'Laptop');
});

test('rejects wrong origin, embedding, RP, UV, presence, type, challenge, credential ID and non-resident registration', async t => {
  const { recent, token, options, verify, db } = await setup(t);
  recent();
  const key = authenticator();
  for (const override of [{ origin: `${origin}:8443` }, { crossOrigin: true }, { rpId: 'example' },
    { flags: 0x49 }, { flags: 0x4c }, { type: 'webauthn.get' }, { challenge: 'wrong' }]) {
    const start = await options('register', token);
    await assert.rejects(verify(start.transaction, key.register(start.options, override), token), { status: 401 });
    await assert.rejects(verify(start.transaction, key.register(start.options), token), { status: 400 });
  }
  const a = await options('register', token);
  await assert.rejects(verify(a.transaction, { ...key.register(a.options), id: 'fake', rawId: 'fake' }, token), { status: 401 });
  const b = await options('register', token);
  const nonResident = key.register(b.options);
  nonResident.clientExtensionResults.credProps.rk = false;
  await assert.rejects(verify(b.transaction, nonResident, token), { status: 401 });
  assert.equal(db.prepare('SELECT 1 FROM user_passkeys').get(), undefined);
});

test('discoverable assertions check handle, signature and account state, consume failures, and reject replay', async t => {
  const { recent, add, admin, options, verify, login, db } = await setup(t);
  recent();
  const key = await add();
  for (const override of [{ handle: '' }, { handle: 'another' }, { origin: 'https://evil.example' },
    { rpId: 'example' }, { type: 'webauthn.create' }, { flags: 0x19 }, { flags: 0x1c }, { flags: 5 },
    { challenge: 'stale' }, { crossOrigin: true }]) {
    await assert.rejects(login(key, override), { status: 401, message: 'invalid passkey response' });
  }
  const bad = await options('login');
  const corrupt = key.assert(bad.options);
  corrupt.response.signature = encode(randomBytes(64));
  await assert.rejects(verify(bad.transaction, corrupt), { status: 401 });
  await assert.rejects(verify(bad.transaction, key.assert(bad.options)), { status: 400 });
  for (const field of ['pending', 'disabled']) {
    db.prepare(`UPDATE users SET ${field}=1 WHERE id=?`).run(admin.user.id);
    await assert.rejects(login(key), { status: 401 });
    db.prepare(`UPDATE users SET ${field}=0 WHERE id=?`).run(admin.user.id);
  }
  assert.equal(db.prepare('SELECT last_used_at FROM user_passkeys').get()?.last_used_at, null);
  const start = await options('login');
  const response = key.assert(start.options);
  const first = verify(start.transaction, response);
  await assert.rejects(verify(start.transaction, response), { status: 400 });
  assert.equal((await first).user.id, admin.user.id);
  assert.equal((await login(key)).user.id, admin.user.id);
  const row = db.prepare('SELECT * FROM user_passkeys').get()!;
  assert.equal(row.counter, 0);
  assert.equal(row.backed_up, 1);
  assert.ok(row.last_used_at);
  await login(key, { counter: 1 });
  await assert.rejects(login(key, { counter: 1 }), { status: 401 });
  await assert.rejects(login(key, { counter: 0 }), { status: 401 });
  const race = await Promise.allSettled([login(key, { counter: 2 }), login(key, { counter: 2 })]);
  assert.equal(race.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(db.prepare('SELECT counter FROM user_passkeys').get()?.counter, 2);
});

test('expired, disabled and superseded ceremonies fail, including a policy change during asynchronous verification', async t => {
  const { db, recent, add, options, verify, policy, config } = await setup(t);
  recent();
  const key = await add();
  const expired = await options('login');
  db.exec('UPDATE auth_transactions SET expires_at=0');
  await assert.rejects(verify(expired.transaction, key.assert(expired.options)), { status: 400 });
  const start = await options('login');
  policy('password');
  await assert.rejects(options('login'), { status: 403 });
  await assert.rejects(verify(start.transaction, key.assert(start.options)), { status: 403 });
  policy('passkey');
  await assert.rejects(verify(start.transaction, key.assert(start.options)), { status: 400 });
  const active = await options('login');
  const inFlight = verify(active.transaction, key.assert(active.options));
  policy('password', 'passkey');
  await assert.rejects(inFlight, { status: 401 });
  assert.equal(db.prepare('SELECT last_used_at FROM user_passkeys').get()?.last_used_at, null);
  config.auth!.rpId = 'unrelated.example';
  await assert.rejects(options('login'), { status: 409 });
});

test('OIDC-only admins keep local keys for reauth and management without enabling passkey login or fallback', async t => {
  const { db, config, policy, recent, add, oidcSession, options, login, run, sessions } = await setup(t);
  recent();
  const key = await add();
  policy('oidc');
  const access = oidcSession();
  await assert.rejects(options('login', access), { status: 403 });
  await assert.rejects(options('login'), { status: 403 });
  await assert.rejects(login(key, { challenge: 'wrong' }, access), { status: 401 });
  assert.equal(db.prepare('SELECT last_used_at FROM user_passkeys').get()?.last_used_at, null);
  await assert.rejects(add(access), { status: 403 });
  await assert.rejects(run('delete', { id: key.id }, access), { status: 403 });
  assert.deepEqual(await login(key, {}, access), { ok: true });
  const backup = await add(access);
  await run('rename', { id: backup.id, name: 'Phone' }, access);
  assert.equal(db.prepare('SELECT name FROM user_passkeys WHERE id=?').get(backup.id)?.name, 'Phone');

  // A different issuer leaves no usable login, even with another local key and a stored password.
  const issuer = config.auth!.issuer;
  config.auth!.issuer = 'https://other.example';
  await assert.rejects(run('delete', { id: backup.id }, access), { status: 409, message: 'cannot remove last login method' });
  config.auth!.issuer = issuer;
  await run('delete', { id: backup.id }, access);
  await run('delete', { id: key.id }, access);
  assert.equal(db.prepare('SELECT 1 FROM user_passkeys').get(), undefined);
  assert.equal(db.prepare("SELECT 1 FROM auth_proofs WHERE method='passkey'").get(), undefined);
  assert.ok(sessions.authenticate(access));
});

test('only an admin without local credentials can enroll a first key without proof, and demotion stops in-flight reauth', async t => {
  const { admin, db, policy, oidcSession, options, verify, add } = await setup(t);
  policy('oidc');
  db.prepare('UPDATE users SET password_hash=NULL WHERE id=?').run(admin.user.id);
  const access = oidcSession();
  const pending = await options('register', access);
  const key = await add(access);
  await assert.rejects(verify(pending.transaction, authenticator().register(pending.options), access), { status: 403 });
  const start = await options('reauth', access);
  const inFlight = verify(start.transaction, key.assert(start.options), access);
  db.prepare("UPDATE users SET role='member' WHERE id=?").run(admin.user.id);
  await assert.rejects(inFlight, { status: 403 });
  assert.equal(db.prepare('SELECT last_used_at FROM user_passkeys').get()?.last_used_at, null);
  assert.equal(db.prepare('SELECT 1 FROM auth_proofs').get(), undefined);
});

test('disabled passkeys reject member operations, invitation helpers and relabelled login transactions', async t => {
  const { admin, token, db, policy, recent, add, context, options, run, login, oidcSession } = await setup(t);
  recent();
  const key = await add();
  const start = await options('login');
  const ctx = context(token);
  const subject = { handle: encode(randomBytes(32)), username: 'reader', displayName: 'Reader' };
  const invite = await registrationOptions(ctx, subject);
  const memberKey = authenticator();
  const response = memberKey.register(invite.options);
  const verified = await verifyRegistration(ctx, invite.challenge, response);
  const memberId = newMember(db, subject.username, subject.displayName, null, false, subject.handle);
  storePasskey(db, memberId, verified, 'Phone');
  // Keep the version unchanged to exercise the purpose check independently of transaction expiry.
  db.prepare('UPDATE auth_settings SET methods=?').run(JSON.stringify(['password']));
  await assert.rejects(run('verify', { purpose: 'reauth', transaction: start.transaction,
    response: key.assert(start.options) }, token), { status: 403 });
  assert.equal(db.prepare('SELECT last_used_at FROM user_passkeys').get()?.last_used_at, null);
  await assert.rejects(registrationOptions(ctx, { ...subject, userId: admin.user.id }), { status: 403 });
  await assert.rejects(verifyRegistration(ctx, invite.challenge, response), { status: 403 });
  assert.throws(() => storePasskey(db, admin.user.id, verified, 'Phone'), { status: 403 });

  policy('oidc');
  const member = oidcSession(memberId);
  const access = oidcSession();
  for (const purpose of ['login', 'register', 'reauth']) await assert.rejects(options(purpose, member), { status: 403 });
  await assert.rejects(login(memberKey, {}, access), { status: 401 });
  await login(key, {}, access);
  for (const action of ['rename', 'delete']) {
    const body = { id: memberKey.id, name: 'Other' };
    await assert.rejects(run(action, body, member), { status: 403 });
    await assert.rejects(run(action, body, access), { status: 404 });
  }
});

test('deleting a key atomically revokes only its families and protects the last usable method', async t => {
  const { recent, add, login, sessions, run, token, policy, db, options, verify } = await setup(t);
  recent();
  const key = await add();
  await login(key, {}, token);
  const backup = await add();
  const a = await login(key);
  const b = await login(key);
  const rotated = sessions.rotate(a.refresh_token)!;
  const other = await login(backup);
  await run('rename', { id: key.id, name: ' Phone ' }, token);
  assert.equal(db.prepare('SELECT name FROM user_passkeys WHERE id=?').get(key.id)?.name, 'Phone');
  await assert.rejects(run('rename', { id: key.id, name: ' ' }, token), { status: 400 });
  await assert.rejects(run('rename', { id: key.id }, token), { status: 400 });
  await assert.rejects(run('delete', { id: key.id }, other.access_token), { status: 403 });
  assert.deepEqual(await login(backup, {}, other.access_token), { ok: true });
  const pending = await options('login');
  const inFlight = verify(pending.transaction, key.assert(pending.options));
  await run('delete', { id: key.id }, other.access_token);
  await assert.rejects(inFlight, { status: 401 });
  await assert.rejects(login(key), { status: 401 });
  assert.equal(sessions.authenticate(rotated.accessToken), null);
  assert.equal(sessions.rotate(rotated.refreshToken), null);
  assert.equal(sessions.authenticate(b.access_token), null);
  assert.equal(sessions.rotate(b.refresh_token), null);
  assert.ok(sessions.authenticate(other.access_token));
  assert.ok(sessions.authenticate(token));
  policy('passkey', 'oidc');
  await login(backup, {}, other.access_token);
  db.prepare(`INSERT INTO user_oidc_identities(id,user_id,issuer,subject,created_at)
    VALUES('old',?,'https://old.example','subject',1)`).run(other.user.id);
  db.exec(`INSERT INTO user_passkeys SELECT 'old',user_id,public_key,counter,transports,device_type,backed_up,
    name,created_at,last_used_at,'old.example' FROM user_passkeys`);
  await assert.rejects(run('delete', { id: backup.id }, other.access_token), { status: 409 });
  assert.ok(sessions.authenticate(other.access_token));
  assert.ok(sessions.rotate(other.refresh_token));
  assert.equal(db.prepare('SELECT count(*) n FROM user_passkeys WHERE rp_id=?').get(rpId)?.n, 1);
});

test('invitation helpers support passwordless members and isolate credential ownership', async t => {
  const { context, db, recent, token, run, login } = await setup(t);
  recent();
  const ctx = context();
  const subject = { handle: encode(randomBytes(32)), username: 'reader', displayName: 'Reader' };
  const key = authenticator();
  const start = await registrationOptions(ctx, subject);
  assert.equal(start.options.user.id, subject.handle);
  const verified = await verifyRegistration(ctx, start.challenge, key.register(start.options));
  const userId = atomic(db, () => {
    const id = newMember(db, subject.username, subject.displayName, null, false, subject.handle);
    assert.equal(storePasskey(db, id, verified, 'Phone'), key.id);
    return id;
  });
  const member = await login(key);
  assert.equal(member.user.id, userId);
  assert.equal(db.prepare('SELECT password_hash FROM users WHERE id=?').get(userId)?.password_hash, null);
  await assert.rejects(run('rename', { id: key.id, name: 'Foreign' }, token), { status: 404 });
  await assert.rejects(run('delete', { id: key.id }, token), { status: 404 });
  await assert.rejects(login(key, {}, token), { status: 401 });
  await login(key, {}, member.access_token);
  await assert.rejects(run('delete', { id: key.id }, member.access_token), { status: 409 });
});

test('administrator and revocation failures roll back credential removal, proof invalidation and family changes', async t => {
  const { recent, add, login, sessions, token, db, run } = await setup(t);
  recent();
  const key = await add();
  const member = await login(key);
  await login(key, {}, token);
  const remove = () => run('delete', { id: key.id }, token);
  db.exec("UPDATE users SET role='member' WHERE role='admin'");
  await assert.rejects(remove(), { status: 409 });
  db.prepare("UPDATE users SET role='admin' WHERE id=?").run(member.user.id);
  sessions.onFamilyRevoked = () => { throw new Error('rollback media revocation'); };
  await assert.rejects(remove(), /rollback media revocation/);
  assert.ok(sessions.authenticate(member.access_token));
  assert.ok(sessions.rotate(member.refresh_token));
  sessions.onFamilyRevoked = undefined;
  const outstanding = await run('options', { purpose: 'register' }, token);
  await remove();
  await assert.rejects(run('verify', { transaction: outstanding.transaction,
    response: authenticator().register(outstanding.options) }, token), { status: 403 });
  assert.equal(sessions.authenticate(member.access_token), null);
  assert.ok(sessions.authenticate(token));
  await assert.rejects(add(), { status: 403 });
});

test('HTTP A1 → A4 → A2 supports passwordless invitation and invalidates old keys and refresh chains on recovery', async t => {
  const app = await startTestServer({ PBS_PUBLIC_URL: origin, PBS_DEMO_MODE: '0' });
  t.after(() => app.close());
  const { db, config } = app;
  const admin = await app.login(config.adminUsername, config.adminPassword);
  let cookie = '';
  async function post(path: string, body: object, access?: string, status = 200) {
    const init = jsonBody(body, { headers: cookie ? { cookie } : {} });
    const result = await app.request(`/api/${path}`, access ? auth(access, init) : init);
    cookie = result.headers.get('set-cookie')?.split(';')[0] ?? cookie;
    assert.equal(result.status, status, path);
    return await result.json() as Record<string, any>;
  }
  const key = authenticator();
  const adminKey = authenticator();
  const replacement = authenticator();
  async function assertion(device: typeof key, access?: string, status = 200) {
    const start = await post('auth/passkeys/options', { purpose: access ? 'reauth' : 'login' }, access);
    return post('auth/passkeys/verify', { transaction: start.transaction, response: device.assert(start.options) }, access, status);
  }
  async function transition(action: 'start' | 'finish', access: string) {
    const methods = ['passkey'];
    const { snapshot, version } = await post('admin/auth/preview', { methods }, access);
    await post('admin/auth/transition', { action, methods, version, snapshot }, access);
  }
  await post('auth/passkeys/options', { purpose: 'login' }, undefined, 403);
  await post('account/reauth', { password: config.adminPassword }, admin);
  await transition('start', admin);
  await post('account/reauth', { password: config.adminPassword }, admin);
  const registration = await post('auth/passkeys/options', { purpose: 'register' }, admin);
  await post('auth/passkeys/verify', { transaction: registration.transaction, response: adminKey.register(registration.options) }, admin);
  const adminSession = await assertion(adminKey);
  await assertion(adminKey, adminSession.access_token);
  await transition('finish', adminSession.access_token);
  assert.equal((await app.request('/api/account/security', auth(admin))).status, 401);
  await assertion(adminKey, adminSession.access_token);
  async function invite(userId?: string) {
    const result = await post('admin/invitations/create', { purpose: userId ? 'recover' : 'new',
      methods: ['passkey'], user_id: userId }, adminSession.access_token);
    return new URLSearchParams(new URL(result.url).hash.slice(1)).get('invite');
  }
  async function enroll(token: string | null, device: typeof key, status = 200) {
    const resolved = await post('auth/invitations/resolve', { token });
    const start = await post('auth/invitations/options', { transaction: resolved.transaction, username: 'reader' });
    assert.equal(start.options.user.name, 'reader');
    return post('auth/invitations/complete', { transaction: start.transaction, method: 'passkey',
      response: device.register(start.options) }, undefined, status);
  }
  const joined = await enroll(await invite(), key);
  assert.equal(joined.user.access_scope, 'selected');
  const id = joined.user.id;
  const member = db.prepare('SELECT password_hash,webauthn_handle FROM users WHERE id=?');
  const before = member.get(id)!;
  assert.equal(before.password_hash, null);
  const old = await assertion(key);
  assert.equal(old.user.id, id);
  const rotated = await post('auth/refresh', { refresh_token: old.refresh_token });
  const recovery = await invite(id);
  await enroll(recovery, key, 409);
  assert.equal((await app.request('/api/account/security', auth(rotated.access_token))).status, 200);
  const recovered = await enroll(recovery, replacement);
  assert.equal(recovered.user.id, id);
  assert.deepEqual(member.get(id), before);
  for (const session of [joined, rotated]) {
    assert.equal((await app.request('/api/account/security', auth(session.access_token))).status, 401);
    await post('auth/refresh', { refresh_token: session.refresh_token }, undefined, 401);
  }
  await assertion(key, undefined, 401);
  assert.equal((await assertion(replacement)).user.id, id);
  const audit = JSON.stringify(db.prepare('SELECT * FROM audit_log').all());
  for (const secret of [recovery, key.id, replacement.id, rotated.access_token, joined.refresh_token]) {
    assert.ok(secret && !audit.includes(secret));
  }
});
