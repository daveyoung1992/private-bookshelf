import type { DatabaseSync } from 'node:sqlite';
import type { AuthConfig, Config } from '../config.ts';
import { ProviderConfigStore } from '../provider-config-store.ts';
import { assertCurrentAdmin, requireAdmin } from '../routes/access.ts';
import type { Ctx } from '../routes/context.ts';
import { HttpError, json, objectBody } from '../routes/io.ts';
import { atomic, audit, publicMethods, requireRecent, version } from './common.ts';
import { checkOidc } from './oidc.ts';

type Connection = Pick<AuthConfig, 'issuer' | 'clientId' | 'oidcLabel' | 'oidcMaxMs'>;
const store = (db: DatabaseSync, config: Config) => new ProviderConfigStore(db, config.dbPath, 'oidc');

// A stored connection is authoritative as a whole. Never mix a new issuer with an
// old environment secret, including after an intentional switch to a public client.
export function loadOidcSettings(db: DatabaseSync, config: Config, withSecret = true) {
  if (!config.auth || !db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='auth_oidc_config'").get()) return;
  if (!withSecret) {
    const row = db.prepare("SELECT config FROM auth_oidc_config WHERE kind='oidc' AND id='site'").get();
    if (row) {
      const { issuer, clientId } = JSON.parse(String(row.config)) as Connection;
      config.auth = { ...config.auth, issuer, clientId, clientSecret: '' };
    }
    return;
  }
  const saved = store(db, config).get('oidc', 'site');
  if (!saved) return;
  const { issuer, clientId, oidcLabel, oidcMaxMs } = saved.config as Connection;
  config.auth = { ...config.auth, issuer, clientId, oidcLabel, oidcMaxMs, clientSecret: saved.credential ?? '' };
}

function locked(ctx: Ctx) {
  const policy = publicMethods(ctx);
  return policy.methods.includes('oidc') || !!policy.target?.includes('oidc');
}

function field(input: unknown, limit: number) {
  if (typeof input !== 'string' || !input.trim() || [...input.trim()].length > limit || /[\x00-\x1f\x7f]/.test(input)) {
    throw new HttpError(400, 'invalid OIDC configuration');
  }
  return input.trim();
}

function proposed(ctx: Ctx, current: AuthConfig): AuthConfig {
  const body = objectBody(ctx);
  const fields = ['version', 'issuer', 'client_id', 'client_secret', 'label', 'max_hours'];
  if (Object.keys(body).some(key => !fields.includes(key))) throw new HttpError(400, 'unexpected OIDC field');
  if (body.version !== version(ctx.db)) throw new HttpError(409, 'configuration changed');
  const issuer = field(body.issuer, 2048);
  const url = URL.canParse(issuer) ? new URL(issuer) : null;
  if (!url || url.protocol !== 'https:' || url.username || url.password || /[?#\\\s]/.test(issuer)) {
    throw new HttpError(400, 'invalid OIDC issuer');
  }
  const clientId = field(body.client_id, 512);
  const oidcLabel = field(body.label, 60);
  const hours = body.max_hours;
  if (typeof hours !== 'number' || !Number.isSafeInteger(hours * 3600000) || hours * 3600000 < 60000 || hours > 8760) {
    throw new HttpError(400, 'invalid OIDC session duration');
  }
  const changed = issuer !== current.issuer || clientId !== current.clientId;
  if (locked(ctx) && (changed || body.client_secret !== undefined)) {
    throw new HttpError(409, 'disable OIDC before changing its connection');
  }
  if (changed && current.clientSecret && body.client_secret === undefined) {
    throw new HttpError(400, 'new client credentials required');
  }
  const secret = body.client_secret;
  if (secret != null && (typeof secret !== 'string' || !/^[\x21-\x7e]{1,4096}$/.test(secret))) {
    throw new HttpError(400, 'invalid OIDC credential');
  }
  return { ...current, issuer, clientId, oidcLabel, oidcMaxMs: hours * 3600000,
    clientSecret: secret === undefined ? current.clientSecret : secret ?? '' };
}

export async function oidcSettings(ctx: Ctx, action: 'read' | 'test' | 'save') {
  const admin = requireAdmin(ctx);
  const { db, config } = ctx;
  const current = config.auth;
  if (!current) throw new HttpError(409, 'missing site configuration');
  if (action === 'read') {
    return json(ctx.res, 200, { version: version(db), issuer: current.issuer, client_id: current.clientId,
      has_secret: !!current.clientSecret, label: current.oidcLabel, max_hours: current.oidcMaxMs / 3600000,
      redirect_uri: current.publicUrl ? current.publicUrl + '/api/auth/oidc/callback' : '', locked: locked(ctx) });
  }
  if (action === 'save') requireRecent(ctx);
  const auth = proposed(ctx, current);
  await checkOidc({ ...ctx, config: { ...config, auth } });
  assertCurrentAdmin(ctx, admin);
  if (action === 'save') {
    atomic(db, () => {
      assertCurrentAdmin(ctx, admin);
      if (version(db) !== objectBody(ctx).version) throw new HttpError(409, 'configuration changed');
      requireRecent(ctx);
      const { issuer, clientId, oidcLabel, oidcMaxMs } = auth;
      store(db, config).set('oidc', 'site', { issuer, clientId, oidcLabel, oidcMaxMs }, auth.clientSecret || null);
      db.exec('UPDATE auth_settings SET version=version+1 WHERE id=1');
      audit(ctx, 'auth.oidc.configure');
    });
    config.auth = auth;
  }
  json(ctx.res, 200, { ok: true });
}
