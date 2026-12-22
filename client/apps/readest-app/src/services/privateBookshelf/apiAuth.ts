import { apiError, ApiError, withRetryAfter } from './apiTransport';
import { apiUrl, type HostConfig } from './config';
import { isRetryableStatus, isSafeToRetry, withRetry } from './retry';
import { clearSession, loadSession, saveSession, type Session } from './session';
import type { PublicUser } from './types';

export type ApiClientOptions = {
  host: HostConfig;
  session: () => Session | null;
  onSessionRefreshed?: (session: Session) => void;
  fetchImpl?: typeof fetch;
};

type SessionResponse = { access_token: string; refresh_token: string; access_expires_in_ms?: number };

function sessionFromResponse(body: SessionResponse, loginId?: string): Session {
  return {
    accessToken: body.access_token,
    refreshToken: body.refresh_token,
    loginId,
    accessExpiresAt: typeof body.access_expires_in_ms === 'number'
      ? Date.now() + body.access_expires_in_ms : undefined,
  };
}

export type LoginResponse = SessionResponse & { user: PublicUser };

export function loginFromResponse(body: LoginResponse) {
  if (!body.access_token || !body.refresh_token || !body.user?.id) throw new ApiError(502, 'invalid login');
  return { session: sessionFromResponse(body, globalThis.crypto?.randomUUID?.()), user: body.user };
}

// A cancelled redirect, callback error or explicit logout must leave a manual login page.
const manualLogin = 'private-bookshelf:manual-login';
export function pauseAutoLogin() {
  try { sessionStorage.setItem(manualLogin, '1'); } catch { /* Storage can be disabled. */ }
}
export function canAutoLogin() {
  try { return !sessionStorage.getItem(manualLogin); } catch { return false; }
}

// Playback and synthesis share the client's live login binding and pending rotation.
export type AuthenticatedApi = Pick<ApiAuth, 'host' | 'fetchImpl' | 'getSession' | 'refresh' | 'request'>;

export class ApiAuth {
  readonly host: HostConfig;
  private readonly readSession: () => Session | null;
  private loginId?: string;
  private stored: boolean;
  private readonly onSessionRefreshed?: (session: Session) => void;
  readonly fetchImpl: typeof fetch;
  private refreshInFlight?: Promise<Session | null>;

  constructor(options: ApiClientOptions) {
    this.host = options.host;
    this.readSession = options.session;
    this.stored = options.session === loadSession;
    this.getSession();
    this.onSessionRefreshed = options.onSessionRefreshed;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  get usesStorage(): boolean {
    return this.stored;
  }

  // Bind at construction or on the first login, never on subsequent account switches.
  getSession(): Session | null {
    const own = this.readSession();
    if (!own || (this.loginId && own.loginId !== this.loginId)) return null;
    if (!this.loginId && own.loginId) {
      this.loginId = own.loginId;
      // A view may supply a snapshot. Once bound to storage, never fall back to it.
      this.stored ||= !!own.baseUrl || !!loadSession();
    }
    if (own.baseUrl && own.baseUrl !== this.host.baseUrl) return null;
    return this.stored && this.readSession !== loadSession ? this.storedSession() : own;
  }

  private storedSession() {
    const current = loadSession();
    return current && current.loginId === this.loginId &&
      (!current.baseUrl || current.baseUrl === this.host.baseUrl) ? current : null;
  }

  async authRequest<T>(path: string, body?: object): Promise<T> {
    const [route, search] = path.split('?');
    if (!route || !/^\/api\/(?:auth|account|admin\/(?:auth|invitations))(?:\/[a-z-]+)*$/.test(route) || path.includes('#')) {
      throw new Error('Invalid authentication route');
    }
    // Fragment credentials belong to the origin that served the static entry. A saved
    // custom backend must never receive them, even after the page has been opened.
    if ((route.startsWith('/api/auth/invitations/') || route.startsWith('/api/auth/oidc/')) &&
        (typeof location === 'undefined' || this.host.baseUrl !== location.origin)) {
      throw new ApiError(403, '请通过本站地址打开邀请或统一账号登录。');
    }
    const query = Object.fromEntries(new URLSearchParams(search));
    const authenticated = !route.startsWith('/api/auth/') || (
      !route.startsWith('/api/auth/invitations/') && route !== '/api/auth/methods' &&
      !(body && 'purpose' in body && body.purpose === 'login') && !!this.getSession()
    );
    if (authenticated && !this.getSession()) throw new ApiError(401, '请重新登录');
    return this.request<T>(route, {
      method: body ? 'POST' : 'GET', body: body && JSON.stringify(body),
      cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer', credentials: 'same-origin',
    }, authenticated, false, query);
  }

  async request<T>(
    path: string,
    init: RequestInit = {},
    authenticated = true,
    retried = false,
    query: Record<string, string | undefined> = {},
    decode: (response: Response) => Promise<T> = (response) => response.json(),
  ): Promise<T> {
    const headers = new Headers(init.headers);
    if (init.body !== undefined && !headers.has('content-type')) {
      headers.set('content-type', 'application/json');
    }
    let session: Session | null = null;
    const url = apiUrl(this.host, path, query);
    const singleAttemptWrite = !isSafeToRetry(init.method, path) &&
      /^\/api\/(?:auth|account|plugins|admin\/(?:auth|invitations|users))(?:\/|$)/.test(path);
    if (singleAttemptWrite && authenticated) {
      const current = this.getSession();
      if (current?.accessExpiresAt && current.accessExpiresAt < Date.now() + 5000 && !await this.refresh(current)) {
        throw new ApiError(401, '请重新登录');
      }
    }
    // `withRetry` sees the status by translating a retryable response into a
    // temporary ApiError; non-retryable responses pass straight through.
    const send = async (): Promise<Response> => {
      session = authenticated ? this.getSession() : null;
      if (authenticated && !session && (this.loginId || this.stored ||
        path === '/api/plugins' || path.startsWith('/api/plugins/') ||
        path === '/api/admin/tts/tags' || path === '/api/admin/tts/tags/bindings')) {
        throw new ApiError(401, '请重新登录');
      }
      if (session) headers.set('authorization', `Bearer ${session.accessToken}`);
      const attemptResponse = await this.fetchImpl(url, { ...init, headers });
      if (isRetryableStatus(attemptResponse.status) && isSafeToRetry(init.method, path)) {
        throw new ApiError(attemptResponse.status, 'retryable');
      }
      return attemptResponse;
    };
    let response: Response;
    try {
      response = await withRetry(send, {
        path, method: init.method,
        getStatus: (error) => (error instanceof ApiError ? error.status : null),
        signal: init.signal ?? undefined,
      });
    } catch (error) {
      if (error instanceof ApiError) {
        // All retries exhausted: return the last response-like status so the
        // caller gets a normal HTTP error path below.
        response = new Response(null, { status: error.status });
      } else {
        throw error;
      }
    }

    if (response.status === 401 && authenticated && !retried && session) {
      const refreshed = await this.refresh(session);
      // Never replay a challenge, account change or billable plugin request on rotation.
      if (refreshed && !singleAttemptWrite) return this.request<T>(path, init, authenticated, true, query, decode);
    }
    if (!response.ok) {
      // Server errors are deliberately generic; never surface upstream detail.
      throw withRetryAfter(await apiError(response, 'request failed', path), response);
    }
    return decode(response);
  }

  async refresh(session: Session): Promise<Session | null> {
    if (!this.refreshInFlight) {
      const renew = async () => {
        const latest = this.getSession();
        if (!latest || latest.loginId !== session.loginId) return null;
        if (latest.refreshToken !== session.refreshToken) return latest.loginId ? latest : null;
        return this.rotate(latest);
      };
      const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
      const pending = locks && session.loginId
        ? locks.request(`private-bookshelf:refresh:${this.host.baseUrl}:${session.loginId}`, renew)
        : renew();
      this.refreshInFlight = pending.then((result) => result).finally(() => {
        this.refreshInFlight = undefined;
      });
    }
    const renewed = await this.refreshInFlight;
    return renewed && this.getSession()?.refreshToken === renewed.refreshToken ? renewed : null;
  }

  private async rotate(session: Session): Promise<Session | null> {
    const response = await this.fetchImpl(apiUrl(this.host, '/api/auth/refresh'), {
      method: 'POST', cache: 'no-store', redirect: 'error',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ refresh_token: session.refreshToken }),
    });
    const body: SessionResponse | null = response.ok ? await response.json().catch(() => null) : null;
    // The view may have closed during rotation. Only the original login and
    // exact token generation may be replaced or cleared.
    const current = this.stored ? this.storedSession() : this.getSession();
    if (current?.refreshToken !== session.refreshToken || current.loginId !== session.loginId) return null;
    if (typeof body?.access_token !== 'string' || !body.access_token ||
        typeof body.refresh_token !== 'string' || !body.refresh_token) {
      if (this.stored && (response.ok || response.status === 401 || response.status === 403)) clearSession();
      return null;
    }
    const updated = sessionFromResponse(body, session.loginId);
    if (this.stored) {
      try { saveSession({ ...updated, baseUrl: current.baseUrl }); }
      catch {
        // The old refresh token was consumed. Never retry it or retain a second copy.
        if (this.storedSession()?.refreshToken === session.refreshToken) clearSession();
        throw new ApiError(401, '登录已失效，请重新登录。');
      }
    }
    try { this.onSessionRefreshed?.(updated); }
    catch (error) { if (!this.stored) throw error; }
    return updated;
  }

  async login(username: string, password: string): Promise<{ session: Session; user: PublicUser }> {
    const response = await this.fetchImpl(apiUrl(this.host, '/api/auth/login'), {
      method: 'POST', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    if (!response.ok) {
      throw withRetryAfter(await apiError(response, 'login failed', '/api/auth/login'), response);
    }
    return loginFromResponse(await response.json());
  }

  async logout(): Promise<void> {
    const session = this.getSession();
    if (!session) return;
    pauseAutoLogin();
    // Invalidate all local clients immediately, before a later login can take over.
    if (this.stored) clearSession();
    await this.fetchImpl(apiUrl(this.host, '/api/auth/logout'), {
      method: 'POST', redirect: 'error',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${session.accessToken}` },
      body: JSON.stringify({ refresh_token: session.refreshToken }),
    }).catch(() => undefined);
  }
}
