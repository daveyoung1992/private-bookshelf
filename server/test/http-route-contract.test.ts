import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';
import { parse } from 'yaml';
import { auth, jsonBody, startTestServer } from './helpers.ts';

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

test('OpenAPI resolves local references and covers exactly the marked operations', () => {
  const files = ['openapi.yaml', ...readdirSync(new URL('paths/', root))
    .filter(name => name.endsWith('.yaml')).map(name => `paths/${name}`)];
  const documents = new Map(files.map(file => {
    const url = new URL(file, root);
    return [url.href, parse(readFileSync(url, 'utf8'))];
  }));
  function resolve(ref: string, base: string) {
    const url = new URL(ref, base);
    const pointer = decodeURIComponent(url.hash.slice(1));
    url.hash = '';
    let value = documents.get(url.href);
    assert.match(pointer, /^\//);
    for (const token of pointer.slice(1).split('/')) {
      const key = token.replaceAll('~1', '/').replaceAll('~0', '~');
      assert.ok(value && Object.hasOwn(value, key), `unresolved ${ref} in ${base}`);
      value = value[key];
    }
    return value;
  }
  function checkRefs(node: unknown, base: string) {
    if (!node || typeof node !== 'object') return;
    if ('$ref' in node) resolve(String(node.$ref), base);
    for (const child of Object.values(node)) checkRefs(child, base);
  }
  const base = new URL('openapi.yaml', root).href;
  const main = documents.get(base);
  const operations = new Set<string>();
  for (const [file, doc] of documents) {
    checkRefs(doc, file);
    for (const path of Object.keys(doc).filter(k => k.startsWith('/api/'))) {
      assert.ok(main.paths[path], `missing OpenAPI path ${path}`);
      assert.equal(resolve(main.paths[path].$ref, base), doc[path], `wrong reference for ${path}`);
      for (const [method, operation] of Object.entries(doc[path])) {
        if (!/^(get|put|post|patch|delete|head)$/.test(method)) continue;
        const key = `${method.toUpperCase()} ${path}`;
        operations.add(key);
        const route = routes.find(r => `${r.method} ${r.path}` === key);
        assert.ok(route, key);
        const security = (operation as { security?: unknown[] }).security ?? main.security;
        assert.equal(security.length === 0, route.access.startsWith('公開'), key);
      }
    }
  }
  const covered = routes.filter(r => r.covered);
  assert.deepEqual(new Set(Object.keys(main.paths)), new Set(covered.map(r => r.path)));
  assert.deepEqual(operations, new Set(covered.map(r => `${r.method} ${r.path}`)));
});

test('reader-state schema matches the runtime delta shape', () => {
  const document = parse(readFileSync(new URL('../../contract/paths/books.yaml', import.meta.url), 'utf8')) as Record<string, any>;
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

test('static API paths and book subroutes are listed', () => {
  const source = readFileSync(new URL('../src/http.ts', import.meta.url), 'utf8');
  const paths = new Set(routes.map(r => r.path));
  for (const [, path] of source.matchAll(/['"`](\/api\/[\w./:-]+)['"`]/g)) {
    if (path.endsWith('/')) assert.ok(routes.some(r => r.path.startsWith(path)), path);
    else assert.ok(paths.has(path), path);
  }
  for (const [, path, method] of source.matchAll(/path === ['"](\/api\/[^'"]+)['"] && method === ['"]([A-Z]+)['"]/g)) {
    assert.ok(routes.some(r => r.path === path && r.method === method), method + ' ' + path);
  }
  // Dynamic route regexes expose only a static prefix before the first capture.
  for (const [, prefix] of source.matchAll(/\\\/(api(?:\\\/[\w.:-]+)+)/g)) {
    const path = '/' + prefix.replaceAll('\\/', '/');
    assert.ok(routes.some(r => r.path === path || r.path.startsWith(path + '/')), path);
  }
  const book = source.split('async function routeBook(')[1].split('\n}')[0];
  for (const [, tail] of book.matchAll(/tail === ['"]([^'"]+)['"]/g)) {
    assert.ok(paths.has(`/api/books/{bookId}/${tail}`), tail);
  }
});

test('malformed URL path encoding is a client error', async t => {
  const app = await startTestServer();
  t.after(() => app.close());
  const token = await app.login('guest', 'dev-password');
  assert.equal((await app.request('/api/books/%', auth(token))).status, 400);
  assert.equal((await app.request('/api/admin/books/%/cover', auth(token))).status, 400);
});

test('reader book routes dispatch with the documented method on an accessible book', async t => {
  const app = await startTestServer();
  t.after(() => app.close());
  const token = await app.login('guest', 'dev-password');
  const shelf = await app.request('/api/books', auth(token));
  const { books } = await shelf.json();
  assert.ok(books[0]?.id);
  for (const { path, method } of routes.filter(r => r.path.includes('/books/{bookId}') && !r.path.startsWith('/api/admin/'))) {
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
