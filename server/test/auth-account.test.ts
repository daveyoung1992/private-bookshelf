import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { auth, jsonBody, startTestServer } from './helpers.ts';
import { canRead } from '../src/acl.ts';
import { findUserByUsername, listBooks } from '../src/db.ts';

const local = 'password';

test('account session IDs are scoped, proofs are family-bound, and changing a secret closes old sessions', async t => {
  const app = await startTestServer();
  t.after(() => app.close());
  const { adminUsername, adminPassword } = app.config;
  const first = await app.login(adminUsername, adminPassword);
  const other = await app.login(adminUsername, adminPassword);
  const reader = await app.login('guest', 'dev-password');
  const request = (bearer: string, name: string, body?: object) =>
    app.request('/api/account/' + name, auth(bearer, body && jsonBody(body)));
  const security = await request(first, 'security');
  const info = await security.json();
  assert.deepEqual(info.verified, [local]);
  assert.equal(info.sessions.length, 2);
  const current = info.sessions.find((s: { current: boolean }) => s.current);
  assert.equal(current.method, local);
  assert.equal((await request(reader, 'sessions/revoke', { id: current.id })).status, 404);
  assert.equal((await request(first, 'reauth', { [local]: adminPassword })).status, 200);
  assert.equal((await request(other, 'local-credentials', { [local]: randomUUID() })).status, 403);
  assert.equal((await request(first, 'local-credentials', { [local]: null })).status, 409);
  assert.equal((await request(first, 'sessions/revoke', { others: true })).status, 200);
  assert.equal((await request(other, 'security')).status, 401);
  assert.equal((await request(reader, 'security')).status, 200);
  const next = randomUUID();
  assert.equal((await request(first, 'local-credentials', { [local]: next })).status, 200);
  assert.equal((await request(first, 'security')).status, 401);
  assert.ok(await app.login(adminUsername, next));
});

test('pending members cannot read a book even with an explicit grant', async t => {
  const app = await startTestServer();
  t.after(() => app.close());
  const user = findUserByUsername(app.db, 'guest')!;
  const allowed = listBooks(app.db).find(book => canRead(user, book))!;
  assert.ok(allowed);
  assert.equal(canRead({ ...user, pending: true }, allowed), false);
});
