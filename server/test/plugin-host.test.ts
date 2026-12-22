import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import test from 'node:test';
import { Sessions, bearerToken } from '../src/auth.ts';
import { AiSettings } from '../src/analysis/ai-settings.ts';
import { parseManifest, discoverPlugins } from '../src/plugins/discovery.ts';
import { createPluginHost } from '../src/plugins/host.ts';
import { sendRequestError } from '../src/routes/errors.ts';
import { readBody } from '../src/routes/io.ts';
import type { Ctx } from '../src/routes/context.ts';
import { auth, jsonBody, startTestServer } from './helpers.ts';

const entry = { id: 'counter', apiVersion: 1, name: 'Counter', permissions: [], ui: [], routes: ['GET value'] };

test('invalid names, duplicate declarations, unknown capabilities and unapproved selection fail closed', () => {
  for (const change of [
    { id: 'wrong' }, { name: ' ' }, { apiVersion: 2 }, { path: '../module' }, { permissions: ['db'] },
    { permissions: ['storage', 'storage'] }, { ui: ['selection'] }, { ui: ['unknown'] },
    { routes: ['GET value', 'GET value'] }, { routes: ['GET ../outside'] }, { routes: ['DELETE item'] },
  ]) assert.throws(() => parseManifest({ ...entry, ...change }, entry.id), /Invalid plugin manifest/);
  assert.throws(() => parseManifest({ ...entry, id: '../outside' }, '../outside'));
  assert.deepEqual(parseManifest(entry, entry.id), entry);
});

test('an unrelated plugin gets only its declared SDK, failed writes roll back, and AI origin cannot be forged', async t => {
  const root = mkdtempSync(join(tmpdir(), 'plugins-test-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const ids = ['counter', 'translate', 'summarize'];
  for (const id of ids) {
    const dir = join(root, id);
    mkdirSync(dir);
    writeFileSync(join(dir, 'plugin.json'), JSON.stringify({ ...entry, id,
      permissions: id === 'counter' ? ['storage'] : ['ai.stream'], routes: ['GET value', 'POST run'] }));
    writeFileSync(join(dir, 'openapi.yaml'), '{}');
    writeFileSync(join(dir, 'server.ts'), `export default {
      'GET value': sdk => ({ keys: Object.keys(sdk).sort(), records: sdk.storage?.recent(3) }),
      'POST run': async (sdk, body) => {
        if (sdk.storage) {
          sdk.storage.append({ value: body.value });
          if (body.fail) throw new Error('private diagnostic');
          return { allowed: !!sdk.ai };
        }
        await sdk.ai([{ role: 'user', content: 'sample' }], async () => {});
        return { ok: true };
      }
    };`);
  }
  assert.deepEqual(discoverPlugins(root).map(item => item.id), [...ids].sort());
  const app = await startTestServer();
  t.after(() => app.close());
  const db = app.db;
  const sessions = new Sessions(db);
  const token = await app.login('admin', app.config.adminPassword);
  const aiSettings = new AiSettings(db, { PBS_AI_ACCOUNTS: JSON.stringify([{ id: 'fixture', label: 'Fixture',
    local: true, base_url: 'http://127.0.0.1:8888/v1', models: [{ id: 'model', label: 'Model', structured: true }] }]) });
  aiSettings.setDefault({ account_id: 'fixture', model_id: 'model' });
  const host = createPluginHost(db, ids, root);
  const server = createServer(async (req, res) => {
    try {
      const body = await readBody(req);
      await host({ db, aiSettings, sessions, req, res, body, config: { ...app.config, plugins: ids },
        user: sessions.authenticate(bearerToken(req.headers.authorization)), url: new URL(req.url!, 'http://localhost') } as Ctx);
    } catch (error) { sendRequestError(req, res, error); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const book = db.prepare('SELECT id FROM books WHERE enabled=1 LIMIT 1').get()!.id;
  const request = globalThis.fetch;
  const upstream = t.mock.method(globalThis, 'fetch', async () => new Response(
    'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } }));
  const invoke = (id: string, body?: object) => request(
    `http://127.0.0.1:${address.port}/api/plugins/${id}/books/${book}/${body ? 'run' : 'value'}`,
    auth(token, body ? jsonBody(body) : {}));
  assert.deepEqual(await (await invoke('counter', { value: 7 })).json(), { allowed: false });
  const failure = await invoke('counter', { fail: true, value: 8 });
  assert.equal(failure.status, 503);
  assert.doesNotMatch(await failure.text(), /private diagnostic/);
  assert.deepEqual(await (await invoke('counter')).json(), {
    keys: ['emit', 'signal', 'storage', 'title'], records: [{ value: 7 }],
  });
  assert.equal(upstream.mock.callCount(), 0);
  for (const id of ids.slice(1)) {
    assert.deepEqual(await (await invoke(id)).json(), { keys: ['emit', 'signal', 'title'] });
    assert.deepEqual(await (await invoke(id, { plugin_id: 'counter', operation: 'forged' })).json(), { ok: true });
  }
  assert.equal(upstream.mock.callCount(), 2);
  assert.deepEqual(db.prepare('SELECT source,plugin_id,operation FROM ai_usage_calls ORDER BY id').all()
    .map(row => [row.source, row.plugin_id, row.operation]), ids.slice(1).map(id => ['plugin', id, 'POST run']));
});
