import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { discoverPlugins, pluginRoot } from '../src/plugins/discovery.ts';
import { loadModule } from '../src/plugins/host.ts';

// Validate every reviewed entry, even when production configuration disables it.
for (const manifest of discoverPlugins()) {
  loadModule(manifest, pluginRoot);
  const root = join(pluginRoot, manifest.id, 'tests');
  if (!existsSync(root)) continue;
  for (const file of readdirSync(root).sort()) {
    if (file.endsWith('.test.ts')) await import(pathToFileURL(join(root, file)).href);
  }
}
