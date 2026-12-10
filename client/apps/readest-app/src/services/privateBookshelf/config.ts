/**
 * Private Bookshelf host configuration — NEW CODE, not upstream.
 *
 * The client's ONLY configurable network setting is the origin of the user's
 * own server. There is deliberately no TTS endpoint, API key, provider base
 * URL, model path or reader-token field anywhere in this module.
 */

const STORAGE_KEY = 'private-bookshelf:base-url';

export type HostConfig = {
  baseUrl: string;
};

/** Only http(s) origins are accepted; path/query/fragment/userinfo are rejected. */
export function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('请输入完整的后台地址，例如 http://192.168.1.10:8787');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('后台地址只支持 http 或 https');
  }
  if (parsed.username || parsed.password) {
    throw new Error('后台地址不能包含用户名或密码');
  }
  if (parsed.pathname !== '/' || parsed.search || parsed.hash) {
    throw new Error('后台地址只能是服务器根地址，不能包含路径或查询参数');
  }
  return parsed.origin;
}

export function loadHostConfig(storage?: Pick<Storage, 'getItem'>): HostConfig | null {
  const explicitStorage = storage !== undefined;
  if (!storage) {
    if (typeof window === 'undefined') return null;
    storage = window.localStorage;
  }
  const raw = storage.getItem(STORAGE_KEY);
  if (raw) {
    try {
      return { baseUrl: normalizeBaseUrl(raw) };
    } catch {
      return null;
    }
  }
  // Same-origin TLS deployment (frontend and /api/ behind one vhost): default
  // to the page's own origin so the user can log in immediately. Restricted to
  // https so local two-port development (static :3001 + API :8787) keeps the
  // explicit base_url step and never fires a bogus /api/* request at the static
  // server. A manually saved base_url still takes precedence; injected test
  // storage keeps the old "no config" behaviour.
  if (!explicitStorage && typeof window !== 'undefined' && window.location.protocol === 'https:') {
    try {
      return { baseUrl: normalizeBaseUrl(window.location.origin) };
    } catch {
      return null;
    }
  }
  return null;
}

export function saveHostConfig(
  raw: string,
  storage?: Pick<Storage, 'getItem' | 'setItem'>,
): HostConfig {
  const baseUrl = normalizeBaseUrl(raw);
  if (!storage) {
    if (typeof window === 'undefined') throw new Error('no storage available');
    storage = window.localStorage;
  }
  storage.setItem(STORAGE_KEY, baseUrl);
  return { baseUrl };
}

/**
 * Every API URL is derived from the configured origin; never from launch URL
 * params or user-supplied absolute URLs. Query values must be passed as a
 * plain record and are serialized here (URLSearchParams) so no raw query
 * string can smuggle in an endpoint, token or extra path.
 */
export function apiUrl(
  config: HostConfig,
  path: string,
  query: Record<string, string | undefined> = {},
): string {
  if (!path.startsWith('/api/')) throw new Error('only /api/* paths are allowed');
  if (path.includes('?') || path.includes('#')) {
    throw new Error('pass query parameters through the API layer');
  }
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== '') params.set(key, value);
  }
  const suffix = params.toString();
  return `${config.baseUrl}${path}${suffix ? `?${suffix}` : ''}`;
}
