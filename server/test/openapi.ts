import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { parse } from 'yaml';
import { discoverPlugins } from '../src/plugins/discovery.ts';

const root = new URL('../../contract/', import.meta.url);
export const entry = new URL('openapi.yaml', root).href;
const files = [
  'openapi.yaml',
  ...readdirSync(new URL('paths/', root)).filter(name => name.endsWith('.yaml')).map(name => `paths/${name}`),
  ...discoverPlugins().filter(plugin => plugin.routes.length).map(plugin => `../server/plugins/${plugin.id}/openapi.yaml`),
];
export const documents = new Map(files.map(file => {
  const url = new URL(file, root);
  return [url.href, parse(readFileSync(url, 'utf8'))];
}));
export const main = documents.get(entry);

export function resolve(ref: string, base: string) {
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

// OpenAPI 3.1 embeds JSON Schema 2020-12. Keep each document's base URI so
// local pointers in external path items resolve against the defining file.
const schemas = new Ajv2020({ strictSchema: false, strictTypes: false, validateFormats: false });
for (const [url, document] of documents) schemas.addSchema(document, url);

export function operationBody(method: string, path: string, status?: number) {
  assert.ok(main.paths[path]?.$ref, `missing path item: ${path}`);
  const item = new URL(main.paths[path].$ref, entry).href;
  const pointer = `${item}/${method.toLowerCase()}/${status ? `responses/${status}` : 'requestBody'}`;
  const definition = resolve(pointer, entry);
  const body = definition.$ref ? new URL(definition.$ref, pointer).href : pointer;
  const spec = resolve(body, entry);
  const validate = spec.content?.['application/json']
    ? schemas.getSchema(`${body}/content/application~1json/schema`) : undefined;
  if (spec.content?.['application/json']) assert.ok(validate, `missing JSON schema for ${pointer}`);
  return { spec, validate };
}

export function checkJson(method: string, path: string, value: unknown, status?: number) {
  const { validate } = operationBody(method, path, status);
  const label = `${method} ${path} ${status ?? 'request'}`;
  assert.ok(validate, `${label}: expected application/json`);
  assert.ok(validate(value), `${label}: ${schemas.errorsText(validate.errors)}`);
}
