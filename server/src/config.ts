import { isIP, SocketAddress } from "node:net";

/** Server configuration. Credentials only ever enter here, never in responses. */
export type Config = {
  host: string;
  port: number;
  dbPath: string;
  demoMode: boolean;
  adminUsername: string;
  adminPassword: string;
  sourceUrl: string;
  ttsProvider: "disabled" | "mock" | "azure" | "qwen";
  qwenUrl: string;
  qwenToken: string;
  azureSpeechKey: string;
  azureSpeechRegion: string;
  ttsMonthlyCharLimit: number;
  analyzerVersion: string;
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
  const provider = env.PBS_TTS_PROVIDER?.trim() || (demoMode ? 'mock' : 'disabled');
  if (provider !== 'disabled' && provider !== 'mock' && provider !== 'azure' && provider !== 'qwen') {
    throw new Error('PBS_TTS_PROVIDER must be disabled, mock, azure or qwen');
  }
  const config: Config = {
    host: env.HOST?.trim() || "127.0.0.1",
    port: num("PORT", 8787),
    dbPath,
    demoMode,
    adminUsername: env.PBS_ADMIN_USERNAME?.trim() || "admin",
    adminPassword: env.PBS_ADMIN_PASSWORD || (demoMode ? 'dev-admin-change-me' : ''),
    sourceUrl: env.PBS_SOURCE_URL?.trim() || "",
    ttsProvider: provider,
    qwenUrl: env.PBS_QWEN_URL?.trim().replace(/\/+$/, '') || '',
    qwenToken: env.PBS_QWEN_TOKEN?.trim() || '',
    azureSpeechKey: env.PBS_AZURE_SPEECH_KEY?.trim() || "",
    azureSpeechRegion: env.PBS_AZURE_SPEECH_REGION?.trim() || "",
    ttsMonthlyCharLimit: num("PBS_TTS_MONTHLY_CHAR_LIMIT", 0),
    analyzerVersion: env.PBS_ANALYZER_VERSION?.trim() || "rules-1",
    corsOrigins,
    trustedProxies: (env.PBS_TRUSTED_PROXIES ?? "").split(",").map((value) => value.trim()).filter(Boolean).map((value) => {
      const ip = normalizeIp(value);
      if (!ip) throw new Error("PBS_TRUSTED_PROXIES entries must be literal IP addresses");
      return ip;
    }),
  };
  if (provider === "azure" && (!config.azureSpeechKey || !config.azureSpeechRegion)) {
    throw new Error(
      "PBS_TTS_PROVIDER=azure requires PBS_AZURE_SPEECH_KEY and PBS_AZURE_SPEECH_REGION",
    );
  }
  if (provider === 'qwen') {
    const endpoint = URL.canParse(config.qwenUrl) ? new URL(config.qwenUrl) : null;
    if (!config.qwenToken || !endpoint || !['http:', 'https:'].includes(endpoint.protocol) ||
        endpoint.username || endpoint.search || endpoint.hash || endpoint.href.includes('@')) {
      throw new Error('Qwen requires PBS_QWEN_TOKEN and a valid PBS_QWEN_URL');
    }
  }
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

/** Canonicalize IPv6 and IPv4-mapped peers before comparing addresses. */
export function normalizeIp(value: string | undefined): string | undefined {
  const ip = value?.trim();
  if (!ip || ip.includes("%") || !isIP(ip)) return undefined;
  const address = new SocketAddress({ address: ip, family: isIP(ip) === 4 ? "ipv4" : "ipv6" }).address;
  return address.startsWith("::ffff:") ? address.slice(7) : address;
}
