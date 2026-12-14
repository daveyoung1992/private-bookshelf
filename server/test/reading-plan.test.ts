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
