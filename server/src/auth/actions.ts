import { findUserById, validPasswordHash, verifyPassword } from '../db.ts';
import { requireCurrentUser, requireUser } from '../routes/access.ts';
import type { Ctx } from '../routes/context.ts';
import { HttpError, json, objectBody } from '../routes/io.ts';
import { assertAdminAccess, atomic, audit, enabled, family, passwordHash, publicMethods, reauth, requireLocalMethod, requireRecent, requireReady, adminVerification, version } from './common.ts';

function credentials(ctx: Ctx, userId: string) {
  const user = findUserById(ctx.db, userId);
  if (!user) throw new HttpError(404, 'member not found');
  const passkeys = ctx.db.prepare(`SELECT id,name,created_at,last_used_at FROM user_passkeys
    WHERE user_id=? AND rp_id=? ORDER BY created_at DESC`).all(userId, ctx.config.auth?.rpId ?? '');
  const oidc = ctx.db.prepare('SELECT id FROM user_oidc_identities WHERE user_id=? AND issuer=?').all(userId, ctx.config.auth?.issuer ?? '');
  return { passkeys, oidc, has_password: validPasswordHash(user.passwordHash) };
}

export function security(ctx: Ctx) {
  const user = requireUser(ctx);
  const key = family(ctx);
  const { db } = ctx;
  const current = credentials(ctx, user.id);
  let passkey_available = false;
  try { requireReady(ctx, 'passkey'); passkey_available = true; }
  catch (error) { if (!(error instanceof HttpError)) throw error; }
  const verified = [];
  if (db.prepare('SELECT 1 FROM users WHERE id=? AND password_hash IS NOT NULL AND password_verified_at IS NOT NULL').get(user.id)) verified.push('password');
  if (db.prepare('SELECT 1 FROM user_passkeys WHERE user_id=? AND rp_id=? AND last_used_at IS NOT NULL')
    .get(user.id, ctx.config.auth?.rpId ?? '')) verified.push('passkey');
  if (db.prepare('SELECT 1 FROM user_oidc_identities WHERE user_id=? AND issuer=? AND last_used_at IS NOT NULL')
    .get(user.id, ctx.config.auth?.issuer ?? '')) verified.push('oidc');
  const sessions = db.prepare(`SELECT f.public_id AS id,f.method,f.family=? AS current,f.authenticated_at AS created_at
    FROM session_families f WHERE f.user_id=? AND EXISTS (SELECT 1 FROM sessions s WHERE s.family=f.family AND expires_at>?)
    ORDER BY authenticated_at DESC`).all(key, user.id, Date.now()).map(s => ({ ...s, current: !!s.current }));
  const history = db.prepare(`SELECT at AS created_at,outcome FROM audit_log WHERE actor_id=? AND action='auth.login'
    ORDER BY at DESC LIMIT 20`).all(user.id);
  json(ctx.res, 200, { ...publicMethods(ctx), username: user.username, ...current, verified, admin_verification: adminVerification(ctx), passkey_available, oidc: current.oidc.length > 0, sessions, history });
}

export function revokeSession(ctx: Ctx) {
  const user = requireUser(ctx);
  const body = objectBody(ctx);
  atomic(ctx.db, () => {
    const key = family(ctx);
    if (body.others === true) {
      const others = ctx.db.prepare('SELECT family FROM session_families WHERE user_id=? AND family<>?').all(user.id, key);
      for (const row of others) ctx.sessions.revokeMatching({ userId: user.id, family: String(row.family) });
    } else {
      const row = typeof body.id === 'string' && ctx.db.prepare('SELECT family FROM session_families WHERE user_id=? AND public_id=?').get(user.id, body.id);
      if (!row) throw new HttpError(404, 'session not found');
      ctx.sessions.revokeMatching({ userId: user.id, family: String(row.family) });
    }
    audit(ctx, 'auth.session.revoke');
  });
  json(ctx.res, 200, { ok: true });
}

export async function passwordReauth(ctx: Ctx) {
  const user = requireUser(ctx);
  const body = objectBody(ctx);
  requireLocalMethod(ctx, 'password');
  const before = version(ctx.db);
  if (typeof body.password !== 'string' || !await verifyPassword(body.password, user.passwordHash)) {
    throw new HttpError(403, 'invalid credentials');
  }
  const proof = atomic(ctx.db, () => {
    const current = requireCurrentUser(ctx, user);
    if (before !== version(ctx.db) || current.passwordHash !== user.passwordHash || current.username !== user.username) {
      throw new HttpError(409, 'authentication changed');
    }
    ctx.db.prepare('UPDATE users SET password_verified_at=? WHERE id=?').run(Date.now(), user.id);
    return reauth(ctx, 'password', 'password');
  });
  json(ctx.res, 200, proof);
}

export function assertRemaining(ctx: Ctx, id: string) {
  const { db } = ctx;
  const u = findUserById(db, id);
  const possible = (enabled(db, 'password') && validPasswordHash(u?.passwordHash)) ||
    (enabled(db, 'passkey') && db.prepare('SELECT 1 FROM user_passkeys WHERE user_id=? AND rp_id=?').get(id, ctx.config.auth?.rpId ?? '')) ||
    (enabled(db, 'oidc') && db.prepare('SELECT 1 FROM user_oidc_identities WHERE user_id=? AND issuer=?').get(id, ctx.config.auth?.issuer ?? ''));
  if (!possible) throw new HttpError(409, 'last available login method');
  assertAdminAccess(db, ctx.config);
}

export function localCredentials(ctx: Ctx) {
  const user = requireUser(ctx);
  const body = objectBody(ctx);
  atomic(ctx.db, () => {
    requireLocalMethod(ctx, 'password');
    requireRecent(ctx);
    const hash = body.password === null ? null : passwordHash(body.password);
    ctx.db.prepare('UPDATE users SET password_hash=?,password_verified_at=NULL WHERE id=?').run(hash, user.id);
    assertRemaining(ctx, user.id);
    if (user.passwordHash) ctx.sessions.revokeMatching({ userId: user.id });
    audit(ctx, hash ? 'auth.password.set' : 'auth.password.remove');
  });
  json(ctx.res, 200, { ok: true });
}

export function memberSecurity(ctx: Ctx) {
  json(ctx.res, 200, credentials(ctx, ctx.url.searchParams.get('id') ?? ''));
}

export function adminRevoke(ctx: Ctx) {
  const { db } = ctx;
  const { user_id: userId, method, credential_id: id } = objectBody(ctx);
  if (typeof userId !== 'string' || !findUserById(db, userId)) throw new HttpError(404, 'member not found');
  atomic(db, () => {
    requireRecent(ctx);
    if (method === undefined && id === undefined) {
      ctx.sessions.revokeMatching({ userId });
    } else {
      if ((method !== 'passkey' && method !== 'oidc') || typeof id !== 'string') throw new HttpError(400, 'invalid credential');
      const table = method === 'passkey' ? 'user_passkeys' : 'user_oidc_identities';
      if (!db.prepare(`DELETE FROM ${table} WHERE user_id=? AND id=?`).run(userId, id).changes) {
        throw new HttpError(404, 'credential not found');
      }
      assertRemaining(ctx, userId);
      db.prepare('DELETE FROM auth_proofs WHERE method=? AND credential_id=?').run(method, id);
      ctx.sessions.revokeMatching({ userId, method, credentialId: id });
    }
    audit(ctx, 'admin.auth.revoke', `member=${userId} method=${method ?? 'all'}`);
  });
  json(ctx.res, 200, { ok: true });
}
