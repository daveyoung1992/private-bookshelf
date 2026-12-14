import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { readingInputs } from '../src/analysis/ai-provider.ts';
import { getReadingHints, parseReading, validateReading } from '../src/analysis/reading-hints.ts';

const chapter = { id: 'c', ordinal: 1, title: '曾牛', text: '曾牛曾经来过这里，望着眼前的重重迷雾。' };
const pronunciation = (quote: string, occurrence: number, pinyin: string[], replacement: string | null = null) =>
  ({ source: 'text', passage: 1, quote, occurrence, pinyin, replacement });

test('reading locates repeated quotations and keeps heading coordinates independent', () => {
  const [input] = readingInputs(chapter);
  const parsed = parseReading({ breaks: [{ source: 'text', passage: 1, quote: '来过这里，', occurrence: 1, kind: 'pause' }],
    pronunciations: [pronunciation('曾', 1, ['zeng1'], '增'), pronunciation('曾', 2, ['ceng2']),
      pronunciation('重重', 1, ['chong2', 'chong2']),
      { ...pronunciation('曾', 1, ['zeng1']), source: 'heading', passage: 0 }],
  }, chapter, input);
  assert.equal(parsed.status, 'ready');
  assert.equal(parsed.diagnostics.unverifiedReplacements, 1);
  assert.deepEqual(parsed.pronunciations.map(({ source, start, end, replacement }) => [source, start, end, replacement]),
    [['text', 0, 1, null], ['text', 2, 3, null], ['text', 14, 16, null], ['heading', 0, 1, null]]);
  assert.equal(parsed.breaks[0].offset, 9);
});

test('quote occurrences can overlap and span only the explicitly supplied tail', () => {
  const current = { ...chapter, text: `${'甲'.repeat(498)}重重重${'😀'.repeat(85)}曾` };
  const [input] = readingInputs(current);
  assert.equal(input.passages[0].after, `重${'😀'.repeat(79)}`);
  assert.equal(input.passages[0].after.isWellFormed(), true);
  assert.equal([...input.passages[1].before].length, 80);
  const parsed = parseReading({ breaks: [{ source: 'text', passage: 1, kind: 'pause', occurrence: 2, quote: '重重' }],
    pronunciations: [pronunciation('重重', 2, ['chong2', 'chong2']), pronunciation('重重', 3, ['chong2', 'chong2']),
      pronunciation('曾', 1, ['ceng2'])],
  }, current, input);
  assert.equal(parsed.status, 'pending');
  assert.equal(parsed.diagnostics.rejected, 3);
  assert.deepEqual(parsed.pronunciations.map(({ start, end }) => [start, end]), [[499, 501]]);
});

test('rejects detached combining marks, normalized quotes, and unpunctuated sentence breaks', () => {
  const current = { ...chapter, text: '😀e\u0301，曾经来过这里。' };
  const [input] = readingInputs(current);
  const pause = (quote: string, kind = 'pause') => ({ source: 'text', passage: 1, quote, occurrence: 1, kind });
  const parsed = parseReading({ breaks: [pause('e'), pause('\u0301，'), pause('é，'), pause('来过这里', 'sentence'),
    pause('来过这里。', 'sentence')], pronunciations: [] }, current, input);
  assert.deepEqual(parsed.breaks.map(({ offset }) => offset), [current.text.length]);
  assert.equal(parsed.diagnostics.rejected, 4);
  assert.equal(parseReading(undefined, current, input).diagnostics.missing, 1);
  assert.equal(parseReading({ breaks: [] }, current, input).diagnostics.invalid, 1);
  assert.equal(parseReading({ breaks: [], pronunciations: [] }, current, input).status, 'ready');
});

test('reviewed markings require known readings, tone and safe per-character substitution', () => {
  assert.ok(validateReading('曾', ['zeng1'], '增'));
  assert.ok(validateReading('曾', ['ceng2'], '层'));
  assert.ok(validateReading('吕', ['lü3'], '旅'));
  assert.ok(validateReading('们', ['men5'], null));
  assert.ok(validateReading('曾牛', ['zeng1', 'niu2'], '增牛'));
  for (const [original, pinyin, replacement] of [
    ['曾', ['ceng2'], '增'], ['曾', ['ceng2'], '重'], ['解', ['xie4'], '藛'], ['重', ['chong2'], '眾'],
    ['曾', ['zeng1'], '曾\u0000'], ['曾', ['zeng1'], '<曾>'], ['增', ['zeng1'], '曾'],
    ['曾', ['zeng6'], null], ['曾', ['Zeng1'], null], ['曾', ['zeng1\n'], null], ['𠮷', ['ji2'], null],
    ['曾牛', ['zeng1'], null], ['😀', ['zeng1'], null],
  ] as const) assert.equal(validateReading(original, [...pinyin], replacement), false);
});

test('hint reads are safe before the AI tables are constructed', () => {
  using db = new DatabaseSync(':memory:');
  assert.deepEqual(getReadingHints(db, 'book', 1, null), { breaks: [], pronunciations: [], status: 'missing' });
});
