import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const pluginRoot = fileURLToPath(new URL('../../plugins/', import.meta.url));
export const slug = /^[a-z][a-z0-9-]{0,63}$/;
const permissions = ['book.text', 'storage', 'ai.stream', 'reader.selection'] as const;
const actions = ['toolbar', 'selection'] as const;
export type PluginManifest = {
  id: string;
  name: string;
  apiVersion: 1;
  permissions: (typeof permissions)[number][];
  ui: (typeof actions)[number][];
  routes: string[];
};

function strings(input: unknown, allowed: (value: string) => boolean): boolean {
  return Array.isArray(input) && new Set(input).size === input.length &&
    input.every(item => typeof item === 'string' && allowed(item));
}

export function parseManifest(value: unknown, id: string): PluginManifest {
  const m = value as PluginManifest;
  if (!slug.test(id) || !m || m.id !== id || m.apiVersion !== 1 || typeof m.name !== 'string' ||
      !m.name.trim() || m.name.length > 100 || Object.keys(m).length !== 6 ||
      !strings(m.permissions, key => permissions.some(item => item === key)) ||
      !strings(m.ui, key => actions.some(item => item === key)) ||
      !strings(m.routes, key => /^(GET|POST) [a-z][a-z0-9-]{0,63}$/.test(key)) ||
      (m.ui.includes('selection') && !m.permissions.includes('reader.selection')) ||
      (!m.ui.length && !m.routes.length)) throw new Error(`Invalid plugin manifest: ${id}`);
  return m;
}

/** Used at both build time and server startup. Only checked-in, local packages are discoverable. */
export function discoverPlugins(root: string = pluginRoot): PluginManifest[] {
  if (!existsSync(root)) return [];
  const found: PluginManifest[] = [];
  for (const id of readdirSync(root).sort()) {
    const dir = join(root, id);
    const stat = lstatSync(dir);
    if (stat.isSymbolicLink()) throw new Error(`Symlinked plugin: ${id}`);
    if (!stat.isDirectory() || id.startsWith('.')) continue;
    function file(path: string) {
      const full = join(dir, path);
      if (!existsSync(full) || !lstatSync(full).isFile()) throw new Error(`Missing plugin file: ${id}/${path}`);
      return full;
    }
    const m = parseManifest(JSON.parse(readFileSync(file('plugin.json'), 'utf8')), id);
    if (m.routes.length) {
      file('server.ts');
      file('openapi.yaml');
    }
    if (m.ui.length) {
      if (!lstatSync(join(dir, 'client')).isDirectory()) throw new Error(`Invalid client directory: ${id}`);
      file('client/index.tsx');
    }
    found.push(m);
  }
  return found;
}
