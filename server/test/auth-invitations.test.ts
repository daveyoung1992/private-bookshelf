import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { isoCBOR } from '@simplewebauthn/server/helpers';
import { runMaintenance } from '../scripts/auth.mjs';
import { methods, tokenHash } from '../src/auth/common.ts';
import { invalidateInvitations } from '../src/auth/invitations.ts';
import { findUserByUsername } from '../src/db.ts';
import { auth, jsonBody, startTestServer } from './helpers.ts';

const origin = 'https://shelf.example';
const local = ['password', 'passkey'];
const adminPath = '/api/admin/invitations';
const publicPath = '/api/auth/invitations';
const tokenOf = (url: string) => new URL(url).hash.slice('#invite='.length);
const secret = () => randomUUID();
const pw = (username?: string) => ({ method: 'password', password: secret(), username });

// A fresh discoverable ES256 credential, verified by the same library as user registration.
function registration(challenge: string, raw = randomBytes(32)) {
  const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const { x, y } = publicKey.export({ format: 'jwk' });
  const key = isoCBOR.encode(new Map<number, number | Buffer>([
    [1, 2], [3, -7], [-1, 1], [-2, Buffer.from(x!, 'base64url')], [-3, Buffer.from(y!, 'base64url')],
  ]));
  const authData = Buffer.concat([createHash('sha256').update(new URL(origin).hostname).digest(),
    Buffer.of(0x45), Buffer.alloc(20), Buffer.of(0, raw.length), raw, key]);
  const bytes = isoCBOR.encode(new Map<string, string | Uint8Array | Map<never, never>>([
    ['fmt', 'none'], ['attStmt', new Map<never, never>()], ['authData', authData],
  ]));
  const id = raw.toString('base64url');
  return { id, rawId: id, type: 'public-key', clientExtensionResults: {}, response: {
    attestationObject: Buffer.from(bytes).toString('base64url'),
    clientDataJSON: Buffer.from(JSON.stringify({ type: 'webauthn.create', origin, challenge })).toString('base64url'),
  } };
}

async function setup(t: TestContext, disk = false) {
  const dir = disk ? await mkdtemp(join(tmpdir(), 'pbs-invitations-')) : null;
  if (dir) t.after(() => rm(dir, { force: true, recursive: true }));
  const app = await startTestServer({ PBS_PUBLIC_URL: origin, PBS_DEMO_MODE: '1',
    PBS_DB_PATH: dir ? join(dir, 'test.db') : ':memory:' });
  t.after(() => app.close());
  const { db, config } = app;
  db.prepare('UPDATE auth_settings SET methods=?').run(JSON.stringify(local));
  const admin = await app.login('admin', config.adminPassword);
  const adminId = findUserByUsername(db, 'admin')!.id;
  async function write(action: string, body: object, expected = 200) {
    const res = await app.request(`${adminPath}/${action}`, auth(admin, jsonBody(body)));
    assert.equal(res.status, expected);
    return await res.json() as any;
  }
  const create = (fields: object = {}, expected = 200) => write('create', { purpose: 'new', methods: ['password'], ...fields }, expected);
  const list = async () => (await (await app.request(adminPath, auth(admin))).json() as any).invitations;
  const recent = async () => {
    const response = await app.request('/api/account/reauth', auth(admin, jsonBody({ password: config.adminPassword })));
    assert.equal(response.status, 200);
  };
  async function resolve(url: string, expected = 200) {
    const res = await app.request(`${publicPath}/resolve`, jsonBody({ token: tokenOf(url) }));
    assert.equal(res.status, expected);
    const cookie = res.headers.get('set-cookie') ?? '';
    if (res.ok) {
      assert.match(cookie, /HttpOnly/);
      assert.match(cookie, /Secure/);
      assert.match(cookie, /SameSite=Strict/);
      assert.equal(res.headers.get('cache-control'), 'no-store');
    }
    return { ...await res.json() as any, cookie: cookie.split(';')[0] };
  }
  async function submit(step: { cookie: string; transaction: string }, body: object, expected = 200, action = 'complete') {
    const res = await app.request(`${publicPath}/${action}`, jsonBody({ transaction: step.transaction, ...body }, { headers: { cookie: step.cookie } }));
    if (expected) assert.equal(res.status, expected);
    return { ...await res.json() as any, cookie: step.cookie, status: res.status };
  }
  const options = async (url: string, fields = {}, expected = 200) => submit(await resolve(url), fields, expected, 'options');
  const register = (step: any, fields = {}, expected = 200) => submit(step,
    { method: 'passkey', response: registration(step.options.challenge), ...fields }, expected);
  const usable = async (token: string) => (await app.request('/api/books', auth(token))).ok;
  const cli = async (args: string[], answers: string[] = [], onAsk?: () => void) => {
    const output: string[] = [];
    await runMaintenance(config, args, { print: (line: string) => output.push(line),
      ask: async () => { onAsk?.(); return answers.shift(); } });
    return output;
  };
  return { app, db, admin, adminId, recent, write, create, list, resolve, options, submit, register, usable, cli };
}

test('invitation preview is repeatable and browser-bound, one parallel redemption wins with no implicit grants', async t => {
  const { app, db, adminId, recent, create, list, resolve, submit } = await setup(t);
  await create({}, 403);
  await recent();
  const invitation = await create();
  const token = tokenOf(invitation.url);
  assert.equal(Buffer.from(token, 'base64url').length, 32);
  assert.equal(db.prepare('SELECT token_hash FROM auth_invitations').get()!.token_hash, tokenHash(token));
  assert.equal((await app.request(`${publicPath}/resolve`)).status, 404);
  const first = await resolve(invitation.url);
  const second = await resolve(invitation.url);
  const third = await resolve(invitation.url);
  await submit({ ...third, cookie: first.cookie }, pw('wrong-browser'), 400);
  const rows = await list();
  assert.equal(rows[0].created_by, adminId);
  assert.equal(rows[0].status, 'active');
  assert.ok(!JSON.stringify(rows).includes(token));
  const results = await Promise.all([submit(first, pw(' alice '), 0), submit(second, pw(' alice '), 0)]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 400]);
  const winner = results.find(r => r.status === 200);
  const user = findUserByUsername(db, 'alice')!;
  assert.equal(user.role, 'member');
  assert.equal(user.displayName, 'alice');
  assert.equal(user.accessScope, 'selected');
  assert.deepEqual(user.allowedBookIds, []);
  assert.deepEqual(user.allowedGroupIds, []);
  const books = await app.request('/api/books', auth(winner.access_token));
  assert.deepEqual((await books.json() as any).books, []);
  await resolve(invitation.url, 400);
  assert.equal((await list())[0].status, 'used');
  const logs = JSON.stringify(db.prepare('SELECT * FROM audit_log').all());
  for (const value of [token, winner.access_token, second.transaction, first.cookie]) assert.ok(!logs.includes(value));
});

test('replacement preserves the original grants and creator metadata, revocation and expiration invalidate derived transactions', async t => {
  const { db, recent, create, write, resolve, submit, list } = await setup(t);
  await recent();
  const book = db.prepare('SELECT id FROM books LIMIT 1').get()!.id;
  db.exec("INSERT INTO book_groups VALUES ('group-1','Group')");
  const link = await create({ allowed_book_ids: [book], allowed_group_ids: ['group-1'], age_limit: 12, include_unknown: true, display_name: 'Name' });
  const before = await resolve(link.url);
  await create({ replace_id: link.id, methods: ['passkey'] }, 400);
  const next = await create({ replace_id: link.id, access_scope: 'all' });
  await submit(before, pw('unused'), 400);
  await resolve(link.url, 400);
  const attempt = await resolve(next.url);
  db.exec("DELETE FROM book_groups WHERE id='group-1'");
  await submit(attempt, pw('new-reader'), 400);
  assert.ok(!findUserByUsername(db, 'new-reader'));
  db.exec("INSERT INTO book_groups VALUES ('group-1','Group')");
  await submit(await resolve(next.url), pw('new-reader'));
  const member = findUserByUsername(db, 'new-reader')!;
  assert.equal(member.displayName, 'Name');
  assert.equal(member.accessScope, 'selected');
  assert.deepEqual(member.allowedBookIds, [book]);
  assert.deepEqual(member.allowedGroupIds, ['group-1']);
  assert.equal(member.ageLimit, 12);
  assert.equal(member.includeUnknown, true);
  const revoked = await create();
  const expired = await create();
  const a = await resolve(revoked.url);
  const b = await resolve(expired.url);
  await write('revoke', { id: revoked.id });
  db.prepare('UPDATE auth_invitations SET expires_at=0 WHERE id=?').run(expired.id);
  await submit(a, pw('unused'), 400);
  await submit(b, pw('unused'), 400);
  assert.deepEqual((await list()).map((item: any) => item.status).sort(), ['expired', 'revoked', 'revoked', 'used']);
});

test('activation and recovery keep the original member, reject target changes, revoke all previous sessions on recovery', async t => {
  const { app, db, recent, adminId, create, submit, resolve, usable } = await setup(t);
  await recent();
  const guest = findUserByUsername(db, 'guest')!;
  const user_id = guest.id;
  const activate = { purpose: 'activate', user_id };
  const recover = { purpose: 'recover', user_id };
  await create(activate, 400);
  await create({ ...recover, user_id: adminId }, 400);
  await create({ ...recover, methods: local }, 400);
  await create({ ...recover, access_scope: 'all' }, 400);
  db.prepare('UPDATE users SET password_hash=NULL WHERE id=?').run(user_id);
  await create(recover, 400);
  const added = await create(activate);
  await submit(await resolve(added.url), pw('other'), 400);
  const previous = await submit(await resolve(added.url), pw());
  assert.equal(previous.user.id, user_id);
  const replacement = await create(recover);
  await create({ ...recover, replace_id: replacement.id, user_id: findUserByUsername(db, 'kid')!.id }, 400);
  await create({ replace_id: replacement.id }, 400);
  const fresh = pw();
  const session = await submit(await resolve(replacement.url), fresh);
  assert.ok(await usable(session.access_token));
  assert.ok(!await usable(previous.access_token));
  assert.equal((await app.request('/api/auth/refresh', jsonBody({ refresh_token: previous.refresh_token }))).status, 401);
  assert.ok(await app.login('guest', fresh.password));
  const updated = findUserByUsername(db, 'guest')!;
  assert.deepEqual({ ...updated, passwordHash: null }, { ...guest, passwordHash: null });
  const stale = await create(recover);
  db.exec("UPDATE users SET disabled=1 WHERE username='guest'");
  await create(recover, 400);
  db.exec("UPDATE users SET disabled=0,pending=1 WHERE username='guest'");
  await create(recover, 400);
  db.exec("UPDATE users SET pending=0 WHERE username='guest'");
  await resolve(stale.url, 400);
  const changed = await create(recover);
  db.exec("UPDATE users SET role='admin' WHERE username='guest'");
  await resolve(changed.url, 400);
  const originator = await create();
  db.exec("UPDATE users SET disabled=1 WHERE username='admin'");
  await resolve(originator.url, 400);
});

test('strict purpose and method fields, single-use challenges and policy intersection', async t => {
  const { db, recent, create, submit, resolve, options, register } = await setup(t);
  await recent();
  for (const body of [{ methods: ['oidc'] }, { role: 'admin' }, { user_id: 'x' }, { access_scope: 'invalid' },
    { purpose: 'other' }, { ttl_minutes: -1 }, { allowed_book_ids: ['missing'] }]) await create(body, 400);
  const mixed = await create({ methods: local });
  const single = await create();
  for (const name of [undefined, '', ' ', 'a'.repeat(101), 'guest']) {
    await submit(await resolve(mixed.url), pw(name), name === 'guest' ? 409 : 400);
  }
  for (const extra of [{ role: 'admin' }, { allowed_book_ids: [] }, { user_id: 'x' }]) {
    await submit(await resolve(single.url), { ...pw('bob'), ...extra }, 400);
  }
  const step = await options(mixed.url, { username: 'bob' });
  await register(step, { password: secret() }, 400);
  await register(step, { username: 'other' }, 400);
  await register(step, {}, 400);
  const outstanding = await options(mixed.url, { username: 'bob' });
  db.exec(`UPDATE auth_settings SET methods='["passkey"]',version=version+1`);
  invalidateInvitations(db, ['passkey']);
  await register(outstanding, {}, 400);
  await resolve(single.url, 400);
  assert.deepEqual((await resolve(mixed.url)).methods, ['passkey']);
  await submit(await resolve(mixed.url), pw('bob'), 400);
  const retry = await options(mixed.url, { username: 'bob' });
  assert.equal(retry.options.user.id, step.options.user.id);
  assert.equal(retry.options.user.name, 'bob');
  await register(retry);
  assert.equal(findUserByUsername(db, 'bob')!.passwordHash, null);
  await register(retry, {}, 400);
});

test('a username taken after Passkey options leaves the invitation open without binding to the other account', async t => {
  const { db, recent, create, options, submit, register, resolve } = await setup(t);
  await recent();
  const link = await create({ methods: ['passkey'] });
  const attempt = await options(link.url, { username: 'racing' });
  const other = await submit(await resolve((await create()).url), pw('racing'));
  await register(attempt, {}, 409);
  assert.equal(db.prepare('SELECT id FROM user_passkeys WHERE user_id=?').get(other.user.id), undefined);
  assert.equal(findUserByUsername(db, 'racing')!.id, other.user.id);
  const retry = await options(link.url, { username: 'available' });
  assert.equal(retry.options.user.id, attempt.options.user.id);
  const session = await register(retry);
  assert.notEqual(session.user.id, other.user.id);
  assert.equal(session.user.username, 'available');
});

test('a key belonging to a previous RP does not block activation on the original account', async t => {
  const { db, recent, create, options, submit, register, resolve, usable } = await setup(t);
  await recent();
  const login = await submit(await resolve((await create()).url), pw('existing'));
  const user_id = login.user.id;
  db.prepare(`INSERT INTO user_passkeys (id,user_id,public_key,counter,transports,device_type,backed_up,name,created_at,rp_id)
    VALUES (?,?,?,0,'[]','multiDevice',1,'Previous',?,'old.example')`).run(randomUUID(), user_id, Buffer.from([1]), Date.now());
  const input = { user_id, methods: ['passkey'], purpose: 'activate' };
  const invitation = await create(input);
  const session = await register(await options(invitation.url));
  assert.equal(session.user.id, user_id);
  assert.ok(await usable(login.access_token));
  assert.equal(db.prepare('SELECT count(*) AS n FROM user_passkeys WHERE user_id=?').get(user_id)!.n, 2);
  await create(input, 400);
});

test('Passkey activation retains sessions, recovery only replaces keys after successful registration and session issuance', async t => {
  const { db, recent, create, options, submit, register, resolve, usable } = await setup(t);
  await recent();
  const passwordSession = await submit(await resolve((await create()).url), pw('reader'));
  const user_id = passwordSession.user.id;
  const input = { user_id, methods: ['passkey'] };
  const activation = await create({ ...input, purpose: 'activate' });
  const activate = await options(activation.url);
  const old = await register(activate);
  assert.equal(old.user.id, user_id);
  assert.ok(await usable(passwordSession.access_token));
  await create({ ...input, purpose: 'activate' }, 400);
  const recovery = await create({ ...input, purpose: 'recover' });
  const start = await options(recovery.url);
  assert.equal(start.options.user.id, activate.options.user.id);
  const oldKey = db.prepare('SELECT id FROM user_passkeys').get()!.id;
  await register(start, { response: registration(start.options.challenge, Buffer.from(String(oldKey), 'base64url')) }, 409);
  db.exec(`CREATE TRIGGER reject_issue BEFORE INSERT ON session_families BEGIN SELECT RAISE(ABORT, 'test failure'); END;`);
  await register(await options(recovery.url), {}, 500);
  db.exec('DROP TRIGGER reject_issue');
  assert.equal(db.prepare('SELECT id FROM user_passkeys').get()!.id, oldKey);
  assert.ok(await usable(old.access_token));
  const fresh = await register(await options(recovery.url));
  assert.notEqual(db.prepare('SELECT id FROM user_passkeys').get()!.id, oldKey);
  assert.equal(db.prepare('SELECT count(*) AS n FROM user_passkeys').get()!.n, 1);
  assert.ok(await usable(fresh.access_token));
  assert.ok(!await usable(old.access_token));
  assert.ok(!await usable(passwordSession.access_token));
  assert.equal(fresh.user.id, user_id);
  assert.ok(findUserByUsername(db, 'reader')!.passwordHash);
});

test('local administrator recovery requires confirmation, preserves other users and rejects an intervening policy change', async t => {
  const { app, db, admin, cli, usable } = await setup(t, true);
  const guest = await app.login('guest', 'dev-password');
  const status = JSON.parse((await cli(['status']))[0]);
  assert.deepEqual(status.administrators[0].methods, ['password']);
  const value = secret();
  const command = ['recover-admin', 'admin', 'password'];
  await assert.rejects(cli([...command, value]));
  await assert.rejects(cli(['recover-admin', 'guest', 'password']), /管理员/);
  await assert.rejects(cli(command, [value, value, 'cancel']), /取消/);
  await assert.rejects(cli(command, [value, value, 'RECOVER'], () => db.exec('UPDATE auth_settings SET version=version+1')), /策略/);
  assert.ok(await usable(admin));
  const output = await cli(command, [value, value, 'RECOVER']);
  assert.ok(!await usable(admin));
  assert.ok(await usable(guest));
  assert.ok(await app.login('admin', value));
  assert.deepEqual(methods(db), local);
  const audit = db.prepare("SELECT * FROM audit_log WHERE action GLOB 'auth.cli.*'").all();
  assert.equal(audit.length, 1);
  assert.ok(!JSON.stringify([audit, output]).includes(value));
});

test('OIDC outage requires a separate confirmed expansion before a one-time local admin Passkey link', async t => {
  const { db, cli, adminId, options, register, resolve, usable } = await setup(t, true);
  db.exec(`UPDATE auth_settings SET methods='["oidc"]',auto_redirect=1,version=version+1`);
  const recovery = ['recover-admin', 'admin', 'passkey'];
  await assert.rejects(cli(recovery), /OIDC/);
  await assert.rejects(cli(['set-methods', 'passkey']), /保留/);
  await assert.rejects(cli(['set-methods', 'password,oidc'], ['ADD', 'password,oidc'], () => {
    db.exec("UPDATE users SET password_hash=NULL WHERE username='kid'");
  }), /历史凭据/);
  assert.deepEqual(methods(db), ['oidc']);
  const add = ['set-methods', 'passkey,oidc'];
  await assert.rejects(cli(add, ['ADD', 'cancel']), /取消/);
  assert.deepEqual(methods(db), ['oidc']);
  await cli(add, ['ADD', 'passkey,oidc']);
  assert.deepEqual(methods(db), ['passkey', 'oidc']);
  const first = (await cli(recovery, ['RECOVER'])).at(-1)!;
  const url = (await cli(recovery, ['RECOVER'])).at(-1)!;
  await resolve(first, 400);
  const session = await register(await options(url));
  assert.equal(session.user.id, adminId);
  assert.equal(session.user.role, 'admin');
  await resolve(url, 400);
  const next = (await cli(recovery, ['RECOVER'])).at(-1)!;
  const replaced = await register(await options(next));
  assert.ok(!await usable(session.access_token));
  assert.ok(await usable(replaced.access_token));
  assert.deepEqual(methods(db), ['passkey', 'oidc']);
  const logs = JSON.stringify(db.prepare('SELECT * FROM audit_log').all());
  assert.ok(!logs.includes(tokenOf(url)) && !logs.includes(tokenOf(next)));
});
