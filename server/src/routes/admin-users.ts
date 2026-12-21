import { listUsers } from '../db.ts';
import { AUDIT_ACTIONS, auditPage, auditReport, AuditQueryError, recordAudit } from '../audit.ts';
import {
  AdminInputError, DuplicateUsernameError, LastAdminError, createUser, parseUserInput,
  publicAdminUser, updateUser,
} from '../admin.ts';
import type { Ctx } from './context.ts';
import { HttpError, json, objectBody, decodePathSegment } from './io.ts';
import { requireAdmin } from './access.ts';

export function routeAdminUsers(ctx: Ctx) {
  const { res } = ctx;
  requireAdmin(ctx);
  res.setHeader('Cache-Control', 'no-store');
  const counts = ctx.sessions.activeSessionCounts();
  const users = listUsers(ctx.db).map((user) => ({
    ...publicAdminUser(user), active_session_count: counts.get(user.id) ?? 0,
  }));
  json(res, 200, { users });
}

export function routeCreateUser(ctx: Ctx) {
  const { res } = ctx;
  const admin = requireAdmin(ctx);
  let input;
  try { input = parseUserInput(objectBody(ctx), true); }
  catch (error) { throw new HttpError(400, error instanceof AdminInputError ? error.message : "invalid user"); }
  if (ctx.db.prepare("SELECT 1 FROM users WHERE username = ?").get(input.username)) {
    throw new HttpError(409, "username already exists");
  }
  const user = createUser(ctx.db, input);
  recordAudit(ctx.db, {
    actor_id: admin.id, actor_username: admin.username,
    action: "admin.user.create", target: user.id, outcome: "success",
  });
  json(res, 201, { user: publicAdminUser(user) });
}

export function routeUpdateUser(ctx: Ctx, encodedId: string) {
  const { res } = ctx;
  const admin = requireAdmin(ctx);
  const userId = decodePathSegment(encodedId);
  if (!ctx.db.prepare("SELECT 1 FROM users WHERE id = ?").get(userId)) {
    throw new HttpError(404, "user not found");
  }
  let input;
  let user;
  try {
    input = parseUserInput(objectBody(ctx), false);
    user = updateUser(ctx.db, userId, input);
  } catch (error) {
    if (error instanceof LastAdminError) {
      recordAudit(ctx.db, {
        actor_id: admin.id, actor_username: admin.username,
        action: "admin.user.update", target: userId, outcome: "denied", detail: error.code,
      });
      json(res, 409, { error: error.message, code: error.code });
      return;
    }
    if (error instanceof DuplicateUsernameError) {
      recordAudit(ctx.db, {
        actor_id: admin.id, actor_username: admin.username,
        action: "admin.user.update", target: userId, outcome: "failure", detail: error.code,
      });
      json(res, 409, { error: error.message, code: error.code });
      return;
    }
    if (error instanceof AdminInputError) throw new HttpError(400, error.message);
    throw error;
  }
  recordAudit(ctx.db, {
    actor_id: admin.id, actor_username: admin.username,
    action: "admin.user.update", target: userId, outcome: "success",
  });
  json(res, 200, { ok: true, user: publicAdminUser(user) });
}

export function routeAudit(ctx: Ctx) {
  const { res, url } = ctx;
  const admin = requireAdmin(ctx);
  const markRead = () => recordAudit(ctx.db, {
    actor_id: admin.id, actor_username: admin.username,
    action: AUDIT_ACTIONS.auditRead, outcome: "success",
  });
  if (url.searchParams.get('paged') === '1') {
    try {
      const page = auditPage(ctx.db, url.searchParams);
      markRead();
      json(res, 200, page);
    } catch (failure) {
      if (failure instanceof AuditQueryError) throw new HttpError(400, failure.message);
      throw failure;
    }
  } else {
    const limit = Math.min(500, Math.max(1, Math.trunc(Number(url.searchParams.get('limit'))) || 100));
    markRead();
    json(res, 200, { entries: auditReport(ctx.db, limit) });
  }
}
