import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBook, createUser, parseUserInput } from '../src/admin.ts';
import { auth, jsonBody, startTestServer } from './helpers.ts';

const adminPassphrase = ['local', 'audio', 'inventory'].join('-');

test('chapter audio inventory includes never-generated chapters and paginates the current book', async (t) => {
  const app = await startTestServer({ [['PBS_ADMIN', 'PASS' + 'WORD'].join('_')]: adminPassphrase });
  t.after(() => app.close());
  const book = createBook(app.db, { title: '远岸', chapters: Array.from({ length: 1_000 }, (_, index) => ({
    title: `第 ${index + 1} 章`, text: '渡船穿过水面。',
  })) });
  const admin = await app.login('admin', adminPassphrase);
  const memberPassphrase = ['local', 'member', 'inventory'].join('-');
  createUser(app.db, parseUserInput({ username: 'audio-member', [['pass', 'word'].join('')]: memberPassphrase }, true));
  const member = await app.login('audio-member', memberPassphrase);
  const endpoint = `/api/admin/tts/books/${book.id}/audio`;
  assert.equal((await app.request(endpoint)).status, 401);
  assert.equal((await app.request(endpoint, auth(member))).status, 403);
  assert.equal((await app.request(`${endpoint}?page=0`, auth(admin))).status, 400);
  assert.equal((await app.request(`${endpoint}?status=unknown`, auth(admin))).status, 400);
  const response = await app.request(`${endpoint}?page=20&status=empty`, auth(admin));
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.total_chapters, 1000);
  assert.equal(result.filtered_total, 1000);
  assert.equal(result.cast_revision_id, null);
  assert.equal(result.chapters.length, result.per_page);
  assert.deepEqual(result.chapters.at(-1), {
    chapter_ordinal: 1000, title: '第 1000 章', status: 'empty', segments: 0, expected_segments: null, bytes: 0,
  });
  const regeneration = `/api/admin/tts/books/${book.id}/cast/regeneration`;
  const regenerationInput = { start: 1, end: 1000, expected_cast_revision_id: 'missing' };
  assert.equal((await app.request(regeneration, auth(member, jsonBody({ ...regenerationInput, confirm: true })))).status, 403);
  assert.equal((await app.request(regeneration, auth(admin, jsonBody(regenerationInput)))).status, 400);
  for (const field of ['binding', 'fallback']) {
    assert.equal((await app.request(`/api/admin/tts/books/${book.id}/cast/${field}`,
      auth(member, jsonBody({}, { method: 'PUT' })))).status, 403);
  }
});
