import { clientIp } from '../login-guard.ts';
import { publicMethods, requireMethod, tokenHash } from '../auth/common.ts';
import { passkeyRoute } from '../auth/passkeys.ts';
import { inviteRoute } from '../auth/invitations.ts';
import { policyRoute } from '../auth/policy.ts';
import { oidcSettings } from '../auth/oidc-settings.ts';
import { oidcRoute } from '../auth/oidc.ts';
import { adminRevoke, localCredentials, memberSecurity, passwordReauth, revokeSession, security } from '../auth/actions.ts';
import { requireAdmin, requireUser } from './access.ts';
import type { Ctx } from './context.ts';
import { HttpError, json, objectBody } from './io.ts';

// Bound successful challenge creation as well as failed attempts. Each server owns its buckets.
const quotas = new WeakMap<Ctx['loginGuard'], Map<string, { until: number; count: number }>>();
function rate(ctx: Ctx, key: string, limit: number) {
  const now = Date.now();
  let buckets = quotas.get(ctx.loginGuard);
  if (!buckets) quotas.set(ctx.loginGuard, buckets = new Map());
  let bucket = buckets.get(key);
  if (!bucket || bucket.until <= now) {
    if (buckets.size >= 8192) {
      for (const [k, v] of buckets) if (v.until <= now) buckets.delete(k);
      if (buckets.size >= 8192) throw new HttpError(429, 'too many requests');
    }
    bucket = { until: now + 60000, count: 0 };
    buckets.set(key, bucket);
  }
  if (++bucket.count > limit) {
    ctx.res.setHeader('Retry-After', Math.ceil((bucket.until - now) / 1000));
    throw new HttpError(429, 'too many attempts');
  }
}

export async function routeAuthentication(ctx: Ctx) {
  const path = ctx.url.pathname;
  const method = ctx.req.method;
  if (path.startsWith('/api/admin/')) requireAdmin(ctx);
  if (path.startsWith('/api/account/')) requireUser(ctx);
  if (method === 'GET') {
    if (path === '/api/auth/methods') return json(ctx.res, 200, publicMethods(ctx));
    if (path === '/api/account/security') return security(ctx);
    if (path === '/api/admin/auth/oidc') return oidcSettings(ctx, 'read');
    if (path === '/api/admin/auth/settings') return policyRoute(ctx, 'settings');
    if (path === '/api/admin/auth/member') return memberSecurity(ctx);
    if (path === '/api/admin/invitations') return inviteRoute(ctx, 'list');
  }
  const ip = clientIp(ctx.req.socket.remoteAddress, ctx.req.headers, ctx.config.trustedProxies);
  if (path === '/api/auth/oidc/callback' && method === 'GET') {
    rate(ctx, `callback:${ip}`, 60);
    return oidcRoute(ctx, 'callback');
  }
  if (method !== 'POST') throw new HttpError(404, 'not found');
  const body = objectBody(ctx);
  const action = path.slice(path.lastIndexOf('/') + 1);
  if (path.startsWith('/api/auth/')) {
    rate(ctx, `flow:${ip}`, 120);
    const proof = body.transaction ?? body.token ?? body.code;
    if (typeof proof === 'string') rate(ctx, `tx:${tokenHash(proof)}`, 10);
  }
  switch (path) {
    case '/api/auth/passkeys/options':
    case '/api/auth/passkeys/verify':
      requireMethod(ctx.db, 'passkey');
      return passkeyRoute(ctx, action);
    case '/api/account/passkeys/rename':
    case '/api/account/passkeys/delete': return passkeyRoute(ctx, action);
    case '/api/auth/oidc/start':
    case '/api/auth/oidc/exchange':
    case '/api/auth/oidc/complete-profile':
      requireMethod(ctx.db, 'oidc');
      return oidcRoute(ctx, action);
    case '/api/account/oidc/unlink': return oidcRoute(ctx, 'unlink');
    case '/api/auth/invitations/resolve':
    case '/api/auth/invitations/options':
    case '/api/auth/invitations/complete':
    case '/api/admin/invitations/create':
    case '/api/admin/invitations/revoke': return inviteRoute(ctx, action);
    case '/api/account/reauth':
      rate(ctx, `reauth:${requireUser(ctx).id}`, 8);
      return passwordReauth(ctx);
    case '/api/account/local-credentials': return localCredentials(ctx);
    case '/api/account/sessions/revoke': return revokeSession(ctx);
    case '/api/admin/auth/oidc/test':
    case '/api/admin/auth/oidc':
      rate(ctx, 'oidc-settings:' + requireAdmin(ctx).id, 12);
      return oidcSettings(ctx, action === 'test' ? 'test' : 'save');
    case '/api/admin/auth/revoke': return adminRevoke(ctx);
    case '/api/admin/auth/preview':
    case '/api/admin/auth/transition':
    case '/api/admin/auth/approve':
    case '/api/admin/auth/clear-passwords': return policyRoute(ctx, action);
    default: throw new HttpError(404, 'not found');
  }
}
