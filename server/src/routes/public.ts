import { bearerToken } from '../auth.ts';
import { AUDIT_ACTIONS, recordAudit } from '../audit.ts';
import { attemptedUsernameFingerprint, clientIp } from '../login-guard.ts';
import type { Ctx } from './context.ts';
import { HttpError, json, objectBody } from './io.ts';

export const API_VERSION = "0.1.0";

export function routeHealth(ctx: Ctx) {
  const { res } = ctx;
  // Public liveness probe: no user data, no config values, no provider detail.
  const tables = ["books", "users", "sessions", "audit_log"];
  const ok = tables.every((table) => {
    try {
      ctx.db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get();
      return true;
    } catch {
      return false;
    }
  });
  json(res, ok ? 200 : 503, {
    status: ok ? "ok" : "degraded",
    api_version: API_VERSION,
  });
}

export function routeCapabilities(ctx: Ctx) {
  const { res } = ctx;
  json(res, 200, {
    name: "private-bookshelf",
    api_version: API_VERSION,
    source_url: ctx.config.sourceUrl || null,
    license: "AGPL-3.0-only",
    capabilities: {
      reader_open_v1: true,
      ...(ctx.playback.enabled && { virtual_chapter_v1: true }),
      ...(ctx.quality && { playback_quality_v1: true }),
      voices: ctx.ttsSettings.publicVoices().length > 0,
      multi_voice: true, upstream_sources: false, anchor_speech: true, reading_plan_v1: true,
      characters_v1: true,
      tts_provider: 'managed',
    },
  });
}

export async function routeLogin(ctx: Ctx) {
  const { req, res } = ctx;
  const body = objectBody(ctx);
  const username = typeof body.username === "string" ? body.username : "";
  const password = typeof body.password === "string" ? body.password : "";
  const ip = clientIp(req.socket.remoteAddress, req.headers, ctx.config.trustedProxies);
  const attempt = await ctx.loginGuard.attempt(ip, username, () => ctx.sessions.login(username, password));
  if ("retryAfter" in attempt) {
    res.setHeader("Retry-After", attempt.retryAfter);
    throw new HttpError(429, "too many login attempts");
  }
  const { result } = attempt;
  if (!result) {
    recordAudit(ctx.db, {
      action: AUDIT_ACTIONS.login, outcome: "failure",
      detail: `attempted_username_sha256=${attemptedUsernameFingerprint(username).slice(0, 16)}`,
    });
    throw new HttpError(401, "invalid credentials");
  }
  recordAudit(ctx.db, {
    actor_id: result.user.id, actor_username: result.user.username,
    action: AUDIT_ACTIONS.login, outcome: "success",
  });
  json(res, 200, {
    access_token: result.accessToken,
    refresh_token: result.refreshToken,
    token_type: "Bearer",
    access_expires_in_ms: result.accessExpiresInMs,
    user: result.user,
    capabilities: "/api/capabilities",
  });
}

export function routeLogout(ctx: Ctx) {
  const { req, res } = ctx;
  const body = ctx.body;
  const refreshToken = body && typeof body === "object" && "refresh_token" in body && typeof body.refresh_token === "string"
    ? body.refresh_token : undefined;
  ctx.sessions.logout(bearerToken(req.headers.authorization), refreshToken);
  json(res, 200, { ok: true });
}

export function routeRefresh(ctx: Ctx) {
  const { res } = ctx;
  const body = objectBody(ctx);
  const token = typeof body.refresh_token === "string" ? body.refresh_token : "";
  const result = ctx.sessions.rotate(token);
  if (!result) throw new HttpError(401, "invalid refresh token");
  json(res, 200, {
    access_token: result.accessToken,
    refresh_token: result.refreshToken,
    token_type: "Bearer",
    access_expires_in_ms: result.accessExpiresInMs,
  });
}
