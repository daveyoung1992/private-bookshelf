import type { Ctx } from '../routes/context.ts';
import { assertCurrentAdmin, requireAdmin } from '../routes/access.ts';
import { HttpError, json, objectBody } from '../routes/io.ts';
import {
  atomic, audit, family, methods, putTx, requireReady, requireRecent, takeTx, tokenHash,
  type Method,
} from './common.ts';
import { invalidateInvitations } from './invitations.ts';
import { validPasswordHash } from '../db.ts';
import { checkOidc } from './oidc.ts';

const choices: Method[] = ['password', 'passkey', 'oidc'];

function selection(input: unknown): Method[] {
  if (!Array.isArray(input) || !input.length) throw new HttpError(400, 'choose at least one login method');
  const selected = choices.filter(method => input.includes(method));
  if (selected.length !== input.length) throw new HttpError(400, 'invalid or duplicate login method');
  return selected;
}

function configured(ctx: Ctx, method: Method): boolean {
  try {
    requireReady(ctx, method);
    return true;
  } catch (error) {
    if (error instanceof HttpError) return false;
    throw error;
  }
}

function settings(ctx: Ctx) {
  const row = ctx.db.prepare('SELECT * FROM auth_settings WHERE id = 1').get()!;
  return {
    methods: methods(ctx.db), target: row.target ? selection(JSON.parse(String(row.target))) : null,
    version: Number(row.version), auto_approve: !!row.auto_approve, auto_redirect: !!row.auto_redirect,
    passkey_ready: configured(ctx, 'passkey'), oidc_ready: configured(ctx, 'oidc'),
  };
}

type Settings = ReturnType<typeof settings>;

// Keep credential IDs and hashes on the server. Compare verification state, not last-use times:
// reauthenticating with an already verified credential must not invalidate the preview.
function coverage(ctx: Ctx, current: Settings, target: Method[]) {
  const { db } = ctx;
  const users = db.prepare(`SELECT id, username, role, disabled, pending, password_hash,
    password_verified_at IS NOT NULL AS verified FROM users ORDER BY id`).all();
  const keys = db.prepare(`SELECT user_id, id, last_used_at IS NOT NULL AS verified
    FROM user_passkeys WHERE rp_id = ? ORDER BY id`).all(current.passkey_ready ? ctx.config.auth!.rpId : null);
  const identities = db.prepare(`SELECT user_id, id, last_used_at IS NOT NULL AS verified
    FROM user_oidc_identities WHERE issuer = ? ORDER BY id`).all(current.oidc_ready ? ctx.config.auth!.issuer : null);
  const credentials = new Map<string, Map<Method, boolean>>();
  function add(id: string, method: Method, verified: boolean) {
    const entries = credentials.get(id) ?? new Map<Method, boolean>();
    entries.set(method, verified || !!entries.get(method));
    credentials.set(id, entries);
  }
  for (const key of keys) add(String(key.user_id), 'passkey', !!key.verified);
  for (const identity of identities) add(String(identity.user_id), 'oidc', !!identity.verified);
  const members = users.map(user => {
    const id = String(user.id);
    if (validPasswordHash(user.password_hash)) add(id, 'password', !!user.verified);
    const entries = credentials.get(id);
    const registered = choices.filter(method => entries?.has(method));
    const status = user.disabled ? 'disabled' : user.pending ? 'pending'
      : target.some(method => entries?.get(method)) ? 'ready'
      : target.some(method => entries?.has(method)) ? 'unverified' : 'missing';
    return { id, username: String(user.username), role: String(user.role), status, methods: registered };
  });
  return { members, credentials, digest: tokenHash(JSON.stringify([users, keys, identities])) };
}

function preview(ctx: Ctx, current: Settings, target: Method[]) {
  const { db } = ctx;
  const { members, credentials, digest } = coverage(ctx, current, target);
  const now = Date.now();
  const sessions = db.prepare(`SELECT public_id FROM session_families f
    WHERE method NOT IN (SELECT value FROM json_each(?))
      AND (absolute_expires_at IS NULL OR absolute_expires_at > ?)
      AND EXISTS (SELECT 1 FROM sessions s WHERE s.family = f.family AND s.expires_at > ?)
    ORDER BY public_id`).all(JSON.stringify(target), now, now);
  const invitations = db.prepare(`SELECT id, methods FROM auth_invitations
    WHERE used_at IS NULL AND revoked_at IS NULL AND expires_at > ?
      AND EXISTS (SELECT 1 FROM json_each(methods) WHERE value NOT IN (SELECT value FROM json_each(?)))
    ORDER BY id`).all(now, JSON.stringify(target));
  // Mixed invitations lose disabled options, but remain valid. Include them in the
  // snapshot and count only links which will actually stop working in the preview.
  const revoked = invitations.filter(row => !JSON.parse(String(row.methods)).some((m: Method) => target.includes(m)));
  const auth = ctx.config.auth;
  const fingerprint = tokenHash(JSON.stringify([family(ctx), current, target, digest, sessions, invitations,
    auth?.rpId, auth?.issuer, auth?.clientId, auth?.publicUrl]));
  return { fingerprint, credentials, result: { ...current, members,
    affected_sessions: sessions.length, affected_invitations: revoked.length } };
}

function checkMembers(members: ReturnType<typeof coverage>['members'], target: Method[], confirmed: unknown) {
  const outstanding = members.filter(m => m.status === 'missing' || m.status === 'unverified');
  if (outstanding.some(m => m.role === 'admin')) throw new HttpError(409, 'all administrators must be ready');
  if (outstanding.length && target.every(method => method === 'oidc')) {
    throw new HttpError(409, 'all active members must be ready for OIDC');
  }
  const ids = new Set(outstanding.map(m => m.id));
  if (!Array.isArray(confirmed) || confirmed.length !== ids.size || !confirmed.every(id => ids.delete(id))) {
    throw new HttpError(409, 'confirm each member who still needs activation or recovery');
  }
}

async function transition(ctx: Ctx, body: Record<string, unknown>) {
  const { action, snapshot } = body;
  if (action !== 'start' && action !== 'finish' && action !== 'save' && action !== 'cancel') {
    throw new HttpError(400, 'unknown policy action');
  }
  const target = selection(body.methods);
  if (typeof snapshot !== 'string' || !snapshot || !Number.isSafeInteger(body.version)
    || (body.auto_approve !== undefined && typeof body.auto_approve !== 'boolean')
    || (body.auto_redirect !== undefined && typeof body.auto_redirect !== 'boolean')) {
    throw new HttpError(400, 'invalid policy request');
  }
  const admin = requireAdmin(ctx);
  const { db } = ctx;
  const finalizing = action === 'save' || action === 'finish';
  // Check access before remote I/O, then recheck inside the write transaction.
  if (action !== 'cancel' && target.includes('oidc')) {
    requireRecent(ctx);
    await checkOidc(ctx);
  }
  atomic(db, () => {
    assertCurrentAdmin(ctx, admin);
    const current = settings(ctx);
    if (current.version !== body.version) throw new HttpError(409, 'policy changed, preview again');
    const sameTarget = current.target?.join() === target.join();
    const sameMethods = selection(current.methods).join() === target.join();
    const narrowing = current.methods.some(method => !target.includes(method));
    if ((action === 'start' && (current.target || !narrowing)) || (action === 'save' && current.target)
      || (action === 'finish' && !sameTarget)
      || (action === 'cancel' && (!current.target || (!sameMethods && !sameTarget)))) {
      throw new HttpError(409, 'incompatible transition');
    }
    const next = action === 'cancel' ? current.methods : action === 'start'
      ? choices.filter(method => current.methods.includes(method) || target.includes(method)) : target;
    const retained = current.methods.filter(method => next.includes(method));
    if (!retained.length) throw new HttpError(409, 'start a transition before replacing all login methods');
    requireRecent(ctx, retained);
    if (action !== 'cancel') for (const method of target) requireReady(ctx, method);
    const saved = takeTx<{ fingerprint: string }>(db, 'policy-preview', snapshot);
    const { fingerprint, credentials, result } = preview(ctx, current, target);
    if (saved.fingerprint !== fingerprint) throw new HttpError(409, 'policy preview changed, preview again');
    const removed = current.methods.filter(method => !next.includes(method));
    // Adding an alternative never takes an existing login away. Readiness only
    // gates removal, including the final step of a staged replacement.
    if (removed.length) {
      checkMembers(result.members, target, body.confirmed_ids === undefined ? [] : body.confirmed_ids);
    }
    if (!retained.some(method => credentials.get(admin.id)?.get(method))) {
      throw new HttpError(409, 'current administrator must have a verified login method');
    }
    const starting = action === 'start';
    const approve = next.includes('oidc') && (finalizing ? body.auto_approve ?? current.auto_approve : current.auto_approve);
    const redirect = next.length === 1 && next[0] === 'oidc'
      && (finalizing ? body.auto_redirect ?? current.auto_redirect : current.auto_redirect);
    db.prepare(`UPDATE auth_settings SET methods = ?, target = ?, started_at = ?, started_by = ?,
      auto_approve = ?, auto_redirect = ?, version = version + 1 WHERE id = 1`)
      .run(JSON.stringify(next), starting ? JSON.stringify(target) : null, starting ? Date.now() : null,
        starting ? admin.id : null, Number(approve), Number(redirect));
    if (removed.length) {
      invalidateInvitations(db, next);
      for (const method of removed) ctx.sessions.revokeMatching({ method });
    }
    audit(ctx, `auth.policy.${action}`, starting ? `${next.join(',')} -> ${target.join(',')}` : next.join(','));
  });
}

export async function policyRoute(ctx: Ctx, action: string) {
  const admin = requireAdmin(ctx);
  const { db, res } = ctx;
  if (action === 'settings') {
    const current = settings(ctx);
    const { members } = coverage(ctx, current, current.target ?? current.methods);
    return json(res, 200, { ...current, members });
  }
  const body = objectBody(ctx);
  if (action === 'preview') {
    const target = selection(body.methods);
    // A broken provider must not prevent previewing cancellation or removal.
    if (target.includes('oidc') && !methods(db).includes('oidc')) await checkOidc(ctx);
    const response = atomic(db, () => {
      assertCurrentAdmin(ctx, admin);
      const { result, fingerprint } = preview(ctx, settings(ctx), target);
      return { ...result, snapshot: putTx(db, 'policy-preview', { fingerprint }) };
    });
    return json(res, 200, response);
  }
  if (action === 'transition') {
    await transition(ctx, body);
  } else {
    atomic(db, () => {
      assertCurrentAdmin(ctx, admin);
      const current = settings(ctx);
      requireRecent(ctx, current.methods);
      if (action === 'approve') {
        if (typeof body.id !== 'string' || !body.id) throw new HttpError(400, 'member ID required');
        const local = current.methods.includes('password') || (current.methods.includes('passkey') && current.passkey_ready);
        const issuer = current.methods.includes('oidc') && current.oidc_ready ? ctx.config.auth!.issuer : null;
        const approved = db.prepare(`UPDATE users SET pending = 0
          WHERE id = ? AND role = 'member' AND disabled = 0 AND pending = 1
            AND (? OR EXISTS (SELECT 1 FROM user_oidc_identities
              WHERE user_id = users.id AND issuer = ? AND last_used_at IS NOT NULL))`)
          .run(body.id, Number(local), issuer);
        if (!approved.changes) throw new HttpError(409, 'member not eligible for approval');
        audit(ctx, 'auth.policy.approve', body.id);
      } else if (action === 'clear-passwords') {
        if (body.confirm !== true) throw new HttpError(400, 'explicit confirmation required');
        if (current.methods.includes('password') || current.target?.includes('password')) {
          throw new HttpError(409, 'disable password login before clearing passwords');
        }
        const cleared = db.prepare(`UPDATE users SET password_hash = NULL, password_verified_at = NULL
          WHERE password_hash IS NOT NULL RETURNING id`).all();
        for (const row of cleared) ctx.sessions.revokeMatching({ userId: String(row.id) });
        db.exec('UPDATE auth_settings SET version = version + 1 WHERE id = 1');
        audit(ctx, 'auth.policy.clear-passwords', String(cleared.length));
      } else {
        throw new HttpError(404, 'unknown policy action');
      }
    });
  }
  json(res, 200, { ok: true });
}
