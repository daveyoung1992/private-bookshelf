import { bearerToken } from '../auth.ts';
import type { User } from '../types.ts';
import type { Ctx } from './context.ts';
import { HttpError } from './io.ts';

type Identity = Pick<Ctx, 'user'>;

export function requireUser(ctx: Identity): User {
  if (!ctx.user) throw new HttpError(401, 'authentication required');
  return ctx.user;
}

export function requireAdmin(ctx: Identity, denied = 'admin only'): User {
  const user = requireUser(ctx);
  if (user.role !== 'admin') throw new HttpError(403, denied);
  return user;
}

export function authenticateRequest(ctx: Ctx) {
  return ctx.sessions.authenticate(bearerToken(ctx.req.headers.authorization));
}

export function refreshAdmin(ctx: Ctx): User {
  ctx.user = authenticateRequest(ctx);
  return requireAdmin(ctx);
}

export function requireCurrentUser(ctx: Ctx, previous: User): User {
  const current = authenticateRequest(ctx);
  if (current?.id !== previous.id) throw new HttpError(401, 'authentication required');
  return current;
}

// These operations historically report a lost session and a demotion alike.
export function assertCurrentAdmin(ctx: Ctx, previous: User): void {
  const current = authenticateRequest(ctx);
  const denied = 'admin session no longer valid';
  if (current?.id !== previous.id) throw new HttpError(403, denied);
  requireAdmin({ user: current }, denied);
}
