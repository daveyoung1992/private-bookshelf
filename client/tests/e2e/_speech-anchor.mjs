import assert from 'node:assert/strict';

export function readAnchoredSpeech(db, input) {
  assert.equal(Object.hasOwn(input, 'text'), false, 'private Reader must send a range instead of text');
  const version = db.prepare('SELECT content_version, content_hash FROM books WHERE id = ?').get(input.book_id);
  assert.ok(version);
  assert.equal(input.content_version, `v${version.content_version}:${version.content_hash}`);
  assert.ok(Number.isInteger(input.chapter_ordinal) && input.chapter_ordinal > 0);
  assert.ok(input.source === 'text' || input.source === 'heading');
  const chapter = db.prepare('SELECT title, text FROM chapters WHERE book_id = ? AND ordinal = ?')
    .get(input.book_id, input.chapter_ordinal);
  assert.ok(chapter);
  const published = input.source === 'heading' ? chapter.title : chapter.text;
  assert.ok(Number.isInteger(input.start) && Number.isInteger(input.end) &&
    input.start >= 0 && input.start < input.end && input.end <= published.length);
  return published.slice(input.start, input.end).trim();
}
