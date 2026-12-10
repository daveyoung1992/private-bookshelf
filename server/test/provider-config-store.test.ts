import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { ProviderConfigStore, providerKeyPath } from '../src/provider-config-store.ts';

const original = ['fixture', 'provider', 'alpha'].join('-');
const replacement = ['fixture', 'provider', 'beta'].join('-');

function folder(t: { after(fn: () => void): void }) {
  const path = mkdtempSync(join(tmpdir(), 'pbs-provider-settings-'));
  t.after(() => rmSync(path, { force: true, recursive: true }));
  return path;
}

test('credential edits preserve and clear configuration without storing a plaintext credential', (t) => {
  const path = join(folder(t), 'books.db');
  const initial = new DatabaseSync(path);
  const store = new ProviderConfigStore(initial, path);
  store.set('ai', 'local', { label: 'Existing' });
  assert.equal(store.get('ai', 'local')?.credential, undefined);
  assert.equal(readdirSync(join(path, '..')).some((name) => name.endsWith('.providers.key')), false);
  store.set('ai', 'local', { label: 'New account' }, original);
  store.set('ai', 'local', { label: 'Edited' });
  initial.close();
  assert.equal(statSync(providerKeyPath(path)).mode & 0o777, 0o600);
  assert.ok(!readFileSync(path).includes(original));
  const reopened = new DatabaseSync(path);
  t.after(() => reopened.close());
  const restored = new ProviderConfigStore(reopened, path);
  assert.deepEqual(restored.get('ai', 'local'), { id: 'local', config: { label: 'Edited' }, credential: original });
  restored.set('ai', 'local', { label: 'Edited' }, replacement);
  assert.equal(restored.get('ai', 'local')?.credential, replacement);
  restored.set('ai', 'local', { label: 'Edited' }, null);
  assert.equal(restored.get('ai', 'local')?.credential, null);
});

test('backups restore encrypted credentials with their matching separate key', (t) => {
  const root = folder(t);
  const path = join(root, 'books.db');
  const db = new DatabaseSync(path);
  new ProviderConfigStore(db, path, 'usage').set('tts', 'voice-account', { source: 'azure_monitor' }, original);
  db.close();
  const output = join(root, 'backup');
  execFileSync(process.execPath, [new URL('../scripts/backup.mjs', import.meta.url).pathname, path, output]);
  const snapshot = join(output, readdirSync(output).find((name) => name.endsWith('.db'))!);
  const savedKey = providerKeyPath(snapshot);
  assert.equal(statSync(savedKey).mode & 0o777, 0o600);
  assert.ok(!readFileSync(snapshot).includes(original));
  const movedKey = `${savedKey}.away`;
  renameSync(savedKey, movedKey);
  const restored = new DatabaseSync(snapshot);
  t.after(() => restored.close());
  const usage = new ProviderConfigStore(restored, snapshot, 'usage');
  assert.throws(() => usage.get('tts', 'voice-account'), /encryption key is missing/);
  const connections = new ProviderConfigStore(restored, snapshot);
  assert.throws(() => connections.set('ai', 'other', {}, replacement), /encryption key is missing/);
  renameSync(movedKey, savedKey);
  assert.equal(usage.get('tts', 'voice-account')?.credential, original);
  assert.equal(connections.get('tts', 'voice-account'), null);
});
