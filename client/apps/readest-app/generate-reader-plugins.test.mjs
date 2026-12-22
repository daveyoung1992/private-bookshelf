// @vitest-environment node
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { generateReaderPlugins } from './generate-reader-plugins.mjs';

it('generates sorted client-only imports and drops stale code and tests, including the last panel', () => {
  const dir = mkdtempSync(join(import.meta.dirname, 'build/fixture-'));
  const root = join(dir, 'plugins');
  const output = join(dir, 'generated');
  function generate() {
    generateReaderPlugins(root, output);
    return readFileSync(join(output, 'registry.ts'), 'utf8');
  }
  function add(id, ui = ['toolbar']) {
    const folder = join(root, id);
    mkdirSync(join(folder, 'client'), { recursive: true });
    writeFileSync(join(folder, 'plugin.json'), JSON.stringify({
      id, name: `Example ${id}`, apiVersion: 1, permissions: ['storage'], ui, routes: ['GET items'],
    }));
    writeFileSync(join(folder, 'server.ts'), 'server-only');
    writeFileSync(join(folder, 'openapi.yaml'), 'contract');
    writeFileSync(join(folder, 'client/index.tsx'), 'export default function Panel() { return null; }');
    writeFileSync(join(folder, 'client/view.test.ts'), 'test');
  }
  try {
    const empty = generate();
    expect(readdirSync(output)).toEqual(['registry.ts']);
    add('z-last');
    add('backend', []);
    add('first');
    const registry = generate();
    expect(registry).toBe(generate());
    expect(registry).toContain('"routes":["GET items"]');
    expect(registry).toContain('"selection":false');
    expect(registry).not.toMatch(/storage|backend|server-only/);
    expect(registry.indexOf('./first/index')).toBeLessThan(registry.indexOf('./z-last/index'));
    expect(readdirSync(output).sort()).toEqual(['first', 'registry.ts', 'z-last']);
    expect(readdirSync(join(output, 'first')).sort()).toEqual(['index.tsx', 'view.test.ts']);
    rmSync(join(root, 'first/client/view.test.ts'));
    rmSync(join(root, 'z-last'), { recursive: true });
    expect(generate()).not.toContain('z-last');
    expect(readdirSync(join(output, 'first'))).toEqual(['index.tsx']);
    symlinkSync('../server.ts', join(root, 'first/client/escape.ts'));
    expect(generate).toThrow(/Invalid plugin client file/);
    rmSync(root, { recursive: true });
    mkdirSync(root);
    expect(generate()).toBe(empty);
    expect(readdirSync(output)).toEqual(['registry.ts']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
