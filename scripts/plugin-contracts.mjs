import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { parseArgs } from 'node:util';
import { discoverPlugins } from '../server/src/plugins/discovery.ts';

const { values: { check } } = parseArgs({ options: { check: { type: 'boolean' } } });
const file = path => new URL(`../${path}`, import.meta.url);
const read = path => readFileSync(file(path), 'utf8');
// Use the client generator's own YAML parser, including under pnpm's isolated layout.
const client = createRequire(file('client/package.json'));
const { default: openapiTS, astToString, COMMENT_HEADER } = client('openapi-typescript');
const { parseYaml } = createRequire(client.resolve('openapi-typescript'))('@redocly/openapi-core');

const refs = [];
const rows = [];
const bundled = {};
for (const { id, routes } of discoverPlugins()) {
  const source = `server/plugins/${id}/openapi.yaml`;
  bundled[id] = [];
  if (!routes.length && !existsSync(file(source))) continue;
  const doc = parseYaml(read(source));
  const expected = routes.map(route => {
    const [method, resource] = route.split(' ');
    return `${method} /api/plugins/${id}/books/{bookId}/${resource}`;
  });
  const paths = Object.keys(doc).filter(key => key !== 'components').sort();
  for (const path of paths) {
    const item = doc[path];
    const methods = Object.keys(item).filter(key => !['parameters', 'summary', 'description', 'servers'].includes(key));
    assert.ok(methods.length, `${source}: no operations at ${path}`);
    for (const method of methods.sort()) {
      const key = `${method.toUpperCase()} ${path}`;
      assert.ok(['get', 'post'].includes(method) && expected.includes(key), `${source}: undeclared ${key}`);
      const { operationId, summary = operationId } = item[method];
      assert.ok(typeof operationId === 'string' && operationId.trim(), `${source}: missing operationId for ${key}`);
      const label = summary.replace(/\s+/g, ' ').trim().replaceAll('|', '&#124;');
      rows.push(`| ${method.toUpperCase()} | \`${path}\` | Bearer+ACL | ${label} | 已契約化 |`);
      bundled[id].push(key);
    }
    const pointer = encodeURIComponent(path.replaceAll('/', '~1'));
    refs.push(`  ${path}:\n    $ref: '../${source}#/${pointer}'\n`);
  }
  assert.deepEqual([...bundled[id]].sort(), expected.sort(), `${source}: operations must match plugin.json routes`);
}

function replace(text, pattern, replacement) {
  assert.match(text, pattern, `Missing generated section: ${pattern}`);
  return text.replace(pattern, replacement);
}

const entry = 'contract/openapi.yaml';
const inventory = 'contract/endpoints.md';
const protocol = 'client/contract/private-bookshelf.v1.json';
const types = 'client/apps/readest-app/src/contract-types/generatedApiTypes.ts';
const spec = replace(read(entry), /(^  # BEGIN generated plugin paths\n)[\s\S]*?(?=^  # END generated plugin paths$)/m,
  (_, start) => start + refs.join(''));
const table = replace(read(inventory), /^## plugins（\d+）\n([\s\S]*?^\| GET \| `\/api\/plugins` \|.*\n)(?:\|.*\n)*/m,
  (_, header) => `## plugins（${rows.length + 1}）\n${header}` + rows.map(row => `${row}\n`).join(''));
const count = table.split('\n').filter(line => line.startsWith('|') && line.includes('`/api/')).length;
const endpoints = replace(table, /\*\*\d+ 個端點\*\*/, `**${count} 個端點**`);
const json = replace(read(protocol), /^    "bundledOperations": \{(?:\}|\n[\s\S]*?^    \})/m,
  () => `    "bundledOperations": ${JSON.stringify(bundled, null, 2).replaceAll('\n', '\n    ')}`);
assert.deepEqual(JSON.parse(json).readerPlugins.bundledOperations, bundled);
// Resolve relative references from the entry file even before writing the new paths.
const generated = COMMENT_HEADER + astToString(await openapiTS(spec, { cwd: file(entry) }));
for (const [path, content] of [[entry, spec], [inventory, endpoints], [protocol, json], [types, generated]]) {
  if (existsSync(file(path)) && read(path) === content) continue;
  if (check) {
    console.error(`${path} is out of date. Run pnpm gen:api-types in client/.`);
    process.exitCode = 1;
  } else {
    writeFileSync(file(path), content);
  }
}
