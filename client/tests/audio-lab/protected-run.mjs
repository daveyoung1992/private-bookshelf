import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { chromium } from 'playwright';

const [workerScript, pageScript] = await Promise.all(['protected-sw.js', 'protected-page.js'].map(
  (name) => readFile(new URL(name, import.meta.url), 'utf8'),
));
const readerPath = '/readest/protected.html';
const otherPath = '/readest/protected-other.html';
const noStore = 'private, no-store';
const grants = new Map();
const observations = [];
const listeners = [];
let front;
let api;
let redirectHits = 0;

function makeWav(frequency) {
  const samples = 24000;
  const wav = Buffer.alloc(44 + samples * 2);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16000, 24);
  wav.writeUInt32LE(32000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++) {
    wav.writeInt16LE(Math.round(3000 * Math.sin(2 * Math.PI * frequency * i / 16000)), 44 + i * 2);
  }
  return wav;
}

function issue(origin, clientId, frequency = 440) {
  const id = () => randomBytes(16).toString('hex');
  const grant = { origin, sid: id(), token: id(), generation: id() };
  const wav = makeWav(frequency);
  const state = { grant, clientId, wav, size: wav.length, expiresAt: Date.now() + 50_000 };
  grants.set(grant.sid, state);
  return state;
}

function rangeOf(header, size) {
  const match = /^bytes=([0-9]*)-([0-9]*)$/.exec(header);
  if (!match || (!match[1] && !match[2])) return;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  if (start <= end && start < size) return { start, end };
}

function serve(request, response, origin) {
  const path = request.url;
  const method = request.method;
  const headers = request.headers;
  response.setHeader('Cache-Control', noStore);
  response.setHeader('X-Content-Type-Options', 'nosniff');
  const end = (status, body) => { response.writeHead(status).end(body); };
  const match = /^\/api\/protected\/([a-f0-9]{32})\/(status|audio)$/.exec(path);
  if (match) {
    const [, sid, endpoint] = match;
    if (headers.origin && headers.origin !== front) return end(403);
    response.setHeader('Access-Control-Allow-Origin', front);
    response.setHeader('Vary', 'Origin');
    response.setHeader('Access-Control-Expose-Headers', 'Accept-Ranges, Content-Range, Content-Length');
    if (method === 'OPTIONS') {
      observations.push({ origin, endpoint, method, status: 204 });
      response.setHeader('Access-Control-Max-Age', '0');
      response.setHeader('Access-Control-Allow-Methods', 'GET, HEAD');
      response.setHeader('Access-Control-Allow-Headers', 'Authorization, X-Lab-Generation, X-Lab-Client, Range');
      return end(204);
    }
    if (!['GET', 'HEAD'].includes(method)) return end(405);
    const state = grants.get(sid);
    const log = { origin, endpoint, method, range: headers.range, worker: !!headers['x-lab-client'] };
    response.once('finish', () => observations.push({ ...log, status: response.statusCode }));
    if (!state || state.grant.origin !== origin) return end(404);
    if (headers.authorization !== `Bearer ${state.grant.token}` ||
        headers['x-lab-generation'] !== state.grant.generation ||
        (log.worker && headers['x-lab-client'] !== state.clientId) ||
        state.expiresAt <= Date.now()) return end(401);
    if (state.revoked) return end(404);
    if (endpoint === 'status') {
      response.setHeader('Content-Type', 'application/json');
      return end(200, JSON.stringify({ size: state.size, expiresAt: state.expiresAt }));
    }
    if (state.redirect) {
      response.setHeader('Location', `${front}/readest/protected-trap`);
      return end(302);
    }
    const wav = state.wav;
    response.setHeader('Accept-Ranges', 'bytes');
    response.setHeader('Content-Type', 'audio/wav');
    if (method === 'HEAD' || !headers.range) {
      response.setHeader('Content-Length', wav.length);
      return end(200, method === 'GET' ? wav : undefined);
    }
    const range = rangeOf(headers.range, wav.length);
    if (!range) {
      response.setHeader('Content-Range', `bytes */${wav.length}`);
      return end(416);
    }
    const { start, end: last } = range;
    response.setHeader('Content-Range', `bytes ${start}-${last}/${wav.length}`);
    response.setHeader('Content-Length', last - start + 1);
    return end(206, wav.subarray(start, last + 1));
  }
  if (origin !== front) return end(404);
  const connect = `connect-src 'self' ${api}`;
  const csp = `default-src 'none'; script-src 'self'; worker-src 'self'; media-src 'self' blob:; ${connect}; base-uri 'none'; frame-ancestors 'none'`;
  response.setHeader('Content-Security-Policy', csp);
  if (path === '/readest/protected-trap') redirectHits++;
  if (method !== 'GET') return end(404);
  if (path === '/readest/protected-sw.js' || path === '/readest/protected-page.js') {
    response.setHeader('Content-Type', 'text/javascript; charset=utf-8');
    return end(200, path.endsWith('sw.js') ?
      `const labOrigins = ${JSON.stringify([front, api])};\n${workerScript}` : pageScript);
  }
  if (path === readerPath || path === otherPath) {
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    return end(200, `<!doctype html><meta charset="utf-8"><title>Protected audio lab</title>
      <script defer src="/readest/protected-page.js"></script><audio preload="none"></audio>
      <button id="blob">Blob</button><button id="worker">Service Worker</button>`);
  }
  return end(404);
}

async function listen() {
  let origin;
  const server = createServer((request, response) => serve(request, response, origin));
  server.on('connect', (_request, socket) => socket.destroy());
  listeners.push(server);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  origin = `http://127.0.0.1:${server.address().port}`;
  return origin;
}

async function step(label, test) {
  await test();
  console.log(`PASS ${label}`);
}

function read(page, sid, { method = 'GET', range, suffix = '' } = {}) {
  return page.evaluate(async ({ sid, method, range, suffix }) => {
    const response = await fetch(lab.mediaUrl(sid) + suffix, {
      method, headers: range ? { Range: range } : {}, cache: 'no-store',
    });
    return {
      status: response.status, length: response.headers.get('Content-Length'),
      contentRange: response.headers.get('Content-Range'), cache: response.headers.get('Cache-Control'),
      ranges: response.headers.get('Accept-Ranges'), type: response.headers.get('Content-Type'),
      bytes: Array.from(new Uint8Array(await response.arrayBuffer())),
    };
  }, { sid, method, range, suffix });
}

async function play(page, path) {
  await page.locator(`#${path}`).click();
  assert.equal(await page.evaluate(() => lab.action()), 200);
  await page.waitForFunction(() => lab.snapshot().time > 0.12);
  const snapshot = await page.evaluate(() => lab.snapshot());
  assert.equal(snapshot.duration, 1.5);
  assert.equal(snapshot.paused, false);
  return snapshot.src;
}

async function blobGone(page, src) {
  assert.equal(await page.evaluate(async (url) => {
    try { await fetch(url); return false; } catch { return true; }
  }, src), true);
}

async function checkRange(page, state, start, end, range = `bytes=${start}-${end}`) {
  const partial = await read(page, state.grant.sid, { range });
  assert.equal(partial.status, 206);
  assert.equal(partial.contentRange, `bytes ${start}-${end}/${state.wav.length}`);
  assert.equal(partial.length, String(end - start + 1));
  assert.equal(partial.cache, noStore);
  assert.deepEqual(partial.bytes, [...state.wav.subarray(start, end + 1)]);
}

const watchdog = setTimeout(() => {
  console.error('FAIL lab exceeded 45 seconds');
  process.exit(1);
}, 45_000);
let browser;
try {
  [front, api] = await Promise.all([listen(), listen()]);
  const destinations = [front, api].map((origin) => new URL(origin).host);
  browser = await chromium.launch({
    channel: 'chrome', headless: true, timeout: 8000,
    args: [
      '--disable-background-networking',
      `--proxy-server=${front}`, `--proxy-bypass-list=<-loopback>;${destinations.join(';')}`,
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    ],
  });
  console.log(`System Chrome ${browser.version()}`);
  const context = await browser.newContext();
  context.setDefaultTimeout(4000);
  const unexpected = [];
  context.on('request', (request) => {
    const url = new URL(request.url());
    if (![front, api].includes(url.origin)) unexpected.push(url.protocol);
  });
  const open = async (path = readerPath) => {
    const page = await context.newPage();
    await page.goto(front + path);
    return page;
  };
  const page = await open();
  const cold = issue(api, undefined);
  await step('冷启动静态 404、跨源直连认证和有界 Blob 实播至结束', async () => {
    assert.equal(await page.evaluate(() => lab.snapshot().controller), false);
    assert.equal((await read(page, cold.grant.sid)).status, 404);
    const audioRejected = await page.evaluate(async (sid) => {
      const element = document.querySelector('audio');
      element.src = lab.mediaUrl(sid);
      try { await element.play(); return false; } catch { return !!element.error; }
    }, cold.grant.sid);
    assert.equal(audioRejected, true);
    await page.evaluate((grant) => lab.select(grant), cold.grant);
    assert.equal(await page.evaluate(() => lab.status()), 200);
    const denied = await page.evaluate(async (url) => (await fetch(url)).status,
      `${api}/api/protected/${cold.grant.sid}/audio`);
    assert.equal(denied, 401);
    assert.equal(await page.evaluate(() => lab.recover(500, [0])), 409);
    const url = await play(page, 'blob');
    await page.waitForFunction(() => lab.snapshot().src === null);
    await blobGone(page, url);
    assert(observations.some((entry) => entry.origin === api && entry.endpoint === 'audio' &&
      !entry.worker && entry.status === 200 && !entry.range));
  });

  await page.evaluate(async () => { await lab.install(); });
  await page.waitForFunction(() => lab.snapshot().controller);
  const hello = await page.evaluate(() => lab.message({ op: 'hello' }));
  assert.equal(hello.protocol, 1);
  const cross = issue(api, hello.clientId);
  const same = issue(front, hello.clientId, 660);
  const select = async (state) => {
    assert.equal(await page.evaluate((grant) => lab.select(grant), state.grant), 200);
    assert.equal(await page.evaluate(() => lab.register()), 200);
  };
  await step('跨源 CORS Bearer 转发、HEAD、单段 Range 与原生 audio', async () => {
    assert.equal((await read(page, cross.grant.sid)).status, 409);
    const before = observations.length;
    await select(cross);
    assert(observations.slice(before).some((entry) => entry.origin === api &&
      entry.endpoint === 'status' && entry.method === 'OPTIONS' && entry.status === 204));
    const head = await read(page, cross.grant.sid, { method: 'HEAD' });
    assert.deepEqual(head, { status: 200, length: String(cross.wav.length), contentRange: null,
      cache: noStore, ranges: 'bytes', type: 'audio/wav', bytes: [] });
    await checkRange(page, cross, 44, 59);
    await checkRange(page, cross, cross.wav.length - 8, cross.wav.length - 1, 'bytes=-8');
    const unsatisfiable = await read(page, cross.grant.sid, { range: 'bytes=500000-' });
    assert.equal(unsatisfiable.status, 416);
    assert.equal(unsatisfiable.contentRange, `bytes */${cross.wav.length}`);
    assert.equal((await read(page, cross.grant.sid, { range: 'bytes=0-3,8-9' })).status, 416);
    const native = observations.length;
    await play(page, 'worker');
    assert(observations.slice(native).some((entry) => entry.origin === api &&
      entry.worker && entry.endpoint === 'audio' && entry.range && entry.status === 206));
    await page.waitForFunction(() => lab.snapshot().ended);
  });

  const secondTab = await open();
  await secondTab.waitForFunction(() => lab.snapshot().controller);
  const other = await open(otherPath);
  await other.waitForFunction(() => lab.snapshot().controller);
  await step('跨标签、错误页面、错误代次、改写 URL、方法和重定向均拒绝', async () => {
    assert.equal((await read(secondTab, cross.grant.sid)).status, 409);
    await secondTab.evaluate((grant) => lab.select(grant), cross.grant);
    assert.equal(await secondTab.evaluate(() => lab.register()), 401);
    assert.equal(await other.evaluate(() => lab.message({ op: 'hello' })), 403);
    const attempt = (grant) => page.evaluate((grant) => lab.message({ op: 'register', revision: 1000, grant }), grant);
    assert.equal(await attempt({ ...cross.grant, origin: `${api}/wrong` }), 400);
    assert.equal(await attempt({ ...cross.grant, sid: '../status' }), 400);
    assert.equal((await read(page, cross.grant.sid, { suffix: '?extra=1' })).status, 404);
    assert.equal((await read(page, cross.grant.sid, { method: 'POST' })).status, 404);
    await secondTab.evaluate((grant) => lab.select(grant), { ...cross.grant, generation: same.grant.generation });
    assert.equal(await secondTab.evaluate(() => lab.status()), 401);
    assert.equal(await page.evaluate(() => lab.message({ op: 'clear', revision: 1 })), 409);
    cross.redirect = true;
    assert.equal((await read(page, cross.grant.sid)).status, 502);
    assert.equal(redirectHits, 0);
    cross.redirect = false;
  });

  await step('切换登录代次和媒体后同源播放，旧媒体及其他标签继续隔离', async () => {
    await select(same);
    assert.equal((await read(page, cross.grant.sid)).status, 404);
    assert.equal((await read(secondTab, same.grant.sid)).status, 409);
    await checkRange(page, same, 8000, 8015);
    const native = observations.length;
    await play(page, 'worker');
    assert(observations.slice(native).some((entry) => entry.origin === front &&
      entry.worker && entry.endpoint === 'audio' && entry.range && entry.status === 206));
    await page.evaluate(() => lab.pause());
  });

  const cdp = await context.newCDPSession(page);
  const lossRange = 41000;
  const tail = [...same.wav.subarray(lossRange, lossRange + 16)];
  await step('绕过 Worker 的静态 404、真实 Worker 终止、一次重登记和暂停保持', async () => {
    await cdp.send('Network.enable');
    await cdp.send('Network.setBypassServiceWorker', { bypass: true });
    assert.equal((await read(page, same.grant.sid)).status, 404);
    assert.equal(await page.evaluate(() => lab.status()), 200);
    await cdp.send('Network.setBypassServiceWorker', { bypass: false });
    const checkpoint = (await page.evaluate(() => lab.snapshot())).time;
    await cdp.send('ServiceWorker.enable');
    await cdp.send('ServiceWorker.stopAllWorkers');
    const before = observations.length;
    assert.equal((await read(page, same.grant.sid)).status, 409);
    assert.equal(observations.length, before);
    assert.equal(await page.evaluate(({ start, tail }) => lab.recover(start, tail), { start: lossRange, tail }), 200);
    assert(observations.slice(before).some((entry) => entry.worker &&
      entry.range === `bytes=${lossRange}-${lossRange + 15}` && entry.status === 206));
    const snapshot = await page.evaluate(() => lab.snapshot());
    assert.equal(snapshot.paused, true);
    assert(Math.abs(snapshot.time - checkpoint) < 0.05);
    assert.equal(await page.evaluate(() => lab.recover(0, [0])), 409);
  });

  await step('有效播放意图从断点恢复，探测字节不匹配只失败一次', async () => {
    await select(same);
    await play(page, 'worker');
    const checkpoint = (await page.evaluate(() => lab.snapshot())).time;
    await cdp.send('ServiceWorker.stopAllWorkers');
    assert.equal((await read(page, same.grant.sid)).status, 409);
    assert.equal(await page.evaluate(({ start, tail }) => lab.recover(start, tail), { start: lossRange, tail }), 200);
    const snapshot = await page.evaluate(() => lab.snapshot());
    assert.equal(snapshot.paused, false);
    assert(snapshot.time >= checkpoint - 0.05);
    await page.waitForFunction((time) => lab.snapshot().time > time + 0.08, snapshot.time);

    await select(same);
    const wrongBytes = [tail[0] ^ 1, ...tail.slice(1)];
    await cdp.send('ServiceWorker.stopAllWorkers');
    assert.equal(await page.evaluate(({ start, bytes }) => lab.recover(start, bytes),
      { start: lossRange, bytes: wrongBytes }), 422);
    const stopped = await page.evaluate(() => lab.snapshot());
    assert.equal(stopped.src, null);
    assert.equal(stopped.paused, true);
    assert.equal(await page.evaluate(() => lab.recover(0, [0])), 409);
  });

  await step('撤权和过期拒绝新读取，Blob 重新验权续播及清理', async () => {
    same.revoked = true;
    assert.equal((await read(page, same.grant.sid, { method: 'HEAD' })).status, 404);
    await page.evaluate((grant) => lab.select(grant), same.grant);
    const before = observations.length;
    assert.equal(await page.evaluate(() => lab.recover(0, [0])), 404);
    assert(observations.slice(before).every((entry) => entry.endpoint !== 'audio' && !entry.worker));
    await page.locator('#blob').click();
    assert.equal(await page.evaluate(() => lab.action()), 404);

    const expired = issue(api, hello.clientId);
    await select(expired);
    expired.expiresAt = Date.now() - 1;
    assert.equal((await read(page, expired.grant.sid, { range: 'bytes=0-15' })).status, 401);
    await select(cross);
    const firstBlob = await play(page, 'blob');
    await page.waitForFunction(() => lab.snapshot().time > 0.35);
    await page.evaluate(() => lab.pause());
    const checkpoint = (await page.evaluate(() => lab.snapshot())).time;
    const beforeResume = observations.length;
    const blob = await play(page, 'blob');
    assert.notEqual(blob, firstBlob);
    await blobGone(page, firstBlob);
    assert((await page.evaluate(() => lab.snapshot())).time >= checkpoint - 0.05);
    assert(observations.slice(beforeResume).some((entry) => entry.endpoint === 'status' &&
      entry.method === 'GET' && entry.status === 200 && !entry.worker));
    assert(observations.slice(beforeResume).some((entry) => entry.endpoint === 'audio' &&
      entry.status === 200 && !entry.range && !entry.worker));
    const large = issue(api, hello.clientId);
    large.size = 96 * 1024 + 1;
    await page.evaluate((grant) => lab.select(grant), large.grant);
    await blobGone(page, blob);
    const beforeOversize = observations.length;
    await page.locator('#blob').click();
    assert.equal(await page.evaluate(() => lab.action()), 413);
    assert(observations.slice(beforeOversize).every((entry) => entry.endpoint !== 'audio'));
    await page.evaluate((grant) => lab.select(grant), cross.grant);
    const logoutBlob = await play(page, 'blob');
    await page.evaluate(() => lab.select(null));
    await blobGone(page, logoutBlob);
    assert.equal((await read(page, cross.grant.sid)).status, 409);
  });
  assert.deepEqual(unexpected, []);
  assert.deepEqual(await page.evaluate(() => caches.keys()), []);
  assert.deepEqual(await page.evaluate(() => indexedDB.databases()), []);
  assert.deepEqual(await page.evaluate(() => [localStorage.length, sessionStorage.length]), [0, 0]);
  assert.deepEqual(await context.cookies(), []);
  console.log('PASS 无 Cache Storage、IndexedDB、网页存储、Cookie 或非预期页面请求');
} finally {
  try {
    await browser?.close();
    await Promise.all(listeners.map((server) => new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    })));
  } finally {
    clearTimeout(watchdog);
  }
}
