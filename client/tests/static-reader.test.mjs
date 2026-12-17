import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { test } from 'node:test';

const script = fileURLToPath(new URL('../scripts/serve-reader.mjs', import.meta.url));
const chunk = '/readest/_next/static/chunks/pages/reader-0123456789abcdef.js';
const css = '/readest/_next/static/css/0123456789abcdef.css';
const manifest = '/readest/_next/static/build-id/_buildManifest.js';
const serviceWorker = '/readest/sw.js';
const appManifest = '/readest/manifest.webmanifest';
const text = Buffer.from('/* public example */\n'.repeat(400));
const immutable = 'public, max-age=31536000, immutable';

async function put(root, path, body) {
  const file = join(root, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, body);
}

async function staticFixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'pbs-static-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await Promise.all([
    put(root, '/readest/index.html', '<h1>Old shelf</h1>'),
    put(root, '/readest/reader.html', '<h1>Reader</h1>'),
    ...[chunk, css, manifest, serviceWorker, appManifest, '/readest/large.html', '/readest/demo.epub',
      '/readest/pinned-0123456789abcdef.js', '/readest/_next/static/chunks/fixed.js',
      '/readest/_next/static/chunks/not-a-hash12345678.js'].map((path) => put(root, path, text)),
  ]);
  const server = spawn(process.execPath, [script], {
    env: { ...process.env, READEST_READER_DIST: root, READEST_READER_PORT: '0', READEST_READER_HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const closed = once(server, 'close');
  t.after(async () => {
    server.kill();
    await closed;
  });
  const stdout = await Promise.race([
    once(server.stdout, 'data').then(([data]) => data.toString()),
    closed.then(([code]) => { throw new Error(`Static server exited with code ${code}`); }),
  ]);
  const port = Number(stdout.match(/127\.0\.0\.1:(\d+)/)?.[1]);
  assert.ok(port, stdout);
  return { root, port };
}

function request(port, path, { tls = false, method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = (tls ? httpsRequest : httpRequest)({
      host: '127.0.0.1', port, path, method, headers, rejectUnauthorized: false, timeout: 2000,
    }, (res) => {
      const parts = [];
      res.on('data', (data) => parts.push(data));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('Request timed out')));
    req.on('error', reject).end();
  });
}

function assertIsolation(headers) {
  assert.equal(headers['cross-origin-embedder-policy'], 'require-corp');
  assert.equal(headers['cross-origin-opener-policy'], 'same-origin');
}

test('static responses cache only fingerprinted webpack JS and CSS and revalidate entry files', { timeout: 10000 }, async (t) => {
  const { root, port } = await staticFixture(t);
  for (const path of [chunk, css]) {
    const res = await request(port, `${path}?build=1`);
    assert.equal(res.status, 200, path);
    assert.equal(res.headers['cache-control'], immutable, path);
    assertIsolation(res.headers);
    assert.deepEqual(res.body, text);
  }
  for (const path of ['/readest/', '/readest/reader', manifest, serviceWorker, appManifest,
    '/readest/pinned-0123456789abcdef.js', '/readest/_next/static/chunks/fixed.js',
    '/readest/_next/static/chunks/not-a-hash12345678.js']) {
    const res = await request(port, path);
    assert.equal(res.status, 200, path);
    assert.equal(res.headers['cache-control'], 'no-cache', path);
    assertIsolation(res.headers);
    const cached = await request(port, path, { headers: { 'If-None-Match': res.headers.etag } });
    assert.equal(cached.status, 304, path);
    assert.equal(cached.headers['cache-control'], 'no-cache', path);
    assertIsolation(cached.headers);
    assert.equal(cached.body.length, 0);
  }
  const old = await request(port, '/readest/');
  await put(root, '/readest/index.new', '<h1>New shelf</h1>');
  await rename(join(root, 'readest/index.new'), join(root, 'readest/index.html'));
  const fresh = await request(port, '/readest/', { headers: { 'If-None-Match': old.headers.etag } });
  assert.equal(fresh.status, 200);
  assert.notEqual(fresh.headers.etag, old.headers.etag);
  assert.equal(fresh.body.toString(), '<h1>New shelf</h1>');

  const head = await request(port, chunk, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers['content-length'], String(text.length));
  assert.equal(head.headers['cache-control'], immutable);
  assert.equal(head.body.length, 0);
  for (const [path, status] of [[chunk.replace('reader-', 'missing-'), 404], ['/readest/%ff', 400]]) {
    const res = await request(port, path);
    assert.equal(res.status, status);
    assert.equal(res.headers['cache-control'], 'no-store');
  }
});

const nginx = process.env.PBS_TEST_NGINX || 'nginx';
const nginxAvailable = spawnSync(nginx, ['-v']).status === 0;

test('nginx negotiates gzip for public text and preserves private and binary responses', {
  skip: nginxAvailable ? false : 'nginx unavailable (set PBS_TEST_NGINX to its executable)', timeout: 15000,
}, async (t) => {
  const { port } = await staticFixture(t);
  const root = await mkdtemp(join(tmpdir(), 'pbs-nginx-'));
  let proxy;
  let closed;
  t.after(async () => {
    proxy?.kill();
    await closed;
    await rm(root, { recursive: true, force: true });
  });
  const api = createServer((req, res) => {
    const type = req.url.endsWith('/audio') ? 'audio/mpeg'
      : req.url.endsWith('/file') ? 'application/epub+zip' : 'application/json';
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'private, no-store' }).end(text);
  }).listen(0, '127.0.0.1');
  await once(api, 'listening');
  t.after(() => new Promise((resolve) => api.close(resolve)));
  const reserve = createServer().listen(0, '127.0.0.1');
  await once(reserve, 'listening');
  const nginxPort = reserve.address().port;
  await new Promise((resolve) => reserve.close(resolve));

  const cert = join(root, 'cert.pem');
  const key = join(root, 'key.pem');
  const keygen = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=read.example.org', '-keyout', key, '-out', cert]);
  assert.equal(keygen.status, 0, keygen.error?.message || String(keygen.stderr));
  const vhost = (await readFile(new URL('../../deploy/private-bookshelf/nginx.conf', import.meta.url), 'utf8'))
    .replace(/server \{\s+listen 80;.*?\n\}/s, '')
    .replace('listen 443 ssl;', `listen 127.0.0.1:${nginxPort} ssl;`)
    .replace('listen [::]:443 ssl;', '')
    .replace('/etc/letsencrypt/live/example.org/fullchain.pem', cert)
    .replace('/etc/letsencrypt/live/example.org/privkey.pem', key)
    .replace('/var/log/nginx/access.log', join(root, 'access.log'))
    .replace('127.0.0.1:8787', `127.0.0.1:${api.address().port}`)
    .replace('127.0.0.1:3001', `127.0.0.1:${port}`);
  const conf = join(root, 'nginx.conf');
  await mkdir(join(root, 'logs'));
  // Distribution builds can default to absolute /var/log and /var/lib paths
  // even with -p. Keep all test writes under the unprivileged fixture prefix.
  await writeFile(conf, `daemon off;
pid nginx.pid;
error_log stderr;
events {}
http {
  access_log off;
  client_body_temp_path client_body;
  proxy_temp_path proxy;
  fastcgi_temp_path fastcgi;
  uwsgi_temp_path uwsgi;
  scgi_temp_path scgi;
  gzip on;
  gzip_types application/json;
  ${vhost}
}
`);
  proxy = spawn(nginx, ['-e', 'stderr', '-p', `${root}/`, '-c', conf], { stdio: ['ignore', 'ignore', 'inherit'] });
  closed = once(proxy, 'close');
  const viaProxy = (path, accept) => request(nginxPort, path, { tls: true, headers: { 'Accept-Encoding': accept } });
  for (let attempt = 0; ; attempt++) {
    try {
      await viaProxy('/readest/', 'identity');
      break;
    } catch (error) {
      if (attempt === 30 || proxy.exitCode !== null || error.code !== 'ECONNREFUSED') throw error;
      await delay(50);
    }
  }
  for (const [path, cache] of [[chunk, immutable], [css, immutable], [manifest, 'no-cache'],
    [serviceWorker, 'no-cache'], [appManifest, 'no-cache'], ['/readest/large.html', 'no-cache']]) {
    const plain = await viaProxy(path, 'gzip;q=0, identity');
    const gzip = await viaProxy(path, 'gzip');
    for (const res of [plain, gzip]) {
      assert.equal(res.status, 200, path);
      assert.equal(res.headers['cache-control'], cache, path);
      assert.match(res.headers.vary, /\bAccept-Encoding\b/i);
      assertIsolation(res.headers);
    }
    assert.equal(plain.headers['content-encoding'], undefined);
    assert.equal(gzip.headers['content-encoding'], 'gzip');
    assert.deepEqual(gunzipSync(gzip.body), plain.body);
    assert.ok(gzip.body.length < plain.body.length);
  }
  const html = await viaProxy('/readest/large.html', 'gzip');
  const revalidated = await request(nginxPort, '/readest/large.html', {
    tls: true, headers: { 'Accept-Encoding': 'gzip', 'If-None-Match': html.headers.etag },
  });
  assert.equal(revalidated.status, 304);
  assert.equal(revalidated.headers['cache-control'], 'no-cache');
  assert.match(revalidated.headers.vary, /\bAccept-Encoding\b/i);
  for (const path of ['/api/private-json', '/api/books/demo/file', '/api/books/demo/audio', '/readest/demo.epub']) {
    const res = await viaProxy(path, 'gzip');
    assert.equal(res.status, 200, path);
    assert.equal(res.headers['content-encoding'], undefined, path);
    assert.equal(res.headers.vary, undefined, path);
    assert.deepEqual(res.body, text);
    if (path.startsWith('/api/')) assert.equal(res.headers['cache-control'], 'private, no-store');
  }
});
