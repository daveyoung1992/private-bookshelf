import { createHmac, randomUUID } from 'node:crypto';
import * as oidc from 'openid-client';
import { recordAudit } from '../audit.ts';
import type { AuthConfig } from '../config.ts';
import { requireUser } from '../routes/access.ts';
import type { Ctx } from '../routes/context.ts';
import { HttpError, json, objectBody } from '../routes/io.ts';
import { assertRemaining } from './actions.ts';
import {
  atomic, audit, family, issue, newMember, putTx, reauth,
  requireMethod, requireReady, requireRecent, takeTx, tokenHash, username, version,
} from './common.ts';

const callbackPath = '/api/auth/oidc/callback';
const cookieName = '__Host-pbs-oidc';
const fiveMinutes = 300_000;
const exchangeLifetime = 60_000;
const maxFlowLifetime = fiveMinutes + exchangeLifetime + fiveMinutes;
type Purpose = 'login' | 'bind' | 'reauth';
type Account = { userId: string; family: string; credentialId: string | null };
type Flow = {
  purpose: Purpose; account: Account | null; returnTo: 'shelf';
  started: number; policy: number; nonce: string;
};
type Identity = { id: string; user_id: string };
type Exchange = Omit<Flow, 'nonce'> & {
  subject: string; identityId: string | null; denied?: 'pending' | 'disabled';
};
type Profile = Pick<Exchange, 'subject' | 'started'>;

function invalid(): never {
  throw new HttpError(400, 'invalid or expired OIDC transaction');
}

function httpsUrl(value?: string): URL {
  if (!value) invalid();
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) invalid();
  return url;
}

function settings(ctx: Ctx): AuthConfig {
  requireReady(ctx, 'oidc');
  const auth = ctx.config.auth!;
  if (httpsUrl(auth.publicUrl).origin !== auth.publicUrl || httpsUrl(auth.issuer).search ||
      !auth.clientId.trim()) invalid();
  return auth;
}

async function provider(ctx: Ctx): Promise<oidc.Configuration> {
  try {
    const { issuer, clientId, clientSecret } = settings(ctx);
    const discovery = await oidc.discovery(new URL(issuer), clientId, undefined, undefined, { timeout: 8 });
    const metadata = discovery.serverMetadata();
    if (metadata.issuer !== issuer || !metadata.supportsPKCE('S256') ||
        !metadata.response_types_supported?.includes('code') ||
        (metadata.response_modes_supported && !metadata.response_modes_supported.includes('query')) ||
        metadata.require_pushed_authorization_requests ||
        (metadata.grant_types_supported && !metadata.grant_types_supported.includes('authorization_code')) ||
        (metadata.scopes_supported && !metadata.scopes_supported.includes('openid')) ||
        !metadata.id_token_signing_alg_values_supported?.some(alg => /^(?:(?:RS|PS|ES)(?:256|384|512)|EdDSA|Ed25519)$/.test(alg))) invalid();
    httpsUrl(metadata.authorization_endpoint);
    httpsUrl(metadata.token_endpoint);
    httpsUrl(metadata.jwks_uri);
    const methods = metadata.token_endpoint_auth_methods_supported ?? ['client_secret_basic'];
    const authenticate = !clientSecret && methods.includes('none') ? oidc.None()
      : !clientSecret.trim() ? invalid()
      : methods.includes('client_secret_basic') ? oidc.ClientSecretBasic(clientSecret)
      : methods.includes('client_secret_post') ? oidc.ClientSecretPost(clientSecret) : invalid();
    const client = new oidc.Configuration(metadata, clientId, undefined, authenticate);
    client.timeout = 8;
    // Code flow otherwise relies on TLS to authenticate the token endpoint response.
    oidc.enableNonRepudiationChecks(client);
    return client;
  } catch {
    throw new HttpError(503, 'OIDC provider unavailable');
  }
}

export async function checkOidc(ctx: Ctx): Promise<void> {
  await provider(ctx);
}

function sameOrigin(ctx: Ctx): AuthConfig {
  requireMethod(ctx.db, 'oidc');
  const auth = settings(ctx);
  const { host, origin } = ctx.req.headers;
  if (host?.toLowerCase() !== new URL(auth.publicUrl).host ||
      (ctx.req.method !== 'GET' && origin !== auth.publicUrl)) {
    throw new HttpError(403, 'same origin required');
  }
  return auth;
}

function browserKey(ctx: Ctx, create = false): string {
  const cookies = (ctx.req.headers.cookie ?? '').split(';').map(c => c.trim())
    .filter(c => c.startsWith(`${cookieName}=`));
  const key = cookies[0]?.slice(cookieName.length + 1);
  if (cookies.length > 1 || (key && !/^[\w-]{43}$/.test(key))) invalid();
  if (!create) return key || invalid();
  const value = key || oidc.randomPKCECodeVerifier();
  ctx.res.setHeader('Set-Cookie', `${cookieName}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=900`);
  return value;
}

// The short-lived browser secret never enters SQLite. Each authorization request
// gets an independent verifier, including overlapping requests in different tabs.
function verifier(key: string, nonce: string): string {
  return createHmac('sha256', key).update(nonce).digest('base64url');
}

function scope(auth: AuthConfig, key: string, step: 'callback' | 'exchange' | 'profile'): string {
  return `oidc:${step}:${tokenHash(JSON.stringify([auth.publicUrl, auth.issuer, auth.clientId, key]))}`;
}

function token(value: unknown): string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 ? value : invalid();
}

// A subject is unknown until the grant returns. Keep a short-lived invalidation
// for the longest possible flow (callback + exchange + profile), including when
// an administrator removes the identity while a provider request is in flight.
function trackUnlinks(ctx: Ctx) {
  ctx.db.exec(`CREATE TRIGGER IF NOT EXISTS oidc_invalidate_on_unlink
    AFTER DELETE ON user_oidc_identities BEGIN
      INSERT INTO auth_transactions(token_hash, purpose, version, expires_at, data)
        SELECT lower(hex(randomblob(32))), 'oidc:revoked', version,
          round(unixepoch('subsec') * 1000) + ${maxFlowLifetime},
          json_object('issuer', OLD.issuer, 'subject', OLD.subject)
        FROM auth_settings WHERE id=1;
    END`);
}

function requireUnchanged(ctx: Ctx, subject: string, started: number) {
  if (ctx.db.prepare(`SELECT 1 FROM auth_transactions WHERE purpose='oidc:revoked'
    AND expires_at >= ? AND json_extract(data,'$.issuer')=? AND json_extract(data,'$.subject')=?`)
    .get(started + maxFlowLifetime, ctx.config.auth!.issuer, subject)) invalid();
}

function forUser(ctx: Ctx, userId: string): Identity | undefined {
  return ctx.db.prepare('SELECT id, user_id FROM user_oidc_identities WHERE user_id=? AND issuer=?')
    .get(userId, ctx.config.auth!.issuer) as Identity | undefined;
}

function forSubject(ctx: Ctx, subject: string) {
  return ctx.db.prepare(`SELECT i.id, i.user_id, u.disabled, u.pending FROM user_oidc_identities i
    JOIN users u ON u.id=i.user_id WHERE i.issuer=? AND i.subject=?`)
    .get(ctx.config.auth!.issuer, subject) as (Identity & { disabled: number; pending: number }) | undefined;
}

function fields(ctx: Ctx, ...allowed: string[]) {
  const body = objectBody(ctx);
  if (Object.keys(body).some(k => !allowed.includes(k))) invalid();
  return body;
}

function account(ctx: Ctx, purpose: Purpose): Account | null {
  if (purpose === 'login') return null;
  const user = requireUser(ctx);
  if (purpose === 'reauth' && user.role === 'admin') throw new HttpError(403, 'local administrator verification required');
  const userId = user.id;
  const current = family(ctx);
  if (purpose === 'bind') requireRecent(ctx);
  const credentialId = forUser(ctx, userId)?.id ?? null;
  if (purpose === 'bind' ? credentialId !== null : credentialId === null) invalid();
  return { userId, family: current, credentialId };
}

function requireSameAccount(ctx: Ctx, flow: Flow | Exchange) {
  const current = account(ctx, flow.purpose);
  if (current?.family !== flow.account?.family || current?.userId !== flow.account?.userId ||
      current?.credentialId !== flow.account?.credentialId) invalid();
}

async function start(ctx: Ctx, auth: AuthConfig) {
  const { purpose, return_to = 'shelf' } = fields(ctx, 'purpose', 'return_to');
  if ((purpose !== 'login' && purpose !== 'bind' && purpose !== 'reauth') ||
      return_to !== 'shelf') invalid();
  trackUnlinks(ctx);
  const flow: Flow = {
    purpose, returnTo: return_to, account: account(ctx, purpose), policy: version(ctx.db),
    started: Date.now(), nonce: oidc.randomNonce(),
  };
  const client = await provider(ctx);
  const key = browserKey(ctx, true);
  const challenge = await oidc.calculatePKCECodeChallenge(verifier(key, flow.nonce));
  return atomic(ctx.db, () => {
    requireMethod(ctx.db, 'oidc');
    if (version(ctx.db) !== flow.policy) invalid();
    requireSameAccount(ctx, flow);
    const state = putTx(ctx.db, scope(auth, key, 'callback'), flow, fiveMinutes);
    const url = oidc.buildAuthorizationUrl(client, {
      redirect_uri: auth.publicUrl + callbackPath, response_type: 'code', scope: 'openid',
      state, nonce: flow.nonce, code_challenge: challenge, code_challenge_method: 'S256',
      ...(purpose === 'bind' && { prompt: 'select_account' }),
      ...(purpose === 'reauth' && { prompt: 'login', max_age: '0' }),
    });
    return { url: url.href };
  });
}

async function callback(ctx: Ctx) {
  const auth = sameOrigin(ctx);
  const key = browserKey(ctx);
  const url = new URL(auth.publicUrl + callbackPath);
  url.search = ctx.url.search;
  if (ctx.req.url?.split('?')[0] !== callbackPath || url.searchParams.getAll('state').length !== 1) invalid();
  const state = token(url.searchParams.get('state'));
  // Commit consumption before any provider I/O, even for cancellation or a failed grant.
  const flow = atomic(ctx.db, () => takeTx<Flow>(ctx.db, scope(auth, key, 'callback'), state));
  // Reject obsolete admin challenges before exchanging the authorization code.
  if (flow.returnTo !== 'shelf' || (flow.purpose === 'reauth' && (!flow.account ||
      !ctx.db.prepare("SELECT 1 FROM users WHERE id=? AND role='member' AND disabled=0 AND pending=0").get(flow.account.userId)))) invalid();
  if (url.searchParams.has('error') || url.searchParams.getAll('code').length !== 1) invalid();
  const client = await provider(ctx);
  const result = await oidc.authorizationCodeGrant(client, url, {
    expectedState: state, expectedNonce: flow.nonce, idTokenExpected: true,
    pkceCodeVerifier: verifier(key, flow.nonce), ...(flow.purpose === 'reauth' && { maxAge: 0 }),
  });
  const claims = result.claims();
  const now = Math.floor(Date.now() / 1000);
  if (!claims || claims.iss !== auth.issuer || !/^[\x20-\x7e]{1,255}$/.test(claims.sub) ||
      (claims.azp !== undefined && claims.azp !== auth.clientId) || claims.iat > now + 30 ||
      claims.exp <= now || claims.exp <= claims.iat) invalid();
  if (flow.purpose === 'reauth' && (claims.auth_time === undefined ||
      claims.auth_time < Math.floor(flow.started / 1000) || claims.auth_time > now + 30)) invalid();
  return atomic(ctx.db, () => {
    requireMethod(ctx.db, 'oidc');
    if (version(ctx.db) !== flow.policy || Date.now() >= flow.started + fiveMinutes) invalid();
    const { account, purpose, returnTo, policy, started } = flow;
    requireUnchanged(ctx, claims.sub, started);
    const identity = forSubject(ctx, claims.sub);
    if (account) {
      // Top-level GET has no bearer. The concluding POST must also present the original family.
      if (!ctx.db.prepare(`SELECT 1 FROM session_families f JOIN users u ON f.user_id=u.id
        WHERE f.family=? AND u.id=? AND u.disabled=0 AND u.pending=0 AND (?='bind' OR u.role='member')
        AND (f.absolute_expires_at IS NULL OR f.absolute_expires_at>?)
        AND EXISTS (SELECT 1 FROM sessions s WHERE s.family=f.family AND s.expires_at>?)`)
        .get(account.family, account.userId, purpose, Date.now(), Date.now())) invalid();
      if (purpose === 'bind') {
        if (identity || forUser(ctx, account.userId) || !ctx.db.prepare(`SELECT 1 FROM auth_proofs
          WHERE family=? AND version=? AND expires_at>?`).get(account.family, flow.policy, Date.now())) invalid();
      } else if (identity?.id !== account.credentialId || identity?.user_id !== account.userId) invalid();
    }
    const data: Exchange = {
      account, purpose, returnTo, policy, started, subject: claims.sub, identityId: identity?.id ?? null,
      denied: identity?.disabled ? 'disabled' : identity?.pending ? 'pending' : undefined,
    };
    return putTx(ctx.db, scope(auth, key, 'exchange'), data, exchangeLifetime);
  });
}

function link(ctx: Ctx, userId: string, subject: string): string {
  if (forSubject(ctx, subject) || forUser(ctx, userId)) throw new HttpError(409, 'OIDC identity already linked');
  const id = randomUUID();
  const now = Date.now();
  ctx.db.prepare(`INSERT INTO user_oidc_identities (id,user_id,issuer,subject,created_at,last_used_at)
    VALUES (?,?,?,?,?,?)`).run(id, userId, ctx.config.auth!.issuer, subject, now, now);
  return id;
}

function exchange(ctx: Ctx, auth: AuthConfig, key: string, data: Exchange) {
  if (version(ctx.db) !== data.policy) invalid();
  requireUnchanged(ctx, data.subject, data.started);
  requireSameAccount(ctx, data);
  const identity = forSubject(ctx, data.subject);
  if ((identity?.id ?? null) !== data.identityId) invalid();
  if (data.purpose === 'bind') {
    link(ctx, data.account!.userId, data.subject);
    audit(ctx, 'auth.oidc.bind', data.account!.userId);
    return { ok: true, return_to: data.returnTo };
  }
  if (!identity) {
    if (data.purpose !== 'login') invalid();
    const profile: Profile = { subject: data.subject, started: data.started };
    const transaction = putTx(ctx.db, scope(auth, key, 'profile'), profile, fiveMinutes);
    return { status: 'profile', transaction };
  }
  // Approval or reactivation requires a fresh login, including between GET and POST.
  if (identity.disabled || identity.pending || data.denied) {
    recordAudit(ctx.db, { action: 'auth.login', outcome: 'denied', target: identity.user_id, detail: 'oidc' });
    return { status: identity.disabled || data.denied === 'disabled' ? 'disabled' : 'pending' };
  }
  ctx.db.prepare('UPDATE user_oidc_identities SET last_used_at=? WHERE id=?').run(Date.now(), identity.id);
  if (data.purpose === 'reauth') {
    if (data.account?.userId !== identity.user_id || data.account.credentialId !== identity.id) invalid();
    return { ...reauth(ctx, 'oidc', identity.id), return_to: data.returnTo };
  }
  return issue(ctx, identity.user_id, 'oidc', identity.id);
}

function completeProfile(ctx: Ctx, auth: AuthConfig) {
  const body = fields(ctx, 'transaction', 'username', 'display_name');
  const name = username(body.username);
  const { display_name: display = '' } = body;
  if (typeof display !== 'string') throw new HttpError(400, 'invalid display name');
  const { subject, started } = takeTx<Profile>(ctx.db, scope(auth, browserKey(ctx), 'profile'), token(body.transaction));
  requireUnchanged(ctx, subject, started);
  if (forSubject(ctx, subject)) throw new HttpError(409, 'OIDC identity already linked');
  const pending = ctx.db.prepare('SELECT auto_approve FROM auth_settings WHERE id=1').get()?.auto_approve !== 1;
  const id = newMember(ctx.db, name, display.trim() || name, null, pending);
  const credential = link(ctx, id, subject);
  recordAudit(ctx.db, { action: 'auth.oidc.join', outcome: 'success', target: id });
  return pending ? { status: 'pending' } : issue(ctx, id, 'oidc', credential);
}

function unlink(ctx: Ctx) {
  fields(ctx);
  const user = requireUser(ctx);
  requireRecent(ctx);
  const identity = forUser(ctx, user.id);
  if (!identity) invalid();
  ctx.db.prepare('DELETE FROM user_oidc_identities WHERE id=?').run(identity.id);
  assertRemaining(ctx, user.id);
  ctx.db.prepare("DELETE FROM auth_proofs WHERE method='oidc' AND credential_id=?").run(identity.id);
  ctx.sessions.revokeMatching({ userId: user.id, method: 'oidc', credentialId: identity.id });
  audit(ctx, 'auth.oidc.unlink', user.id);
  return { ok: true };
}

export async function oidcRoute(ctx: Ctx, action: string): Promise<void> {
  ctx.res.setHeader('Referrer-Policy', 'no-referrer');
  if (action === 'callback') {
    let fragment: string;
    try {
      fragment = `oidc=${encodeURIComponent(await callback(ctx))}`;
    } catch {
      recordAudit(ctx.db, { action: 'auth.oidc.callback', outcome: 'failure' });
      fragment = 'oidc_error=failed';
    }
    ctx.res.writeHead(303, { Location: `/readest/#${fragment}`, 'Cache-Control': 'no-store' });
    ctx.res.end();
    return;
  }
  const auth = sameOrigin(ctx);
  if (action === 'start') return json(ctx.res, 200, await start(ctx, auth));
  if (action === 'exchange') {
    const key = browserKey(ctx);
    const code = token(fields(ctx, 'code').code);
    // Consume even if the original family or proof has since been lost.
    const data = takeTx<Exchange>(ctx.db, scope(auth, key, 'exchange'), code);
    const result = atomic(ctx.db, () => {
      requireMethod(ctx.db, 'oidc');
      return exchange(ctx, auth, key, data);
    });
    return json(ctx.res, 200, result);
  }
  const result = atomic(ctx.db, () => {
    requireMethod(ctx.db, 'oidc');
    if (action === 'complete-profile') return completeProfile(ctx, auth);
    if (action === 'unlink') return unlink(ctx);
    throw new HttpError(404, 'not found');
  });
  json(ctx.res, 200, result);
}
