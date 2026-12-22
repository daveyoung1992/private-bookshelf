import {
  browserSupportsWebAuthn, startAuthentication, startRegistration,
  type PublicKeyCredentialCreationOptionsJSON, type PublicKeyCredentialRequestOptionsJSON,
} from '@simplewebauthn/browser';
import type { PrivateBookshelfApi } from './api';
import { pauseAutoLogin, type LoginResponse } from './apiAuth';
import { ApiError } from './apiTransport';

export type Method = 'password' | 'passkey' | 'oidc';
export const methodName = { password: '密码', passkey: '通行密钥', oidc: '统一账号' };
export type AuthMethods = { methods: Method[]; target: Method[] | null; oidc_label: string; auto_redirect: boolean };
export type AccountInfo = Pick<AuthMethods, 'methods' | 'target'> & {
  username: string;
  has_password: boolean;
  verified: Method[];
  oidc: boolean;
  passkeys: { id: string; name: string; created_at: number; last_used_at: number | null }[];
  sessions: { id: string; method: Method; current: boolean; created_at: number }[];
  history: { created_at: string; outcome: string }[];
};
export type Invitation = {
  purpose: 'new' | 'activate' | 'recover'; transaction: string; methods: Method[];
  username?: string; display_name: string;
};
export type OidcResult = LoginResponse | { ok: true; return_to: 'admin' | 'shelf' }
  | { status: 'pending' | 'disabled' } | { status: 'profile'; transaction: string };

export function credentials(info: AccountInfo) {
  return info.methods.filter(method => method === 'password' ? info.has_password
    : method === 'passkey' ? info.passkeys.length > 0 : info.oidc);
}

// Keep account, admin and login requests on the same host, fetch adapter and refresh lock.
export function authRequest<T>(api: PrivateBookshelfApi, path: string, body?: object): Promise<T> {
  return api.authRequest<T>(path, body);
}

export const getSecurity = (api: PrivateBookshelfApi) => authRequest<AccountInfo>(api, '/api/account/security');
export const getMethods = (api: PrivateBookshelfApi) => authRequest<AuthMethods>(api, '/api/auth/methods');

export function passkeyAvailable() {
  return typeof window !== 'undefined' && browserSupportsWebAuthn();
}
export const unsupported = '此浏览器无法使用通行密钥，请通过 HTTPS 打开书架或换用支持的设备。';

type Challenge<T> = { transaction: string; options: T };
export async function authenticatePasskey<P extends 'login' | 'reauth'>(
  api: PrivateBookshelfApi, purpose: P, autofill?: AbortSignal,
) {
  const challenge = await authRequest<Challenge<PublicKeyCredentialRequestOptionsJSON>>(
    api, '/api/auth/passkeys/options', { purpose },
  );
  autofill?.throwIfAborted();
  const response = await startAuthentication({ optionsJSON: challenge.options, useBrowserAutofill: !!autofill });
  autofill?.throwIfAborted();
  return authRequest<P extends 'login' ? LoginResponse : { ok: true }>(api, '/api/auth/passkeys/verify', {
    transaction: challenge.transaction, response,
  });
}

export async function registerPasskey(api: PrivateBookshelfApi, name: string, invitation?: {
  transaction: string; username?: string; display_name?: string;
}) {
  const challenge = await authRequest<Challenge<PublicKeyCredentialCreationOptionsJSON>>(api,
    invitation ? '/api/auth/invitations/options' : '/api/auth/passkeys/options', invitation ?? { purpose: 'register' });
  const response = await startRegistration({ optionsJSON: challenge.options });
  return { transaction: challenge.transaction, response, name: name.trim() || '通行密钥' };
}

export type AuthEntry = { kind: 'invite' | 'oidc' | 'oidc_error'; value: string } | { kind: 'blocked' };
export function takeAuthEntry(): AuthEntry | null {
  const params = new URLSearchParams(location.hash.slice(1));
  for (const kind of ['invite', 'oidc_error', 'oidc'] as const) {
    if (!params.has(kind)) continue;
    // Preserve Next's navigation keys without retaining a second copy of the fragment.
    const state = history.state && { ...history.state };
    for (const key of ['as', 'url']) {
      if (typeof state?.[key] === 'string') state[key] = state[key].split('#')[0];
    }
    history.replaceState(state, '', location.pathname + location.search);
    pauseAutoLogin();
    return { kind, value: params.get(kind)! };
  }
  return null;
}

const adminHashKey = 'private-bookshelf:reauth-admin-hash';
export function adminReturnUrl() {
  const hash = sessionStorage.getItem(adminHashKey);
  sessionStorage.removeItem(adminHashKey);
  return '/readest/admin.html' + (hash?.startsWith('#') ? hash : '');
}
const confirmationKey = 'private-bookshelf:admin-confirmation';

// Only a random channel name crosses the redirect. The original tab keeps the
// form and the server independently checks the proof on the same login family.
export function finishAdminOidc(success: boolean) {
  const name = sessionStorage.getItem(confirmationKey);
  if (!name) return false;
  sessionStorage.removeItem(confirmationKey);
  const channel = new BroadcastChannel(name);
  channel.postMessage(success);
  channel.close();
  window.close();
  return true;
}

export async function confirmAdminOidc(api: PrivateBookshelfApi) {
  const name = crypto.randomUUID();
  const popup = window.open('about:blank', '_blank', 'popup,width=520,height=720');
  if (!popup) throw new Error('Popup blocked');
  const channel = new BroadcastChannel(name);
  try {
    popup.opener = null;
    popup.sessionStorage.setItem(confirmationKey, name);
    const url = await oidcUrl(api, 'reauth', true);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Confirmation expired')), 300000);
      channel.onmessage = event => {
        clearTimeout(timer);
        if (event.data === true) resolve();
        else reject(new Error('Confirmation failed'));
      };
      popup.location.replace(url);
    });
  } finally {
    channel.close();
    popup.close();
  }
}

export async function startOidc(api: PrivateBookshelfApi, purpose: 'login' | 'reauth' | 'bind') {
  const admin = purpose === 'reauth' && /\/admin(?:\.html)?\/?$/.test(location.pathname);
  pauseAutoLogin();
  if (admin) sessionStorage.setItem(adminHashKey, location.hash);
  location.assign(await oidcUrl(api, purpose, admin));
}

async function oidcUrl(api: PrivateBookshelfApi, purpose: 'login' | 'reauth' | 'bind', admin: boolean) {
  const result = await authRequest<{ url: string }>(api, '/api/auth/oidc/start', {
    purpose, return_to: admin ? 'admin' : 'shelf',
  });
  const url = new URL(result.url);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) {
    throw new Error('Invalid authorization URL');
  }
  return url.href;
}

export function authMessage(error: unknown, fallback: string) {
  if (error instanceof ApiError && error.status === 429) {
    return error.retryAfterSeconds === undefined ? '登录尝试过于频繁，请稍后再试。'
      : `登录尝试过于频繁，请 ${Math.max(1, error.retryAfterSeconds)} 秒后再试。`;
  }
  if (error instanceof Error && ['NotAllowedError', 'AbortError'].includes(error.name)) {
    return '通行密钥操作已取消或超时，可重新尝试。';
  }
  return fallback;
}
