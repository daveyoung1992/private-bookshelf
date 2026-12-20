import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compileChapterPlan } from '../src/tts/reading-plan.ts';
import { buildSineWav } from '../src/tts/wav.ts';
import { ReadingDrafts } from '../src/tts/reading-drafts.ts';
import { DatabaseSync } from 'node:sqlite';
import { indexWav, virtualWav } from '../src/tts/virtual-wav.ts';

test('V5 停顿规则持久化在草稿并支持恢复默认', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE books (id TEXT PRIMARY KEY, content_version INTEGER, content_hash TEXT);
    CREATE TABLE chapters (id TEXT PRIMARY KEY, book_id TEXT, ordinal INTEGER, title TEXT, text TEXT, content_hash TEXT);
    CREATE TABLE reading_files (book_id TEXT PRIMARY KEY, original_hash TEXT NOT NULL, content_hash TEXT NOT NULL);
    INSERT INTO books VALUES ('book', 1, 'v1');
    INSERT INTO chapters VALUES ('chapter', 'book', 1, '夜行', '长街尽头钟声响起。', 'c1');`);
  const drafts = new ReadingDrafts(db);
  const operation = { op: 'set', scope: 'pause', apply_to: 'occurrence', chapter_ordinal: 1, source: 'text',
    start: 0, end: 2, original: '长街', pause_after_ms: 600 };
  const first = drafts.save('book', 'admin', null, [operation]);
  assert.deepEqual(drafts.input('book', 1, null, first.draft_id).pauses, [{ source: 'text', start: 0, end: 2,
    original: '长街', apply_to: 'occurrence', pause_after_ms: 600 }]);
  const second = drafts.save('book', 'admin', first.draft_id, [{ ...operation, op: 'remove', pause_after_ms: undefined }]);
  assert.deepEqual(drafts.input('book', 1, null, second.draft_id).pauses ?? [], []);
  db.close();
});

test('V5 停顿规则在计划中形成独立的时间轴字段，不改原文边界', () => {
  const text = '长街尽头钟声响起。';
  const plan = compileChapterPlan({
    title: '夜行', text, pauses: [{ source: 'text', start: 0, end: 2, original: '长街',
      apply_to: 'occurrence', pause_after_ms: 600 }],
  });
  assert.deepEqual(plan.parts.map(part => [text.slice(part.start, part.end), part.pause_after_ms]),
    [['长街', 600], ['尽头钟声响起。', undefined]]);
});

test('V5 不断开会保留同一语音请求，只有明确的停顿才增加播放静音', () => {
  const text = '长街尽头。';
  const natural = compileChapterPlan({ title: '夜行', text });
  const joined = compileChapterPlan({ title: '夜行', text, pauses: [{ source: 'text', start: 0, end: 2,
    original: '长街', apply_to: 'occurrence', pause_after_ms: 0 }] });
  assert.equal(joined.parts.length, natural.parts.length);

  const audio = buildSineWav({ sampleRate: 24_000, durationMs: 10, frequencyHz: 440 });
  const source = indexWav(audio);
  const withPause = virtualWav([{ ...source, pause_after_ms: 600 }]);
  assert.equal(withPause.durationMs, 610);
  assert.equal(withPause.byteLength, audio.length - 44 + 600 * 48 + 44);
});
