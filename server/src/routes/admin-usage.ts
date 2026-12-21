import { usageReport, usageSummary } from '../tts/usage.ts';
import { AUDIT_ACTIONS, recordAudit } from '../audit.ts';
import type { Ctx } from './context.ts';
import { HttpError, json, objectBody } from './io.ts';
import { requireAdmin } from './access.ts';

export async function routeProviderUsage(ctx: Ctx, method: string, kind: 'ai' | 'tts', id: string, operation?: string) {
  const admin = requireAdmin(ctx);
  const { providerUsage, db, res } = ctx;
  if (!operation && method === 'GET') {
    json(res, 200, { usage: providerUsage.snapshot(kind, id) });
  } else if (operation === 'refresh' && method === 'POST') {
    const usage = await providerUsage.refresh(kind, id);
    recordAudit(db, { actor_id: admin.id, actor_username: admin.username, action: `admin.${kind}.usage.refresh`, target: id,
      outcome: usage.error ? 'failure' : 'success' });
    json(res, 200, { usage });
  } else if (operation === 'config' && (method === 'GET' || method === 'PUT')) {
    const config = method === 'GET' ? providerUsage.config(kind, id) : providerUsage.saveConfig(kind, id, objectBody(ctx));
    if (method === 'PUT') recordAudit(db, { actor_id: admin.id, actor_username: admin.username,
      action: `admin.${kind}.usage.config`, target: id, outcome: 'success' });
    json(res, 200, { config });
  } else throw new HttpError(404, 'not found');
}

export function routeTtsUsage(ctx: Ctx) {
  const { res, url } = ctx;
  const admin = requireAdmin(ctx);
  const month = url.searchParams.get("month") ?? undefined;
  recordAudit(ctx.db, {
    actor_id: admin.id, actor_username: admin.username,
    action: AUDIT_ACTIONS.usageRead, outcome: "success", detail: month && /^\d{4}-(?:0[1-9]|1[0-2])$/u.test(month) ? month : null,
  });
  json(res, 200, { usage: usageReport(ctx.db), summary: usageSummary(ctx.db, month) });
}
