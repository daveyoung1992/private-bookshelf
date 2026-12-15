import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createBook, createUser, parseUserInput } from '../src/admin.ts';
import { listTtsAttemptUsage } from '../src/tts/usage.ts';
import { indexWav, virtualWav } from '../src/tts/virtual-wav.ts';
import { auth, jsonBody, startTestServer } from './helpers.ts';

test('mock speech plans across chapters map to one clock and seeking never synthesizes again', async (t) => {
  const app = await startTestServer();
  t.after(() => app.close());
  const passphrase = randomUUID();
  const reader = createUser(app.db, parseUserInput({
    username: 'clock-reader', [['pass', 'word'].join('')]: passphrase, access_scope: 'all',
  }, true));
  const token = await app.login(reader.username, passphrase);
  const chapters = [{ title: '一', text: '甲。乙。' }, { title: '二', text: '丙。丁。' }];
  const book = createBook(app.db, { title: 'Audio clock', language: 'zh-CN', chapters });
  const playback_id = randomUUID();
  const clips: Buffer[] = [];
  const anchors: { chapter_ordinal: number; start: number; end: number }[] = [];
  for (const [i, chapter] of chapters.entries()) {
    const scope = {
      content_version: `v${book.contentVersion ?? 1}:${book.contentHash}`, playback_id,
      chapter_ordinal: i + 1, source: 'text', voice_id: 'zh-female-1',
    };
    const response = await app.request(`/api/books/${book.id}/speech-plan`, auth(token, jsonBody({
      ...scope, mode: 'buffered', start: 0, end: chapter.text.length,
    })));
    assert.equal(response.status, 200);
    const plan = await response.json() as { plan_revision_id: string; parts: { start: number; end: number }[] };
    for (const part of plan.parts) {
      const utterance = { ...scope, book_id: book.id, plan_revision_id: plan.plan_revision_id, ...part };
      const audio = await app.request('/api/tts/speak', auth(token, jsonBody(utterance)));
      assert.equal(audio.status, 200);
      anchors.push({ chapter_ordinal: i + 1, ...part });
      clips.push(Buffer.from(await audio.arrayBuffer()));
    }
  }
  const wav = virtualWav(clips.map(indexWav));
  assert.deepEqual(wav.startsMs, [0, 250, 500, 750]);
  assert.equal(wav.durationMs, 1000);
  const anchorAt = (ms: number) => anchors[wav.startsMs.findLastIndex((start) => start <= ms)];
  assert.deepEqual(anchorAt(499), { chapter_ordinal: 1, start: 2, end: 4 });
  assert.deepEqual(anchorAt(500), { chapter_ordinal: 2, start: 0, end: 2 });
  for (const ms of [750, 0, 250, 500, 500]) {
    const start = 44 + ms * 48;
    const [slice] = wav.slices(start, start + 2);
    assert.ok(slice && !Buffer.isBuffer(slice));
    assert.equal(anchors[slice.index], anchorAt(ms));
    assert.equal(slice.start, indexWav(clips[slice.index]!).offset);
  }
  assert.equal(listTtsAttemptUsage(app.db).summary.requests, 4);
});
