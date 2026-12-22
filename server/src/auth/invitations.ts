import { randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { AdminInputError, parseUserInput, requireExistingIds, str, updateUser } from '../admin.ts';
import { recordAudit } from '../audit.ts';
import type { Config } from '../config.ts';
import { verifyPassword } from '../db.ts';
import { assertCurrentAdmin, requireAdmin } from '../routes/access.ts';
import type { Ctx } from '../routes/context.ts';
import { HttpError, json, objectBody } from '../routes/io.ts';
import {
  atomic, issue, methods, newMember, passwordHash, putTx, requireMethod, requireReady, requireRecent,
  takeTx, tokenHash, username, version, type Method,
} from './common.ts';
import { registrationOptions, storePasskey, verifyRegistration } from './passkeys.ts';

type Local = Exclude<Method, 'oidc'>;
type Purpose = 'new' | 'activate' | 'recover';
type Body = Record<string, unknown>;
type Invitation = {
  id: string; purpose: Purpose; user_id: string | null; display_name: string; methods: string;
  grants: string; handle: string; created_by: string; local_admin: number; expires_at: number;
  used_at: number | null; revoked_at: number | null;
};
type Target = { id: string; username: string; display_name: string; webauthn_handle: string | null; registered: number };
type Pending = { id: string; browser: string; version: number; expires: number };
type Profile = { username: string; displayName: string; handle: string; userId?: string };
type Registration = Pending & { profile: Profile; challenge: string; rpId: string };
const transactionTTL = 300_000;
const random = () => randomBytes(32).toString('base64url');
const invalid = () => new HttpError(400, 'invalid or expired invitation');
const open = 'used_at IS NULL AND revoked_at IS NULL';
const grantFields = ['access_scope', 'allowed_book_ids', 'allowed_group_ids', 'age_limit', 'include_unknown'];

export function ensureInvitations(db: DatabaseSync) {
  // A temporary suspension, promotion or credential change must not leave a reusable link.
  db.exec(`
    CREATE TABLE IF NOT EXISTS auth_invitations (
      id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE,
      purpose TEXT NOT NULL CHECK (purpose IN ('new','activate','recover')),
      user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
      display_name TEXT NOT NULL, methods TEXT NOT NULL, grants TEXT NOT NULL, handle TEXT NOT NULL,
      created_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, local_admin INTEGER NOT NULL,
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER, revoked_at INTEGER,
      CHECK ((purpose = 'new') = (user_id IS NULL)),
      CHECK (local_admin = 0 OR (user_id = created_by AND methods = '["passkey"]'))
    );
    CREATE INDEX IF NOT EXISTS invitations_target ON auth_invitations(user_id) WHERE ${open};
    CREATE INDEX IF NOT EXISTS invitations_creator ON auth_invitations(created_by) WHERE ${open};
    CREATE TRIGGER IF NOT EXISTS invitation_account_change AFTER UPDATE OF disabled,pending,role,username ON users
    WHEN NEW.disabled OR NEW.pending OR NEW.role <> OLD.role OR NEW.username <> OLD.username BEGIN
      UPDATE auth_invitations SET revoked_at = unixepoch() * 1000 WHERE ${open} AND
        (user_id = NEW.id OR (created_by = NEW.id AND (NEW.disabled OR NEW.pending OR NEW.role <> 'admin')));
    END;
    CREATE TRIGGER IF NOT EXISTS invitation_password_change AFTER UPDATE OF password_hash ON users
    WHEN OLD.password_hash IS NOT NEW.password_hash BEGIN
      UPDATE auth_invitations SET revoked_at = unixepoch() * 1000
        WHERE ${open} AND user_id = NEW.id AND json_extract(methods,'$[0]') = 'password';
    END;
    ${['INSERT', 'DELETE'].map(event => `
    CREATE TRIGGER IF NOT EXISTS invitation_key_${event} AFTER ${event} ON user_passkeys BEGIN
      UPDATE auth_invitations SET revoked_at = unixepoch() * 1000
        WHERE ${open} AND user_id = ${event === 'INSERT' ? 'NEW' : 'OLD'}.user_id AND json_extract(methods,'$[0]') = 'passkey';
    END;`).join('')}
  `);
}

function intersection(row: Pick<Invitation, 'methods'>, allowed: Method[]): Local[] {
  return (JSON.parse(row.methods) as Local[]).filter(method => allowed.includes(method));
}

export function invalidateInvitations(db: DatabaseSync, allowed: Method[]): void {
  atomic(db, () => {
    const now = Date.now();
    const rows = db.prepare(`SELECT id,methods FROM auth_invitations WHERE ${open} AND expires_at > ?`)
      .all(now) as Pick<Invitation, 'id' | 'methods'>[];
    const update = db.prepare('UPDATE auth_invitations SET methods = ?, revoked_at = ? WHERE id = ?');
    for (const row of rows) {
      const keep = intersection(row, allowed);
      if (JSON.stringify(keep) !== row.methods) update.run(keep.length ? JSON.stringify(keep) : row.methods, keep.length ? null : now, row.id);
    }
  });
}

function only(body: Body, fields: string[]) {
  if (Object.keys(body).some(key => !fields.includes(key))) throw new HttpError(400, 'unexpected invitation field');
}

function target(db: DatabaseSync, config: Config, userId: string, method: Local, admin: boolean): Target {
  const account = db.prepare(`SELECT id,username,display_name,webauthn_handle,
    CASE WHEN ? = 'password' THEN password_hash IS NOT NULL ELSE EXISTS (
      SELECT 1 FROM user_passkeys WHERE user_id = users.id AND rp_id = ?) END AS registered
    FROM users WHERE id = ? AND role = ? AND disabled = 0 AND pending = 0`)
    .get(method, config.auth?.rpId ?? '', userId, admin ? 'admin' : 'member') as Target | undefined;
  if (!account) throw invalid();
  return account;
}

function create(db: DatabaseSync, config: Config, actor: string, body: Body, localAdmin = false) {
  const { purpose, methods: requested } = body;
  if (purpose !== 'new' && purpose !== 'activate' && purpose !== 'recover') throw invalid();
  only(body, ['purpose', 'methods', 'ttl_minutes', 'replace_id', ...(purpose === 'new' ? ['display_name', ...grantFields] : ['user_id'])]);
  if (!Array.isArray(requested) || !requested.length || new Set(requested).size !== requested.length ||
      requested.some(m => m !== 'password' && m !== 'passkey') || (purpose !== 'new' && requested.length !== 1)) throw invalid();
  for (const method of requested) {
    requireMethod(db, method);
    requireReady({ config, db } as Ctx, method);
  }
  const ttl = body.ttl_minutes === undefined ? (purpose === 'new' ? 1440 : 15) : body.ttl_minutes;
  if (typeof ttl !== 'number' || !Number.isInteger(ttl) || ttl < 1 || ttl > (purpose === 'new' ? 10080 : 60)) {
    throw new HttpError(400, 'invalid invitation lifetime');
  }
  const account = purpose === 'new' ? null : target(db, config, str(body.user_id, 'user_id', 100, true), requested[0], localAdmin);
  if (account && Boolean(account.registered) !== (purpose === 'recover')) throw invalid();
  const userId = account?.id ?? null;
  const now = Date.now();
  let input = parseUserInput({ access_scope: 'selected', ...body }, false);
  if (body.replace_id !== undefined) {
    const previous = db.prepare('SELECT * FROM auth_invitations WHERE id = ? AND used_at IS NULL AND local_admin = 0')
      .get(str(body.replace_id, 'replace_id', 100, true)) as Invitation | undefined;
    if (!previous || previous.user_id !== userId || previous.purpose !== purpose ||
        requested.some(m => !JSON.parse(previous.methods).includes(m))) throw invalid();
    input = JSON.parse(previous.grants);
    db.prepare('UPDATE auth_invitations SET revoked_at = coalesce(revoked_at, ?) WHERE id = ?').run(now, previous.id);
  }
  requireExistingIds(db, 'books', input.allowedBookIds ?? [], 'allowed_book_ids');
  requireExistingIds(db, 'book_groups', input.allowedGroupIds ?? [], 'allowed_group_ids');
  if (userId) {
    db.prepare(`UPDATE auth_invitations SET revoked_at = ? WHERE ${open} AND user_id = ? AND methods = ?`)
      .run(now, userId, JSON.stringify(requested));
  }
  const id = randomUUID();
  const token = random();
  const expires_at = now + ttl * 60000;
  db.prepare(`INSERT INTO auth_invitations
    (id,token_hash,purpose,user_id,display_name,methods,grants,handle,created_by,local_admin,created_at,expires_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, tokenHash(token), purpose, userId, account?.display_name ?? input.displayName ?? '',
      JSON.stringify(requested), JSON.stringify(input), account?.webauthn_handle ?? random(), actor, Number(localAdmin), now, expires_at);
  recordAudit(db, { actor_id: localAdmin ? null : actor, action: localAdmin ? 'auth.cli.invite' : 'auth.invitation.create',
    target: userId ?? id, outcome: 'success', detail: `${purpose} ${requested.join(',')} ${id}` });
  return { id, url: `${config.auth?.publicUrl ?? ''}/readest/#invite=${token}`, expires_at };
}

// Called only by the local maintenance command, in its confirmed write transaction.
export function inviteAdministrator(db: DatabaseSync, config: Config, id: string) {
  const purpose = target(db, config, id, 'passkey', true).registered ? 'recover' : 'activate';
  return create(db, config, id, { user_id: id, purpose, methods: ['passkey'] }, true);
}

function manage(ctx: Ctx, action: string) {
  const admin = requireAdmin(ctx);
  const actor = admin.id;
  const { db } = ctx;
  if (action === 'list') {
    const now = Date.now();
    const rows = db.prepare(`SELECT id,purpose,user_id,display_name,methods,created_by,expires_at,used_at,revoked_at
      FROM auth_invitations WHERE local_admin = 0 ORDER BY created_at DESC`).all();
    return { invitations: rows.map(({ used_at, revoked_at, ...row }) => ({ ...row, methods: JSON.parse(String(row.methods)),
      status: used_at != null ? 'used' : revoked_at != null ? 'revoked' : Number(row.expires_at) <= now ? 'expired' : 'active' })) };
  }
  return atomic(db, () => {
    assertCurrentAdmin(ctx, admin);
    requireRecent(ctx);
    const body = objectBody(ctx);
    if (action === 'create') return create(db, ctx.config, actor, body);
    only(body, ['id']);
    const id = str(body.id, 'id', 100, true);
    const changed = db.prepare(`UPDATE auth_invitations SET revoked_at = ? WHERE id = ? AND ${open} AND local_admin = 0`)
      .run(Date.now(), id).changes;
    if (!changed) throw invalid();
    recordAudit(db, { actor_id: actor, action: 'auth.invitation.revoke', target: id, outcome: 'success' });
    return { ok: true };
  });
}

function active(db: DatabaseSync, config: Config, id: string, method?: Local) {
  const row = db.prepare(`SELECT * FROM auth_invitations WHERE id = ? AND ${open} AND expires_at > ? AND EXISTS
    (SELECT 1 FROM users WHERE id = created_by AND role = 'admin' AND disabled = 0 AND pending = 0)`)
    .get(id, Date.now()) as Invitation | undefined;
  if (!row) throw invalid();
  const allowed = intersection(row, methods(db));
  if (!allowed.length || (method && !allowed.includes(method))) throw invalid();
  const account = row.user_id ? target(db, config, row.user_id, allowed[0], Boolean(row.local_admin)) : null;
  if (account && Boolean(account.registered) !== (row.purpose === 'recover')) throw invalid();
  return { row, account, allowed };
}

const cookieName = '__Host-pbs-invitation';
function browser(ctx: Ctx, create = false) {
  const cookies = (ctx.req.headers.cookie ?? '').split(';').map(s => s.trim()).filter(s => s.startsWith(`${cookieName}=`));
  const existing = cookies[0]?.slice(cookieName.length + 1);
  if (cookies.length > 1 || (existing && !/^[A-Za-z0-9_-]{43}$/.test(existing)) || (!existing && !create)) throw invalid();
  const value = existing || random();
  if (create) ctx.res.setHeader('Set-Cookie', `${cookieName}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=600`);
  return tokenHash(value);
}

function resolve(ctx: Ctx, body: Body) {
  only(body, ['token']);
  const { db } = ctx;
  const found = db.prepare('SELECT id FROM auth_invitations WHERE token_hash = ?').get(tokenHash(str(body.token, 'token', 100, true)));
  if (!found) throw invalid();
  const { row, account, allowed } = active(db, ctx.config, String(found.id));
  const transaction = putTx(db, 'invite', { id: row.id, browser: browser(ctx, true), version: version(db),
    expires: Date.now() + transactionTTL }, transactionTTL);
  return { transaction, purpose: row.purpose, methods: allowed, display_name: account?.display_name ?? row.display_name, username: account?.username };
}

function check(ctx: Ctx, tx: Pending, method: Local) {
  if (tx.version !== version(ctx.db) || tx.browser !== browser(ctx) || tx.expires <= Date.now()) throw invalid();
  requireReady(ctx, method);
  return active(ctx.db, ctx.config, tx.id, method);
}

function profile(db: DatabaseSync, body: Body, { account, row }: ReturnType<typeof active>): Profile {
  if (account) {
    if (body.username !== undefined && body.username !== account.username ||
        body.display_name !== undefined && body.display_name !== account.display_name) throw invalid();
    return { username: account.username, displayName: account.display_name, userId: account.id, handle: account.webauthn_handle ?? row.handle };
  }
  const name = username(body.username);
  if (db.prepare('SELECT 1 FROM users WHERE username = ?').get(name)) throw new HttpError(409, 'username already exists');
  const display = body.display_name === undefined ? row.display_name : str(body.display_name, 'display_name', 100);
  return { username: name, displayName: display || name, handle: row.handle };
}

async function options(ctx: Ctx, body: Body) {
  only(body, ['transaction', 'username', 'display_name']);
  const tx = takeTx<Pending>(ctx.db, 'invite', str(body.transaction, 'transaction', 200, true));
  const subject = profile(ctx.db, body, check(ctx, tx, 'passkey'));
  const rpId = ctx.config.auth!.rpId;
  const result = await registrationOptions(ctx, subject);
  return atomic(ctx.db, () => {
    check(ctx, tx, 'passkey');
    const transaction = putTx(ctx.db, 'invite-register', { ...tx, profile: subject, challenge: result.challenge,
      rpId, expires: Date.now() + transactionTTL }, transactionTTL);
    return { transaction, options: result.options };
  });
}

async function complete(ctx: Ctx, body: Body) {
  const { db } = ctx;
  const { method } = body;
  if (method !== 'passkey' && method !== 'password') throw invalid();
  only(body, ['method', 'transaction', 'username', 'display_name', ...(method === 'password' ? ['password'] : ['response', 'name'])]);
  const transaction = str(body.transaction, 'transaction', 200, true);
  const registration = method === 'passkey' ? takeTx<Registration>(db, 'invite-register', transaction) : null;
  const tx = registration ?? takeTx<Pending>(db, 'invite', transaction);
  const current = check(ctx, tx, method);
  const subject = registration?.profile ?? profile(db, body, current);
  if (registration && (body.username !== undefined && username(body.username) !== subject.username ||
      body.display_name !== undefined && (str(body.display_name, 'display_name', 100) || subject.username) !== subject.displayName)) throw invalid();
  const hash = method === 'password' ? passwordHash(body.password) : null;
  if (hash && !await verifyPassword(String(body.password).trim(), hash)) throw invalid();
  const key = registration ? await verifyRegistration(ctx, registration.challenge, body.response) : null;
  return atomic(db, () => {
    const { row, account } = check(ctx, tx, method);
    if (registration && (registration.rpId !== ctx.config.auth?.rpId || key?.rpId !== registration.rpId)) throw invalid();
    if (account && (account.id !== subject.userId || account.username !== subject.username ||
        (account.webauthn_handle ?? row.handle) !== subject.handle)) throw invalid();
    const now = Date.now();
    if (!db.prepare(`UPDATE auth_invitations SET used_at = ? WHERE id = ? AND ${open} AND expires_at > ?`)
      .run(now, row.id, now).changes) throw invalid();
    const id = account?.id ?? newMember(db, subject.username, subject.displayName, hash, false, subject.handle);
    if (!account) updateUser(db, id, { ...JSON.parse(row.grants), displayName: subject.displayName });
    if (key && db.prepare('SELECT 1 FROM user_passkeys WHERE id = ?').get(key.credential.id)) {
      throw new HttpError(409, 'passkey already registered');
    }
    if (row.purpose === 'recover' || row.local_admin) {
      ctx.sessions.revokeMatching({ userId: id });
      if (key) db.prepare('DELETE FROM user_passkeys WHERE user_id = ?').run(id);
      db.prepare(`UPDATE auth_invitations SET revoked_at = ? WHERE user_id = ? AND ${open}`).run(now, id);
    }
    let credentialId = 'password';
    if (key) {
      if (account && !account.webauthn_handle) db.prepare('UPDATE users SET webauthn_handle = ? WHERE id = ?').run(subject.handle, id);
      credentialId = storePasskey(db, id, key, str(body.name, 'name', 100) || 'Passkey');
    } else if (account) {
      db.prepare('UPDATE users SET password_hash = ?, password_verified_at = NULL WHERE id = ?').run(hash, id);
    }
    const session = issue(ctx, id, method, credentialId);
    recordAudit(db, { actor_id: id, action: 'auth.invitation.complete', target: row.id,
      detail: `${row.purpose} ${method}`, outcome: 'success' });
    return session;
  });
}

export async function inviteRoute(ctx: Ctx, action: string) {
  ctx.res.setHeader('Referrer-Policy', 'no-referrer');
  try {
    if (['list', 'create', 'revoke'].includes(action)) return json(ctx.res, 200, manage(ctx, action));
    const body = objectBody(ctx);
    if (action === 'resolve') return json(ctx.res, 200, atomic(ctx.db, () => resolve(ctx, body)));
    if (action === 'options') return json(ctx.res, 200, await options(ctx, body));
    if (action === 'complete') return json(ctx.res, 200, await complete(ctx, body));
    throw new HttpError(404, 'unknown invitation action');
  } catch (error) {
    if (error instanceof AdminInputError) throw new HttpError(400, error.message);
    throw error;
  }
}
