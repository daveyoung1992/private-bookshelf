/* The fixture server prepends the two exact loopback origins. */
const protocol = 1;
const registrations = new Map();
const readerPath = '/readest/protected.html';
const mediaPath = /^\/readest\/protected-media\/([a-f0-9]{32})$/;
const identifier = /^[a-f0-9]{32}$/;
const rangeSyntax = /^bytes=(?:[0-9]+-[0-9]*|-[0-9]+)$/;
const lifetime = 60_000;

function failure(status) {
  return new Response(null, { status, headers: { 'Cache-Control': 'private, no-store' } });
}

function reader(client) {
  return client?.type === 'window' && client.url === self.location.origin + readerPath;
}

function upstream(state, endpoint, { method = 'GET', range } = {}) {
  const headers = {
    Authorization: `Bearer ${state.token}`,
    'X-Lab-Generation': state.generation,
    'X-Lab-Client': state.clientId,
  };
  if (range) headers.Range = range;
  return fetch(`${state.origin}/api/protected/${state.sid}/${endpoint}`, {
    method, headers, signal: state.abort.signal,
    cache: 'no-store', credentials: 'omit', redirect: 'error',
  });
}

self.addEventListener('install', (event) => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

async function receive(event) {
  const source = event.source;
  if (event.origin !== self.location.origin || !reader(source) ||
      !reader(await self.clients.get(source.id))) return 403;
  const { op, revision, grant } = event.data ?? {};
  if (op === 'hello') return { protocol, clientId: source.id };
  if (!Number.isSafeInteger(revision) || revision < 1) return 400;
  const previous = registrations.get(source.id);
  if (previous && revision <= previous.revision) return 409;
  if (op !== 'clear' && op !== 'register') return 400;
  if (op === 'register' && (!labOrigins.includes(grant?.origin) ||
      ![grant.sid, grant.token, grant.generation].every((value) =>
        typeof value === 'string' && identifier.test(value)))) return 400;

  previous?.abort?.abort();
  const marker = { revision };
  registrations.set(source.id, marker);
  if (op === 'clear') return 200;

  const state = {
    ...marker, origin: grant.origin, sid: grant.sid, token: grant.token,
    generation: grant.generation, clientId: source.id, abort: new AbortController(),
  };
  marker.abort = state.abort;
  try {
    const response = await upstream(state, 'status');
    if (!response.ok) return response.status;
    const { expiresAt } = await response.json();
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now() ||
        expiresAt > Date.now() + lifetime) return 401;
    if (!reader(await self.clients.get(source.id)) || registrations.get(source.id) !== marker) {
      return 409;
    }
    state.expiresAt = expiresAt;
    registrations.set(source.id, state);
    setTimeout(() => {
      if (registrations.get(source.id) !== state) return;
      state.abort.abort();
      registrations.set(source.id, { revision });
    }, expiresAt - Date.now());
    return 200;
  } catch {
    return 503;
  }
}

self.addEventListener('message', (event) => {
  const port = event.ports[0];
  if (port) event.waitUntil(receive(event).then((result) => port.postMessage(result)));
});

async function forward(event, sid) {
  const state = registrations.get(event.clientId);
  if (!state?.sid) return failure(409);
  if (state.sid !== sid || !reader(await self.clients.get(event.clientId))) return failure(404);
  if (registrations.get(event.clientId) !== state) return failure(409);
  if (state.expiresAt <= Date.now()) return failure(401);
  const { method, headers } = event.request;
  const range = method === 'GET' ? headers.get('Range') : null;
  if (range && !rangeSyntax.test(range)) return failure(416);
  try {
    const response = await upstream(state, 'audio', { method, range });
    if (registrations.get(event.clientId) !== state) return failure(409);
    if ([401, 404].includes(response.status)) {
      state.abort.abort();
      registrations.set(event.clientId, { revision: state.revision });
      return failure(response.status);
    }
    if (![200, 206, 416].includes(response.status)) return failure(502);
    const exposed = new Headers({ 'Cache-Control': 'private, no-store' });
    for (const name of ['Content-Type', 'Content-Length', 'Content-Range', 'Accept-Ranges']) {
      const value = response.headers.get(name);
      if (value !== null) exposed.set(name, value);
    }
    return new Response(response.body, { status: response.status, headers: exposed });
  } catch {
    return failure(502);
  }
}

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  const match = mediaPath.exec(url.pathname);
  if (url.origin !== self.location.origin || url.search || !match ||
      !['GET', 'HEAD'].includes(event.request.method)) return;
  event.respondWith(forward(event, match[1]));
});
