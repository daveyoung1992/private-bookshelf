import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { AiChapter } from './ai-provider.ts';

export const readingStructureVersion = 1;
export type ReadingSource = 'heading' | 'text';
export type ReadingBreak = { source: ReadingSource; offset: number; kind: 'pause' | 'sentence' };
export type ReadingPronunciation = {
  source: ReadingSource; start: number; end: number; original: string;
  pinyin: string[]; replacement: string | null; origin?: string;
};
export type ReadingHints = { breaks: ReadingBreak[]; pronunciations: ReadingPronunciation[]; status: string };
export type ReadingPassage = { id: number; start: number; text: string; before: string; after: string };
export type ReadingInput = { index: number; digest: string; sourceDigest: string; heading: string | null; passages: ReadingPassage[] };
export type ReadingChunk = {
  index: number; digest: string; sourceDigest: string;
  ranges: Array<{ source: ReadingSource; start: number; end: number }>;
  breaks: Array<ReadingBreak & { start: number; quote: string }>;
  pronunciations: ReadingPronunciation[];
  status: 'ready' | 'pending';
  diagnostics: { missing: number; invalid: number; rejected: number; unverifiedReplacements: number };
};

// Conservative Mandarin citation readings. Extend with verified character/readings pairs.
const readings: Readonly<Record<string, readonly string[]>> = {
  曾: ['zeng1', 'ceng2'], 增: ['zeng1'], 憎: ['zeng1'], 层: ['ceng2'], 層: ['ceng2'],
  相: ['xiang1', 'xiang4'], 声: ['sheng1','sheng5'], 聲: ['sheng1','sheng5'], 遇: ['yu4'],
  乡: ['xiang1'], 鄉: ['xiang1'], 向: ['xiang4'], 像: ['xiang4'], 迷: ['mi2'], 雾: ['wu4'], 霧: ['wu4'],
  地: ['de5','di4'], 心: ['xin1'], 愿: ['yuan4'], 願: ['yuan4'], 寥: ['liao2'], 经: ['jing1'], 經: ['jing1'],
  重: ['chong2', 'zhong4'], 崇: ['chong2'], 众: ['zhong4'], 眾: ['zhong4'],
  行: ['xing2', 'hang2', 'hang4', 'xing4'], 形: ['xing2'], 航: ['hang2'],
  长: ['chang2', 'zhang3'], 長: ['chang2', 'zhang3'], 常: ['chang2'], 掌: ['zhang3'],
  乐: ['le4', 'yue4'], 樂: ['le4', 'yue4'], 悦: ['yue4'], 悅: ['yue4'],
  朝: ['chao2', 'zhao1'], 潮: ['chao2'], 招: ['zhao1'],
  单: ['dan1', 'shan4', 'chan2'], 單: ['dan1', 'shan4', 'chan2'], 丹: ['dan1'],
  解: ['jie3', 'jie4', 'xie4'], 谢: ['xie4'], 謝: ['xie4'],
  区: ['qu1', 'ou1'], 區: ['qu1', 'ou1'], 欧: ['ou1'], 歐: ['ou1'],
  柏: ['bai3', 'bo2', 'bo4'], 百: ['bai3'], 伯: ['bo2', 'bai3'],
  吕: ['lv3'], 呂: ['lv3'], 旅: ['lv3'], 绿: ['lv4', 'lu4'], 綠: ['lv4', 'lu4'], 女: ['nv3'],
  的: ['de5', 'di1', 'di2', 'di4'], 了: ['le5', 'liao3'], 们: ['men5'], 們: ['men5'],
  牛: ['niu2'], 林: ['lin2'], 青: ['qing1'], 王: ['wang2', 'wang4'], 小: ['xiao3'], 明: ['ming2'],
  李: ['li3'], 白: ['bai2'], 北: ['bei3'], 京: ['jing1'], 银: ['yin2'], 銀: ['yin2'],
  覃: ['tan2', 'qin2'], 秦: ['qin2'], 谭: ['tan2'], 譚: ['tan2'],
};

const normalizePinyin = (value: string) => value.replaceAll('ü', 'v');

/** For a reviewed local occurrence. A replacement must have an unambiguous verified reading. */
export function validateReading(original: string, pinyin: string[], replacement: string | null): boolean {
  if (typeof original !== 'string' || !/^\p{Unified_Ideograph}+$/u.test(original) || !Array.isArray(pinyin)) return false;
  const characters = [...original];
  if (pinyin.length !== characters.length || !characters.every((character, i) =>
    typeof pinyin[i] === 'string' && readings[character]?.includes(normalizePinyin(pinyin[i])))) return false;
  if (replacement === null) return true;
  if (typeof replacement !== 'string' || !/^\p{Unified_Ideograph}+$/u.test(replacement)) return false;
  const substitutes = [...replacement];
  return substitutes.length === characters.length && substitutes.every((character, i) =>
    character === characters[i] || (readings[character]?.length === 1 && readings[character][0] === normalizePinyin(pinyin[i])));
}

export function readingDigest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function readingSourceDigest(chapter: AiChapter): string {
  return readingDigest([chapter.title, chapter.text]);
}

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
function boundaries(text: string, start: number, end: number, segments = segmenter.segment(text)): boolean {
  return start >= 0 && end <= text.length && start < end && text.slice(start, end).isWellFormed()
    && segments.containing(start)?.index === start && (end === text.length || segments.containing(end)?.index === end);
}

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

export function parseReading(value: unknown, chapter: AiChapter, input: ReadingInput): ReadingChunk {
  const reading = object(value);
  const ranges: ReadingChunk['ranges'] = input.passages.map((p) => ({ source: 'text', start: p.start, end: p.start + p.text.length }));
  if (input.heading) ranges.unshift({ source: 'heading', start: 0, end: input.heading.length });
  const diagnostics = { missing: Number(value === undefined), invalid: 0, rejected: 0, unverifiedReplacements: 0 };
  const result: ReadingChunk = { index: input.index, digest: input.digest, sourceDigest: input.sourceDigest,
    ranges, breaks: [], pronunciations: [], status: 'pending', diagnostics };
  if (value === undefined) return result;
  const bodySegments = segmenter.segment(chapter.text);
  const headingSegments = segmenter.segment(chapter.title);
  const passages = new Map(input.passages.map((passage) => [passage.id, passage]));
  const locate = (entry: Record<string, unknown>, cross: boolean) => {
    const { source, passage, quote, occurrence } = entry;
    if ((source !== 'heading' && source !== 'text') || typeof quote !== 'string' || !quote || !quote.trim()
      || quote.length > 500 || /[\p{Cc}\p{Cf}]/u.test(quote) || !Number.isSafeInteger(occurrence) || (occurrence as number) < 1) return null;
    const part = source === 'heading' ? (passage === 0 && input.heading ? { start: 0, text: input.heading, after: '' } : null)
      : passages.get(passage as number);
    if (!part) return null;
    const text = part.text + (cross ? part.after : '');
    let offset = -1;
    for (let n = 0; n < (occurrence as number); n++) {
      offset = text.indexOf(quote, offset + 1);
      if (offset < 0 || offset >= part.text.length) return null;
    }
    const start = part.start + offset;
    const end = start + quote.length;
    const original = source === 'heading' ? chapter.title : chapter.text;
    if (original.slice(start, end) !== quote || !boundaries(original, start, end, source === 'heading' ? headingSegments : bodySegments)) return null;
    return { source, start, end, quote } as const;
  };
  const parseEach = (items: unknown, parse: (item: Record<string, unknown>) => boolean) => {
    if (!Array.isArray(items)) { diagnostics.invalid++; return; }
    diagnostics.rejected += Math.max(0, items.length - 500);
    for (const value of items.slice(0, 500)) {
      const item = object(value);
      if (!item || !parse(item)) diagnostics.rejected++;
    }
  };
  parseEach(reading?.breaks, (entry) => {
    const span = locate(entry, false);
    const { kind } = entry;
    if (!span || (kind !== 'pause' && kind !== 'sentence')) return false;
    // Sentence suggestions require visible punctuation. Keep adjacent closing marks with the sentence.
    const original = span.source === 'heading' ? chapter.title : chapter.text;
    if (kind === 'sentence' && (!/[。！？!?；;.!…][」』”’）)】\]》]*$/u.test(span.quote)
      || /^[。！？!?；;.!…」』”’）)】\]》]/u.test(original.slice(span.end)))) return false;
    result.breaks.push({ source: span.source, offset: span.end, kind, start: span.start, quote: span.quote });
    return true;
  });
  parseEach(reading?.pronunciations, (entry) => {
    const span = locate(entry, true);
    if (!span || !Array.isArray(entry.pinyin) || !validateReading(span.quote, entry.pinyin, null)) return false;
    if (entry.replacement !== null && entry.replacement !== undefined) {
      if (typeof entry.replacement === 'string' && validateReading(span.quote, entry.pinyin, entry.replacement)) {
        diagnostics.unverifiedReplacements++;
      } else {
        diagnostics.rejected++;
      }
    }
    result.pronunciations.push({ source: span.source, start: span.start, end: span.end, original: span.quote,
      pinyin: entry.pinyin.map(normalizePinyin), replacement: null, origin: 'ai' });
    return true;
  });
  if (!diagnostics.invalid && !diagnostics.rejected) result.status = 'ready';
  return result;
}

export type BookVersion = { book_id: string; content_version: number; content_hash: string };
export type ReadingProducer = BookVersion & { id: string; base_analysis_id: string | null };
export type ReadingTaskKind = 'analysis' | 'supplement';
export type ReadingChapter = AiChapter & { content_hash: string };
export type ReadingHintRow = { id: string; chunk_index: number; hints_json: string; status: string };

/** A generated reader file adds a heading. Native EPUB already carries its visible title in text. */
export function withReadingHeading<T extends AiChapter>(db: DatabaseSync, book: BookVersion, chapter: T): T {
  const tableExists = db.prepare("SELECT 1 FROM sqlite_master WHERE name = ? AND type = 'table'");
  const file = tableExists.get('reading_files') && db.prepare('SELECT original_hash FROM reading_files WHERE book_id = ? AND content_hash = ?')
    .get(book.book_id, book.content_hash);
  const txtRules = file && tableExists.get('txt_import_rule_sets');
  chapter.independentHeading = !file || (Boolean(txtRules) && Boolean(db.prepare(`SELECT 1 FROM txt_import_rule_sets
    WHERE book_id = ? AND version = ? AND source_hash = ?`).get(book.book_id, book.content_version, file.original_hash as string)));
  return chapter;
}

export function initReadingHints(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS tts_reading_hints (
    id TEXT PRIMARY KEY, book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    content_version INTEGER NOT NULL, content_hash TEXT NOT NULL, chapter_ordinal INTEGER NOT NULL,
    base_analysis_id TEXT, task_kind TEXT NOT NULL, job_id TEXT NOT NULL, chapter_hash TEXT NOT NULL,
    chunk_index INTEGER NOT NULL, input_digest TEXT NOT NULL, structure_version INTEGER NOT NULL,
    hints_json TEXT NOT NULL, provenance_json TEXT NOT NULL, status TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS tts_reading_hints_producer_idx ON tts_reading_hints (
    task_kind, job_id, book_id, content_version, content_hash, chapter_ordinal, chunk_index,
    input_digest, structure_version, ifnull(base_analysis_id, '')
  );
  CREATE INDEX IF NOT EXISTS tts_reading_hints_read_idx ON tts_reading_hints (
    book_id, content_version, content_hash, chapter_ordinal, base_analysis_id, structure_version
  );
  CREATE TABLE IF NOT EXISTS tts_reading_checkpoints (
    task_kind TEXT NOT NULL, task_id TEXT NOT NULL, chapter_id TEXT NOT NULL, chunk_index INTEGER NOT NULL,
    input_digest TEXT NOT NULL, structure_version INTEGER NOT NULL, book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    result_json TEXT NOT NULL, account_id TEXT NOT NULL, model_id TEXT NOT NULL,
    PRIMARY KEY (task_kind, task_id, chapter_id, chunk_index, input_digest, structure_version)
  );`);
}

export function saveReadingCheckpoint(db: DatabaseSync, kind: ReadingTaskKind, task: ReadingProducer,
  chapterId: string, chunk: ReadingChunk, accountId: string, modelId: string): void {
  db.prepare(`INSERT INTO tts_reading_checkpoints (task_kind, task_id, chapter_id, chunk_index, input_digest,
    structure_version, book_id, result_json, account_id, model_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(kind, task.id, chapterId, chunk.index, chunk.digest, readingStructureVersion,
      task.book_id, JSON.stringify(chunk), accountId, modelId);
}

export function readReadingCheckpoint(db: DatabaseSync, kind: ReadingTaskKind, taskId: string, chapterId: string,
  input: Pick<ReadingInput, 'index' | 'digest'>) {
  const row = db.prepare(`SELECT result_json, account_id, model_id FROM tts_reading_checkpoints
    WHERE task_kind = ? AND task_id = ? AND chapter_id = ? AND chunk_index = ? AND input_digest = ? AND structure_version = ?`)
    .get(kind, taskId, chapterId, input.index, input.digest, readingStructureVersion) as
    { result_json: string; account_id: string; model_id: string } | undefined;
  return row && { chunk: JSON.parse(row.result_json) as ReadingChunk, accountId: row.account_id, modelId: row.model_id };
}

export function saveReadingHint(db: DatabaseSync, kind: ReadingTaskKind, task: ReadingProducer,
  chapter: ReadingChapter, chunk: ReadingChunk, provenance: object): void {
  db.prepare(`INSERT OR IGNORE INTO tts_reading_hints (id, book_id, content_version, content_hash, chapter_ordinal,
    base_analysis_id, task_kind, job_id, chapter_hash, chunk_index, input_digest, structure_version,
    hints_json, provenance_json, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(randomUUID(), task.book_id, task.content_version, task.content_hash, chapter.ordinal, task.base_analysis_id,
      kind, task.id, chapter.content_hash, chunk.index, chunk.digest, readingStructureVersion,
      JSON.stringify(chunk), JSON.stringify(provenance), chunk.status);
}

export function readingHintRows(db: DatabaseSync, book: BookVersion, chapter: ReadingChapter, analysisId: string | null): ReadingHintRow[] {
  return db.prepare(`SELECT id, chunk_index, hints_json, status FROM tts_reading_hints
    WHERE book_id = ? AND content_version = ? AND content_hash = ? AND chapter_ordinal = ? AND chapter_hash = ?
      AND base_analysis_id IS ? AND structure_version = ? ORDER BY rowid`)
    .all(book.book_id, book.content_version, book.content_hash, chapter.ordinal, chapter.content_hash,
      analysisId, readingStructureVersion) as ReadingHintRow[];
}

/** Revision IDs are valid only for a completed chapter of their originating job and book version. */
export function hasReadingAnalysisChapter(db: DatabaseSync, book: BookVersion, chapter: ReadingChapter, analysisId: string | null): boolean {
  if (analysisId === null) return true;
  return Boolean(db.prepare(`SELECT 1 FROM ai_analysis_jobs j JOIN ai_analysis_chapters c ON c.job_id = j.id
    WHERE j.book_id = ? AND j.content_version = ? AND j.content_hash = ? AND c.chapter_id = ? AND c.ordinal = ?
    AND c.content_hash = ? AND c.candidate_json IS NOT NULL AND (
      'progressive:' || j.id = ? OR EXISTS (SELECT 1 FROM ai_analysis_revisions r WHERE r.id = ? AND r.job_id = j.id AND r.published = 1)
    )`).get(book.book_id, book.content_version, book.content_hash, chapter.id, chapter.ordinal, chapter.content_hash, analysisId, analysisId));
}

export function readVerifiedHints(chapter: ReadingChapter, chunk: ReadingChunk) {
  const text = (source: ReadingSource) => source === 'heading' ? chapter.title : chapter.text;
  const validSource = (source: ReadingSource) => source === 'text' || (source === 'heading' && chapter.independentHeading !== false);
  return {
    breaks: chunk.breaks.filter((item) => validSource(item.source)
      && boundaries(text(item.source), item.start, item.offset) && text(item.source).slice(item.start, item.offset) === item.quote),
    pronunciations: chunk.pronunciations.filter((item) => validSource(item.source)
      && boundaries(text(item.source), item.start, item.end) && text(item.source).slice(item.start, item.end) === item.original
      && validateReading(item.original, item.pinyin, item.replacement)),
  };
}

export function getReadingHints(db: DatabaseSync, bookId: string, ordinal: number, analysisId: string | null): ReadingHints {
  const empty: ReadingHints = { breaks: [], pronunciations: [], status: 'missing' };
  const required = ['books', 'chapters', 'tts_reading_hints'];
  if (analysisId !== null) required.push('ai_analysis_jobs', 'ai_analysis_chapters', 'ai_analysis_revisions');
  const { n } = db.prepare(`SELECT count(*) AS n FROM sqlite_master WHERE type = 'table'
    AND name IN (SELECT value FROM json_each(?))`).get(JSON.stringify(required))!;
  if (n !== required.length) return empty;
  const current = db.prepare(`SELECT b.id AS book_id, b.content_version, b.content_hash AS book_hash,
    c.id, c.ordinal, c.title, c.text, c.content_hash FROM books b JOIN chapters c ON c.book_id = b.id
    WHERE b.id = ? AND c.ordinal = ?`).get(bookId, ordinal) as
    (ReadingChapter & { book_id: string; content_version: number; book_hash: string }) | undefined;
  if (!current) return empty;
  const book = { book_id: current.book_id, content_version: current.content_version, content_hash: current.book_hash };
  const chapter = current;
  if (!hasReadingAnalysisChapter(db, book, chapter, analysisId)) return empty;
  withReadingHeading(db, book, chapter);
  const digest = readingSourceDigest(chapter);
  const chunks = readingHintRows(db, book, chapter, analysisId).map((row) => JSON.parse(row.hints_json) as ReadingChunk)
    .filter((chunk) => chunk.sourceDigest === digest);
  if (!chunks.length) return empty;
  const breaks = new Map<string, ReadingBreak>();
  const pronunciations = new Map<string, ReadingPronunciation>();
  const completed = new Set(chunks.filter((chunk) => chunk.status === 'ready').map((chunk) => chunk.digest));
  for (const chunk of chunks) {
    const verified = readVerifiedHints(chapter, chunk);
    for (const { source, offset, kind } of verified.breaks) breaks.set(JSON.stringify([source, offset, kind]), { source, offset, kind });
    for (const item of verified.pronunciations) pronunciations.set(JSON.stringify([item.source, item.start, item.end, item.pinyin]), item);
  }
  // Resolve overlaps with the manual and dictionary candidates together, so that a lower-priority
  // suggestion cannot remove a candidate that would survive after applying the overrides.
  return {
    breaks: [...breaks.values()].sort((a, b) => a.source.localeCompare(b.source) || a.offset - b.offset),
    pronunciations: [...pronunciations.values()].sort((a, b) => a.source.localeCompare(b.source) || a.start - b.start || a.end - b.end),
    status: chunks.some((chunk) => !completed.has(chunk.digest)) ? 'partial' : 'ready',
  };
}
