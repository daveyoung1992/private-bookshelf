import assert from 'node:assert/strict';
import type { BookSdk, PluginRoutes } from '../../src/plugins/sdk.ts';

function storage(sdk: BookSdk) {
  assert.ok(sdk.signal instanceof AbortSignal && !sdk.signal.aborted);
  for (const key of ['ai', 'text', 'selection', 'db', 'user', 'token']) {
    assert.ok(!(key in sdk), `PORTABILITY_SERVER_8F6C unexpected SDK property ${key}`);
  }
  assert.ok(sdk.storage && !('db' in sdk.storage));
  return sdk.storage;
}

export default {
  'GET inspect': sdk => ({ title: sdk.title, records: storage(sdk).recent(2) }),
  'POST save': (sdk, body) => {
    assert.equal(typeof body.value, 'string');
    storage(sdk).append({ value: body.value });
    return { saved: true };
  },
} satisfies PluginRoutes;
