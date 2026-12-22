import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { discoverPlugins, pluginRoot } from '../../../server/src/plugins/discovery.ts';

for (const { id } of discoverPlugins()) {
  const directory = join(pluginRoot, id, 'e2e');
  if (!existsSync(directory)) continue;
  for (const file of readdirSync(directory).sort()) {
    if (file.endsWith('.mjs')) await import(pathToFileURL(join(directory, file)).href);
  }
}
