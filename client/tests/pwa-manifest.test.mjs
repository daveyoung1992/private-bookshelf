import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const publicFiles = new URL('../apps/readest-app/public/', import.meta.url);
const manifestName = 'private-bookshelf.webmanifest';
const manifestUrl = new URL(`/readest/${manifestName}`, 'https://books.example');
const manifest = JSON.parse(readFileSync(new URL(manifestName, publicFiles), 'utf8'));

function pngSize(file) {
  const png = readFileSync(file);
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.equal(png.toString('ascii', 12, 16), 'IHDR');
  return `${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`;
}

test('starts at the canonical private shelf in standalone mode', () => {
  assert.equal(manifest.id, '/readest/');
  assert.equal(manifest.start_url, '/readest/');
  assert.equal(manifest.scope, '/readest/');
  assert.equal(manifest.display, 'standalone');
});

test('links the private manifest and existing Apple touch icon from the shelf', () => {
  const shelf = readFileSync(new URL('../apps/readest-app/src/pages/index.moke.tsx', import.meta.url), 'utf8');
  const app = readFileSync(new URL('../apps/readest-app/src/pages/_app.moke.tsx', import.meta.url), 'utf8');
  assert.ok(app.includes('rel=\'manifest\' href={`${privateShelfUrl}private-bookshelf.webmanifest`}'));
  assert.ok(shelf.includes('rel=\'apple-touch-icon\' sizes=\'256x256\' href={`${privateShelfUrl}apple-touch-icon.png`}'));
  assert.equal(pngSize(new URL('apple-touch-icon.png', publicFiles)), '256x256');
});

test('uses real 192px and 512px PNG icons within the manifest scope', () => {
  const sizes = new Set();
  for (const icon of manifest.icons) {
    const iconUrl = new URL(icon.src, manifestUrl);
    assert.equal(iconUrl.origin, manifestUrl.origin);
    assert.ok(iconUrl.pathname.startsWith(manifest.scope));
    assert.equal(icon.type, 'image/png');
    const file = iconUrl.pathname.slice(manifest.scope.length);
    assert.equal(pngSize(new URL(file, publicFiles)), icon.sizes);
    sizes.add(icon.sizes);
  }
  assert.ok(sizes.has('192x192'));
  assert.ok(sizes.has('512x512'));
});
