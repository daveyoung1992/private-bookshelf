import { afterEach, expect, it, vi } from 'vitest';
import { PrivateBookshelfApi } from '@/services/privateBookshelf/api';
import { adminReturnUrl, authRequest, startOidc, takeAuthEntry } from '@/services/privateBookshelf/authFlows';
import { canAutoLogin } from '@/services/privateBookshelf/apiAuth';
import { loadSession, saveSession } from '@/services/privateBookshelf/session';
import { saveHostConfig } from '@/services/privateBookshelf/config';

const origin = location.origin;
function setup(baseUrl = origin) {
  saveHostConfig(baseUrl);
  saveSession({ loginId: 'test', accessToken: 'first', refreshToken: 'once' });
  const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ ok: true }));
  const api = new PrivateBookshelfApi({ host: { baseUrl }, session: loadSession, fetchImpl });
  return { api, fetchImpl };
}
afterEach(() => {
  vi.unstubAllGlobals();
  sessionStorage.clear();
  localStorage.clear();
  history.replaceState(null, '', '/');
});

it('sends member queries through the own API encoder with the current bearer', async () => {
  const { api, fetchImpl } = setup();
  const id = 'member+name/1&x=2';
  await authRequest(api, `/api/admin/auth/member?id=${encodeURIComponent(id)}`);
  const [url, init] = fetchImpl.mock.calls[0]!;
  expect(String(url)).toBe(`${origin}/api/admin/auth/member?id=${encodeURIComponent(id)}`);
  expect(init).toMatchObject({ method: 'GET', cache: 'no-store', redirect: 'error' });
  expect(new Headers(init?.headers).get('authorization')).toBe('Bearer first');
  await expect(authRequest(api, '/api/auth/../books')).rejects.toThrow();
  await expect(authRequest(api, '/api/tts/speak', {})).rejects.toThrow();
  expect(fetchImpl).toHaveBeenCalledOnce();
});

it.each(['invite', 'oidc'] as const)('clears #%s and rejects redemption on a saved remote API', async kind => {
  history.replaceState({ stable: true }, '', `/readest/#${kind}=single-use`);
  const { api, fetchImpl } = setup('https://other.example.org');
  expect(takeAuthEntry()).toEqual({ kind, value: 'single-use' });
  expect(location.hash).toBe('');
  expect(takeAuthEntry()).toBeNull();
  expect(history.state.stable).toBe(true);
  const call = kind === 'invite' ? authRequest(api, '/api/auth/invitations/resolve', { token: 'single-use' })
    : authRequest(api, '/api/auth/oidc/exchange', { code: 'single-use' });
  await expect(call).rejects.toMatchObject({ status: 403 });
  expect(fetchImpl).not.toHaveBeenCalled();
});

it('includes temporary same-origin cookies on invitation steps and never binds the previous bearer', async () => {
  const { api, fetchImpl } = setup();
  for (const path of ['resolve', 'options', 'complete']) {
    await authRequest(api, `/api/auth/invitations/${path}`, { transaction: 'single-use' });
  }
  for (const [url, init] of fetchImpl.mock.calls) {
    expect(String(url)).not.toContain('single-use');
    expect(init).toMatchObject({ method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer' });
    expect(new Headers(init?.headers).has('authorization')).toBe(false);
  }
});

it.each(['/api/account/passkeys/delete', '/api/admin/users/member'])('rotates without resending a rejected write to %s', async path => {
  const { api, fetchImpl } = setup();
  fetchImpl.mockResolvedValueOnce(new Response(null, { status: 401 }))
    .mockResolvedValueOnce(Response.json({ access_token: 'second', refresh_token: 'twice' }));
  const admin = path.includes('/admin/');
  const write = admin ? api.adminUpdateUser('member', { disabled: true }) : authRequest(api, path, { id: 'key' });
  await expect(write).rejects.toMatchObject({ status: 401 });
  expect(fetchImpl.mock.calls[0]?.[1]?.method).toBe(admin ? 'PUT' : 'POST');
  expect(fetchImpl.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([path, '/api/auth/refresh']);
  expect(loadSession()?.accessToken).toBe('second');
});

it('retains only the admin hash and returns to the fixed admin page once', async () => {
  const { api, fetchImpl } = setup();
  history.replaceState(null, '', '/readest/admin.html#members/person%201');
  const assign = vi.fn();
  vi.stubGlobal('location', { origin, pathname: '/readest/admin.html', hash: location.hash, assign });
  fetchImpl.mockResolvedValueOnce(Response.json({ url: 'https://identity.example.org/start' }));
  await startOidc(api, 'reauth');
  expect(JSON.parse(String(fetchImpl.mock.calls[0]![1]?.body))).toEqual({ purpose: 'reauth', return_to: 'admin' });
  expect(assign).toHaveBeenCalledWith('https://identity.example.org/start');
  expect(adminReturnUrl()).toBe('/readest/admin.html#members/person%201');
  expect(adminReturnUrl()).toBe('/readest/admin.html');
  expect(canAutoLogin()).toBe(false);
});
