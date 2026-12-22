import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { once } from 'node:events';
import { request, type IncomingHttpHeaders } from 'node:http';
import { test, type TestContext } from 'node:test';
import { createApp } from '../src/app.ts';
import { loadOidcSettings } from '../src/auth/oidc-settings.ts';
import { checkOidc } from '../src/auth/oidc.ts';
import type { Ctx } from '../src/routes/context.ts';
import { findUserByUsername } from '../src/db.ts';

const origin = 'https://shelf.example';
const issuer = 'https://id.example/tenant';
const redirect = origin + '/api/auth/oidc/callback';
const clientId = 'shelf';
const clientSecret = randomUUID();
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), alg: 'RS256', use: 'sig', kid: 'test' };
const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
const now = () => Math.floor(Date.now() / 1000);

type Reply = { status: number; headers: IncomingHttpHeaders; body: any };
type Options = { bearer?: string; cookie?: string; origin?: string; host?: string };
type Grant = { url: URL; claims: Record<string, unknown>; badSignature?: boolean };

async function fixture(t: TestContext, { pure = false, approve = false } = {}) {
  const { server, db, config } = createApp({
    PBS_DB_PATH: ':memory:', PBS_PUBLIC_URL: origin, PBS_OIDC_ISSUER: issuer,
    PBS_OIDC_CLIENT_ID: clientId, PBS_OIDC_CLIENT_SECRET: clientSecret, PBS_OIDC_MAX_HOURS: '0.5',
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.close();
    await once(server, 'close');
    db.close();
  });
  const address = server.address();
  assert(address && typeof address === 'object');
  const { port } = address;
  db.prepare('UPDATE auth_settings SET methods=?,auto_approve=?,auto_redirect=1').run(
    JSON.stringify(pure ? ['oidc'] : ['password', 'oidc']), Number(approve));
  const metadata = {
    issuer, authorization_endpoint: issuer + '/authorize', token_endpoint: issuer + '/token',
    jwks_uri: issuer + '/jwks', code_challenge_methods_supported: ['S256'],
    id_token_signing_alg_values_supported: ['RS256'], response_types_supported: ['code'],
    token_endpoint_auth_methods_supported: ['client_secret_basic'],
  };
  const grants = new Map<string, Grant>();
  const calls = { token: 0, jwks: 0, onToken: () => {} };
  // Only the shelf listens on loopback. Every provider request is intercepted,
  // while discovery, code exchange and JWKS validation use the installed client.
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url === issuer + '/.well-known/openid-configuration') return Response.json(metadata);
    if (url === issuer + '/jwks') {
      calls.jwks++;
      return Response.json({ keys: [jwk] });
    }
    assert.equal(url, issuer + '/token');
    calls.token++;
    assert.equal(init.method, 'POST');
    const params = new URLSearchParams(String(init.body));
    assert.equal(params.get('redirect_uri'), redirect);
    assert.equal(params.get('grant_type'), 'authorization_code');
    const auth = new Headers(init.headers).get('authorization')!;
    assert.match(auth, /^Basic /);
    assert.equal(decodeURIComponent(Buffer.from(auth.slice(6), 'base64').toString()), clientId + ':' + clientSecret);
    const code = params.get('code')!;
    const grant = grants.get(code)!;
    assert(grant);
    grants.delete(code);
    const verifier = params.get('code_verifier')!;
    assert.equal(createHash('sha256').update(verifier).digest('base64url'), grant.url.searchParams.get('code_challenge'));
    assert(!JSON.stringify(db.prepare('SELECT * FROM auth_transactions').all()).includes(verifier));
    const payload = { iss: issuer, aud: clientId, iat: now(), exp: now() + 120,
      nonce: grant.url.searchParams.get('nonce'), sub: 'subject-A', email: 'same@example.invalid',
      preferred_username: 'admin', groups: ['admin'], ...grant.claims };
    const message = `${encode({ alg: 'RS256', kid: 'test' })}.${encode(payload)}`;
    const signature = sign('RSA-SHA256', Buffer.from(message), privateKey);
    if (grant.badSignature) signature[0] ^= 1;
    calls.onToken();
    return Response.json({ id_token: message + '.' + signature.toString('base64url'), token_type: 'Bearer',
      access_token: 'provider-access', refresh_token: 'provider-refresh' });
  });

  let cookie = '';
  async function send(path: string, body?: object, options: Options = {}): Promise<Reply> {
    const headers = {
      host: options.host ?? 'shelf.example', cookie: options.cookie ?? cookie,
      ...(options.bearer && { authorization: `Bearer ${options.bearer}` }),
      ...(body && { origin: options.origin ?? origin, 'content-type': 'application/json' }),
    };
    const req = request({ host: '127.0.0.1', port, path: '/api/' + path, headers,
      method: body ? 'POST' : 'GET' });
    const response = once(req, 'response');
    req.end(body ? JSON.stringify(body) : undefined);
    const [res] = await response;
    let text = '';
    res.setEncoding('utf8');
    for await (const part of res) text += part;
    return { status: res.statusCode, headers: res.headers, body: text ? JSON.parse(text) : undefined };
  }
  async function ok(path: string, body?: object, bearer?: string) {
    const result = await send(path, body, { bearer });
    assert.equal(result.status, 200, `${path} ${result.status} ${result.body?.error ?? ''}`);
    return result.body;
  }
  async function start(purpose = 'login', bearer?: string, return_to = 'shelf') {
    const result = await send('auth/oidc/start', { purpose, return_to }, { bearer });
    assert.equal(result.status, 200, result.body?.error);
    const setCookie = result.headers['set-cookie']![0];
    assert.match(setCookie, /^__Host-.*; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=\d+$/);
    cookie = setCookie.split(';')[0];
    const url = new URL(result.body.url);
    assert.equal(url.origin + url.pathname, issuer + '/authorize');
    assert.equal(url.searchParams.get('client_id'), clientId);
    assert.equal(url.searchParams.get('redirect_uri'), redirect);
    assert.equal(url.searchParams.get('response_type'), 'code');
    assert.equal(url.searchParams.get('scope'), 'openid');
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    assert(url.searchParams.get('nonce'));
    assert(!url.href.includes(clientSecret));
    return url;
  }
  function callback(url: URL, claims: Grant['claims'] = {}, badSignature = false) {
    const code = randomUUID();
    grants.set(code, { url, claims, badSignature });
    return `auth/oidc/callback?code=${code}&state=${url.searchParams.get('state')}`;
  }
  async function follow(path: string, failure = false, options?: Options) {
    const result = await send(path, undefined, options);
    assert.equal(result.status, 303);
    assert.equal(result.headers['cache-control'], 'no-store');
    assert.equal(result.headers['referrer-policy'], 'no-referrer');
    const location = result.headers.location!;
    assert.match(location, failure ? /^\/readest\/#oidc_error=failed$/ : /^\/readest\/#oidc=[\w-]+$/);
    return location.split('=')[1];
  }
  async function login(sub = 'subject-A') {
    const code = await follow(callback(await start(), { sub }));
    return ok('auth/oidc/exchange', { code });
  }
  async function local(verify = true) {
    const login = await ok('auth/login', { username: 'admin', password: config.adminPassword });
    if (verify) await ok('account/reauth', { password: config.adminPassword }, login.access_token);
    return login.access_token as string;
  }
  async function bind(bearer: string) {
    const url = await start('bind', bearer);
    assert.equal(url.searchParams.get('prompt'), 'select_account');
    const code = await follow(callback(url));
    const result = await ok('auth/oidc/exchange', { code }, bearer);
    assert.deepEqual(result, { ok: true, return_to: 'shelf' });
  }
  return { db, config, metadata, calls, send, ok, start, callback, follow, login, local, bind };
}

test('admin can test, save and enable a connection without environment credentials', async t => {
  const { db, config, send, local, ok, start, metadata, follow, callback } = await fixture(t);
  db.prepare('UPDATE auth_settings SET methods=?,auto_redirect=0').run(JSON.stringify(['password']));
  Object.assign(config.auth!, { issuer: '', clientId: '', clientSecret: '' });
  const path = 'admin/auth/oidc';
  const bearer = await local(false);
  const read = async () => (await send(path, undefined, { bearer })).body;
  const initial = await read();
  assert.equal(initial.has_secret, false);
  assert.equal(initial.redirect_uri, redirect);
  const body = { issuer, client_id: clientId, client_secret: clientSecret, label: '书架单点登录', max_hours: 12, version: initial.version };
  assert.equal((await send(path, body, { bearer })).status, 403);
  assert.deepEqual(await ok(path + '/test', body, bearer), { ok: true });
  assert.deepEqual(await read(), initial);
  await ok('account/reauth', { password: config.adminPassword }, bearer);
  for (const invalid of [{ issuer: 'http://localhost' }, { client_id: ' ' }, { max_hours: 0 }, { label: '' }]) {
    assert.equal((await send(path, { ...body, ...invalid }, { bearer })).status, 400);
  }
  metadata.issuer = issuer + '/different';
  assert.equal((await send(path, body, { bearer })).status, 503);
  assert.deepEqual(await read(), initial);
  metadata.issuer = issuer;
  assert.deepEqual(await ok(path, body, bearer), { ok: true });
  const stored = await read();
  assert.equal(stored.has_secret, true);
  assert.equal(stored.label, body.label);
  assert.equal(stored.version, initial.version + 1);
  assert.ok(!JSON.stringify([stored, db.prepare('SELECT * FROM audit_log').all(), db.prepare('SELECT * FROM auth_oidc_config').all()]).includes(clientSecret));
  assert.deepEqual((await send('auth/methods')).body.methods, ['password']);
  const restart = { ...config, auth: { ...config.auth!, issuer: '', clientSecret: '' } };
  loadOidcSettings(db, restart);
  assert.equal(restart.auth.clientSecret, clientSecret);
  assert.equal(restart.auth.issuer, issuer);
  assert.equal(restart.auth.oidcMaxMs, 43200000);
  await ok('account/reauth', { password: config.adminPassword }, bearer);
  const edit = { ...body, version: stored.version, client_secret: undefined };
  assert.equal((await send(path, { ...edit, client_id: 'another' }, { bearer })).status, 400);
  assert.equal((await send(path, body, { bearer })).status, 409);
  await ok(path, edit, bearer);
  await ok('account/reauth', { password: config.adminPassword }, bearer);
  const methods = ['password', 'oidc'];
  const { snapshot, version } = await ok('admin/auth/preview', { methods }, bearer);
  await ok('admin/auth/transition', { methods, snapshot, version, action: 'save' }, bearer);
  assert.equal((await read()).locked, true);
  assert.equal((await send('auth/methods')).body.oidc_label, body.label);
  const code = await follow(callback(await start()));
  assert.equal((await ok('auth/oidc/exchange', { code })).status, 'profile');
  await ok('account/reauth', { password: config.adminPassword }, bearer);
  assert.equal((await send(path, { ...body, version: (await read()).version }, { bearer })).status, 409);
});

test('OIDC checks discovery before enablement, requires HTTPS, exact issuer and supported endpoints', async t => {
  const { db, config, metadata, send } = await fixture(t);
  db.exec(`UPDATE auth_settings SET methods='["password"]'`);
  const ctx = { db, config } as Ctx;
  await checkOidc(ctx);
  assert.equal((await send('auth/oidc/start', { purpose: 'login' })).status, 403);
  for (const override of [
    { issuer: issuer + '/' }, { authorization_endpoint: 'http://id.example/auth' }, { jwks_uri: '' },
    { token_endpoint: 'http://id.example/token' }, { token_endpoint_auth_methods_supported: ['private_key_jwt'] },
    { code_challenge_methods_supported: ['plain'] }, { id_token_signing_alg_values_supported: ['none'] },
  ]) {
    const saved = { ...metadata };
    Object.assign(metadata, override);
    await assert.rejects(checkOidc(ctx), /OIDC provider unavailable/);
    Object.assign(metadata, saved);
  }
  metadata.token_endpoint_auth_methods_supported = ['client_secret_post'];
  await checkOidc(ctx);
  config.auth!.clientSecret = '';
  await assert.rejects(checkOidc(ctx));
  metadata.token_endpoint_auth_methods_supported = ['none'];
  await checkOidc(ctx);
  config.auth!.publicUrl = 'http://shelf.example';
  await assert.rejects(checkOidc(ctx));
});

test('A3 same-origin, one-use browser-bound state and exchange, cancellation and policy races', async t => {
  const { db, calls, send, ok, start, callback, follow } = await fixture(t, { pure: true });
  assert.equal((await ok('auth/methods')).auto_redirect, true);
  assert.equal((await send('auth/oidc/start', { purpose: 'login' }, { origin: 'https://other.example' })).status, 403);
  assert.equal((await send('auth/oidc/start', { purpose: 'login', return_to: '//other.example' })).status, 400);
  const url = await start();
  const path = callback(url);
  await follow(path, true, { cookie: '' });
  await follow(path, true, { cookie: `__Host-pbs-oidc=${'x'.repeat(43)}` });
  await follow(path, true, { host: 'other.example' });
  await follow(path + '&state=another', true);
  await follow(path.replace(/state=.*/, 'state=other'), true);
  assert.equal(calls.token, 0);
  const code = await follow(path);
  await follow(path, true);
  assert.equal(calls.token, 1);
  assert.equal(calls.jwks, 1);
  assert.equal((await send('auth/oidc/exchange', { code }, { cookie: '' })).status, 400);
  assert.equal((await send('auth/oidc/exchange', { code }, { origin: 'https://other.example' })).status, 403);
  assert.equal((await ok('auth/oidc/exchange', { code })).status, 'profile');
  assert.equal((await send('auth/oidc/exchange', { code })).status, 400);
  const cancelled = callback(await start());
  await follow(cancelled.replace(/code=[^&]+/, 'error=access_denied&error_description=private'), true);
  await follow(cancelled, true);
  const expired = callback(await start());
  db.exec('UPDATE auth_transactions SET expires_at=0');
  await follow(expired, true);
  const stale = callback(await start());
  db.exec('UPDATE auth_settings SET version=version+1');
  await follow(stale, true);
  calls.onToken = () => db.exec('UPDATE auth_settings SET version=version+1');
  await follow(callback(await start()), true);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM session_families').get()!.n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM user_oidc_identities').get()!.n, 0);
  assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM audit_log').all()), /provider-access|private|code=|state=/);
});

test('OIDC rejects invalid signature, nonce, issuer, audience, authorized party, subject and timestamps', async t => {
  const { db, calls, start, callback, follow } = await fixture(t);
  const bad = callback(await start(), {}, true);
  await follow(bad, true);
  assert.equal(calls.jwks, 1);
  await follow(bad, true);
  for (const claims of [
    { nonce: 'other' }, { iss: issuer + '/' }, { aud: 'other' }, { azp: 'other' },
    { aud: [clientId, 'other'] }, { aud: [clientId, 'other'], azp: 'other' },
    { sub: '' }, { sub: 'a'.repeat(256) }, { exp: now() - 1 }, { nbf: now() + 600 }, { iat: now() + 120 },
  ]) await follow(callback(await start(), claims), true);
  const success = callback(await start(), { aud: [clientId, 'other'], azp: clientId });
  const code = await follow(success);
  const data = JSON.stringify(db.prepare('SELECT * FROM auth_transactions').all());
  for (const value of [clientSecret, 'provider-access', 'provider-refresh', code, 'same@example.invalid']) {
    assert(!data.includes(value));
  }
});

test('A5 explicit first join, unique username, pending approval, ACL, disablement and same email with distinct subjects', async t => {
  const { db, send, ok, login, local, start, follow, callback } = await fixture(t);
  assert.equal((await ok('auth/methods')).auto_redirect, false);
  const { transaction, status } = await login();
  assert.equal(status, 'profile');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM user_oidc_identities').get()!.n, 0);
  const path = 'auth/oidc/complete-profile';
  const body = { transaction, username: '  new-reader  ' };
  assert.equal((await send(path, body, { cookie: '' })).status, 400);
  for (const username of [undefined, '  ', 'x'.repeat(101)]) {
    assert.equal((await send(path, { transaction, username })).status, 400);
  }
  assert.equal((await send(path, { ...body, role: 'admin' })).status, 400);
  assert.equal((await send(path, { transaction, username: ' admin ' })).status, 409);
  assert.deepEqual(await ok(path, body), { status: 'pending' });
  assert.equal((await send(path, body)).status, 400);
  const user = findUserByUsername(db, 'new-reader')!;
  assert.equal(user.displayName, user.username);
  assert.equal(user.passwordHash, null);
  assert.equal(user.role, 'member');
  assert.equal(user.pending, true);
  assert.equal(user.accessScope, 'selected');
  assert.deepEqual(user.allowedBookIds, []);
  assert.deepEqual(user.allowedGroupIds, []);
  assert.deepEqual(await login(), { status: 'pending' });
  db.prepare('UPDATE users SET disabled=1 WHERE id=?').run(user.id);
  assert.deepEqual(await login(), { status: 'disabled' });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM session_families').get()!.n, 0);
  db.prepare('UPDATE users SET disabled=0 WHERE id=?').run(user.id);
  const beforeApproval = await follow(callback(await start()));
  const admin = await local();
  await ok('admin/auth/approve', { id: user.id }, admin);
  assert.deepEqual(await ok('auth/oidc/exchange', { code: beforeApproval }), { status: 'pending' });
  const session = await login();
  assert.equal(session.user.id, user.id);
  assert.equal(session.user.username, user.username);
  assert.equal((await ok('auth/methods')).auto_redirect, false);
  assert.equal((await send('admin/auth/settings', undefined, { bearer: session.access_token })).status, 403);
  const books = await ok('books', undefined, session.access_token);
  assert.deepEqual(books.books, []);
  const book = db.prepare('SELECT id FROM books LIMIT 1').get()!;
  assert.notEqual((await send(`books/${book.id}`, undefined, { bearer: session.access_token })).status, 200);
  assert.equal((await login('subject-B')).status, 'profile');
  db.prepare('UPDATE users SET disabled=1 WHERE id=?').run(user.id);
  assert.deepEqual(await login(), { status: 'disabled' });
  assert.equal((await send('books', undefined, { bearer: session.access_token })).status, 401);
  assert.equal((await send('auth/refresh', { refresh_token: session.refresh_token })).status, 401);
});

test('A3 concurrent first join creates one mapped member, absolute session expiry, logout and last credential protection', async t => {
  const { db, login, send, ok, start, follow, callback } = await fixture(t, { pure: true, approve: true });
  const first = await login();
  const second = await login();
  const results = await Promise.all([first, second].map(({ transaction }, i) =>
    send('auth/oidc/complete-profile', { transaction, username: `user${i}`, display_name: 'Reader' })));
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM users WHERE username LIKE ?').get('user%')!.n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM user_oidc_identities').get()!.n, 1);
  const session = results.find(r => r.status === 200)!.body;
  assert.equal(session.user.access_scope, 'selected');
  assert.equal(session.user.display_name, 'Reader');
  assert(session.access_expires_in_ms > 0 && session.access_expires_in_ms <= 1_800_000);
  const before = db.prepare('SELECT absolute_expires_at FROM session_families').get()!;
  const rotated = await ok('auth/refresh', { refresh_token: session.refresh_token });
  assert.deepEqual(db.prepare('SELECT absolute_expires_at FROM session_families').get(), before);
  const bearer = rotated.access_token;
  for (const claims of [{}, { auth_time: now() - 15 }, { auth_time: now() + 100 }, { sub: 'other', auth_time: now() }]) {
    const url = await start('reauth', bearer);
    assert.equal(url.searchParams.get('prompt'), 'login');
    assert.equal(url.searchParams.get('max_age'), '0');
    await follow(callback(url, claims), true);
  }
  const code = await follow(callback(await start('reauth', bearer), { auth_time: now() }));
  await ok('auth/oidc/exchange', { code }, bearer);
  assert.equal((await send('account/oidc/unlink', {}, { bearer })).status, 409);
  await ok('auth/logout', { refresh_token: rotated.refresh_token }, bearer);
  assert.equal((await send('auth/refresh', { refresh_token: rotated.refresh_token })).status, 401);
  assert.equal((await send('books', undefined, { bearer })).status, 401);
  const next = await login();
  assert.equal(next.user.id, session.user.id);
  db.exec('UPDATE session_families SET absolute_expires_at=1');
  assert.equal((await send('auth/refresh', { refresh_token: next.refresh_token })).status, 401);
});

test('A5 binding requires original recent family, admin uses only a local proof, unlink revokes only OIDC', async t => {
  const { config, db, local, login, send, ok, start, callback, follow, bind } = await fixture(t);
  const bearer = await local(false);
  const before = findUserByUsername(db, 'admin');
  assert.equal((await send('auth/oidc/start', { purpose: 'bind' }, { bearer })).status, 403);
  const owner = await local();
  const abandoned = callback(await start('bind', owner));
  await ok('auth/logout', {}, owner);
  await follow(abandoned, true);
  const verified = await local();
  const stale = callback(await start('bind', verified));
  db.exec('UPDATE auth_proofs SET expires_at=0');
  await follow(stale, true);
  const active = await local();
  const created = await start('bind', active);
  assert.equal(created.searchParams.get('prompt'), 'select_account');
  const code = await follow(callback(created));
  assert.equal((await send('auth/oidc/exchange', { code }, { bearer })).status, 403);
  assert.equal((await send('auth/oidc/exchange', { code }, { bearer: active })).status, 400);
  await bind(active);
  assert.deepEqual(findUserByUsername(db, 'admin'), before);
  const session = await login();
  assert.equal(session.user.id, before!.id);
  assert.equal((await send('auth/oidc/start', { purpose: 'reauth' }, { bearer })).status, 403);
  assert.equal((await send('auth/oidc/start', { purpose: 'reauth', return_to: 'admin' }, { bearer })).status, 400);
  await ok('account/reauth', { password: config.adminPassword }, bearer);
  const pendingLogin = await follow(callback(await start()));
  const inflight = callback(await start());
  const unrelated = callback(await start(), { sub: 'another' });
  await ok('account/oidc/unlink', {}, bearer);
  await follow(inflight, true);
  assert.equal((await ok('auth/oidc/exchange', { code: await follow(unrelated) })).status, 'profile');
  assert.equal((await send('auth/oidc/exchange', { code: pendingLogin })).status, 400);
  assert.equal((await send('auth/refresh', { refresh_token: session.refresh_token })).status, 401);
  assert.equal((await send('books', undefined, { bearer: session.access_token })).status, 401);
  assert.equal((await send('books', undefined, { bearer })).status, 200);
  // Unlink revokes the OIDC families, not an independently verified local proof.
  assert.equal((await send('auth/oidc/start', { purpose: 'bind' }, { bearer })).status, 200);
});

test('OIDC-only administrators can confirm locally without enabling local login or contacting the issuer', async t => {
  const { db, config, local, bind, login, send, ok, calls } = await fixture(t);
  const original = await local();
  await bind(original);
  const oidc = await login();
  const bearer = oidc.access_token;
  const proof = { password: config.adminPassword };
  db.prepare('UPDATE users SET disabled=1 WHERE role=?').run('member');
  await ok('account/reauth', proof, bearer);
  const methods = ['oidc'];
  const { snapshot, version } = await ok('admin/auth/preview', { methods }, bearer);
  await ok('admin/auth/transition', { methods, snapshot, version, action: 'save' }, bearer);
  assert.equal((await send('books', undefined, { bearer: original })).status, 401);
  const security = async () => (await send('account/security', undefined, { bearer })).body;
  assert.equal((await security()).admin_verification, 'password');
  const requests = calls.token;
  assert.equal((await send('auth/login', { username: 'admin', ...proof })).status, 401);
  const revoke = { user_id: findUserByUsername(db, 'kid')!.id };
  assert.equal((await send('admin/auth/revoke', revoke, { bearer })).status, 403);
  assert.equal((await send('account/reauth', { password: randomUUID() }, { bearer })).status, 403);
  assert.equal((await send('admin/auth/revoke', revoke, { bearer })).status, 403);
  await ok('account/reauth', proof, bearer);
  await ok('admin/auth/revoke', revoke, bearer);
  assert.equal(calls.token, requests);
  assert.equal((await send('auth/oidc/start', { purpose: 'reauth' }, { bearer })).status, 403);
  await ok('account/local-credentials', { password: null }, bearer);
  const again = await login();
  assert.equal(again.user.id, oidc.user.id);
  const token = again.access_token;
  assert.equal((await send('account/security', undefined, { bearer: token })).body.admin_verification, 'none');
  await ok('admin/auth/revoke', revoke, token);
  assert.ok(db.prepare("SELECT 1 FROM audit_log WHERE action='auth.admin.verification' AND detail='method=none'").get());
  await ok('account/local-credentials', proof, token);
  assert.equal((await send('admin/auth/revoke', revoke, { bearer: token })).status, 403);
  assert.equal((await send('auth/login', { username: 'admin', ...proof })).status, 401);
  assert.deepEqual((await send('auth/methods')).body.methods, ['oidc']);
});

test('A5 an unbound login cannot overwrite an existing account or race its explicit binding', async t => {
  const { db, local, login, send, ok, start, callback, follow, bind } = await fixture(t);
  const { transaction } = await login();
  const bearer = await local();
  assert.equal((await send('auth/oidc/exchange', { code: transaction }, { bearer })).status, 400);
  await bind(bearer);
  assert.equal((await send('auth/oidc/complete-profile', { transaction, username: 'duplicate' })).status, 409);
  assert.equal(findUserByUsername(db, 'duplicate'), null);
  const kid = await ok('auth/login', { username: 'kid', password: 'dev-password' });
  await ok('account/reauth', { password: 'dev-password' }, kid.access_token);
  await follow(callback(await start('bind', kid.access_token)), true);
  assert.equal((await login()).user.username, 'admin');
  const other = await login('other');
  const code = await follow(callback(await start()));
  db.exec('UPDATE auth_settings SET version=version+1');
  assert.equal((await send('auth/oidc/exchange', { code })).status, 400);
  assert.equal((await send('auth/oidc/complete-profile', { transaction: other.transaction, username: 'other' })).status, 400);
});

test('administrator revocation invalidates older profile and callback only for that identity', async t => {
  const { db, local, login, ok, send, bind, follow, start, callback } = await fixture(t);
  const { transaction } = await login();
  const admin = await local();
  await bind(admin);
  const session = await login();
  const earlier = callback(await start());
  const credential = db.prepare('SELECT id FROM user_oidc_identities WHERE user_id=?').get(session.user.id)!;
  await ok('admin/auth/revoke', { method: 'oidc', credential_id: credential.id, user_id: session.user.id }, admin);
  await follow(earlier, true);
  assert.equal((await send('auth/oidc/complete-profile', { transaction, username: 'duplicate' })).status, 400);
  assert.equal(findUserByUsername(db, 'duplicate'), null);
  assert.equal((await send('books', undefined, { bearer: session.access_token })).status, 401);
  assert.equal((await send('books', undefined, { bearer: admin })).status, 200);
  assert.equal((await login()).status, 'profile');
});
