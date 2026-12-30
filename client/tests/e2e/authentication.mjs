// Requires a local build:reader export. All users, credentials and keys live in this test only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import { createApp } from '../../../server/src/app.ts';
import { launchBrowser } from './_launch.mjs';

const secret = randomUUID();
const { server, db, config } = createApp({ PBS_DB_PATH: ':memory:', PBS_DEMO_MODE: '1',
  PBS_ADMIN_PASSWORD: secret, PBS_PUBLIC_URL: 'http://localhost' });
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = `http://localhost:${server.address().port}`;
config.auth.publicUrl = origin;
config.auth.origins = [origin];
const browser = await launchBrowser();
const page = await browser.newPage({ viewport: { width: 390, height: 844 }, locale: 'zh-CN' });
const errors = [];
page.on('pageerror', error => errors.push(error.name));
page.setDefaultTimeout(10000);
const staticRoot = new URL('../../out/', import.meta.url);
const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml' };
await page.route('**/*', async route => {
  const url = new URL(route.request().url());
  if (url.origin !== origin) return route.abort();
  if (url.pathname.startsWith('/api/')) return route.continue();
  const file = new URL('.' + url.pathname + (url.pathname.endsWith('/') ? 'index.html' : ''), staticRoot);
  if (!file.href.startsWith(staticRoot.href)) return route.abort();
  const body = await readFile(file).catch(() => null);
  return body ? route.fulfill({ body, contentType: mime[extname(file.pathname)] }) : route.fulfill({ status: 404 });
});
await page.addInitScript(() => {
  if (location.hostname !== 'localhost') return;
  localStorage.setItem('private-bookshelf:base-url', location.origin);
});
const cdp = await page.context().newCDPSession(page);
await cdp.send('WebAuthn.enable');
const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', { options: {
  protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true,
  isUserVerified: true, automaticPresenceSimulation: true,
} });
let token;
async function api(path, body) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(origin.replace('localhost', '127.0.0.1') + '/api/' + path, {
    method: body ? 'POST' : 'GET', headers, body: body && JSON.stringify(body),
  });
  assert.ok(res.ok, `${path} HTTP ${res.status}`);
  return res.json();
}
const button = name => page.getByRole('button', { name, exact: true });
try {
  await page.goto(origin + '/readest/');
  await page.getByLabel('用户名', { exact: true }).waitFor();
  assert.equal(await button('使用通行密钥登录').count(), 0);
  await page.getByLabel('用户名', { exact: true }).fill('admin');
  await page.getByLabel('密码', { exact: true }).fill(secret);
  await button('登录').click();
  await page.getByTestId('pbs-dockbar').waitFor();
  await page.getByRole('link', { name: '后台管理（书籍 / 用户）' }).click();
  await page.getByRole('navigation', { name: '后台导航' }).filter({ visible: true }).getByRole('link', { name: '成员' }).click();
  await page.getByRole('link', { name: '认证与安全', exact: true }).click();
  let oidcWrites = 0;
  page.on('request', req => {
    if (req.method() === 'POST' && ['/api/admin/auth/transition', '/api/admin/auth/oidc', '/api/auth/oidc/start'].includes(new URL(req.url()).pathname)) oidcWrites++;
  });
  const onPolicy = async () => {
    await button('配置 OIDC').waitFor();
    assert.equal(new URL(page.url()).hash, '#auth');
    assert.ok(await button('配置 OIDC').evaluate(el => document.activeElement === el));
  };
  await button('配置 OIDC').click();
  await page.getByLabel(/Client Secret/).waitFor();
  assert.equal(new URL(page.url()).hash, '#auth/oidc');
  await page.goBack();
  await onPolicy();
  await page.goForward();
  const temporary = randomUUID();
  await page.getByLabel(/Client Secret/).fill(temporary);
  await page.goBack();
  await button('继续编辑').click();
  assert.equal(await page.getByLabel(/Client Secret/).inputValue(), temporary);
  assert.ok(await page.evaluate(value => !JSON.stringify(history.state).includes(value) && !location.href.includes(value), temporary));
  await button('返回认证与安全').click();
  await button('放弃修改').click();
  await onPolicy();
  await button('配置 OIDC').click();
  await page.getByLabel(/Client Secret/).waitFor();
  await page.getByRole('link', { name: '返回认证与安全', exact: true }).click();
  await onPolicy();
  assert.equal(oidcWrites, 0);
  await page.setViewportSize({ width: 1200, height: 900 });
  // Exercise the real admin UI and server with isolated discovery metadata only.
  const issuer = 'https://identity.example.invalid';
  const originalFetch = globalThis.fetch;
  const publicUrl = config.auth.publicUrl;
  config.auth.publicUrl = 'https://shelf.example.invalid';
  const discovery = async (request, init) => {
    if (String(request) === issuer + '/.well-known/openid-configuration') return Response.json({
      issuer, authorization_endpoint: issuer + '/authorize', token_endpoint: issuer + '/token',
      jwks_uri: issuer + '/jwks', code_challenge_methods_supported: ['S256'],
      response_types_supported: ['code'], id_token_signing_alg_values_supported: ['RS256'],
    });
    return originalFetch(request, init);
  };
  globalThis.fetch = discovery;
  try {
    await button('配置 OIDC').click();
    await page.getByLabel(/Issuer/).fill(issuer);
    await page.getByLabel('Client ID', { exact: true }).fill('books');
    await page.getByLabel(/Client Secret/).fill(randomUUID());
    await button('测试连接').click();
    await page.getByText(/Discovery 测试成功/).waitFor();
    await button('确认保存 OIDC').click();
    await page.getByLabel('管理员密码').fill(secret);
    await page.getByLabel('管理员密码').press('Enter');
    await onPolicy();
    assert.equal(oidcWrites, 1);
    assert.equal(await page.getByRole('checkbox', { name: /OIDC/ }).getAttribute('aria-checked'), 'false');
    assert.deepEqual((await api('auth/methods')).methods, ['password']);
    await button('配置 OIDC').click();
    assert.equal(await page.getByLabel(/Client Secret/).inputValue(), '');
    assert.equal(await page.getByLabel('Client ID', { exact: true }).inputValue(), 'books');
    await button('返回认证与安全').click();
    await onPolicy();
  } finally {
    globalThis.fetch = originalFetch;
    config.auth.publicUrl = publicUrl;
  }
  await page.reload();
  await page.getByRole('checkbox', { name: '通行密钥', exact: true }).click();
  assert.equal(await button('预检分步切换').count(), 0);
  assert.equal(await page.getByLabel('管理员密码').count(), 0);
  await button('确认保存').click();
  await page.getByLabel('管理员密码').fill(randomUUID());
  await button('验证并执行').click();
  await page.getByText(/验证失败/).waitFor();
  await page.getByRole('dialog').getByRole('button', { name: '取消', exact: true }).click();
  assert.deepEqual((await api('auth/methods')).methods, ['password']);
  await button('确认保存').click();
  await page.getByLabel('管理员密码').fill(secret);
  const saved = page.waitForResponse(r => r.url().endsWith('/api/admin/auth/transition') && r.ok());
  await page.getByLabel('管理员密码').press('Enter');
  await saved;
  const active = await api('auth/methods');
  assert.equal(active.target, null);
  assert.deepEqual(active.methods, ['password', 'passkey']);
  await page.getByRole('checkbox', { name: '密码', exact: true }).click();
  await button('预检分步切换').click();
  await button('确认开始准备').click();
  await page.getByLabel('管理员密码').fill(secret);
  await button('验证并执行').click();
  await button('完成切换').waitFor();
  assert.deepEqual((await api('auth/methods')).target, ['passkey']);
  await page.goto(origin + '/readest/');
  await page.getByTestId('pbs-dockbar').getByRole('button', { name: '设置' }).click();
  await button('退出登录').click();
  await button('登录').waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  token = (await api('auth/login', { username: 'admin', password: secret })).access_token;
  const methods = ['passkey'];
  await api('account/reauth', { password: secret });
  const { url } = await api('admin/invitations/create', { methods, purpose: 'new' });
  await page.goto('about:blank');
  await page.goto(url);
  const join = button('创建通行密钥并加入书架');
  await join.waitFor();
  assert.equal(new URL(page.url()).hash, '');
  assert.equal(await page.locator('input[type=password]').count(), 0);
  await page.getByLabel('用户名', { exact: true }).fill('virtual-reader');
  await join.click();
  await page.getByTestId('pbs-dockbar').waitFor();
  const user = db.prepare('SELECT id, password_hash, access_scope FROM users WHERE username=?').get('virtual-reader');
  assert.equal(user.password_hash, null);
  assert.equal(user.access_scope, 'selected');
  assert.equal(db.prepare('SELECT count(*) AS n FROM user_passkeys WHERE user_id=?').get(user.id).n, 1);
  await page.getByTestId('pbs-dockbar').getByRole('button', { name: '设置' }).click();
  await button('退出登录').click();
  // Keep the virtual reader's conditional passkey from selecting itself as we type the administrator's name.
  await cdp.send('WebAuthn.setAutomaticPresenceSimulation', { authenticatorId, enabled: false });
  await page.getByLabel('用户名', { exact: true }).fill('admin');
  await page.getByLabel('密码', { exact: true }).fill(secret);
  await button('登录').click();
  await page.getByRole('link', { name: '后台管理（书籍 / 用户）' }).click();
  await page.setViewportSize({ width: 320, height: 568 });
  await page.getByRole('navigation', { name: '后台导航' }).filter({ visible: true }).getByRole('link', { name: '成员' }).click();
  await page.getByRole('link', { name: /virtual-reader.*账号/ }).click();
  const writes = [];
  page.on('request', req => {
    const path = new URL(req.url()).pathname;
    if (req.method() === 'PUT' && path.startsWith('/api/admin/users/')) writes.push(path);
  });
  await button('设为管理员').click();
  const target = page.getByText(/目标账号「virtual-reader」将改为管理员.*撤销/);
  await target.waitFor();
  await page.getByRole('main').evaluate(main => { main.scrollTop = main.scrollHeight; });
  assert.ok(await target.evaluate(el => {
    const r = el.getBoundingClientRect();
    return r.top >= 0 && el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
  }));
  await button('确认设为管理员').click();
  const challenge = page.getByRole('dialog', { name: '验证管理员身份' });
  await challenge.getByText(/目标账号「virtual-reader」将改为管理员.*撤销/).waitFor();
  await challenge.getByText('操作管理员 · admin').waitFor();
  await challenge.getByRole('button', { name: '取消', exact: true }).click();
  assert.deepEqual(writes, []);
  await button('确认设为管理员').click();
  await page.getByLabel('管理员密码').fill(secret);
  const promoted = page.waitForResponse(r => r.request().method() === 'PUT' && r.url().endsWith(`/api/admin/users/${user.id}`));
  await button('验证并执行').click();
  assert.equal((await promoted).status(), 200);
  assert.deepEqual(writes, [`/api/admin/users/${user.id}`]);
  assert.equal(db.prepare('SELECT role FROM users WHERE id=?').get(user.id).role, 'admin');
  await page.goto(origin + '/readest/');
  await page.getByTestId('pbs-dockbar').getByRole('button', { name: '设置' }).click();
  await button('退出登录').click();
  await page.setViewportSize({ width: 390, height: 844 });
  await cdp.send('WebAuthn.setAutomaticPresenceSimulation', { authenticatorId, enabled: true });
  await button('使用通行密钥登录').click();
  await page.getByTestId('pbs-dockbar').waitFor();
  assert.ok(db.prepare('SELECT last_used_at FROM user_passkeys WHERE user_id=?').get(user.id).last_used_at);
  // Model an administrator already signed in by OIDC on this isolated shelf.
  // The real code exchange and signature checks have separate protocol tests.
  const identity = randomUUID();
  db.prepare('INSERT INTO user_oidc_identities VALUES (?,?,?,?,?,?)').run(identity, user.id, issuer, 'local-fixture', Date.now(), Date.now());
  db.prepare("UPDATE users SET disabled=1 WHERE id<>?").run(user.id);
  db.prepare("UPDATE session_families SET method='oidc',credential_id=? WHERE user_id=?").run(identity, user.id);
  db.prepare('UPDATE auth_settings SET methods=?,target=NULL,version=version+1').run(JSON.stringify(['passkey','oidc']));
  config.auth.publicUrl = 'https://localhost';
  config.auth.origins = [origin, config.auth.publicUrl];
  globalThis.fetch = discovery;
  let redirects = 0;
  page.on('request', req => { if (new URL(req.url()).pathname === '/api/auth/oidc/start') redirects++; });
  try {
    await page.goto(origin + '/readest/admin.html#auth');
    await page.getByRole('checkbox', { name: '通行密钥', exact: true }).click();
    await button('预检并直接保存').click();
    await button('确认保存设置').click();
    const verify = async () => {
      const applied = page.waitForResponse(r => r.url().endsWith('/api/admin/auth/transition'), { timeout: 10000 });
      await button('验证通行密钥').click();
      assert.equal((await applied).status(), 200);
    };
    await verify();
    assert.deepEqual((await api('auth/methods')).methods, ['oidc']);
    await page.reload();
    await page.getByRole('checkbox', { name: '自动批准 OIDC 新成员' }).click();
    await button('确认保存').click();
    await verify();
    assert.equal(redirects, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM user_passkeys WHERE user_id=?').get(user.id).n, 1);
  } finally { globalThis.fetch = originalFetch; }
  assert.deepEqual(errors, []);
  console.log('Admin transition, Passkey invitation and local verification with OIDC-only login passed');
} catch (error) {
  console.error('Visible controls', await page.locator('button:visible, h2:visible').allTextContents(), errors);
  throw error;
} finally {
  await browser.close();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  db.close();
}
