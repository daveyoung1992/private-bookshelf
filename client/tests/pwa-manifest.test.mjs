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
  assert.equal(manifest.name, '听说');
  assert.equal(manifest.short_name, '听说');
});

test('links the manifest and Talechord icons from the shared head only', () => {
  const shelf = readFileSync(new URL('../apps/readest-app/src/pages/index.moke.tsx', import.meta.url), 'utf8');
  const reader = readFileSync(new URL('../apps/readest-app/src/pages/reader.moke.tsx', import.meta.url), 'utf8');
  const app = readFileSync(new URL('../apps/readest-app/src/pages/_app.moke.tsx', import.meta.url), 'utf8');
  assert.ok(app.includes('rel=\'manifest\' href={`${privateShelfUrl}private-bookshelf.webmanifest`}'));
  assert.ok(app.includes('rel=\'icon\' type=\'image/png\' sizes=\'32x32\' href={`${privateShelfUrl}talechord-icon-32.png`}'));
  assert.ok(app.includes('rel=\'icon\' type=\'image/png\' sizes=\'16x16\' href={`${privateShelfUrl}talechord-icon-16.png`}'));
  assert.ok(app.includes('rel=\'apple-touch-icon\' sizes=\'180x180\' href={`${privateShelfUrl}talechord-icon-180.png`}'));
  assert.equal(pngSize(new URL('talechord-icon-32.png', publicFiles)), '32x32');
  assert.equal(pngSize(new URL('talechord-icon-16.png', publicFiles)), '16x16');
  assert.equal(pngSize(new URL('talechord-icon-180.png', publicFiles)), '180x180');
  // No competing legacy icon links outside the shared head.
  for (const page of [shelf, reader]) {
    assert.ok(!page.includes('favicon.ico'));
    assert.ok(!page.includes('apple-touch-icon.png'));
    assert.ok(!page.includes('rel=\'apple-touch-icon\''));
  }
  // The small login display uses the wordless icon, not the wordmark.
  assert.ok(shelf.includes('talechord-icon-192.png'));
  assert.ok(!shelf.includes('talechord-logo'));
});

test('keeps legacy icon paths serving the new icons for cached manifests', () => {
  for (const size of [192, 512]) {
    const legacy = readFileSync(new URL(`private-bookshelf-${size}.png`, publicFiles));
    const current = readFileSync(new URL(`talechord-icon-${size}.png`, publicFiles));
    assert.equal(pngSize(new URL(`private-bookshelf-${size}.png`, publicFiles)), `${size}x${size}`);
    assert.ok(legacy.equals(current));
  }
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
