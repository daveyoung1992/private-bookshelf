import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { readingInputs } from '../src/analysis/ai-provider.ts';
import { dialogueTargets } from '../src/analysis/dialogue-cues.ts';
import { compileChapterPlan } from '../src/tts/reading-plan.ts';
import type { ExpressionRange } from '../src/tts/expression.ts';
import { getReadingHints, parseReading, readVerifiedHints, validateReading } from '../src/analysis/reading-hints.ts';

const chapter = { id: 'c', ordinal: 1, title: '曾牛', text: '曾牛曾经来过这里，望着眼前的重重迷雾。' };
const pronunciation = (quote: string, occurrence: number, pinyin: string[], replacement: string | null = null) =>
  ({ source: 'text', passage: 1, quote, occurrence, pinyin, replacement });

test('numbered dialogue tags distinguish identical lines without overriding labels from nearby words', () => {
  const chapter = { id: 'test', ordinal: 1, title: '桥', text: '小林低声道：“快走！”\n“快走！”他高声喊道。\n“好。”' };
  const [input] = readingInputs(chapter);
  const targets = dialogueTargets(input);
  assert.deepEqual(targets.map(t => [t.id, t.text]), [[1, '快走！'], [2, '快走！'], [3, '好。']]);
  const parsed = parseReading({ breaks: [], pronunciations: [], expressions: [
    { id: 1, tags: ['焦急', '呼喊'] }, { id: 2, tags: ['呼喊'] }, { id: 3, tags: ['自然'] },
    { id: 10, tags: ['低声'] }, { id: 3, tags: ['[shout]'] }, { id: 3, tags: ['快速', '慢速'] },
  ] }, chapter, input);
  assert.equal(parsed.diagnostics.rejected, 3);
  assert.deepEqual(parsed.expressions?.map(e => [e.start, e.expression]), [
    [targets[0].start, { delivery: 'shout', emotion: 'anxious' }], [targets[1].start, { delivery: 'shout' }],
  ]);
  const dialogue = targets.map(t => ({ ...t, characterId: 'lin' }));
  const { parts } = compileChapterPlan({ ...chapter, dialogue, expressions: parsed.expressions });
  assert.deepEqual(parts.filter(p => p.expression).map(p => [p.expressionOrigin, p.expression]), [
    ['ai', { delivery: 'shout', emotion: 'anxious' }], ['ai', { delivery: 'shout' }], ['default', { emotion: 'calm' }],
  ]);
  assert.deepEqual(parts.filter(p => p.expression).map(p => p.softenExclamations), [true, true, undefined]);
});

test('all expressive dialogue with exclamations is marked for synthesis-only softening', () => {
  const expressions: Array<Pick<ExpressionRange, 'expression' | 'origin'>> = [
    { expression: { emotion: 'calm' }, origin: 'ai' },
    { expression: { emotion: 'angry' }, origin: 'ai' },
    { expression: { delivery: 'shout' }, origin: 'ai' },
    { expression: { volume: 'soft' }, origin: 'manual' },
    { expression: {}, origin: 'manual' },
  ];
  for (const text of ['他大声喊道：“不送！”', 'She whispered, “Go!”', '彼は叫んだ。「行け！？」']) {
    const start = text.search(/[“「]/u);
    const title = '标题！';
    const input = { title, heading: true, text, dialogue: [{ start, end: text.length, characterId: 'a' }] };
    const { parts } = compileChapterPlan(input);
    assert.deepEqual(parts.map(p => p.expression), [undefined, undefined, { emotion: 'calm' }]);
    assert.deepEqual(parts.map(p => p.softenExclamations), [undefined, undefined, true]);
    for (const expression of expressions) {
      const explicit = compileChapterPlan({ ...input, expressions: [{ start, end: text.length, ...expression }] });
      const hasExpression = Object.keys(expression.expression).length > 0;
      assert.deepEqual(explicit.parts.map(p => p.softenExclamations), [undefined, undefined, hasExpression ? true : undefined]);
      assert.deepEqual(explicit.parts[2].expression, hasExpression ? expression.expression : undefined);
      assert.equal(explicit.parts[2].expressionOrigin, expression.origin);
      assert.deepEqual(explicit.parts.map(p => [p.source, p.start, p.end]), parts.map(p => [p.source, p.start, p.end]));
      assert.equal(text.slice(explicit.parts[2].start, explicit.parts[2].end), text.slice(start));
    }
    const unattributed = compileChapterPlan({ ...input, dialogue: [], expressions: [{ start, end: text.length, expression: { emotion: 'angry' } }] });
    assert.ok(unattributed.parts.every(p => !p.expression));
    assert.deepEqual(
      unattributed.parts.map(p => p.softenExclamations),
      unattributed.parts.map(p => p.source === 'text' && /[!！]/u.test(text.slice(p.start, p.end)) ? true : undefined),
    );
  }
  const narrationExclamation = compileChapterPlan({ title: '标题！', heading: true, text: '他猛地踹开木门！屋里空无一人。', dialogue: [] });
  assert.deepEqual(narrationExclamation.parts.map(p => p.expression), [undefined, undefined, undefined]);
  assert.deepEqual(narrationExclamation.parts.map(p => p.softenExclamations), [undefined, true, undefined]);
});

test('reading locates repeated quotations and keeps heading coordinates independent', () => {
  const [input] = readingInputs(chapter);
  const parsed = parseReading({ breaks: [{ source: 'text', passage: 1, quote: '来过这里，', occurrence: 1, kind: 'pause' }],
    pronunciations: [pronunciation('曾', 1, ['zeng1'], '增'), pronunciation('曾', 2, ['ceng2']),
      pronunciation('重重', 1, ['chong2', 'chong2']),
      { ...pronunciation('曾', 1, ['zeng1']), source: 'heading', passage: 0 }], expressions: [],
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
  const old = parseReading({ breaks: [], pronunciations: [] }, current, input);
  assert.equal(old.status, 'pending');
  assert.equal(old.expressions, undefined);
  const natural = parseReading({ breaks: [], pronunciations: [], expressions: [] }, current, input);
  assert.equal(natural.status, 'ready');
  assert.deepEqual(natural.expressions, []);
});

const anchor = (quote: string, passage = 1, occurrence = 1) => ({ source: 'text', passage, quote, occurrence });
const describe = (quote: string, expression: object, evidence: object[], passage = 1) => ({
  ...anchor(quote, passage), expression, evidence,
});
const expressionReading = (expressions: unknown[]) => ({ breaks: [], pronunciations: [], expressions });

test('expression ranges retain independent dimensions and the description before or after the spoken line', () => {
  const current = { ...chapter, text: '“灯灭了！”她压低声音，怕惊动门外的人。\n他凑近耳边悄声问：“暗号呢？”\n“快关门！”他急得跺脚，却不敢喊。\n“快关门！”他朝远处大喊。\n“不用！”她淡淡地答道。\n“好。”他说。' };
  const [input] = readingInputs(current);
  const parsed = parseReading(expressionReading([
    describe('灯灭了！', { volume: 'soft', delivery: 'restrained' }, [anchor('压低声音')]),
    describe('暗号呢？', { delivery: 'whisper' }, [anchor('凑近耳边悄声问')]),
    describe('快关门！', { volume: 'soft', delivery: 'shout', emotion: 'anxious', speed: 'fast' }, [anchor('急得跺脚，却不敢喊')]),
    { ...describe('快关门！', { volume: 'loud', delivery: 'shout' }, [anchor('朝远处大喊')]), occurrence: 2 },
    describe('不用！', { emotion: 'calm' }, [anchor('淡淡地答道')]),
  ]), current, input);
  assert.equal(parsed.status, 'ready');
  assert.deepEqual(parsed.expressions?.map((item) => [current.text.slice(item.start, item.end), item.expression,
    item.evidence?.map(({ start, end }) => current.text.slice(start, end))]), [
    ['灯灭了！', { volume: 'soft', delivery: 'restrained' }, ['压低声音']],
    ['暗号呢？', { delivery: 'whisper' }, ['凑近耳边悄声问']],
    ['快关门！', { volume: 'soft', speed: 'fast', emotion: 'anxious' }, ['急得跺脚，却不敢喊']],
    ['快关门！', { volume: 'loud', delivery: 'shout' }, ['朝远处大喊']],
    ['不用！', { emotion: 'calm' }, ['淡淡地答道']],
  ]);
  assert.ok(parsed.expressions?.every((item) => item.origin === 'ai'));
});

test('expressions own only their passage and verify evidence on both sides of a chunk boundary', () => {
  const after = { ...chapter, content_hash: 'after', text: `${'甲'.repeat(995)}“灯灭了！”她压低声音。${'乙'.repeat(200)}` };
  const [left, right] = readingInputs(after);
  assert.equal(left.passages.at(-1)?.after.startsWith('”她压低声音。'), true);
  const item = describe('灯灭了！', { volume: 'soft' }, [{ ...anchor('压低声音', 2), region: 'after' }], 2);
  const parsed = parseReading(expressionReading([item, describe('压低声音', { volume: 'loud' }, [anchor('灯灭了！', 2)], 2)]), after, left);
  assert.equal(parsed.diagnostics.rejected, 1);
  assert.deepEqual(parsed.expressions, [{ start: 996, end: 1000, expression: { volume: 'soft' },
    evidence: [{ start: 1002, end: 1006 }], origin: 'ai' }]);
  assert.deepEqual(readVerifiedHints(after, parsed).expressions, parsed.expressions);
  assert.deepEqual(parseReading(expressionReading([item]), after, right).expressions, []);
  const distant = { ...parsed, expressions: [{ ...parsed.expressions![0], evidence: [{ start: 1_150, end: 1_151 }] }] };
  assert.deepEqual(readVerifiedHints(after, distant).expressions, []);

  const before = { ...chapter, text: `${'甲'.repeat(995)}他悄声问？“暗号呢？”` };
  const [, next] = readingInputs(before);
  assert.ok(next.passages[0].before.endsWith('他悄声问？'));
  const whisper = parseReading(expressionReading([describe('暗号呢？', { delivery: 'whisper' },
    [{ ...anchor('悄声问', 3), region: 'before' }], 3)]), before, next);
  assert.equal(whisper.status, 'ready');
  assert.deepEqual(whisper.expressions?.[0].evidence, [{ start: 996, end: 999 }]);
});

test('expression parsing deduplicates evidence, drops ambiguous overlaps and rejects invalid anchors without losing reading marks', () => {
  const current = { ...chapter, text: '曾牛低声道：“快走吧！”他紧张地望着门。“等等！”他大喊。“😀é。”' };
  const [input] = readingInputs(current);
  const quiet = describe('快走吧！', { volume: 'soft', delivery: 'invented', instruction: 'shout' }, [anchor('低声道')]);
  const duplicate = describe('快走吧！', { emotion: 'anxious' }, [anchor('低声道'), anchor('紧张地望着门')]);
  const loud = describe('等等！', { delivery: 'shout' }, [anchor('大喊')]);
  const parsed = parseReading({ ...expressionReading([
    quiet, duplicate, loud, describe('等等', { speed: 'slow' }, [anchor('大喊')]),
    describe('e', { speed: 'slow' }, [anchor('大喊')]), describe('😀', { volume: 'unknown' }, [anchor('大喊')]),
    describe('😀', { volume: 'soft' }, [anchor('不存在')]),
    { ...quiet, source: 'heading', passage: 0 }, { ...loud, evidence: [] },
  ]), pronunciations: [pronunciation('曾', 1, ['zeng1'])] }, current, input);
  assert.equal(parsed.status, 'pending');
  assert.equal(parsed.pronunciations.length, 1);
  assert.equal(parsed.diagnostics.rejected, 5);
  assert.deepEqual(parsed.expressions?.map(({ expression, evidence }) => [expression,
    evidence?.map(({ start, end }) => current.text.slice(start, end))]), [
    [{ volume: 'soft', emotion: 'anxious' }, ['低声道', '紧张地望着门']],
  ]);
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
