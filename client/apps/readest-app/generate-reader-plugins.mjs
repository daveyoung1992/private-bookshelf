import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { discoverPlugins, pluginRoot } from '../../../server/src/plugins/discovery.ts';

// Keep generated imports inside the app so plugins share its React, TS paths and test setup.
// Avoid invalidating watchers (or a concurrent typecheck) for unchanged files.
function syncDirectory(output, entries) {
  mkdirSync(output, { recursive: true });
  for (const file of readdirSync(output, { withFileTypes: true })) {
    const source = entries.get(file.name);
    if (!source || file.isSymbolicLink() || file.isDirectory() !== (typeof source === 'function')) {
      rmSync(join(output, file.name), { recursive: true, force: true });
    }
  }
  for (const [name, source] of entries) {
    const path = join(output, name);
    if (typeof source === 'function') source(path);
    else if (!existsSync(path) || !readFileSync(path).equals(source)) writeFileSync(path, source);
  }
}

function copyClient(input, output) {
  const files = new Map();
  for (const file of readdirSync(input, { withFileTypes: true })) {
    const path = join(input, file.name);
    if (file.isDirectory()) files.set(file.name, target => copyClient(path, target));
    else if (file.isFile()) files.set(file.name, readFileSync(path));
    else throw new Error(`Invalid plugin client file: ${path}`);
  }
  syncDirectory(output, files);
}

export function generateReaderPlugins(root = pluginRoot, output = join(import.meta.dirname, 'build/reader-plugins')) {
  const manifests = discoverPlugins(root).filter(plugin => plugin.ui.length);
  const imports = [manifests.length
    ? "import { readerPlugin, type ReaderPlugin } from '@/services/privateBookshelf/readerPlugin';"
    : "import type { ReaderPlugin } from '@/services/privateBookshelf/readerPlugin';"];
  const plugins = [];
  const files = new Map();
  for (const { id, name, ui, permissions, routes } of manifests) {
    const module = `panel${plugins.length}`;
    const metadata = { id, label: name, actions: ui, selection: permissions.includes('reader.selection'), routes };
    imports.push(`import * as ${module} from './${id}/index';`);
    plugins.push(`  readerPlugin(${JSON.stringify(metadata)}, ${module}),`);
    files.set(id, target => copyClient(join(root, id, 'client'), target));
  }
  const registry = [...imports, '', 'export const builtins: readonly ReaderPlugin[] = [', ...plugins, '];', ''];
  files.set('registry.ts', Buffer.from(registry.join('\n')));
  syncDirectory(output, files);
}

if (import.meta.main) generateReaderPlugins();
