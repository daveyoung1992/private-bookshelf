// Private Bookshelf: same-origin, network-only forwarding for the Reader's audio element.
// No navigation handling, cache, cookies, login refresh or arbitrary upstream URLs.
const grants = new Map();
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const reader = (client) => {
  if (client?.type !== 'window') return false;
  const url = new URL(client.url);
  return url.origin === self.location.origin && /^\/readest(?:\/(?:reader(?:\.html|\/)?|(?:index|admin)\.html)?)?$/.test(url.pathname);
};
const failure = (status) => new Response(null, { status, headers: { 'Cache-Control': 'no-store' } });
self.addEventListener('install', (event) => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

function drop(clientId, key) {
  const grant = grants.get(clientId);
  if (!grant || grant.key !== key) return;
  grants.delete(clientId);
  grant.abort.abort();
}

function accept(clientId, message) {
  const { key, sid, access } = message || {};
  if (!uuid.test(key) || !uuid.test(sid) || typeof access !== 'string' || !access || access.length > 2048) return;
  const previous = grants.get(clientId);
  if (previous && previous.key !== key) drop(clientId, previous.key);
  const grant = { key, sid, access, abort: grants.get(clientId)?.abort ?? new AbortController(), expires: Date.now() + 120_000 };
  grants.set(clientId, grant);
  setTimeout(() => {
    if (grants.get(clientId) === grant && grant.expires <= Date.now()) grants.delete(clientId);
  }, 120_100);
  return grant;
}

self.addEventListener('message', (event) => {
  const { source, data } = event;
  if (event.origin !== self.location.origin || !reader(source) || data?.channel !== 'reader-wav') return;
  if (data.op === 'release') return drop(source.id, data.key);
  if (data.op === 'bind') event.ports[0]?.postMessage(Boolean(accept(source.id, data)));
});

// A worker can be stopped between two Range requests. Ask only the requesting document to
// rebind its current URL. No refresh credential ever crosses this boundary.
async function rebind(client, key, refresh) {
  const { port1, port2 } = new MessageChannel();
  try {
    const answer = await new Promise(resolve => {
      const timer = setTimeout(() => resolve(null), 5000);
      port1.onmessage = e => { clearTimeout(timer); resolve(e.data); };
      client.postMessage({ channel: 'reader-wav', op: 'rebind', key, refresh }, [port2]);
    });
    if (answer?.key !== key || !reader(await self.clients.get(client.id))) return;
    if (grants.has(client.id) && grants.get(client.id).key !== key) return;
    return accept(client.id, answer);
  } finally { port1.close(); }
}

async function forward(event, key) {
  const client = event.clientId && await self.clients.get(event.clientId);
  if (!reader(client)) return failure(403);
  let grant = grants.get(client.id);
  if (grant && grant.key !== key) return failure(404);
  if (!grant || grant.expires <= Date.now()) grant = await rebind(client, key, false);
  if (!grant) return failure(403);
  const range = event.request.headers.get('Range');
  if (range && !/^bytes=(?:\d+-\d*|-\d+)$/.test(range)) return failure(416);
  const read = ({ sid, access, abort }) => fetch(`/api/playback-sessions/${sid}/audio`, {
    method: event.request.method, headers: { Authorization: `Bearer ${access}`, ...(range && { Range: range }) },
    credentials: 'omit', cache: 'no-store', redirect: 'error',
    signal: AbortSignal.any([event.request.signal, abort.signal]),
  });
  let response = await read(grant);
  if (response.status === 401 && grants.get(client.id)?.key === key) {
    await response.body?.cancel();
    grant = await rebind(client, key, true);
    if (!grant) return failure(401);
    response = await read(grant);
  }
  if (grant.abort.signal.aborted || ![200, 206, 416].includes(response.status)) {
    await response.body?.cancel();
    return failure([401, 403, 404, 409].includes(response.status) ? response.status : 502);
  }
  const headers = new Headers({ 'Cache-Control': 'private, no-store, no-transform' });
  for (const name of ['Content-Type', 'Content-Length', 'Content-Range', 'Accept-Ranges']) {
    if (response.headers.has(name)) headers.set(name, response.headers.get(name));
  }
  return new Response(response.body, { status: response.status, headers });
}

self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || url.search || !['GET', 'HEAD'].includes(event.request.method)) return;
  const match = /^\/readest\/reader-media\/([a-f0-9-]+)\.wav$/.exec(url.pathname);
  if (!match || !uuid.test(match[1])) return;
  event.respondWith(forward(event, match[1]).catch(() => failure(502)));
});
