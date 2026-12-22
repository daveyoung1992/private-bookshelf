import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import type { DatabaseSync } from 'node:sqlite';
import { createBook } from '../src/admin.ts';
import { Sessions } from '../src/auth.ts';
import {
  ensureCommon, methods, newMember, publicMethods, putTx, reauth, requireRecent, takeTx, version, type Method,
} from '../src/auth/common.ts';
import { ensureInvitations, inviteRoute } from '../src/auth/invitations.ts';
import { policyRoute } from '../src/auth/policy.ts';
import { loadConfig } from '../src/config.ts';
import { createDatabase, findUserById, getReadingProgress, listUsers, saveReadingProgress } from '../src/db.ts';
import { ReaderState } from '../src/reader-state.ts';
import type { Ctx } from '../src/routes/context.ts';
import { auth, jsonBody, startTestServer } from './helpers.ts';

const issuer = 'https://accounts.example.org';
const site = 'https://books.example.org';
const all: Method[] = ['password', 'passkey', 'oidc'];
const policies: Method[][] = [
  ['password'], ['passkey'], ['oidc'], ['password', 'passkey'], ['password', 'oidc'], ['passkey', 'oidc'], all,
];

function key(db: DatabaseSync, user: string, verified = true, rp = new URL(site).hostname) {
  const id = randomUUID();
  db.prepare(`INSERT INTO user_passkeys
    (id,user_id,rp_id,public_key,counter,transports,device_type,backed_up,name,created_at,last_used_at)
    VALUES (?,?,?,X'01',0,'[]','singleDevice',0,'test',1,?)`).run(id, user, rp, verified ? Date.now() : null);
  return id;
}

function identity(db: DatabaseSync, user: string, provider = issuer, verified = true) {
  const id = randomUUID();
  db.prepare(`INSERT INTO user_oidc_identities (id,user_id,issuer,subject,created_at,last_used_at)
    VALUES (?,?,?,?,1,?)`).run(id, user, provider, randomUUID(), verified ? Date.now() : null);
  return id;
}

function setup(t: TestContext, initial: Method[] = all) {
  // Only Discovery is needed for policy checks. Never contact an external identity service.
  t.mock.method(globalThis, 'fetch', async (url: URL) => {
    assert.equal(String(url), `${issuer}/.well-known/openid-configuration`);
    return Response.json({ issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`,
      jwks_uri: `${issuer}/keys`, code_challenge_methods_supported: ['S256'], response_types_supported: ['code'],
      id_token_signing_alg_values_supported: ['RS256'] });
  });
  const config = loadConfig({ PBS_DB_PATH: ':memory:', PBS_DEMO_MODE: '0', PBS_ADMIN_PASSWORD: randomUUID(),
    PBS_PUBLIC_URL: site, PBS_OIDC_ISSUER: issuer, PBS_OIDC_CLIENT_ID: 'test', PBS_OIDC_CLIENT_SECRET: randomUUID() });
  const db = createDatabase(config);
  t.after(() => db.close());
  ensureCommon(db);
  ensureInvitations(db);
  const sessions = new Sessions(db);
  const admin = String(db.prepare("SELECT id FROM users WHERE role='admin'").get()!.id);
  db.prepare('UPDATE auth_settings SET methods=?').run(JSON.stringify(initial));
  db.prepare('UPDATE users SET password_verified_at=?').run(Date.now());
  const credentials = { password: 'password', passkey: key(db, admin), oidc: identity(db, admin) };
  const login = (method: Method) => sessions.issueVerified(admin, method, credentials[method]);
  const first = login(initial[0]);
  const context = (token: string) => ({ db, sessions, config, req: { headers: { authorization: `Bearer ${token}` } },
    user: sessions.authenticate(token) } as Ctx);
  const ctx = context(first.accessToken);
  const prove = (method: Method, caller = ctx) => reauth(caller, method, credentials[method]);
  const member = (pending = false) => newMember(db, randomUUID(), 'Same display name', null, pending);
  return { db, admin, credentials, sessions, first, ctx, context, login, prove, member };
}

async function call(ctx: Ctx, action: string, body: object = {}) {
  let response = '';
  const res = { setHeader() {}, writeHead(status: number) { assert.equal(status, 200); },
    end(payload: string) { response = payload; } };
  const route = action === 'create' ? inviteRoute : policyRoute;
  await route({ ...ctx, body, res: res as unknown as Ctx['res'] }, action);
  return JSON.parse(response);
}

async function request(ctx: Ctx, action: string, methods: Method[]) {
  const { version, snapshot } = await call(ctx, 'preview', { methods });
  return { action, methods, version, snapshot };
}

for (const [i, from] of policies.entries()) for (const [j, to] of policies.entries()) {
  if (i === j) continue;
  test(`A${i + 1} → A${j + 1} applies the selected policy and revokes only removed families`, async t => {
    const { db, sessions, ctx, login, first, prove, admin } = setup(t, from);
    const before = findUserById(db, admin);
    const families = from.map((method, index) => ({ method, issued: index ? login(method) : first }));
    const common = from.find(method => to.includes(method));
    const initialVersion = version(db);
    const oldChallenge = putTx(db, 'challenge', {});
    prove('passkey');
    const direct = await request(ctx, 'save', to);
    if (!common) {
      await assert.rejects(call(ctx, 'transition', direct), { status: 409 });
      await call(ctx, 'transition', { ...direct, action: 'start' });
      assert.deepEqual(methods(db), all.filter(method => from.includes(method) || to.includes(method)));
      assert.deepEqual(publicMethods(ctx).target, to);
      assert.throws(() => requireRecent(ctx), { status: 403 });
    }
    prove('passkey');
    const final = common ? direct : await request(ctx, 'finish', to);
    await call(ctx, 'transition', { ...final, auto_redirect: to.length === 1 && to[0] === 'oidc' });
    assert.equal(version(db), initialVersion + (common ? 1 : 2));
    assert.deepEqual(methods(db), to);
    assert.equal(publicMethods(ctx).target, null);
    assert.equal(publicMethods(ctx).auto_redirect, to.length === 1 && to[0] === 'oidc');
    assert.throws(() => takeTx(db, 'challenge', oldChallenge));
    assert.deepEqual(findUserById(db, admin), before);
    for (const { method, issued } of families) {
      assert.equal(Boolean(sessions.authenticate(issued.accessToken)), to.includes(method));
      assert.equal(Boolean(sessions.rotate(issued.refreshToken)), to.includes(method));
    }
    for (const method of all) {
      if (to.includes(method)) assert.equal(login(method).user.id, admin);
      else assert.throws(() => login(method), { status: 403 });
    }
  });
}

test('preview rejects invalid methods and binds a single policy write to its target, family, proof and version', async t => {
  const { ctx, db, context, login, prove } = setup(t);
  for (const methods of [[], null, 'passkey', ['passkey', 'passkey'], ['unknown']]) {
    await assert.rejects(call(ctx, 'preview', { methods }), { status: 400 });
  }
  const other = context(login('passkey').accessToken);
  const save = await request(ctx, 'save', ['passkey']);
  prove('password');
  await assert.rejects(call(ctx, 'transition', save), { status: 403 });
  prove('passkey', other);
  await assert.rejects(call(other, 'transition', save), { status: 409 });
  prove('passkey');
  db.exec('UPDATE auth_proofs SET expires_at = 0');
  await assert.rejects(call(ctx, 'transition', save), { status: 403 });
  prove('passkey');
  await assert.rejects(call(ctx, 'transition', { ...save, methods: ['password', 'passkey'] }), { status: 409 });
  await assert.rejects(call(ctx, 'transition', { ...save, version: save.version + 1 }), { status: 409 });
  const competing = await request(ctx, 'save', ['passkey']);
  const results = await Promise.allSettled([call(ctx, 'transition', save), call(ctx, 'transition', competing)]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(version(db), save.version + 1);
  assert.deepEqual(methods(db), ['passkey']);
});

test('A1 → A4 → A2 tracks active members, requires exact confirmations and never skips an administrator', async t => {
  const { ctx, member, db, prove, admin } = setup(t, ['password']);
  const missing = member(), unverified = member(), disabled = member(), pending = member(true), ready = member();
  db.prepare('UPDATE users SET disabled=1 WHERE id=?').run(disabled);
  key(db, missing, true, 'another.example.org');
  key(db, unverified, false);
  key(db, ready);
  key(db, ready, false);
  db.prepare('DELETE FROM user_passkeys WHERE user_id=?').run(admin);
  prove('password');
  await call(ctx, 'transition', await request(ctx, 'start', ['passkey']));
  const progress = await call(ctx, 'settings');
  assert.deepEqual(progress.methods, ['password', 'passkey']);
  assert.deepEqual(progress.target, ['passkey']);
  assert.deepEqual(Object.fromEntries(progress.members.map((m: { id: string; status: string }) => [m.id, m.status])), {
    [admin]: 'missing', [missing]: 'missing', [unverified]: 'unverified', [disabled]: 'disabled',
    [pending]: 'pending', [ready]: 'ready',
  });
  prove('password');
  const finish = () => request(ctx, 'finish', ['passkey']);
  await assert.rejects(call(ctx, 'transition', await finish()), { status: 409 });
  reauth(ctx, 'passkey', key(db, admin));
  db.prepare("UPDATE users SET role='admin' WHERE id=?").run(unverified);
  await assert.rejects(call(ctx, 'transition', { ...await finish(), confirmed_ids: [missing, unverified] }), { status: 409 });
  db.prepare("UPDATE users SET role='member' WHERE id=?").run(unverified);
  const stale = await finish();
  const late = member();
  await assert.rejects(call(ctx, 'transition', { ...stale, confirmed_ids: [missing, unverified, late] }), { status: 409 });
  const book = createBook(db, { title: 'Test', chapters: [{ title: 'Chapter', text: 'Content' }] });
  db.prepare('INSERT INTO allowed_books (user_id,book_id) VALUES (?,?)').run(ready, book.id);
  db.prepare('UPDATE users SET age_limit=12 WHERE id=?').run(ready);
  db.prepare(`INSERT INTO tts_usage (user_id,provider,month,chars,requests) VALUES (?,'mock','2026-01',12,1)`).run(ready);
  const reader = new ReaderState(db);
  reader.update(ready, book, { bookmarks: { upsert: [{ id: 'marker', chapter: 1, cfi: null }], remove: [] } });
  assert.ok(saveReadingProgress(db, ready, book.id, { chapter: 1, position: 0.5, cfi: null, chapter_title: null, book_fraction: null }));
  const businessData = () => ({ users: listUsers(db), progress: getReadingProgress(db, ready, book.id),
    state: reader.get(ready, book), usage: db.prepare('SELECT * FROM tts_usage WHERE user_id=?').all(ready) });
  const before = businessData();
  const current = await finish();
  for (const ids of [[], [missing, unverified], [missing, missing, late], [missing, unverified, late, pending]]) {
    await assert.rejects(call(ctx, 'transition', { ...current, confirmed_ids: ids }), { status: 409 });
  }
  await call(ctx, 'transition', { ...current, confirmed_ids: [missing, unverified, late] });
  assert.deepEqual(businessData(), before);
  assert.deepEqual(methods(db), ['passkey']);
  assert.ok(findUserById(db, admin)?.passwordHash);
  assert.ok(findUserById(db, disabled)?.disabled);
  assert.ok(findUserById(db, pending)?.pending);
});

test('cancel keeps both methods and credentials, and returning to A1 checks new members again', async t => {
  const { ctx, member, db, prove } = setup(t, ['password']);
  prove('passkey');
  await call(ctx, 'transition', await request(ctx, 'start', ['passkey']));
  const user = member();
  key(db, user);
  prove('passkey');
  await assert.rejects(call(ctx, 'transition', await request(ctx, 'start', ['password'])), { status: 409 });
  await assert.rejects(call(ctx, 'transition', await request(ctx, 'finish', ['password'])), { status: 409 });
  await call(ctx, 'transition', await request(ctx, 'cancel', ['password', 'passkey']));
  assert.equal(publicMethods(ctx).target, null);
  assert.deepEqual(methods(db), ['password', 'passkey']);
  assert.ok(db.prepare('SELECT id FROM user_passkeys WHERE user_id=?').get(user));
  prove('passkey');
  const save = await request(ctx, 'save', ['password']);
  await assert.rejects(call(ctx, 'transition', save), { status: 409 });
  await call(ctx, 'transition', { ...save, confirmed_ids: [user] });
  assert.deepEqual(methods(db), ['password']);
});

test('pure OIDC requires current-issuer verification, including direct writes, and checks approval without granting access', async t => {
  const { ctx, db, member, prove, context, login } = setup(t, ['passkey', 'oidc']);
  const user = member(), pending = member(true), disabled = member(true), missing = member(true);
  identity(db, user, 'https://former.example.org');
  identity(db, user, issuer, false);
  identity(db, pending);
  db.prepare('UPDATE users SET disabled=1 WHERE id=?').run(disabled);
  const oidc = context(login('oidc').accessToken);
  prove('passkey');
  const direct = await request(ctx, 'save', ['oidc']);
  await assert.rejects(call(ctx, 'transition', { ...direct, confirmed_ids: [user] }), { status: 409 });
  await call(ctx, 'transition', { ...direct, action: 'start' });
  prove('passkey');
  await assert.rejects(call(ctx, 'transition', await request(ctx, 'finish', ['oidc'])), { status: 409 });
  db.prepare('UPDATE user_oidc_identities SET last_used_at=? WHERE user_id=? AND issuer=?').run(Date.now(), user, issuer);
  await call(ctx, 'transition', { ...await request(ctx, 'finish', ['oidc']), auto_redirect: true, auto_approve: true });
  const after = await call(oidc, 'settings');
  assert.ok(after.auto_redirect && after.auto_approve);
  assert.equal(JSON.stringify(after).includes(issuer), false);
  await assert.rejects(call(oidc, 'approve', { id: pending }), { status: 403 });
  prove('passkey', oidc);
  const unverified = member(true);
  identity(db, unverified, issuer, false);
  identity(db, missing, 'https://former.example.org');
  for (const id of [disabled, missing, unverified, user]) {
    await assert.rejects(call(oidc, 'approve', { id }), { status: 409 });
  }
  const original = findUserById(db, pending)!;
  await call(oidc, 'approve', { id: pending });
  assert.deepEqual(findUserById(db, pending), { ...original, pending: false });
  assert.equal(original.accessScope, 'selected');
  assert.deepEqual([original.allowedBookIds, original.allowedGroupIds], [[], []]);
  await assert.rejects(call(oidc, 'approve', { id: pending }), { status: 409 });
});

test('previews detect credential replacement and a new affected session even if member readiness is unchanged', async t => {
  const { ctx, db, member, prove, login } = setup(t);
  const user = member();
  const original = key(db, user);
  prove('passkey');
  const before = await request(ctx, 'save', ['passkey']);
  key(db, user);
  db.prepare('DELETE FROM user_passkeys WHERE id=?').run(original);
  await assert.rejects(call(ctx, 'transition', before), { status: 409 });
  const next = await request(ctx, 'save', ['passkey']);
  login('oidc');
  await assert.rejects(call(ctx, 'transition', next), { status: 409 });
  assert.deepEqual(methods(db), all);
});

test('narrowing rolls back failed media revocation, then invalidates invitations and a rotated refresh chain atomically', async t => {
  const { ctx, db, first, sessions, login, prove } = setup(t, ['password', 'passkey']);
  prove('passkey');
  const kept = login('passkey');
  const create = (methods: Method[]) => call(ctx, 'create', { purpose: 'new', methods });
  const stale = await request(ctx, 'save', ['passkey']);
  const old = await create(['password']);
  const mixed = await create(['password', 'passkey']);
  await create(['passkey']);
  await assert.rejects(call(ctx, 'transition', stale), { status: 409 });
  const preview = await call(ctx, 'preview', { methods: ['passkey'] });
  assert.equal(preview.affected_sessions, 1);
  assert.equal(preview.affected_invitations, 1);
  const body = { action: 'save', methods: ['passkey'], version: preview.version, snapshot: preview.snapshot };
  const rotated = sessions.rotate(first.refreshToken)!;
  const invitation = (id: string) => db.prepare('SELECT methods,revoked_at FROM auth_invitations WHERE id=?').get(id)!;
  sessions.onFamilyRevoked = () => { throw new Error('media rollback'); };
  await assert.rejects(call(ctx, 'transition', body), /media rollback/);
  assert.ok(sessions.authenticate(rotated.accessToken));
  assert.equal(invitation(old.id).revoked_at, null);
  assert.equal(version(db), preview.version);
  const revoked: string[] = [];
  sessions.onFamilyRevoked = family => revoked.push(family);
  await call(ctx, 'transition', body);
  assert.equal(revoked.length, 1);
  assert.ok(invitation(old.id).revoked_at);
  assert.equal(invitation(mixed.id).methods, '["passkey"]');
  assert.equal(invitation(mixed.id).revoked_at, null);
  assert.equal(sessions.rotate(rotated.refreshToken), null);
  assert.equal(sessions.authenticate(first.accessToken), null);
  assert.ok(sessions.rotate(kept.refreshToken));
});

test('policy changes preserve every credential even for password-only readers', async t => {
  const { ctx, db, admin, prove, context, login } = setup(t, ['password','passkey']);
  const kept = context(login('passkey').accessToken);
  const read = () => ['users', 'user_passkeys', 'user_oidc_identities'].map(table => db.prepare('SELECT * FROM ' + table + ' ORDER BY id').all());
  const before = read();
  prove('passkey');
  await call(ctx, 'transition', await request(ctx, 'save', ['passkey']));
  assert.deepEqual(read(), before);
  prove('passkey', kept);
  await call(kept, 'transition', await request(kept, 'save', ['password','passkey']));
  assert.deepEqual(read(), before);
  assert.equal(login('password').user.id, admin);
});

test('adding Passkey keeps password-only members and sessions without a transition or readiness checks', async t => {
  const app = await startTestServer({ PBS_PUBLIC_URL: site });
  t.after(() => app.close());
  const { adminUsername, adminPassword } = app.config;
  const admin = await app.login(adminUsername, adminPassword);
  const post = (path: string, body: object) => app.request(`/api/${path}`, auth(admin, jsonBody(body)));
  const target = { methods: ['password', 'passkey'] };
  const { version, snapshot } = await (await post('admin/auth/preview', target)).json();
  const save = { ...target, snapshot, version, action: 'save' };
  assert.equal((await post('admin/auth/transition', save)).status, 403);
  assert.equal((await post('account/reauth', { password: adminPassword })).status, 200);
  assert.equal((await post('admin/auth/transition', { ...save, action: 'start' })).status, 409);
  assert.equal((await post('admin/auth/transition', save)).status, 200);
  const result = await (await app.request('/api/admin/auth/settings', auth(admin))).json();
  assert.deepEqual(result.methods, target.methods);
  assert.equal(result.target, null);
  assert.ok(result.members.some((m: { status: string }) => m.status === 'unverified'));
  assert.ok(await app.login('guest', 'dev-password'));
});

test('HTTP policy writes require an administrator and expire the proof on commit', async t => {
  const app = await startTestServer({ PBS_PUBLIC_URL: site });
  t.after(() => app.close());
  const { adminUsername, adminPassword } = app.config;
  const admin = await app.login(adminUsername, adminPassword);
  const member = await app.login('guest', 'dev-password');
  const post = (path: string, body: object, token = admin) => app.request(`/api/${path}`, auth(token, jsonBody(body)));
  assert.equal((await app.request('/api/admin/auth/settings')).status, 401);
  assert.equal((await app.request('/api/admin/auth/settings', auth(member))).status, 403);
  const target = { methods: ['passkey'] };
  assert.equal((await post('admin/auth/preview', target, member)).status, 403);
  const settings = await (await app.request('/api/admin/auth/settings', auth(admin))).json();
  assert.deepEqual(settings.methods, ['password']);
  assert.equal(settings.oidc_ready, false);
  const preview = await (await post('admin/auth/preview', target)).json();
  const start = { ...target, action: 'start', snapshot: preview.snapshot, version: preview.version };
  assert.equal((await post('admin/auth/transition', start)).status, 403);
  assert.equal((await post('account/reauth', { password: adminPassword })).status, 200);
  assert.equal((await post('admin/auth/transition', start)).status, 200);
  const active = await (await app.request('/api/auth/methods')).json();
  assert.deepEqual(active.methods, ['password', 'passkey']);
  assert.deepEqual(active.target, ['passkey']);
  assert.equal((await post('admin/auth/clear-passwords', { confirm: true })).status, 404);
  const audit = app.db.prepare("SELECT * FROM audit_log WHERE action='auth.policy.start'").get();
  assert.ok(audit);
  for (const value of [admin, adminPassword, preview.snapshot]) assert.ok(!JSON.stringify(audit).includes(value));
});

test('HTTP rejects a stale preview, then invalidates every access and refresh token in the removed family', async t => {
  const app = await startTestServer({ PBS_DEMO_MODE: '0', PBS_PUBLIC_URL: site });
  t.after(() => app.close());
  const { db, config } = app;
  db.prepare('UPDATE auth_settings SET methods=?').run(JSON.stringify(['password', 'passkey']));
  const retained = await app.login(config.adminUsername, config.adminPassword);
  const admin = String(db.prepare("SELECT id FROM users WHERE role='admin'").get()!.id);
  // Seed the authenticated family at the same boundary used after a successful WebAuthn assertion.
  const removed = new Sessions(db).issueVerified(admin, 'passkey', key(db, admin));
  const settings = (token: string) => app.request('/api/admin/auth/settings', auth(token));
  const post = (path: string, body: object) => app.request(`/api/${path}`, auth(removed.accessToken, jsonBody(body)));
  const refresh = (refresh_token: string) => app.request('/api/auth/refresh', jsonBody({ refresh_token }));
  const target = { methods: ['password'] };
  const preview = async () => (await post('admin/auth/preview', target)).json();
  const submit = ({ version, snapshot }: { version: number; snapshot: string }) =>
    post('admin/auth/transition', { ...target, action: 'save', version, snapshot });
  assert.equal((await settings(removed.accessToken)).status, 200);
  assert.equal((await post('account/reauth', { password: config.adminPassword })).status, 200);
  assert.equal((await submit(await preview())).status, 403);
  const session = new Sessions(db);
  reauth({ db, config, user: session.authenticate(removed.accessToken), sessions: session,
    req: { headers: { authorization: 'Bearer ' + removed.accessToken } } } as Ctx, 'passkey',
    String(db.prepare('SELECT id FROM user_passkeys WHERE user_id=?').get(admin)!.id));
  const stale = await preview();
  key(db, admin); // Same member, role and readiness, different credential set.
  assert.equal((await submit(stale)).status, 409);
  assert.equal((await settings(removed.accessToken)).status, 200);
  const fresh = await preview();
  assert.equal(fresh.version, stale.version);
  assert.notEqual(fresh.snapshot, stale.snapshot);
  assert.equal(fresh.affected_sessions, 1);
  const rotated = await (await refresh(removed.refreshToken)).json();
  assert.equal((await settings(rotated.access_token)).status, 200);
  assert.equal((await submit(fresh)).status, 200);
  for (const token of [removed.accessToken, rotated.access_token]) assert.equal((await settings(token)).status, 401);
  assert.equal((await refresh(rotated.refresh_token)).status, 401);
  assert.equal((await refresh(removed.refreshToken)).status, 401);
  assert.equal((await settings(retained)).status, 200);
  assert.equal((await app.request('/api/auth/passkeys/options', jsonBody({ purpose: 'login' }))).status, 403);
});

test('configuration failure and demotion while Discovery is in flight cannot enable a method', async t => {
  const { ctx, db, prove, admin } = setup(t, ['password']);
  prove('password');
  ctx.config.auth!.rpId = 'other.example.org';
  assert.equal((await call(ctx, 'settings')).passkey_ready, false);
  await assert.rejects(call(ctx, 'transition', await request(ctx, 'start', ['passkey'])), { status: 409 });
  const start = await request(ctx, 'start', ['oidc']);
  const discovery = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async () => Response.json({}));
  await assert.rejects(call(ctx, 'preview', { methods: ['oidc'] }), { status: 503 });
  await assert.rejects(call(ctx, 'transition', start), { status: 503 });
  t.mock.method(globalThis, 'fetch', async (url: URL) => {
    assert.equal(db.isTransaction, false);
    db.prepare("UPDATE users SET role='member' WHERE id=?").run(admin);
    return discovery(url);
  });
  await assert.rejects(call(ctx, 'transition', start), { status: 403 });
  assert.deepEqual(methods(db), ['password']);
  assert.equal(publicMethods(ctx).target, null);
});
