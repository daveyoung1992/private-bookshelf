import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { parseEpub } from '../src/epub-document.ts';
import { writeEpubZip } from '../src/epub-zip.ts';
import { readerEpub } from '../src/reader-epub.ts';
import { saveReadingFile } from '../src/reading-files.ts';
import { compileChapterPlan, hasGeneratedHeading, pageParts, resolveExactPart } from '../src/tts/reading-plan.ts';
import type { ExpressionRange } from '../src/tts/expression.ts';
import type { ReadingPart } from '../src/tts/reading-plan.ts';

const sentence = '我看到你说的那个广告牌了。';
const audible = /[\p{L}\p{N}\p{S}]/u;
const slices = (text: string, parts: ReadingPart[]) => parts.map(({ start, end }) => text.slice(start, end));
const textRange = (start: number, end: number) => ({ source: 'text' as const, start, end });

function assertCoverage(text: string, parts: ReadingPart[], limit = 240) {
  const boundaries = new Set([text.length, ...Array.from(new Intl.Segmenter().segment(text), ({ index }) => index)]);
  let cursor = 0;
  for (const part of parts) {
    assert.equal(part.source, 'text');
    assert.ok(part.start >= cursor && part.end > part.start && part.end <= text.length);
    assert.ok(boundaries.has(part.start) && boundaries.has(part.end));
    assert.doesNotMatch(text.slice(cursor, part.start), audible);
    const spoken = text.slice(part.start, part.end);
    assert.match(spoken, audible);
    assert.ok([...spoken].length <= limit);
    cursor = part.end;
  }
  assert.doesNotMatch(text.slice(cursor), audible);
}

test('a stable vendor size constraint proposes safe local splits without changing neighboring clips', () => {
  const text = '相声。曾牛走了，他走远了。天亮了。';
  const fits = (_part: ReadingPart, value: string) => [...value].length <= 5;
  const plan = compileChapterPlan({ title: '', text, fits, protected_ranges: [textRange(3, 5)] });
  assert.deepEqual(slices(text, plan.parts), ['相声。', '曾牛走了，', '他走远了。', '天亮了。']);
  assertCoverage(text, plan.parts, 5);
  assert.throws(
    () => compileChapterPlan({ title: '', text: '相声', fits: () => false, protected_ranges: [textRange(0, 2)] }),
    { code: 'unsplittable' },
  );
});

test('B2 resolves context-dependent tones without applying a character-wide substitution', () => {
  const text = '两人相遇后去听相声。首相声明。不甚了了。他终于了了心愿。他走了。重重迷雾中，他重重地摔了一跤。';
  const start = text.indexOf('相声');
  const plan = compileChapterPlan({
    title: '',
    text,
    language: 'zh-CN',
    pronunciations: [
      { source: 'text', start, end: start + 1, original: '相', pinyin: ['xiang1'], replacement: null, origin: 'ai' },
    ],
  });
  assert.deepEqual(
    plan.parts.flatMap((p) => p.pronunciations.map((m) => [m.original, m.pinyin.join(' ')])),
    [
      ['相', 'xiang1'],
      ['相', 'xiang4'],
      ['了了', 'liao3 liao3'],
      ['了了', 'liao3 le5'],
      ['了', 'le5'],
      ['重重', 'chong2 chong2'],
      ['重重', 'zhong4 zhong4'],
    ],
  );
  assertCoverage(text, plan.parts);
});

test('A1 keeps the short sentence intact regardless of earlier provider limits', () => {
  for (const n of [0, 234, 235, 236, 475]) {
    const text = (n ? '甲'.repeat(n - 1) + '。' : '') + sentence;
    const { parts } = compileChapterPlan({ title: '', text, language: 'zh' });
    assertCoverage(text, parts);
    const short = parts.filter((part) => part.end > n);
    assert.deepEqual(short, [{ ...textRange(n, n + 13), sentence_start: n, character_id: null, pronunciations: [] }]);
  }
});

test('A1 pages final parts without slicing the sentence across the UTF-16 window', () => {
  const prefix = '𠀀'.repeat(8189) + '。';
  const text = prefix + sentence;
  const plan = compileChapterPlan({ title: '', text, language: 'zh' });
  assertCoverage(text, plan.parts);
  const page = pageParts(plan, textRange(0, text.length));
  assert.equal(page.parts.length, 35);
  assert.equal(page.next_offset, 16379);
  const next = pageParts(plan, textRange(page.next_offset!, text.length));
  assert.deepEqual(
    next.parts.map(({ start, end }) => [start, end]),
    [[16379, 16392]],
  );
  assert.equal(next.next_offset, null);
  assert.equal(resolveExactPart(plan, textRange(16379, 16384)), undefined);
  assert.equal(resolveExactPart(plan, textRange(16379, 16392)), next.parts[0]);
});

test('A1 returns 64 complete parts and resumes at the next part', () => {
  const text = '甲。'.repeat(65);
  const plan = compileChapterPlan({ title: '', text });
  const first = pageParts(plan, textRange(0, text.length));
  assert.equal(first.parts.length, 64);
  assert.equal(first.next_offset, 128);
  const second = pageParts(plan, textRange(first.next_offset!, text.length));
  assert.deepEqual(second.parts, plan.parts.slice(64));
  assert.equal(second.next_offset, null);
  assert.throws(() => pageParts(plan, textRange(0, Number.MAX_SAFE_INTEGER + 1)), { code: 'invalid_anchor' });
});

test('A2 counts code points but never cuts a supplementary character, emoji or combining sequence', () => {
  for (const [text, count] of [
    ['𠀀'.repeat(121), 1],
    ['甲'.repeat(240), 1],
    ['甲'.repeat(241), 2],
  ] as const) {
    const plan = compileChapterPlan({ title: '', text });
    assert.equal(plan.parts.length, count);
    assertCoverage(text, plan.parts);
  }
  const text = '甲'.repeat(239) + '👩🏽‍🚀' + 'e\u0301' + '乙';
  const plan = compileChapterPlan({ title: '', text, dialogue: [{ start: 240, end: 242, characterId: 'bad' }] });
  assertCoverage(text, plan.parts);
  assert.deepEqual(slices(text, plan.parts), ['甲'.repeat(239), '👩🏽‍🚀e\u0301乙']);
  assert.equal(plan.parts[1].sentence_start, 0);
  assert.equal(plan.parts[1].character_id, null);
  assert.ok(plan.diagnostics.some((item) => (item as { code: string }).code === 'invalid_dialogue'));
  assert.throws(() => compileChapterPlan({ title: '', text: '👩🏽‍🚀', limit: 3 }), { code: 'unsplittable' });
});

test('A2 keeps hard lines, abbreviations and closing nested quotes in their sentences', () => {
  const text = '  Dr. Smith arrived. Next, he left.\r\n“她说：‘好！’”然后离开。\n\n末行';
  const plan = compileChapterPlan({ title: '', text, language: 'bad_locale!' });
  assertCoverage(text, plan.parts);
  assert.deepEqual(slices(text, plan.parts), [
    'Dr. Smith arrived.',
    'Next, he left.',
    '“她说：‘好！’”',
    '然后离开。',
    '末行',
  ]);
  assert.deepEqual(
    plan.parts.map((part) => part.sentence_start),
    plan.parts.map((part) => part.start),
  );
});

test('A2 merges same-role spans and reads uncovered and conflicting sections as narrator', () => {
  const text = '“甲甲甲甲乙乙乙”旁白。';
  const plan = compileChapterPlan({
    title: '',
    text,
    dialogue: [
      { start: 0, end: 3, characterId: 'a' },
      { start: 3, end: 6, characterId: 'a' },
      { start: 5, end: 9, characterId: 'b' },
    ],
  });
  assertCoverage(text, plan.parts);
  assert.deepEqual(slices(text, plan.parts), ['“甲甲甲甲', '乙', '乙乙”', '旁白。']);
  assert.deepEqual(
    plan.parts.map((part) => part.character_id),
    ['a', null, 'b', null],
  );
  assert.deepEqual(
    plan.parts.map((part) => part.sentence_start),
    [0, 0, 0, 0],
  );
});

test('A2 keeps short pauses optional and ranks long break points before forced splits', () => {
  const text = '甲甲；乙乙，丙丙丁丁戊戊己己';
  const breaks = [{ source: 'text', offset: 8, kind: 'sentence' }] as const;
  assert.deepEqual(slices(text, compileChapterPlan({ title: '', text, breaks: [...breaks] }).parts), [text]);
  const plan = compileChapterPlan({ title: '', text, breaks: [...breaks], limit: 9 });
  assert.deepEqual(slices(text, plan.parts), ['甲甲；', '乙乙，', '丙丙丁丁戊戊己己']);
  assertCoverage(text, plan.parts, 9);
  const unpunctuated = '甲乙丙丁戊己庚辛';
  const withPause = compileChapterPlan({
    title: '',
    text: unpunctuated,
    limit: 5,
    breaks: [...breaks].map((item) => ({ ...item, offset: 3 })),
  });
  assert.deepEqual(slices(unpunctuated, withPause.parts), ['甲乙丙', '丁戊己庚辛']);
  assert.deepEqual(withPause.diagnostics, []);
});

const pronunciation = (
  source: 'heading' | 'text',
  start: number,
  original: string,
  pinyin: string[],
  origin?: string,
  replacement: string | null = null,
) => ({ source, start, end: start + original.length, original, pinyin, origin, replacement });

const soft = { volume: 'soft' } as const;
const shout = { delivery: 'shout' } as const;
const line = (start: number, end: number, characterId: string | null = 'a') => ({ start, end, characterId });

test('dialogue expression preserves UTF-16 evidence before and after speech, never on the heading or narrator', () => {
  const text = '𠀀悄声问：“暗号呢？”“灯灭了！”她压低声音。';
  const question = text.indexOf('“');
  const answer = text.indexOf('“灯');
  const after = text.indexOf('她');
  const beforeEvidence = { start: 2, end: 5 };
  const afterEvidence = { start: after + 1, end: after + 5 };
  const { parts } = compileChapterPlan({
    title: text,
    heading: true,
    text,
    dialogue: [line(question, answer), line(answer, after, 'b')],
    expressions: [
      { start: 0, end: question, expression: shout },
      { start: question + 1, end: answer - 1, expression: { delivery: 'whisper' }, evidence: [beforeEvidence] },
      {
        start: answer + 1,
        end: after - 1,
        expression: { volume: 'soft', delivery: 'shout' },
        evidence: [afterEvidence, { start: 1, end: 2 }, afterEvidence, { start: 0, end: text.length + 1 }],
      },
      { start: after, end: text.length, expression: shout },
    ],
  });
  const body = parts.filter((p) => p.source === 'text');
  assertCoverage(text, body);
  assert.deepEqual(slices(text, body), ['𠀀悄声问：', '“暗号呢？”', '“灯灭了！”', '她压低声音。']);
  assert.deepEqual(
    body.map((p) => p.character_id),
    [null, 'a', 'b', null],
  );
  assert.deepEqual(
    body.map((p) => p.expression),
    [undefined, { delivery: 'whisper' }, soft, undefined],
  );
  assert.deepEqual(
    body.map((p) => p.expressionEvidence),
    [undefined, [beforeEvidence], [afterEvidence], undefined],
  );
  for (const part of parts) {
    if (part.character_id) assert.equal(part.expressionOrigin, 'ai');
    else assert.ok(!('expression' in part || 'expressionEvidence' in part || 'expressionOrigin' in part));
  }
});

test('dialogue expression tolerates quotes on either range and keeps punctuation with adjacent same-role lines', () => {
  for (const [left, right] of [
    ['“', '”'],
    ['「『', '』」'],
    ['"', '"'],
    ['“ ', ' ”'],
    ['“……', '”'],
  ]) {
    const text = `${left}别动${right}${left}快走${right}`;
    const mid = text.length / 2;
    const inner = [line(left.length, mid - right.length), line(mid + left.length, text.length - right.length)];
    const outer = [line(0, mid), line(mid, text.length)];
    for (const [dialogue, ranges] of [
      [outer, inner],
      [inner, outer],
    ]) {
      const plan = compileChapterPlan({
        title: '',
        text,
        dialogue,
        expressions: ranges.map(({ start, end }, i) => ({ start, end, expression: i ? shout : soft })),
      });
      assertCoverage(text, plan.parts);
      assert.deepEqual(
        slices(text, plan.parts),
        dialogue.map(({ start, end }) => text.slice(start, end)),
      );
      assert.deepEqual(
        plan.parts.map((p) => p.expression),
        [soft, shout],
      );
    }
  }
  const text = '“灯灭了！”';
  const { parts } = compileChapterPlan({
    title: '',
    text,
    dialogue: [line(0, text.length)],
    expressions: [{ start: 1, end: 4, expression: soft }],
  });
  assert.deepEqual(slices(text, parts), [text]);
  assert.deepEqual(parts[0].expression, soft);
});

test('dialogue expression rejects a whole range crossing speakers, narration, unknown or conflicting attribution', () => {
  const text = '甲乙丙丁戊己';
  for (const dialogue of [
    [],
    [line(0, 6, null)],
    [line(0, 3), line(3, 6, 'b')],
    [line(0, 2), line(4, 6)],
    [line(0, 6), line(2, 4, 'b')],
    [line(0, 6), line(2, 4, null)],
  ]) {
    const input = { title: '', text, dialogue };
    const expressions: ExpressionRange[] = [
      { start: 0, end: 6, expression: soft },
      { start: 1, end: 5, expression: shout, origin: 'manual' },
      { start: 2, end: 4, expression: soft },
    ];
    assert.deepEqual(compileChapterPlan({ ...input, expressions }), compileChapterPlan(input));
  }
});

test('manual overrides, explicit clears and equal-priority conflicts are local and order independent', () => {
  const text = '甲乙丙丁戊己庚辛壬癸';
  const evidence = [{ start: 0, end: 1 }];
  const expressions: ExpressionRange[] = [
    { start: 0, end: 9, expression: soft, evidence },
    { start: 1, end: 4, expression: shout, origin: 'ai' },
    { start: 2, end: 5, expression: { speed: 'slow' }, origin: 'manual' },
    { start: 6, end: 7, expression: {}, origin: 'manual' },
    { start: 7, end: 8, expression: { volume: 'invalid' } as never, origin: 'manual' },
    { start: 8, end: 9, expression: {} },
  ];
  const input = { title: '', text, dialogue: [line(0, 10)] };
  const plan = compileChapterPlan({ ...input, expressions });
  assert.deepEqual(compileChapterPlan({ ...input, expressions: [...expressions].reverse() }), plan);
  assertCoverage(text, plan.parts);
  assert.deepEqual(slices(text, plan.parts), ['甲', '乙', '丙丁戊', '己', '庚', '辛壬', '癸']);
  assert.deepEqual(
    plan.parts.map((p) => p.expression),
    [soft, { emotion: 'calm' }, { speed: 'slow' }, soft, undefined, soft, { emotion: 'calm' }],
  );
  assert.equal(plan.parts[2].expressionOrigin, 'manual');
  for (const part of plan.parts) {
    assert.deepEqual(part.expressionEvidence, part.expression?.volume === 'soft' ? evidence : undefined);
    assert.equal(part.sentence_start, 0);
  }
});

test('manual natural keeps its exact editable range between unmarked lines and restores AI on removal', () => {
  const text = '“等我”“别动”“再走”';
  const input = { title: '', text, dialogue: [line(0, 4), line(4, 8), line(8, 12)] };
  const ai: ExpressionRange = { start: 5, end: 7, expression: soft, evidence: [{ start: 1, end: 3 }] };
  const clear: ExpressionRange = { start: 4, end: 8, expression: {}, origin: 'manual' };
  for (const expressions of [[clear], [ai, clear], [clear, ai]]) {
    const plan = compileChapterPlan({ ...input, expressions });
    assert.deepEqual(slices(text, plan.parts), ['“等我”', '“别动”', '“再走”']);
    assert.deepEqual(
      plan.parts.map((p) => p.expressionOrigin),
      ['default', 'manual', 'default'],
    );
    const edited = resolveExactPart(plan, textRange(clear.start, clear.end))!;
    assert.equal(edited.expression, undefined);
    assert.equal(edited.expressionEvidence, undefined);
    assert.equal(edited.sentence_start, 0);
  }
  const restored = compileChapterPlan({ ...input, expressions: [ai] });
  const part = resolveExactPart(restored, textRange(clear.start, clear.end))!;
  assert.equal(part.expressionOrigin, 'ai');
  assert.deepEqual(part.expression, soft);
  assert.deepEqual(part.expressionEvidence, ai.evidence);
});

test('manual edits stay independently removable when the adjacent AI value sounds identical', () => {
  const text = '甲乙丙丁戊己';
  const evidence = [{ start: 1, end: 2 }];
  const { parts } = compileChapterPlan({
    title: '',
    text,
    dialogue: [line(0, 6)],
    expressions: [
      { start: 0, end: 6, expression: soft, evidence },
      { start: 2, end: 4, expression: soft, origin: 'manual' },
    ],
  });
  assert.deepEqual(slices(text, parts), ['甲乙', '丙丁', '戊己']);
  assert.deepEqual(
    parts.map((p) => p.expressionOrigin),
    ['ai', 'manual', 'ai'],
  );
  assert.deepEqual(
    parts.map((p) => p.expressionEvidence),
    [evidence, undefined, evidence],
  );
});

test('compatible expressions merge without moving sentence, role or evidence boundaries', () => {
  const text = '甲乙丙丁。戊己庚辛';
  const first = { start: 0, end: 1 };
  const second = { start: 2, end: 3 };
  const third = { start: 5, end: 6 };
  const { parts } = compileChapterPlan({
    title: '',
    text,
    dialogue: [line(0, 2), line(2, 7), line(7, 9, 'b')],
    expressions: [
      { start: 2, end: 5, expression: soft, evidence: [second] },
      { start: 0, end: 2, expression: { ...soft, emotion: 'neutral' }, evidence: [first] },
      { start: 1, end: 3, expression: soft, evidence: [second, first] },
      { start: 5, end: 7, expression: soft, evidence: [third] },
      { start: 7, end: 9, expression: soft },
    ],
  });
  assert.deepEqual(slices(text, parts), ['甲乙丙丁。', '戊己', '庚辛']);
  assert.deepEqual(
    parts.map((p) => p.expressionEvidence),
    [[first, second], [third], undefined],
  );
  assert.deepEqual(
    parts.map((p) => p.sentence_start),
    [0, 5, 5],
  );
  assert.deepEqual(
    parts.map((p) => p.character_id),
    ['a', 'a', 'b'],
  );
  assert.ok(parts.every((p) => p.expression?.volume === 'soft'));
});

test('invalid expression edges never split a grapheme, displace a pronunciation or break a protected name', () => {
  const text = '甲𠀀👩🏽‍🚀e\u0301曾牛张三丰乙';
  const name = text.indexOf('曾');
  const mark = pronunciation('text', name, '曾牛', ['zeng1', 'niu2'], 'manual');
  const input = {
    title: '',
    text,
    dialogue: [line(0, text.length)],
    pronunciations: [mark],
    protected_ranges: [textRange(name + 2, name + 5)],
  };
  const baseline = compileChapterPlan(input);
  assert.deepEqual(baseline.parts[0].pronunciations, [mark]);
  for (const edge of [-1, 0.5, 2, 5, name - 1, name + 1, name + 3, text.length + 1]) {
    const expressions = [
      { start: 0, end: edge, expression: soft },
      { start: edge, end: text.length, expression: shout },
    ];
    const actual = compileChapterPlan({ ...input, expressions });
    assert.deepEqual(actual.parts, baseline.parts);
    if (edge === name + 1 || edge === name + 3) {
      assert.ok(actual.diagnostics.some(d => d.code === 'expression_boundary_conflict'));
    } else assert.deepEqual(actual.diagnostics, baseline.diagnostics);
  }
  const expressions = [{ start: name, end: name + 5, expression: soft }];
  const { parts } = compileChapterPlan({ ...input, expressions });
  assertCoverage(text, parts);
  assert.deepEqual(slices(text, parts), [text.slice(0, name), '曾牛张三丰', '乙']);
  assert.deepEqual(parts[1].pronunciations, [mark]);
  assert.deepEqual(parts[1].expression, soft);
});

test('long dialogue inherits expression through code-point and fits splits, then resets before the next clip', () => {
  const text = '前文。' + '甲'.repeat(238) + '𠀀曾牛乙，' + '丙'.repeat(260) + '尾声。';
  const start = 3;
  const end = text.indexOf('尾声');
  const evidence = [{ start: end, end: end + 2 }];
  const mark = pronunciation('text', text.indexOf('曾'), '曾牛', ['zeng1', 'niu2'], 'manual');
  const input = {
    title: '',
    text,
    dialogue: [line(start, text.length)],
    pronunciations: [mark],
    expressions: [{ start, end, expression: soft, evidence }],
  };
  let rejected = 0;
  const plan = compileChapterPlan({
    ...input,
    fits(part, value) {
      assert.equal(value, text.slice(part.start, part.end));
      if (part.start < start || part.start >= end) {
        assert.deepEqual(part.expression, part.start < start ? undefined : { emotion: 'calm' });
        return true;
      }
      assert.ok(part.end <= end);
      assert.deepEqual(part.expression, soft);
      assert.equal(part.expressionOrigin, 'ai');
      assert.deepEqual(part.expressionEvidence, evidence);
      assert.ok(part.end !== mark.end - 1 && part.start !== mark.start + 1);
      if ([...value].length <= 100) return true;
      rejected++;
      return false;
    },
  });
  assert.ok(rejected > 0);
  assertCoverage(text, plan.parts, 100);
  assert.deepEqual(
    plan.parts.flatMap((p) => p.pronunciations),
    [mark],
  );
  assert.equal(plan.parts.at(-1)!.start, end);
  for (const part of plan.parts.slice(1, -1)) {
    assert.equal(part.sentence_start, start);
    assert.deepEqual(part.expression, soft);
    assert.deepEqual(part.expressionEvidence, evidence);
    assert.equal(resolveExactPart(plan, part), part);
  }
  assert.deepEqual(pageParts(plan, textRange(start, end)).parts, plan.parts.slice(1, -1));
  assert.throws(() => compileChapterPlan({ ...input, fits: (p) => !p.pronunciations.length }), {
    code: 'unsplittable',
  });
});

test('A2/A3 keeps positional annotations independent and rejects unsafe substitutions', () => {
  const text = '曾牛曾经来过这里，望着眼前的重重迷雾。';
  const plan = compileChapterPlan({
    title: '曾',
    heading: true,
    text,
    pronunciations: [
      pronunciation('heading', 0, '曾', ['ceng2']),
      pronunciation('text', 0, '曾', ['zeng1'], 'manual', '增'),
      pronunciation('text', 2, '曾', ['ceng2'], 'ai', '增'),
      pronunciation('text', 14, '重重', ['chong2', 'chong2']),
      pronunciation('text', 14, '重重', ['<phoneme>', 'chong2']),
      pronunciation('text', 1, '曾', ['zeng1']),
    ],
    breaks: [{ source: 'text', offset: 9, kind: 'pause' }],
  });
  assert.deepEqual(
    plan.parts.map(({ source, start, end }) => [source, start, end]),
    [
      ['heading', 0, 1],
      ['text', 0, 19],
    ],
  );
  assert.deepEqual(
    plan.parts[0].pronunciations.map(({ pinyin }) => pinyin),
    [['ceng2']],
  );
  assert.deepEqual(
    plan.parts[1].pronunciations.map(({ start, pinyin, replacement }) => [start, pinyin, replacement]),
    [
      [0, ['zeng1'], '增'],
      [2, ['ceng2'], null],
      [14, ['chong2', 'chong2'], '崇崇'],
    ],
  );
  assert.equal(plan.parts[1].pronunciations[2].origin, 'dictionary');
  assert.equal(pageParts(plan, textRange(0, 19)).parts[0], plan.parts[1]);
  assert.equal(resolveExactPart(plan, { source: 'heading', start: 0, end: 1 }), plan.parts[0]);
});

test('A2 prefers reviewed annotations and leaves equally specific conflicts unchanged', () => {
  const text = '曾牛曾经。';
  const manual = pronunciation('text', 0, '曾', ['zeng1'], 'manual');
  const plan = compileChapterPlan({
    title: '',
    text,
    pronunciations: [
      pronunciation('text', 0, '曾牛', ['ceng2', 'niu2'], 'dictionary'),
      manual,
      pronunciation('text', 2, '曾', ['ceng2'], 'ai'),
      pronunciation('text', 2, '曾', ['zeng1'], 'ai'),
    ],
  });
  assert.deepEqual(plan.parts[0].pronunciations, [manual]);
  assert.equal(plan.diagnostics.filter((item) => item.code === 'pronunciation_conflict').length, 2);
});

test('A2 protects marks at fallback and reports marks that cross hard boundaries', () => {
  const text = '甲甲重重乙乙';
  const mark = pronunciation('text', 2, '重重', ['chong2', 'chong2']);
  const plan = compileChapterPlan({ title: '', text, limit: 3, pronunciations: [mark] });
  assertCoverage(text, plan.parts, 3);
  assert.deepEqual(slices(text, plan.parts), ['甲甲', '重重乙', '乙']);
  assert.deepEqual(
    plan.parts.flatMap((part) => part.pronunciations),
    [mark],
  );
  assert.ok(plan.diagnostics.some((item) => (item as { code: string }).code === 'forced_break'));
  const crossed = compileChapterPlan({
    title: '',
    text,
    pronunciations: [mark],
    dialogue: [
      { start: 0, end: 3, characterId: 'a' },
      { start: 3, end: text.length, characterId: 'b' },
    ],
  });
  assert.deepEqual(
    crossed.parts.flatMap((part) => part.pronunciations),
    [],
  );
  assert.ok(crossed.diagnostics.some((item) => (item as { code: string }).code === 'pronunciation_boundary_conflict'));
  const long = '重'.repeat(241);
  assert.throws(
    () =>
      compileChapterPlan({
        title: '',
        text: long,
        pronunciations: [pronunciation('text', 0, long, Array(241).fill('chong2'), 'confirmed')],
      }),
    { code: 'unsplittable' },
  );
});

test('A2 protects dictionary names without annotations or forced hint breaks', () => {
  const text = '甲甲，张三丰看山。';
  const plan = compileChapterPlan({
    title: '',
    text,
    limit: 5,
    protected_ranges: [textRange(3, 6)],
    breaks: [{ source: 'text', offset: 4, kind: 'sentence' }],
  });
  assertCoverage(text, plan.parts, 5);
  assert.deepEqual(slices(text, plan.parts), ['甲甲，', '张三丰看', '山。']);
  assert.deepEqual(
    plan.parts.flatMap((part) => part.pronunciations),
    [],
  );
  assert.throws(() => compileChapterPlan({ title: '', text, limit: 2, protected_ranges: [textRange(3, 6)] }), {
    code: 'unsplittable',
  });
  assert.throws(
    () =>
      compileChapterPlan({
        title: '',
        text,
        protected_ranges: [textRange(3, 6)],
        dialogue: [{ start: 4, end: 6, characterId: 'a' }],
      }),
    { code: 'unsplittable' },
  );
  assert.throws(() => compileChapterPlan({ title: '', text: '甲𠀀乙', protected_ranges: [textRange(2, 4)] }), {
    code: 'invalid_anchor',
  });
});

test('A2 leaves a new opening quote with its sentence and keeps closing punctuation in its role', () => {
  const text = '甲。‘乙。’“丙。”';
  const plan = compileChapterPlan({
    title: '',
    text,
    language: 'zh',
    dialogue: [
      { start: 2, end: 6, characterId: 'a' },
      { start: 6, end: text.length, characterId: 'b' },
    ],
  });
  assertCoverage(text, plan.parts);
  assert.deepEqual(slices(text, plan.parts), ['甲。', '‘乙。’', '“丙。”']);
  assert.deepEqual(
    plan.parts.map((part) => part.character_id),
    [null, 'a', 'b'],
  );
});

const book = { id: 'book', title: '书名', author: '', language: 'zh', updatedAt: '2025-01-01T00:00:00Z' };
const testChapters = [{ ordinal: 1, title: '章名。', text: '正文第一句。\r\n 正文第二句。' }];

function layoutDatabase(t: { after: (fn: () => void) => void }) {
  const directory = mkdtempSync(join(tmpdir(), 'pbs-reading-plan-'));
  const file = join(directory, 'books.sqlite');
  const db = new DatabaseSync(file);
  t.after(() => {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  db.exec(`CREATE TABLE books (id TEXT PRIMARY KEY, content_hash TEXT, source_type TEXT);
    CREATE TABLE reading_files (book_id TEXT PRIMARY KEY, content_hash TEXT, epub_hash TEXT);
    CREATE TABLE chapters (book_id TEXT, ordinal INTEGER, title TEXT, text TEXT);`);
  db.prepare('INSERT INTO books VALUES (?, ?, ?)').run(book.id, 'v1', 'file');
  const restore = (chapters: typeof testChapters) => {
    db.prepare('DELETE FROM chapters WHERE book_id = ?').run(book.id);
    for (const { ordinal, title, text } of chapters)
      db.prepare('INSERT INTO chapters VALUES (?, ?, ?, ?)').run(book.id, ordinal, title, text);
  };
  const publish = async (epub: Buffer, contentHash = 'v1') => {
    const hash = await saveReadingFile(file, epub);
    db.prepare('INSERT OR REPLACE INTO reading_files VALUES (?, ?, ?)').run(book.id, contentHash, hash);
  };
  restore(testChapters);
  return { db, restore, publish };
}

test('A3 detects both generated reading copies and verifies the active chapter mapping after restore', async (t) => {
  const { db, restore, publish } = layoutDatabase(t);
  assert.equal(hasGeneratedHeading(db, book.id), true);
  await publish(readerEpub(book, testChapters), 'stale');
  assert.equal(hasGeneratedHeading(db, book.id), true);
  await publish(readerEpub(book, testChapters));
  const [chapter] = testChapters;
  const plan = compileChapterPlan({ ...chapter, heading: hasGeneratedHeading(db, book.id) });
  assert.deepEqual(
    plan.parts.filter((part) => part.source === 'heading').map((part) => chapter.title.slice(part.start, part.end)),
    [chapter.title],
  );
  const second = chapter.text.indexOf('正文第二');
  assert.deepEqual(slices(chapter.text, pageParts(plan, textRange(second, chapter.text.length)).parts), [
    '正文第二句。',
  ]);

  const restored = { ...chapter, text: '这是还原后的第一句。\n' + chapter.text.slice(second) };
  restore([restored]);
  assert.throws(() => hasGeneratedHeading(db, book.id), { code: 'layout_mismatch' });
  db.prepare('UPDATE books SET content_hash = ? WHERE id = ?').run('restored', book.id);
  await publish(readerEpub(book, [restored]), 'restored');
  const newPlan = compileChapterPlan({ ...restored, heading: hasGeneratedHeading(db, book.id) });
  assert.equal(resolveExactPart(newPlan, textRange(second, chapter.text.length)), undefined);
});

test('A3 refuses a generated copy whose spine and chapter ordinals diverge', async (t) => {
  const { db, restore, publish } = layoutDatabase(t);
  const chapters = [testChapters[0], { ordinal: 2, title: '章名。', text: '第二章。' }];
  restore(chapters);
  await publish(readerEpub(book, chapters));
  assert.equal(hasGeneratedHeading(db, book.id), true);
  await publish(readerEpub(book, [...chapters].reverse()));
  assert.throws(() => hasGeneratedHeading(db, book.id), { code: 'layout_mismatch' });
});

function nativeEpub(heading: string | null, label: string) {
  const files = new Map(
    Object.entries({
      mimetype: 'application/epub+zip',
      'META-INF/container.xml':
        '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
      'OEBPS/book.opf':
        '<package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata/><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="c" href="one.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c"/></spine></package>',
      'OEBPS/nav.xhtml': `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol><li><a href="one.xhtml">${label}</a></li></ol></nav></body></html>`,
      'OEBPS/one.xhtml': `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>${label}</title></head><body>${heading ? `<h1>${heading}</h1>` : ''}<p>正<em>文</em>。<br/>第二行。</p><script>decorative</script></body></html>`,
    }).map(([name, text]) => [name, Buffer.from(text)]),
  );
  return parseEpub(writeEpubZip(files));
}

test('A3 retains visible native EPUB headings in body coordinates for any TOC name', async (t) => {
  const { db, restore, publish } = layoutDatabase(t);
  for (const [heading, label] of [
    ['章节标题', '目录名'],
    ['章节标题', '章节标题'],
    [null, '目录名'],
  ] as const) {
    const { chapters, reader } = nativeEpub(heading, label);
    restore(chapters);
    await publish(reader);
    assert.equal(hasGeneratedHeading(db, book.id), false);
    const [chapter] = chapters;
    assert.equal(chapter.title, label);
    const plan = compileChapterPlan({ ...chapter, heading: hasGeneratedHeading(db, book.id) });
    assert.deepEqual(slices(chapter.text, plan.parts), [...(heading ? [heading] : []), '正文。', '第二行。']);
    assertCoverage(chapter.text, plan.parts);
  }
});
