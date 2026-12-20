import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBook, createUser, parseUserInput } from '../src/admin.ts';
import { listTtsAttemptUsage, monthlyCharsUsed } from '../src/tts/usage.ts';
import { auth, jsonBody, startTestServer } from './helpers.ts';

test('managed speech supports and meters anchors alongside legacy book text', async (t) => {
  const app = await startTestServer();
  t.after(() => app.close());
  app.config.ttsMonthlyCharLimit = 2;
  const passField = ['pass', 'word'].join('');
  const passphrase = 'local-anchor-fixture';
  const user = createUser(app.db, parseUserInput({ username: 'anchor-reader', [passField]: passphrase, access_scope: 'all' }, true));
  const token = await app.login(user.username, passphrase);
  const book = createBook(app.db, { title: '锚点测试', chapters: [{ title: '第一章', text: `甲🌱乙${'风'.repeat(2001)}` }] });
  const anchor = { book_id: book.id, voice_id: 'zh-female-1', content_version: `v${book.contentVersion}:${book.contentHash}`,
    chapter_ordinal: 1, source: 'text', start: 1, end: 3 };
  const speak = (body: Record<string, unknown>) => app.request('/api/tts/speak', auth(token, jsonBody(body)));
  const { capabilities } = await (await app.request('/api/capabilities')).json();
  assert.equal(capabilities.anchor_speech, true);
  assert.equal((await speak({ ...anchor, end: 2003 })).status, 400);
  assert.equal((await speak({ ...anchor, text: '甲' })).status, 400);
  assert.equal(monthlyCharsUsed(app.db, user.id), 0);
  assert.equal((await speak({ book_id: book.id, voice_id: anchor.voice_id, text: '旧', format: 'invalid-format' })).status, 400);
  assert.equal(listTtsAttemptUsage(app.db).summary.requests, 0, 'local format validation does not send a synthesis');

  const speech = await speak(anchor);
  assert.equal(speech.status, 200);
  assert.equal(Buffer.from(await speech.arrayBuffer()).toString('ascii', 0, 4), 'RIFF');
  assert.equal(monthlyCharsUsed(app.db, user.id), 1, 'the two UTF-16 units count as one Unicode code point');

  const legacy = await speak({ book_id: book.id, voice_id: anchor.voice_id, text: '旧' });
  assert.equal(legacy.status, 200);
  await legacy.arrayBuffer();
  assert.equal(monthlyCharsUsed(app.db, user.id), 2);
  assert.equal((await speak(anchor)).status, 429);
  assert.equal(monthlyCharsUsed(app.db, user.id), 2);
  const usage = listTtsAttemptUsage(app.db, new URLSearchParams({ book_id: book.id, provider: 'mock' }));
  assert.equal(usage.summary.requests, 2);
  assert.ok(usage.attempts.every(({ account_id }) => account_id === 'test-mock'));
  assert.equal(usage.summary.chars, 2);
  assert.equal(usage.summary.by_status.succeeded.requests, 2);
});
