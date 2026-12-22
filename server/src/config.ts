import { isIP, SocketAddress } from "node:net";

/** Server configuration. Credentials only ever enter here, never in responses. */
export type Config = {
  auth?: AuthConfig;
  host: string;
  port: number;
  dbPath: string;
  demoMode: boolean;
  adminUsername: string;
  adminPassword: string;
  sourceUrl: string;
  ttsMonthlyCharLimit: number;
  plugins?: readonly string[];
  /** Explicit allowlist of browser origins allowed to call this API. */
  corsOrigins: string[];
  /** Direct proxy peers allowed to supply a reader IP for login throttling. */
  trustedProxies: string[];
};

const num = (name: string, fallback: number): number => {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`${name} must be a number`);
  return value;
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const corsOrigins = parseOrigins(env.PBS_CORS_ORIGINS);
  const dbPath = env.PBS_DB_PATH?.trim() || ':memory:';
  const configuredDemoMode = env.PBS_DEMO_MODE?.trim();
  if (configuredDemoMode && configuredDemoMode !== '0' && configuredDemoMode !== '1') {
    throw new Error('PBS_DEMO_MODE must be 0 or 1');
  }
  const demoMode = configuredDemoMode ? configuredDemoMode === '1' : dbPath === ':memory:';
  const config: Config = {
    auth: authConfig(env),
    host: env.HOST?.trim() || "127.0.0.1",
    port: num("PORT", 8787),
    dbPath,
    demoMode,
    adminUsername: env.PBS_ADMIN_USERNAME?.trim() || "admin",
    adminPassword: env.PBS_ADMIN_PASSWORD || (demoMode ? 'dev-admin-change-me' : ''),
    sourceUrl: env.PBS_SOURCE_URL?.trim() || "",
    ttsMonthlyCharLimit: num("PBS_TTS_MONTHLY_CHAR_LIMIT", 0),
    plugins: (env.PBS_PLUGINS ?? '').split(',').map(id => id.trim()).filter(Boolean),
    corsOrigins,
    trustedProxies: (env.PBS_TRUSTED_PROXIES ?? "").split(",").map((value) => value.trim()).filter(Boolean).map((value) => {
      const ip = normalizeIp(value);
      if (!ip) throw new Error("PBS_TRUSTED_PROXIES entries must be literal IP addresses");
      return ip;
    }),
  };
  return config;
}

/** Only exact http(s) origins are accepted; no wildcard, path, query or userinfo. */
function parseOrigins(raw: string | undefined): string[] {
  const entries = (raw ?? "").split(",").map((value) => value.trim()).filter(Boolean);
  for (const entry of entries) {
    let parsed: URL;
    try {
      parsed = new URL(entry);
    } catch {
      throw new Error("PBS_CORS_ORIGINS contains an invalid origin");
    }
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      parsed.pathname !== "/" || parsed.search || parsed.hash ||
      parsed.username || parsed.password || entry === "*"
    ) {
      throw new Error("PBS_CORS_ORIGINS entries must be exact http(s) origins");
    }
  }
  return entries;
}

export type AuthConfig = {
  publicUrl: string; rpId: string; rpName: string; origins: string[];
  issuer: string; clientId: string; clientSecret: string; oidcLabel: string; oidcMaxMs: number;
};

function authConfig(env: NodeJS.ProcessEnv): AuthConfig {
  const raw = env.PBS_PUBLIC_URL?.trim() ?? '';
  const publicUrl = raw ? new URL(raw).origin : '';
  if (raw && (parseOrigins(raw).length !== 1 || ![publicUrl, publicUrl + '/'].includes(raw))) {
    throw new Error('PBS_PUBLIC_URL must be a single origin');
  }
  const origins = parseOrigins(env.PBS_WEBAUTHN_ORIGINS || publicUrl).map(o => new URL(o).origin);
  const oidcMaxMs = Number(env.PBS_OIDC_MAX_HOURS || 24) * 3600000;
  if (!Number.isSafeInteger(oidcMaxMs) || oidcMaxMs < 60000 || oidcMaxMs > 365 * 86400000) {
    throw new Error('invalid PBS_OIDC_MAX_HOURS');
  }
  return {
    publicUrl, origins, rpId: env.PBS_WEBAUTHN_RP_ID?.trim() || (publicUrl ? new URL(publicUrl).hostname : ''),
    rpName: env.PBS_WEBAUTHN_RP_NAME?.trim() || '私有书架', issuer: env.PBS_OIDC_ISSUER?.trim() || '',
    clientId: env.PBS_OIDC_CLIENT_ID?.trim() || '', clientSecret: env.PBS_OIDC_CLIENT_SECRET || '',
    oidcLabel: env.PBS_OIDC_LABEL?.trim() || '统一账号', oidcMaxMs,
  };
}

/** Canonicalize IPv6 and IPv4-mapped peers before comparing addresses. */
export function normalizeIp(value: string | undefined): string | undefined {
  const ip = value?.trim();
  if (!ip || ip.includes("%") || !isIP(ip)) return undefined;
  const address = new SocketAddress({ address: ip, family: isIP(ip) === 4 ? "ipv4" : "ipv6" }).address;
  return address.startsWith("::ffff:") ? address.slice(7) : address;
}
