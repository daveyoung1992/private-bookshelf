import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { bearerToken } from '../auth.ts';
import { recordAudit } from '../audit.ts';
import { hashPassword, validPasswordHash, withImmediateTransaction } from '../db.ts';
import type { Ctx } from '../routes/context.ts';
import { HttpError } from '../routes/io.ts';

export type Method = 'password' | 'passkey' | 'oidc';

export function ensureCommon(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS auth_transactions (
    token_hash TEXT PRIMARY KEY, purpose TEXT NOT NULL, version INTEGER NOT NULL,
    expires_at INTEGER NOT NULL, data TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS auth_transactions_expiry ON auth_transactions(expires_at);
  CREATE TABLE IF NOT EXISTS auth_proofs (
    family TEXT PRIMARY KEY REFERENCES session_families(family) ON DELETE CASCADE,
    version INTEGER NOT NULL, method TEXT NOT NULL, credential_id TEXT NOT NULL, expires_at INTEGER NOT NULL
  );`);
  db.prepare('DELETE FROM auth_transactions WHERE expires_at<=?').run(Date.now());
}

export function atomic<T>(db: DatabaseSync, fn: () => T): T {
  return db.isTransaction ? fn() : withImmediateTransaction(db, fn);
}

export function methods(db: DatabaseSync): Method[] {
  return JSON.parse(String(db.prepare('SELECT methods FROM auth_settings WHERE id=1').get()?.methods));
}

export function version(db: DatabaseSync): number {
  return Number(db.prepare('SELECT version FROM auth_settings WHERE id=1').get()?.version);
}

export function publicMethods(ctx: Ctx) {
  const row = ctx.db.prepare('SELECT target,auto_redirect FROM auth_settings WHERE id=1').get()!;
  const active = methods(ctx.db);
  return { methods: active, oidc_label: active.includes('oidc') ? ctx.config.auth?.oidcLabel || '统一账号' : '',
    auto_redirect: active.length === 1 && active[0] === 'oidc' && !!row.auto_redirect,
    target: row.target ? JSON.parse(String(row.target)) as Method[] : null };
}

export function enabled(db: DatabaseSync, method: Method) { return methods(db).includes(method); }
export function requireMethod(db: DatabaseSync, method: Method) {
  if (!enabled(db, method)) throw new HttpError(403, 'authentication method disabled');
}

function secureOrigin(value: string) {
  if (!URL.canParse(value)) return false;
  const u = new URL(value);
  return !u.username && !u.password && !u.search && !u.hash && (u.protocol === 'https:' ||
    (u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)));
}

export function requireReady(ctx: Ctx, method: Method) {
  if (method === 'password') return;
  const a = ctx.config.auth;
  if (a && secureOrigin(a.publicUrl)) {
    if (method === 'oidc' && a.clientId && a.publicUrl.startsWith('https://') && a.issuer.startsWith('https://') && secureOrigin(a.issuer)) return;
    if (method === 'passkey' && a.rpId && a.origins.includes(a.publicUrl) && a.origins.every(o => {
      if (!secureOrigin(o)) return false;
      const host = new URL(o).hostname;
      return host === a.rpId || host.endsWith('.' + a.rpId);
    })) return;
  }
  throw new HttpError(409, 'authentication method not configured');
}

export function family(ctx: Ctx) {
  const session = ctx.sessions.authenticateSession(bearerToken(ctx.req.headers.authorization));
  if (!session || session.user.id !== ctx.user?.id) throw new HttpError(401, 'authentication required');
  return session.family;
}

export function audit(ctx: Ctx, action: string, detail?: string) {
  recordAudit(ctx.db, { actor_id: ctx.user?.id, actor_username: ctx.user?.username, action, detail, outcome: 'success' });
}

export function issue(ctx: Ctx, userId: string, method: Method, credentialId: string) {
  requireMethod(ctx.db, method);
  const expires = method === 'oidc' ? Date.now() + (ctx.config.auth?.oidcMaxMs ?? 86400000) : undefined;
  const login = ctx.sessions.issueVerified(userId, method, credentialId, expires);
  recordAudit(ctx.db, { actor_id: userId, actor_username: login.user.username, action: 'auth.login', outcome: 'success', detail: method });
  return { access_token: login.accessToken, refresh_token: login.refreshToken, token_type: 'Bearer',
    access_expires_in_ms: login.accessExpiresInMs, user: login.user, capabilities: '/api/capabilities' };
}

type LocalMethod = Exclude<Method, 'oidc'>;

// Login availability and the proof required for an already authenticated admin
// are separate. Never use a request field or failed challenge to select 'none'.
export function adminVerification(ctx: Ctx): LocalMethod | 'none' | null {
  if (ctx.user?.role !== 'admin') return null;
  const row = ctx.db.prepare(`SELECT password_hash,
    EXISTS(SELECT 1 FROM user_passkeys k WHERE k.user_id=u.id AND k.rp_id=?) AS has_key,
    EXISTS(SELECT 1 FROM user_oidc_identities i WHERE i.user_id=u.id AND i.issuer=?) AS has_identity
    FROM users u WHERE id=? AND role='admin' AND disabled=0 AND pending=0`)
    .get(ctx.config.auth?.rpId ?? '', ctx.config.auth?.issuer ?? '', ctx.user.id);
  if (!row) throw new HttpError(403, 'administrator no longer active');
  if (row.has_key) return 'passkey';
  if (row.password_hash !== null) return 'password';
  if (row.has_identity && enabled(ctx.db, 'oidc')) return 'none';
  throw new HttpError(403, 'no available credential');
}

export function requireLocalMethod(ctx: Ctx, method: LocalMethod) {
  if (ctx.user?.role === 'admin') family(ctx);
  else requireMethod(ctx.db, method);
}

export function reauth(ctx: Ctx, method: Method, credentialId: string) {
  if (method === 'oidc') {
    if (ctx.user?.role === 'admin') throw new HttpError(403, 'local administrator verification required');
    requireMethod(ctx.db, method);
  } else requireLocalMethod(ctx, method);
  const key = family(ctx);
  ctx.db.prepare(`INSERT OR REPLACE INTO auth_proofs (family,method,credential_id,version,expires_at)
    VALUES (?,?,?,?,?)`).run(key, method, credentialId, version(ctx.db), Date.now() + 300000);
  audit(ctx, 'auth.reauth', method);
  return { ok: true } as const;
}

export function requireRecent(ctx: Ctx) {
  const key = family(ctx);
  const required = adminVerification(ctx);
  if (required === 'none') {
    audit(ctx, 'auth.admin.verification', 'method=none');
    return;
  }
  const row = ctx.db.prepare(`SELECT method,credential_id FROM auth_proofs
    WHERE family=? AND version=? AND expires_at>?`).get(key, version(ctx.db), Date.now());
  if (row && (required ? required === row.method : enabled(ctx.db, row.method as Method))) {
    const id = ctx.user!.id;
    const valid = (row.method === 'password' && validPasswordHash(ctx.user!.passwordHash)) ||
      (row.method === 'passkey' && ctx.db.prepare('SELECT 1 FROM user_passkeys WHERE user_id=? AND id=? AND rp_id=?')
        .get(id, row.credential_id!, ctx.config.auth?.rpId ?? '')) ||
      (row.method === 'oidc' && ctx.db.prepare('SELECT 1 FROM user_oidc_identities WHERE user_id=? AND id=? AND issuer=?')
        .get(id, row.credential_id!, ctx.config.auth?.issuer ?? ''));
    if (valid) {
      if (required) audit(ctx, 'auth.admin.verification', 'method=' + required);
      return;
    }
  }
  throw new HttpError(403, 'recent authentication required');
}

export function tokenHash(value: string) { return createHash('sha256').update(value).digest('hex'); }

export function putTx(db: DatabaseSync, purpose: string, data: object, ttlMs = 300000): string {
  const token = randomBytes(32).toString('base64url');
  const now = Date.now();
  db.prepare('DELETE FROM auth_transactions WHERE expires_at<=?').run(now);
  db.prepare(`INSERT INTO auth_transactions(token_hash,purpose,data,version,expires_at) VALUES(?,?,?,?,?)`)
    .run(tokenHash(token), purpose, JSON.stringify(data), version(db), now + ttlMs);
  return token;
}

export function takeTx<T>(db: DatabaseSync, purpose: string, token: string): T {
  const row = typeof token === 'string' && db.prepare(`DELETE FROM auth_transactions
    WHERE token_hash=? AND purpose=? AND version=? AND expires_at>? RETURNING data`)
    .get(tokenHash(token), purpose, version(db), Date.now());
  if (!row) throw new HttpError(400, 'invalid or expired authentication transaction');
  return JSON.parse(String(row.data)) as T;
}

export function username(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || [...value.trim()].length > 100) throw new HttpError(400, 'invalid username');
  return value.trim();
}

export function passwordHash(value: unknown): string {
  if (typeof value !== 'string' || [...value.trim()].length < 8 || [...value.trim()].length > 200) {
    throw new HttpError(400, 'password must contain 8 to 200 characters');
  }
  return hashPassword(value.trim());
}

export function newMember(db: DatabaseSync, name: string, displayName: string, hash: string | null, pending: boolean, handle?: string) {
  const id = randomUUID();
  const login = username(name);
  const display = displayName?.trim() || login;
  if ([...display].length > 100) throw new HttpError(400, 'invalid display name');
  const inserted = db.prepare(`INSERT INTO users(id,username,display_name,password_hash,role,policy,access_scope,pending,webauthn_handle,created_at)
    VALUES (?,?,?,?,'member','allowlist','selected',?,?,?) ON CONFLICT(username) DO NOTHING`)
    .run(id, login, display, hash, Number(pending), handle ?? randomBytes(32).toString('base64url'), new Date().toISOString());
  if (!inserted.changes) throw new HttpError(409, 'username already exists');
  return id;
}

export function assertAdminAccess(db: DatabaseSync, config?: Ctx['config']) {
  const active = methods(db);
  const rp = config ? config.auth?.rpId || '' : null;
  const issuer = config ? config.auth?.issuer || '' : null;
  const rows = db.prepare(`SELECT password_hash,
    EXISTS(SELECT 1 FROM user_passkeys WHERE user_id=u.id AND (? IS NULL OR rp_id=?)) AS passkey,
    EXISTS(SELECT 1 FROM user_oidc_identities WHERE user_id=u.id AND (? IS NULL OR issuer=?)) AS oidc
    FROM users u WHERE role='admin' AND disabled=0 AND pending=0`).all(rp, rp, issuer, issuer);
  const available = rows.some(row => (active.includes('password') && validPasswordHash(row.password_hash)) ||
    (active.includes('passkey') && row.passkey) || (active.includes('oidc') && row.oidc));
  if (!available) throw new HttpError(409, 'cannot remove last administrator login');
}
