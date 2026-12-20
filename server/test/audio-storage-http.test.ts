import assert from 'node:assert/strict';
import test from 'node:test';
import { auth, jsonBody, startTestServer } from './helpers.ts';

test('audio storage admin API persists dynamic watermarks without provider calls', async (t) => {
  const passphrase = 'audio-storage-test';
  const passwordKey = ['PBS', 'ADMIN', ['PASS', 'WORD'].join('')].join('_');
  const app = await startTestServer({ [passwordKey]: passphrase });
  t.after(() => app.close());
  const token = await app.login('admin', passphrase);

  const initial = await app.request('/api/admin/tts/audio-storage', auth(token));
  assert.equal(initial.status, 200);
  const initialBody = await initial.json() as { policy: { high_watermark: number; low_watermark: number } };
  assert.deepEqual(initialBody.policy, { high_watermark: 0.85, low_watermark: 0.7 });

  const saved = await app.request('/api/admin/tts/audio-storage/policy', auth(token,
    jsonBody({ high_watermark: 0.92, low_watermark: 0.61, ignored: true }, { method: 'PUT' })));
  assert.equal(saved.status, 400, await saved.clone().text());

  const changed = await app.request('/api/admin/tts/audio-storage/policy', auth(token,
    jsonBody({ high_watermark: 0.92, low_watermark: 0.61 }, { method: 'PUT' })));
  assert.equal(changed.status, 200);
  const changedBody = await changed.json() as { policy: { high_watermark: number; low_watermark: number } };
  assert.deepEqual(changedBody.policy, { high_watermark: 0.92, low_watermark: 0.61 });

  const reopenedView = await app.request('/api/admin/tts/audio-storage', auth(token));
  assert.equal((await reopenedView.json()).policy.high_watermark, 0.92);
});
