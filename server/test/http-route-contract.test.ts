import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';
import { checkJson, documents, entry, main, operationBody, resolve } from './openapi.ts';
import { auth, jsonBody, startTestServer } from './helpers.ts';
import { expectStatus, playbackFixture } from './playback-fixture.ts';
import { bundled } from '../src/plugins/host.ts';
import { FORMAT_CONTENT_TYPE } from '../src/tts/formats.ts';

const root = new URL('../../contract/', import.meta.url);
const inventory = readFileSync(new URL('endpoints.md', root), 'utf8');
const routes = inventory.split('\n').filter(line => line.includes('`/api/') && line.startsWith('|')).map(line => {
  const [, method, path, access, , status] = line.split('|').map(cell => cell.trim());
  assert.match(method, /^(GET|POST|PUT|PATCH|DELETE|HEAD)$/);
  assert.match(path, /^`\/api\/[^`]+`$/);
  assert.ok(['已契約化', '待契約化'].includes(status), line);
  return { method, path: path.slice(1, -1), access, covered: status === '已契約化' };
});

test('inventory counts distinct method/path pairs', () => {
  const keys = new Set(routes.map(r => `${r.method} ${r.path}`));
  assert.ok(keys.size > 0);
  assert.equal(keys.size, routes.length, 'duplicate operation');
  assert.equal(keys.size, Number(inventory.match(/\*\*(\d+) 個端點/)?.[1]));
});

function checkRefs(node: unknown, base: string) {
  if (!node || typeof node !== 'object') return;
  if ('$ref' in node) resolve(String(node.$ref), base);
  for (const child of Object.values(node)) checkRefs(child, base);
}

test('OpenAPI resolves local references and covers exactly the marked operations', () => {
  const operations = new Set<string>();
  const operationIds = new Set<string>();
  for (const [file, doc] of documents) {
    checkRefs(doc, file);
    for (const path of Object.keys(doc).filter(k => k.startsWith('/api/'))) {
      assert.ok(main.paths[path], `missing OpenAPI path ${path}`);
      assert.equal(resolve(main.paths[path].$ref, entry), doc[path], `wrong reference for ${path}`);
      for (const method of Object.keys(doc[path])) {
        const operation = doc[path][method];
        if (!/^(get|put|post|patch|delete|head)$/.test(method)) continue;
        const key = `${method.toUpperCase()} ${path}`;
        assert.ok(!operations.has(key), `duplicate OpenAPI operation ${key}`);
        operations.add(key);
        assert.ok(operation.operationId && !operationIds.has(operation.operationId), `missing or duplicate operationId: ${key}`);
        operationIds.add(operation.operationId);
        const route = routes.find(r => `${r.method} ${r.path}` === key);
        assert.ok(route, key);
        const security = operation.security ?? main.security;
        assert.deepEqual(security, route.access.startsWith('公開') ? [] : [{ bearerAuth: [] }], key);
        const parameters = [...(doc[path].parameters ?? []), ...(operation.parameters ?? [])]
          .map(parameter => parameter.$ref ? resolve(parameter.$ref, file) : parameter);
        const pathParams = parameters.filter(parameter => parameter.in === 'path');
        assert.deepEqual(pathParams.map(parameter => parameter.name).sort(),
          [...path.matchAll(/\{([^}]+)\}/g)].map(match => match[1]).sort(), key);
        assert.ok(pathParams.every(parameter => parameter.required === true), key);
        if (operation.requestBody) operationBody(method, path);
        const statuses = Object.keys(operation.responses);
        if (key === 'GET /api/auth/oidc/callback') {
          const redirect = operationBody(method, path, 303).spec;
          assert.equal(redirect.headers?.Location?.schema?.type, 'string', 'OIDC callback redirects to the web client');
        } else {
          assert.ok(statuses.some(status => /^2\d\d$/.test(status)), `missing success response: ${key}`);
        }
        for (const status of statuses) {
          if (/^\d{3}$/.test(status)) operationBody(method, path, Number(status));
        }
      }
    }
  }
  const covered = routes.filter(r => r.covered);
  assert.equal(covered.length, routes.length, 'every listed operation needs an OpenAPI definition');
  assert.deepEqual(new Set(Object.keys(main.paths)), new Set(covered.map(r => r.path)));
  assert.deepEqual(operations, new Set(covered.map(r => `${r.method} ${r.path}`)));
});

test('voice creation enforces required fields while updates stay partial', () => {
  const { CreateVoiceInput: create, VoicePatch: update } = documents.get(
    new URL('paths/voices.yaml', root).href,
  ).components.schemas;
  assert.deepEqual([...create.required].sort(), ['gender', 'id', 'label', 'language', 'provider_voice_id']);
  for (const field of create.required) assert.ok(Object.hasOwn(create.properties, field), field);
  assert.deepEqual(update.required ?? [], []);
  const { id, ...fields } = create.properties;
  assert.ok(id);
  assert.deepEqual(update.properties, fields);
  assert.equal(fields.provider_voice_id.writeOnly, true);
  assert.equal(fields.pronunciation.writeOnly, true);
  assert.equal(create.additionalProperties, false);
  assert.equal(update.additionalProperties, false);
});

test('reader-state schema matches the runtime delta shape', () => {
  const document = documents.get(new URL('paths/books.yaml', root).href);
  const schema = document['/api/me/books/{bookId}/reader-state'].put.requestBody.content['application/json'].schema;
  assert.equal(schema.additionalProperties, false);
  assert.equal(schema.properties.preferences.additionalProperties, false);
  assert.deepEqual(Object.keys(schema.properties.bookmarks.properties).sort(), ['remove', 'upsert']);
  assert.deepEqual(schema.properties.bookmarks.required.sort(), ['remove', 'upsert']);
  assert.equal(schema.properties.bookmarks.additionalProperties, false);
  assert.deepEqual(schema.properties.bookmarks.properties.upsert.items.required.sort(), ['cfi', 'chapter', 'id']);
  assert.equal(schema.properties.bookmarks.properties.upsert.items.additionalProperties, false);
});

test('quality inventory lists detail ids only where the service supports them', () => {
  assert.ok(routes.some(route => route.path === '/api/admin/playback-quality/sessions/{id}'));
  assert.ok(routes.some(route => route.path === '/api/admin/playback-quality/incidents/{id}'));
  assert.ok(!routes.some(route => route.path === '/api/admin/playback-quality/overview/{id}'));
  assert.ok(!routes.some(route => route.path === '/api/admin/playback-quality/live/{id}'));
});

const inventoryPaths = new Set(routes.map(route => route.path));
const inventoryOperations = new Set(routes.map(route => `${route.method} ${route.path}`));
// The host still dispatches the generic route when no plugin is bundled.
const samplePaths = [...inventoryPaths].map(path => path.replace(/\{[^}]+\}/g, '1'));
samplePaths.push('/api/plugins/sample/books/1/item');

function checkRouteSource(source: string, file: string) {
  for (const [, path] of source.matchAll(/['"`](\/api\/[\w./:-]+)['"`]/g)) {
    const listed = path.endsWith('/') ? samplePaths.some(sample => sample.startsWith(path)) : inventoryPaths.has(path);
    assert.ok(listed, `${file}: unlisted path ${path}`);
  }
  // Preserve prefix checks and also check the literal branches of anchored regex routes.
  for (const [, prefix] of source.matchAll(/\\\/(api(?:\\\/[\w.:-]+)+)/g)) {
    const path = '/' + prefix.replaceAll('\\/', '/');
    assert.ok(routes.some(route => route.path === path || route.path.startsWith(path + '/')), `${file}: unlisted prefix ${path}`);
  }
  for (const [, pattern] of source.matchAll(/\/(\^\\\/api\\\/[^\n]*?\$)\//g)) {
    const matcher = new RegExp(pattern);
    const matchingPaths = samplePaths.filter(path => matcher.test(path));
    const segments = pattern.replace(/\[[^\]]*\]|\\[dDsSwW]|\{\d+,?\d*\}/g, '').match(/[\w-]+/g) ?? [];
    assert.ok(matchingPaths.length, `${file}: no inventory path matches /${pattern}/`);
    for (const segment of segments) {
      assert.ok(matchingPaths.some(path => path.split('/').includes(segment)), `${file}: unlisted segment ${segment} in /${pattern}/`);
    }
  }
  for (const [, path, method] of source.matchAll(/\bpath\s*===\s*['"](\/api\/[^'"]+)['"]\s*&&\s*method\s*===\s*['"]([A-Z]+)['"]/g)) {
    assert.ok(inventoryOperations.has(`${method} ${path}`), `${file}: unlisted operation ${method} ${path}`);
  }
  for (const [, condition] of source.matchAll(/\bif\s*\(([^\n]*)\)\s*(?=\{|return\b|throw\b)/g)) {
    const methods = [...condition.matchAll(/\bmethod\s*===\s*['"]([A-Z]+)['"]/g)].map(([, method]) => method);
    const paths = [...condition.matchAll(/\bpath(?:name)?\s*===\s*['"](\/api\/[^'"]+)['"]/g)].map(([, path]) => path);
    // Import tails are selected by the anchored regex above and branch on req.method.
    if (!/\breq\.method\b/.test(condition)) {
      for (const [, tail] of condition.matchAll(/\btail\s*===\s*['"]([^'"]*)['"]/g)) {
        const path = tail ? `/api/books/{bookId}/${tail}` : '/api/books/{bookId}';
        assert.ok(inventoryPaths.has(path), `${file}: unlisted book path ${path}`);
        paths.push(path);
      }
    }
    for (const path of paths) {
      for (const method of methods) {
        assert.ok(inventoryOperations.has(`${method} ${path}`), `${file}: unlisted operation ${method} ${path}`);
      }
    }
  }
}

test('registered book plugin operations exactly match the inventory', () => {
  const registered = bundled.flatMap(plugin => {
    assert.match(plugin.id, /^[a-z][a-z0-9-]{0,63}$/);
    return plugin.routes.map(key => {
      assert.match(key, /^(GET|POST) [a-z][a-z0-9-]{0,63}$/);
      const [method, action] = key.split(' ');
      return `${method} /api/plugins/${plugin.id}/books/{bookId}/${action}`;
    });
  });
  assert.equal(new Set(bundled.map(plugin => plugin.id)).size, bundled.length);
  const listed = routes.filter(r => r.path.startsWith('/api/plugins/'));
  for (const { path, method, access } of listed) {
    const id = path.split('/')[3];
    const source = new URL(`../server/plugins/${id}/openapi.yaml`, root);
    assert.equal(access, 'Bearer+ACL');
    assert.equal(resolve(main.paths[path].$ref, entry), documents.get(source.href)?.[path], `${method} ${path}`);
  }
  assert.deepEqual(registered.sort(), listed.map(r => `${r.method} ${r.path}`).sort());
});

test('static API routes are listed in the inventory', () => {
  const serverSource = new URL('../src/', import.meta.url);
  const routeFiles = readdirSync(new URL('routes/', serverSource), { recursive: true })
    .filter(file => file.endsWith('.ts')).map(file => `routes/${file}`);
  for (const file of ['http.ts', 'plugins/host.ts', ...routeFiles]) {
    checkRouteSource(readFileSync(new URL(file, serverSource), 'utf8'), file);
  }
});

test('static route scan catches unlisted paths, methods, regex branches and book tails', () => {
  for (const [source, expected] of [
    ["if (path === '/api/new-route') return handle();", /unlisted path.*new-route/],
    ["if (method === 'PATCH' && path === '/api/health') return handle();", /unlisted operation.*PATCH/],
    [String.raw`const media = /^\/api\/playback-sessions\/([^/]+)\/(audio|extra)$/;`, /unlisted segment extra/],
    ["if (tail === 'new-tail') return handle();", /unlisted book path.*new-tail/],
    ["if (method === 'PATCH' && tail === 'cast/prepare') return handle();", /unlisted operation.*PATCH.*cast\/prepare/],
  ] as const) {
    assert.throws(() => checkRouteSource(source, 'fixture.ts'), expected);
  }
});

async function documentedResponse(method: string, path: string, response: Response, status: number) {
  await expectStatus(response, status);
  const { spec } = operationBody(method, path, status);
  if (spec.content) {
    const contentType = response.headers.get('content-type') ?? '';
    const media = contentType.split(';')[0].trim();
    assert.ok(Object.hasOwn(spec.content, contentType) || Object.hasOwn(spec.content, media),
      `${method} ${path}: undocumented ${contentType}`);
    if (media === 'application/json') checkJson(method, path, await response.clone().json(), status);
  } else {
    assert.equal((await response.arrayBuffer()).byteLength, 0, `${method} ${path}: response must be empty`);
  }
  return response;
}

test('speech requests and media types match the contract, including parameterized Opus formats', async t => {
  const path = '/api/tts/speak';
  const input = { voice_id: 'test-voice', text: '试听。' };
  for (const [format, contentType] of FORMAT_CONTENT_TYPE) {
    checkJson('POST', path, { ...input, format });
    await documentedResponse('POST', path, new Response(null, { headers: { 'Content-Type': contentType } }), 200);
  }
  const app = await startTestServer();
  t.after(() => app.close());
  const reader = await app.login('guest', 'dev-password');
  const response = await app.request(path, auth(reader, jsonBody(input)));
  await documentedResponse('POST', path, response, 200);
  assert.equal(Buffer.from(await response.arrayBuffer()).toString('ascii', 0, 4), 'RIFF');
});

test('every administrator operation rejects anonymous and ordinary readers', async t => {
  const app = await startTestServer();
  t.after(() => app.close());
  const reader = await app.login('guest', 'dev-password');
  for (const { path, access, method } of routes) {
    if (path.startsWith('/api/admin/')) assert.equal(access, 'admin', path);
    if (access !== 'admin') continue;
    const url = path.replace(/\{[^}]+\}/g, '1');
    for (const [status, init] of [[401, { method }], [403, auth(reader, { method })]] as const) {
      const response = await app.request(url, init);
      assert.equal(response.status, status, `${method} ${path}`);
      checkJson(method, path, await response.json(), status);
    }
  }
});

test('malformed URL path encoding is a client error', async t => {
  const app = await startTestServer();
  t.after(() => app.close());
  const token = await app.login('guest', 'dev-password');
  assert.equal((await app.request('/api/books/%', auth(token))).status, 400);
  assert.equal((await app.request('/api/admin/books/%/cover', auth(token))).status, 400);
});

test('standard JSON errors retain the message and include a stable or domain code', async t => {
  const app = await startTestServer({ PBS_PLAYBACK_QUALITY_ENABLED: 'false' });
  t.after(() => app.close());
  assert.deepEqual(new Set(main.components.schemas.Error.required), new Set(['error', 'code']));

  const loginPath = '/api/auth/login';
  const invalid = await documentedResponse('POST', loginPath, await app.request(loginPath, jsonBody([])), 400);
  assert.deepEqual(await invalid.json(), { error: 'body must be a JSON object', code: 'bad_request' });
  const rejected = await documentedResponse('POST', loginPath, await app.request(loginPath, jsonBody({ username: 'missing' })), 401);
  assert.deepEqual(await rejected.json(), { error: 'invalid credentials', code: 'unauthorized' });

  const token = await app.login('guest', 'dev-password');
  const forbidden = await expectStatus(await app.request('/api/admin/users', auth(token)), 403);
  assert.deepEqual(await forbidden.json(), { error: 'admin only', code: 'forbidden' });
  const unknown = await expectStatus(await app.request('/api/unknown-contract-route', auth(token)), 404);
  assert.deepEqual(await unknown.json(), { error: 'not found', code: 'not_found' });

  const { books } = await (await app.request('/api/books', auth(token))).json();
  const book = `/api/books/${encodeURIComponent(books[0].id)}`;
  const chapter = await expectStatus(await app.request(`${book}/cast/prepare?chapter_ordinal=0`, auth(token)), 400);
  assert.deepEqual(await chapter.json(), { error: 'invalid_chapter', code: 'invalid_chapter' });
  const stale = await expectStatus(await app.request(`${book}/chapters/1?content_version=stale`, auth(token)), 409);
  assert.deepEqual(await stale.json(), { error: 'book content version changed', code: 'conflict' });

  const admin = await app.login(app.config.adminUsername, app.config.adminPassword);
  const unavailable = await expectStatus(await app.request('/api/admin/playback-quality/overview', auth(admin)), 503);
  assert.deepEqual(await unavailable.json(), { error: 'quality reporting unavailable', code: 'service_unavailable' });
});

test('degraded health reports status and version without a standard JSON error', async t => {
  const app = await startTestServer();
  t.after(() => app.close());
  const live = await documentedResponse('GET', '/api/health', await app.request('/api/health'), 200);
  const { api_version } = await live.json();
  assert.equal(typeof api_version, 'string');
  app.db.exec('ALTER TABLE audit_log RENAME TO unavailable_audit_log');
  const degraded = await documentedResponse('GET', '/api/health', await app.request('/api/health'), 503);
  assert.deepEqual(await degraded.json(), { status: 'degraded', api_version });
});

test('plugin discovery rejects anonymous requests and disabled operations return 404', async t => {
  const app = await startTestServer({ PBS_PLUGINS: '' });
  t.after(() => app.close());
  const token = await app.login('guest', 'dev-password');
  await documentedResponse('GET', '/api/plugins', await app.request('/api/plugins'), 401);
  const plugins = await documentedResponse('GET', '/api/plugins', await app.request('/api/plugins', auth(token)), 200);
  assert.equal(plugins.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await plugins.json(), { plugins: [] });
  const { books } = await (await app.request('/api/books', auth(token))).json();
  for (const { method, path } of routes.filter(r => r.path.startsWith('/api/plugins/'))) {
    const url = path.replace('{bookId}', encodeURIComponent(books[0].id));
    const init = method === 'POST' ? jsonBody({}) : { method };
    const response = await app.request(url, auth(token, init));
    assert.equal(response.status, 404, `${method} ${path}`);
    assert.equal(response.headers.get('cache-control'), 'no-store');
  }
});

test('reader book routes dispatch with the documented method on an accessible book', async t => {
  const app = await startTestServer();
  t.after(() => app.close());
  const token = await app.login('guest', 'dev-password');
  const shelf = await app.request('/api/books', auth(token));
  const { books } = await shelf.json();
  assert.ok(books[0]?.id);
  for (const { path, method } of routes.filter(r => /^\/api\/(?:me\/)?books\/\{bookId\}/.test(r.path))) {
    const url = path.replace('{bookId}', encodeURIComponent(books[0].id)).replace('{ordinal}', '1').replace('{processId}', 'missing');
    // Empty input exercises validation without scheduling synthesis or changing reader state.
    const init = method === 'POST' || method === 'PUT' ? jsonBody({}, { method }) : { method };
    const response = await app.request(url, auth(token, init));
    const body = await response.text();
    const key = `${method} ${path}`;
    assert.ok(response.status < 500 && ![401, 403, 405].includes(response.status), `${key}: ${response.status}`);
    if (response.status === 404) assert.notEqual(JSON.parse(body).error, 'not found', key);
  }
});

test('playback routes match the documented JSON and media responses', { timeout: 20_000 }, async t => {
  const { app, book, reader, other, calls, createBody } = await playbackFixture(t);
  const synthesisCalls = calls.slice();
  const input = createBody();
  const opening = '/api/books/{bookId}/playback-sessions';
  const process = '/api/books/{bookId}/listening-processes/{processId}';
  const session = '/api/playback-sessions/{sessionId}';
  const timeline = `${session}/timeline`;
  const audio = `${session}/audio`;
  const next = `${session}/next-audio`;
  const activity = `${session}/activity`;
  const ids: Record<string, string> = { bookId: book.id, processId: input.playback_id };
  const request = async (method: string, path: string, status: number, init: RequestInit = {}, token = reader) => {
    const [template, query] = path.split('?');
    const url = template.replace(/\{(\w+)\}/g, (_, key) => encodeURIComponent(ids[key]!));
    const response = await app.request(query ? `${url}?${query}` : url, auth(token, { ...init, method }));
    return documentedResponse(method, template, response, status);
  };

  const malformed = await app.request(`/api/books/${encodeURIComponent(book.id)}/playback-sessions`, { method: 'POST', body: '{' });
  assert.equal(malformed.status, 400);
  for (const [fields, code] of [
    [{ content_version: String(input.content_version) }, 'content_changed'],
    [{ reader_version: 5 }, 'content_changed'],
    [{ manifest_id: null, plan_revision_id: null }, 'plan_changed'],
  ] as const) {
    const mismatch = await request('POST', opening, 409, jsonBody({ ...input, ...fields }));
    assert.equal((await mismatch.json()).code, code);
  }
  const unavailable = await request('POST', opening, 200, jsonBody({ ...input, chapter_ordinal: 3 }));
  assert.deepEqual(await unavailable.json(), { mode: 'segmented', reason: 'incomplete_audio' });
  const invalid = await request('POST', opening, 400, jsonBody({ ...input, manifest_id: 'missing-plan' }));
  assert.deepEqual(await invalid.json(), { error: 'invalid_playback', code: 'invalid_playback' });
  const stale = await request('POST', opening, 409, jsonBody({ ...input, reader_version: 'stale' }));
  assert.deepEqual(await stale.json(), { error: 'book content version changed', code: 'content_changed' });

  const created = await request('POST', opening, 200, jsonBody(input));
  const { delivery_id, ...binding } = await created.json();
  assert.equal(binding.mode, 'virtual');
  assert.equal(binding.playback_id, input.playback_id);
  assert.equal(typeof delivery_id, 'string');
  assert.equal(created.headers.get('X-PBS-Delivery-Id'), delivery_id);
  const declaredBinding = resolve('./paths/playback.yaml#/components/schemas/VirtualBinding', entry);
  assert.deepEqual(new Set(Object.keys(binding)), new Set(declaredBinding.required));
  ids.sessionId = binding.sid;
  assert.equal(binding.audio_path, audio.replace('{sessionId}', binding.sid));
  assert.deepEqual(await (await request('GET', session, 200)).json(), binding);
  const hidden = await request('GET', session, 404, {}, other);
  assert.deepEqual(await hidden.json(), { error: 'not_found', code: 'not_found' });
  const denied = await request('GET', session, 403, { headers: { origin: 'https://denied.example' } });
  assert.deepEqual(await denied.json(), { error: 'origin denied', code: 'forbidden' });

  const page = await (await request('GET', timeline, 200)).json();
  assert.equal(page.next_cursor, null);
  assert.deepEqual(page.parts.map((part: { index: number }) => part.index), [0, 1, 2]);
  assert.deepEqual(await (await request('GET', `${timeline}?cursor=1`, 200)).json(), {
    parts: page.parts.slice(1), next_cursor: null,
  });
  await request('GET', `${timeline}?cursor=`, 400);
  const invalidCursor = await request('GET', `${timeline}?cursor=3`, 400);
  assert.deepEqual(await invalidCursor.json(), { error: 'invalid_playback', code: 'invalid_playback' });

  const whole = await request('GET', audio, 200);
  assert.equal(whole.headers.get('X-Playback-Revision'), binding.media_revision);
  const bytes = Buffer.from(await whole.arrayBuffer());
  assert.equal(bytes.toString('ascii', 0, 4), 'RIFF');
  const range = { headers: { range: 'bytes=0-3' } };
  const head = await request('HEAD', audio, 200, range);
  assert.equal(head.headers.get('content-type'), 'audio/wav');
  assert.equal(head.headers.get('content-length'), String(bytes.length));
  assert.equal(head.headers.get('content-range'), null);
  const partial = await request('GET', audio, 206, range);
  assert.equal(partial.headers.get('content-range'), `bytes 0-3/${bytes.length}`);
  assert.equal(partial.headers.get('X-Playback-Revision'), null);
  assert.deepEqual(Buffer.from(await partial.arrayBuffer()), bytes.subarray(0, 4));
  await request('GET', audio, 400, { headers: { range: 'bytes=0-3,6-7' } });
  await request('GET', audio, 400, { headers: { range: 'bytes=9007199254740992-' } });
  const outOfRange = await request('GET', audio, 416, { headers: { range: `bytes=${bytes.length}-` } });
  assert.equal(outOfRange.headers.get('content-range'), `bytes */${bytes.length}`);

  const prefetched = await request('GET', next, 200);
  const revision = prefetched.headers.get('X-Playback-Revision');
  assert.match(revision ?? '', /^[0-9a-f]{64}$/);
  assert.equal(Buffer.from(await prefetched.arrayBuffer()).toString('ascii', 0, 4), 'RIFF');

  const progress = { sequence: 1, state: 'playing', position_sample: 0, played_ms: 0, intervals: [] };
  const ack = await (await request('POST', activity, 200, jsonBody(progress))).json();
  assert.deepEqual(ack, { ok: true, sequence: 1, expires_at: ack.expires_at });
  assert.ok(Number.isInteger(ack.expires_at));
  const finish = jsonBody({ ...progress, sequence: 2, state: 'ended' });
  assert.deepEqual(await (await request('POST', activity, 200, finish)).json(), { ok: true, sequence: 2, completed: false });
  const expired = await request('POST', activity, 409, finish);
  assert.equal(expired.headers.get('X-Playback-Error'), 'session_expired');
  assert.deepEqual(await expired.json(), { error: 'session_expired', code: 'session_expired' });
  assert.deepEqual(await (await request('DELETE', session, 200)).json(), { ok: true });

  const processState = await (await request('GET', process, 200)).json();
  assert.deepEqual(processState, { state: 'open', process_generation: binding.process_generation });
  const missing = await request('DELETE', process, 428);
  assert.deepEqual(await missing.json(), { error: 'generation_required', code: 'generation_required' });
  const changed = await request('DELETE', process, 412, { headers: { 'if-match': '"stale"' } });
  assert.deepEqual(await changed.json(), { error: 'generation_changed', code: 'generation_changed' });
  const closed = await request('DELETE', process, 200, { headers: { 'if-match': processState.process_generation } });
  assert.deepEqual(await closed.json(), { ...processState, state: 'closed' });

  const second = await request('POST', opening, 200, jsonBody({ ...createBody(), chapter_ordinal: 2 }));
  const secondBinding = await second.json();
  assert.equal(secondBinding.media_revision, revision);
  ids.sessionId = secondBinding.sid;
  await request('GET', next, 204);
  assert.deepEqual(calls, synthesisCalls);
});
