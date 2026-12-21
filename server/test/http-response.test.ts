import assert from 'node:assert/strict';
import { test } from 'node:test';
import { responseBody } from '../src/http-response.ts';

test('JSON errors preserve domain codes and metadata before using HTTP defaults', () => {
  const domain = { error: 'book content version changed', code: 'content_changed', revision: 3 };
  assert.equal(responseBody(409, domain), domain);
  assert.deepEqual(responseBody(409, { error: 'audio_cleanup_preview_stale' }), {
    error: 'audio_cleanup_preview_stale', code: 'audio_cleanup_preview_stale',
  });
  assert.deepEqual(responseBody(400, { error: 'invalid task filters', code: undefined }), {
    error: 'invalid task filters', code: 'bad_request',
  });
  assert.deepEqual(responseBody(500, { error: 'internal error' }), {
    error: 'internal error', code: 'internal_error',
  });
});

test('health and successful domain reports retain their payloads', () => {
  const degraded = { status: 'degraded', api_version: '0.1.0' };
  const report = { error: 'invalid input' };
  assert.equal(responseBody(503, degraded), degraded);
  assert.equal(responseBody(200, report), report);
});
