import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { TestContext } from 'node:test';
import { auth, jsonBody, startTestServer } from '../../../test/helpers.ts';

export async function askBookFixture(t: TestContext) {
  const prompts: string[] = [];
  const resume = Promise.withResolvers<void>();
  const upstream = createServer(async (req, res) => {
    let data = '';
    for await (const chunk of req) data += chunk;
    const input = JSON.parse(data);
    if (!input.stream) return res.writeHead(400).end();
    prompts.push(JSON.stringify(input.messages));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (content: string) => res.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
    send('第一段');
    await resume.promise;
    send('第二段');
    res.end('data: {"choices":[],"usage":{"prompt_tokens":11,"completion_tokens":3,"total_tokens":14}}\n\ndata: [DONE]\n\n');
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => { resume.resolve(); upstream.close(); upstream.closeAllConnections(); });
  const address = upstream.address();
  assert.ok(address && typeof address === 'object');
  const app = await startTestServer({ PBS_PLUGINS: 'ask-book,unknown', PBS_AI_ACCOUNTS: JSON.stringify([{
    id: 'local', label: 'Local', local: true, base_url: `http://127.0.0.1:${address.port}/v1`,
    models: [{ id: 'model', label: 'Model', structured: true }],
  }]) });
  t.after(() => app.close());
  const admin = await app.login('admin', app.config.adminPassword);
  const guest = await app.login('guest', 'dev-password');
  assert.deepEqual(await (await app.request('/api/plugins', auth(guest))).json(), { plugins: [] });
  const setup = await app.request('/api/admin/ai/settings', auth(admin, jsonBody({
    account_id: 'local', model_id: 'model',
  }, { method: 'PUT' })));
  assert.equal(setup.status, 200);
  return { app, admin, guest, prompts, resume };
}
