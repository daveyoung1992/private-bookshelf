import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { getReadingHints, validateReading } from '../analysis/reading-hints.ts';
import { withImmediateTransaction } from '../db.ts';
import { isPauseDuration, type ReadingPause } from './reading-plan.ts';
import { expressionValues, normalizeExpression, type Expression, type ExpressionRange } from './expression.ts';

const errorStatuses = { invalid_annotation: 400, invalid_anchor: 400, book_not_found: 404, diff_stale: 409 } as const;

export class ReadingDraftError extends Error {
  readonly name = 'ReadingDraftError';
  readonly code: keyof typeof errorStatuses;
  readonly status: number;

  constructor(code: keyof typeof errorStatuses) {
    super(code);
    this.code = code;
    this.status = errorStatuses[code];
  }
}

type Hints = ReturnType<typeof getReadingHints>;
type Pronunciation = Hints['pronunciations'][number];
type Source = Pronunciation['source'];
type Range = Pick<Pronunciation, 'source' | 'start' | 'end'>;
type LocatedRange = Range & { chapter_ordinal: number };
type Chapter = { ordinal: number; title: string; text: string; content_hash: string };
type BookVersion = { content_version: number; content_hash: string };
type ReadingContext = { before: string; after: string };
type DictionaryEntry = Pick<Pronunciation, 'original' | 'pinyin' | 'replacement'> & {
  evidence: LocatedRange;
  context: ReadingContext | null;
};
type PauseEntry = Pick<ReadingPause, 'original' | 'pause_after_ms'> & { evidence: LocatedRange };
type PauseEdit = LocatedRange & Pick<ReadingPause, 'pause_after_ms'> & { original_hash: string; chapter_hash: string };
type PauseOperation = LocatedRange & Pick<ReadingPause, 'original' | 'pause_after_ms'> & {
  scope: 'pause'; apply_to: ReadingPause['apply_to']; op: 'set' | 'remove';
};
type Draft = BookVersion & {
  id: string;
  dictionary_revision_id: string | null;
  base_dictionary_revision_id: string | null;
  edit_ids_json: string;
  expressions_json: string;
  pauses_json: string;
};
type Edit = LocatedRange & {
  id: string;
  chapter_hash: string;
  original_hash: string;
  pinyin_json: string;
  replacement: string | null;
};
type Candidate = { mark: Pronunciation; priority: number; specificity: number };
type Operation = LocatedRange & Pick<Pronunciation, 'original' | 'pinyin' | 'replacement'> & {
  op: 'set' | 'remove';
  scope: 'occurrence' | 'book';
  context: ReadingContext | null;
};

export type ReadingDraftInput = Hints & {
  dictionary_revision_id: string | null;
  protected_ranges: Range[];
  pauses?: ReadingPause[];
};

const sources: readonly Source[] = ['heading', 'text'];
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const words = new Intl.Segmenter('zh', { granularity: 'word' });
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const sourceText = (chapter: Chapter, source: Source) => source === 'heading' ? chapter.title : chapter.text;
const editKey = (range: LocatedRange) => JSON.stringify([range.chapter_ordinal, range.source, range.start, range.end]);
const entryKey = (entry: Pick<DictionaryEntry, 'original' | 'context'>) => JSON.stringify([entry.original, entry.context]);
const isBoundary = (segments: Intl.Segments, offset: number, length: number) =>
  offset === length || segments.containing(offset)?.index === offset;

function hasOriginal(text: string, range: Range, original: string): boolean {
  const { start, end } = range;
  if (start < 0 || start >= end || end > text.length || !original.isWellFormed() || text.slice(start, end) !== original) return false;
  const segments = graphemes.segment(text);
  return isBoundary(segments, start, text.length) && isBoundary(segments, end, text.length);
}

function completeWord(text: string, start: number, end: number, context: ReadingContext | null,
  segments = words.segment(text)): boolean {
  return isBoundary(segments, start, text.length) && isBoundary(segments, end, text.length)
    && (context === null || (start >= context.before.length
      && text.startsWith(context.before, start - context.before.length) && text.startsWith(context.after, end)));
}

type ExpressionEdit = LocatedRange & { expression: Expression; chapter_hash: string };
type ExpressionOperation = LocatedRange & {
  scope: 'expression'; op: 'set' | 'remove'; original: string; expression: Expression;
};

function parseOperation(value: unknown): Operation | ExpressionOperation | PauseOperation {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ReadingDraftError('invalid_annotation');
  const { op, scope, chapter_ordinal, source, start, end, original, pinyin, replacement, context } = value as Record<string, unknown>;
  if (scope === 'expression') {
    const { expression } = value as Record<string, unknown>;
    if ((op !== 'set' && op !== 'remove') || source !== 'text' || typeof original !== 'string' || !original.trim()
      || typeof chapter_ordinal !== 'number' || !Number.isSafeInteger(chapter_ordinal) || chapter_ordinal < 1
      || typeof start !== 'number' || !Number.isSafeInteger(start) || typeof end !== 'number' || !Number.isSafeInteger(end)
      || (op === 'set' && (!expression || typeof expression !== 'object' || Array.isArray(expression)
        || Object.entries(expression).some(([key, item]) => !Object.hasOwn(expressionValues, key)
          || !(expressionValues[key as keyof Expression] as readonly string[]).includes(item))))) {
      throw new ReadingDraftError('invalid_annotation');
    }
    return { op, scope, source, original, chapter_ordinal, start, end, expression: normalizeExpression(expression) ?? {} };
  }
  if ((op !== 'set' && op !== 'remove') || (scope !== 'occurrence' && scope !== 'book' && scope !== 'pause')
    || typeof original !== 'string' || !original.length || typeof chapter_ordinal !== 'number'
    || !Number.isSafeInteger(chapter_ordinal) || chapter_ordinal < 1 || (source !== 'heading' && source !== 'text')
    || typeof start !== 'number' || typeof end !== 'number' || !Number.isSafeInteger(start) || !Number.isSafeInteger(end)
  ) throw new ReadingDraftError('invalid_annotation');
  if (scope === 'pause') {
    const { apply_to, pause_after_ms } = value as Record<string, unknown>;
    if ((apply_to !== 'occurrence' && apply_to !== 'book') || !/^\p{Unified_Ideograph}+$/u.test(original)
      || [...original].length > 240 || (op === 'set' ? !isPauseDuration(pause_after_ms) : pause_after_ms !== undefined)
      || pinyin !== undefined || replacement !== undefined || context !== undefined) throw new ReadingDraftError('invalid_annotation');
    return { op, scope, chapter_ordinal, source, start, end, original, apply_to,
      pause_after_ms: isPauseDuration(pause_after_ms) ? pause_after_ms : null };
  }
  if (!Array.isArray(pinyin) || !pinyin.every((item) => typeof item === 'string')
    || (replacement !== null && typeof replacement !== 'string')) throw new ReadingDraftError('invalid_annotation');
  let wordContext: ReadingContext | null = null;
  if (context !== undefined && context !== null) {
    if (scope !== 'book' || typeof context !== 'object') throw new ReadingDraftError('invalid_annotation');
    const { before, after } = context as Record<string, unknown>;
    if (typeof before !== 'string' || typeof after !== 'string' || (!before && !after)
      || !before.isWellFormed() || !after.isWellFormed()) throw new ReadingDraftError('invalid_annotation');
    wordContext = { before, after };
  }
  return { op, scope, chapter_ordinal, source, start, end, original,
    pinyin: pinyin.map((item: string) => item.replaceAll('ü', 'v')),
    replacement: typeof replacement === 'string' ? replacement : null, context: wordContext };
}

function pauseCandidates(chapter: Chapter, entries: PauseEntry[], edits: PauseEdit[]): ReadingPause[] {
  // Rules target a word end. A local override wins even when the book rule matches a longer phrase.
  const selected = new Map<string, ReadingPause>();
  for (const source of sources) {
    const text = sourceText(chapter, source);
    const segments = words.segment(text);
    const clusters = graphemes.segment(text);
    for (const { original, pause_after_ms } of entries) {
      for (let start = text.indexOf(original); start !== -1; start = text.indexOf(original, start + 1)) {
        const end = start + original.length;
        const key = `${source}:${end}`;
        if ((selected.get(key)?.start ?? Infinity) <= start || !completeWord(text, start, end, null, segments)
          || !isBoundary(clusters, start, text.length) || !isBoundary(clusters, end, text.length)) continue;
        selected.set(key, { source, start, end, original, pause_after_ms, apply_to: 'book' });
      }
    }
  }
  for (const edit of edits) {
    if (edit.chapter_ordinal !== chapter.ordinal || edit.chapter_hash !== chapter.content_hash) continue;
    const { source, start, end, pause_after_ms } = edit;
    const text = sourceText(chapter, source);
    const original = text.slice(start, end);
    if (edit.original_hash !== hash(original) || !hasOriginal(text, edit, original) || !completeWord(text, start, end, null)) continue;
    selected.set(`${source}:${end}`, { source, start, end, original, pause_after_ms, apply_to: 'occurrence' });
  }
  return [...selected.values()].sort((a, b) => a.source.localeCompare(b.source) || a.end - b.end);
}

function dictionaryCandidates(chapter: Chapter, entries: DictionaryEntry[]): Candidate[] {
  const candidates: Candidate[] = [];
  for (const source of sources) {
    const text = sourceText(chapter, source);
    const segments = words.segment(text);
    const clusters = graphemes.segment(text);
    for (const { original, pinyin, replacement, context } of entries) {
      for (let start = text.indexOf(original); start !== -1; start = text.indexOf(original, start + 1)) {
        const end = start + original.length;
        if (completeWord(text, start, end, context, segments)
          && isBoundary(clusters, start, text.length) && isBoundary(clusters, end, text.length)) {
          candidates.push({
            mark: { source, start, end, original, pinyin, replacement, origin: context === null ? 'confirmed' : 'fixed' },
            priority: context === null ? 2 : 1,
            specificity: context === null ? 0 : context.before.length + context.after.length,
          });
        }
      }
    }
  }
  return candidates;
}

/** Reserve ambiguous equal-ranked spans as well, so a lower priority cannot supply a disputed reading. */
function selectPronunciations(candidates: Candidate[]): Pronunciation[] {
  const result: Pronunciation[] = [];
  for (const source of sources) {
    const ranks = new Map<string, Candidate[]>();
    const ordered = candidates.filter(({ mark }) => mark.source === source).sort((a, b) =>
      b.priority - a.priority || b.mark.pinyin.length - a.mark.pinyin.length
      || b.specificity - a.specificity || a.mark.start - b.mark.start);
    for (const candidate of ordered) {
      const { mark, priority, specificity } = candidate;
      const key = `${priority}:${mark.pinyin.length}:${specificity}`;
      const rank = ranks.get(key);
      if (rank) rank.push(candidate);
      else ranks.set(key, [candidate]);
    }
    let occupied: Array<{ start: number; end: number }> = [];
    for (const rank of ranks.values()) {
      let cursor = 0;
      const groups: Array<{ mark: Pronunciation; end: number; ambiguous: boolean }> = [];
      for (const { mark } of rank) {
        while (cursor < occupied.length && occupied[cursor]!.end <= mark.start) cursor++;
        if (cursor < occupied.length && occupied[cursor]!.start < mark.end) continue;
        const group = groups.at(-1);
        if (group && mark.start < group.end) {
          group.ambiguous ||= group.mark.start !== mark.start || group.mark.end !== mark.end
            || group.mark.replacement !== mark.replacement || JSON.stringify(group.mark.pinyin) !== JSON.stringify(mark.pinyin);
          group.end = Math.max(group.end, mark.end);
        } else {
          groups.push({ mark, end: mark.end, ambiguous: false });
        }
      }
      for (const { mark, ambiguous } of groups) if (!ambiguous) result.push(mark);
      occupied = occupied.concat(groups.map(({ mark, end }) => ({ start: mark.start, end }))).sort((a, b) => a.start - b.start);
    }
  }
  return result.sort((a, b) => a.source.localeCompare(b.source) || a.start - b.start);
}

export class ReadingDrafts {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
    db.exec(`
      CREATE TABLE IF NOT EXISTS tts_dictionary_revisions (
        id TEXT PRIMARY KEY, book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
        parent_id TEXT REFERENCES tts_dictionary_revisions(id), entries_json TEXT NOT NULL,
        created_by TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS tts_dictionary_revisions_book ON tts_dictionary_revisions(book_id);
      CREATE TABLE IF NOT EXISTS tts_dictionary_heads (
        book_id TEXT PRIMARY KEY REFERENCES books(id) ON DELETE CASCADE,
        dictionary_revision_id TEXT NOT NULL REFERENCES tts_dictionary_revisions(id)
      );
      CREATE TABLE IF NOT EXISTS tts_reading_drafts (
        id TEXT PRIMARY KEY, book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
        content_version INTEGER NOT NULL, content_hash TEXT NOT NULL,
        parent_id TEXT REFERENCES tts_reading_drafts(id), dictionary_revision_id TEXT REFERENCES tts_dictionary_revisions(id),
        base_dictionary_revision_id TEXT REFERENCES tts_dictionary_revisions(id),
        hint_ids_json TEXT NOT NULL, edit_ids_json TEXT NOT NULL,
        created_by TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS tts_reading_drafts_book ON tts_reading_drafts(book_id);
      CREATE TABLE IF NOT EXISTS tts_pronunciation_edits (
        id TEXT PRIMARY KEY, book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
        content_version INTEGER NOT NULL, content_hash TEXT NOT NULL,
        chapter_ordinal INTEGER NOT NULL, chapter_hash TEXT NOT NULL,
        source TEXT NOT NULL CHECK(source IN ('heading', 'text')), start INTEGER NOT NULL, end INTEGER NOT NULL,
        original_hash TEXT NOT NULL, pinyin_json TEXT NOT NULL, replacement TEXT,
        revision TEXT NOT NULL REFERENCES tts_reading_drafts(id), created_by TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS tts_pronunciation_edits_book ON tts_pronunciation_edits(book_id);
      CREATE TABLE IF NOT EXISTS tts_reading_draft_heads (
        book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
        content_version INTEGER NOT NULL, content_hash TEXT NOT NULL, draft_id TEXT NOT NULL REFERENCES tts_reading_drafts(id),
        PRIMARY KEY (book_id, content_version, content_hash)
      );
      CREATE TABLE IF NOT EXISTS tts_reading_chapter_publications (
        book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
        content_version INTEGER NOT NULL, content_hash TEXT NOT NULL, chapter_ordinal INTEGER NOT NULL,
        draft_id TEXT NOT NULL REFERENCES tts_reading_drafts(id),
        PRIMARY KEY (book_id, content_version, content_hash, chapter_ordinal)
      );
      CREATE INDEX IF NOT EXISTS tts_reading_chapter_publications_draft ON tts_reading_chapter_publications(draft_id);
    `);
    if (!db.prepare('PRAGMA table_info(tts_reading_drafts)').all().some(c => c.name === 'expressions_json')) {
      db.exec("ALTER TABLE tts_reading_drafts ADD COLUMN expressions_json TEXT NOT NULL DEFAULT '[]'");
    }
    if (!db.prepare('PRAGMA table_info(tts_reading_drafts)').all().some(c => c.name === 'pauses_json')) {
      db.exec("ALTER TABLE tts_reading_drafts ADD COLUMN pauses_json TEXT NOT NULL DEFAULT '[]'");
    }
  }

  heads(bookId: string): { draft_id: string | null; dictionary_revision_id: string | null } {
    return this.#read(() => this.#heads(bookId, this.#book(bookId)));
  }

  save(bookId: string, actorId: string, expectedDraftId: string | null, operations: unknown): {
    draft_id: string; affected_chapters: number[];
  } {
    if (!Array.isArray(operations) || !operations.length) throw new ReadingDraftError('invalid_annotation');
    const parsed = Array.from(operations, parseOperation);
    return this.#write(() => {
      const book = this.#book(bookId);
      const heads = this.#heads(bookId, book);
      if (heads.draft_id !== expectedDraftId) throw new ReadingDraftError('diff_stale');
      const parent = heads.draft_id === null ? null : this.#draft(bookId, book, heads.draft_id);
      const baseDictionaryId = heads.dictionary_revision_id;
      const previousDictionaryId = parent ? parent.dictionary_revision_id : baseDictionaryId;
      const { readings: previousEntries, pauses: previousPauses } = this.#dictionary(bookId, previousDictionaryId);
      const entries = new Map(previousEntries.map((entry) => [entryKey(entry), entry]));
      const bookPauses = new Map(previousPauses.map(entry => [entry.original, entry]));
      const localPauses: PauseEdit[] = parent ? JSON.parse(parent.pauses_json) : [];
      const pauseKey = (r: LocatedRange) => `${r.chapter_ordinal}:${r.source}:${r.end}`;
      const pauses = new Map(localPauses.map(edit => [pauseKey(edit), edit]));
      const previousEdits = parent ? this.#edits(bookId, parent) : [];
      const edits = new Map(previousEdits.map((edit) => [editKey(edit), edit]));
      const draftId = randomUUID();
      const newEdits = new Map<string, Edit>();
      const chapters = new Map<number, Chapter>();
      const chapterFor = (ordinal: number) => {
        if (!chapters.has(ordinal)) {
          const chapter = this.#chapter(bookId, ordinal);
          if (chapter) chapters.set(ordinal, chapter);
        }
        return chapters.get(ordinal);
      };

      const affected = new Set<number>();
      let expressions: ExpressionEdit[] = parent ? JSON.parse(parent.expressions_json) : [];
      for (const operation of parsed) {
        const { chapter_ordinal, source, start, end, original, op, scope } = operation;
        const chapter = chapterFor(chapter_ordinal);
        if (!chapter || !hasOriginal(sourceText(chapter, source), operation, original)) throw new ReadingDraftError('invalid_anchor');
        if (scope === 'expression') {
          // A newly split sentence may cover only part of a previous manual edit.
          expressions = expressions.flatMap(edit => {
            if (edit.chapter_ordinal !== chapter_ordinal || edit.end <= start || edit.start >= end) return [edit];
            return [...(edit.start < start ? [{ ...edit, end: start }] : []),
              ...(edit.end > end ? [{ ...edit, start: end }] : [])];
          });
          if (op === 'set') expressions.push({ chapter_ordinal, source, start, end,
            chapter_hash: chapter.content_hash, expression: operation.expression });
          affected.add(chapter_ordinal);
          continue;
        }
        if (scope === 'pause') {
          const { apply_to, pause_after_ms } = operation;
          if (apply_to === 'book') {
            if ([...original].length < 2 || !completeWord(sourceText(chapter, source), start, end, null))
              throw new ReadingDraftError('invalid_annotation');
            if (op === 'remove') bookPauses.delete(original);
            else if (bookPauses.get(original)?.pause_after_ms !== pause_after_ms)
              bookPauses.set(original, { original, pause_after_ms, evidence: { chapter_ordinal, source, start, end } });
          } else {
            if (!completeWord(sourceText(chapter, source), start, end, null))
              throw new ReadingDraftError('invalid_annotation');
            const key = pauseKey(operation);
            const prior = pauses.get(key);
            if (op === 'remove') {
              if (prior?.start !== start) continue;
              pauses.delete(key);
            } else {
              if (prior?.start === start && prior.pause_after_ms === pause_after_ms) continue;
              pauses.set(key, { chapter_ordinal, source, start, end, pause_after_ms,
                chapter_hash: chapter.content_hash, original_hash: hash(original) });
            }
            affected.add(chapter_ordinal);
          }
          continue;
        }
        const { pinyin, replacement, context } = operation;
        if (op === 'set' && !validateReading(original, pinyin, replacement)) throw new ReadingDraftError('invalid_annotation');
        if (scope === 'book') {
          if ([...original].length < 2 || !completeWord(sourceText(chapter, source), start, end, context)) {
            throw new ReadingDraftError('invalid_annotation');
          }
          const key = entryKey(operation);
          if (op === 'remove') entries.delete(key);
          else entries.set(key, { original, pinyin, replacement, evidence: { chapter_ordinal, source, start, end }, context });
          continue;
        }
        const key = editKey(operation);
        if (op === 'remove') {
          edits.delete(key);
          newEdits.delete(key);
        } else {
          const originalHash = hash(original);
          const pinyinJson = JSON.stringify(pinyin);
          const existing = edits.get(key);
          if (existing?.chapter_hash === chapter.content_hash && existing.original_hash === originalHash
            && existing.pinyin_json === pinyinJson && existing.replacement === replacement) continue;
          const edit = { id: randomUUID(), chapter_ordinal, source, start, end, chapter_hash: chapter.content_hash,
            original_hash: originalHash, pinyin_json: pinyinJson, replacement };
          edits.set(key, edit);
          newEdits.set(key, edit);
        }
      }

      const nextEntries = [...entries.values()];
      const now = Date.now();
      let dictionaryId = previousDictionaryId;
      const nextPauses = [...bookPauses.values()];
      if (JSON.stringify(previousEntries) !== JSON.stringify(nextEntries) || JSON.stringify(previousPauses) !== JSON.stringify(nextPauses)) {
        dictionaryId = randomUUID();
        this.#db.prepare(`INSERT INTO tts_dictionary_revisions (id, book_id, parent_id, entries_json, created_by, created_at)
          VALUES (?, ?, ?, ?, ?, ?)`).run(dictionaryId, bookId, previousDictionaryId, JSON.stringify([...nextEntries, ...nextPauses]), actorId, now);
        for (const chapter of this.#dictionaryChanges(bookId, previousEntries, nextEntries, previousPauses, nextPauses)) affected.add(chapter);
      }
      for (const edit of previousEdits) {
        if (edits.get(editKey(edit))?.id !== edit.id) affected.add(edit.chapter_ordinal);
      }
      for (const edit of newEdits.values()) affected.add(edit.chapter_ordinal);

      this.#db.prepare(`INSERT INTO tts_reading_drafts (id, book_id, content_version, content_hash, parent_id,
        dictionary_revision_id, base_dictionary_revision_id, hint_ids_json, edit_ids_json, expressions_json, pauses_json, created_by, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?, ?, ?)`).run(draftId, bookId, book.content_version, book.content_hash,
        heads.draft_id, dictionaryId, baseDictionaryId, JSON.stringify([...edits.values()].map(({ id }) => id)),
        JSON.stringify(expressions), JSON.stringify([...pauses.values()]), actorId, now);
      const insertEdit = this.#db.prepare(`INSERT INTO tts_pronunciation_edits (id, book_id, content_version, content_hash,
        chapter_ordinal, chapter_hash, source, start, end, original_hash, pinyin_json, replacement, revision, created_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const edit of newEdits.values()) {
        insertEdit.run(edit.id, bookId, book.content_version, book.content_hash, edit.chapter_ordinal, edit.chapter_hash,
          edit.source, edit.start, edit.end, edit.original_hash, edit.pinyin_json, edit.replacement, draftId, actorId);
      }
      this.#db.prepare(`INSERT INTO tts_reading_draft_heads (book_id, content_version, content_hash, draft_id) VALUES (?, ?, ?, ?)
        ON CONFLICT (book_id, content_version, content_hash) DO UPDATE SET draft_id = excluded.draft_id`)
        .run(bookId, book.content_version, book.content_hash, draftId);
      return { draft_id: draftId, affected_chapters: [...affected].sort((a, b) => a - b) };
    });
  }

  input(bookId: string, ordinal: number, analysisId: string | null, draftId?: string | null): ReadingDraftInput {
    return this.#read(() => {
      const book = this.#book(bookId);
      const chapter = this.#chapter(bookId, ordinal);
      if (!chapter) throw new ReadingDraftError('invalid_anchor');
      const snapshotId = draftId ?? (this.#db.prepare(`SELECT draft_id FROM tts_reading_chapter_publications
        WHERE book_id = ? AND content_version = ? AND content_hash = ? AND chapter_ordinal = ?`)
        .get(bookId, book.content_version, book.content_hash, ordinal)?.draft_id as string | undefined);
      const draft = snapshotId === undefined ? null : this.#draft(bookId, book, snapshotId);
      const dictionaryId = draft?.dictionary_revision_id ?? null;
      const rules = this.#dictionary(bookId, dictionaryId);
      const entries = this.#verifiedDictionary(bookId, rules.readings);
      const pauses = pauseCandidates(chapter, this.#verifiedDictionary(bookId, rules.pauses), draft ? JSON.parse(draft.pauses_json) : []);
      const dictionary = dictionaryCandidates(chapter, entries);
      const occurrence: Candidate[] = [];
      for (const edit of draft ? this.#edits(bookId, draft, ordinal) : []) {
        const { source, start, end, replacement } = edit;
        const text = sourceText(chapter, source);
        const original = text.slice(start, end);
        const pinyin = JSON.parse(edit.pinyin_json) as string[];
        if (edit.chapter_hash !== chapter.content_hash || edit.original_hash !== hash(original)
          || !hasOriginal(text, edit, original) || !validateReading(original, pinyin, replacement)) continue;
        occurrence.push({ mark: { source, start, end, original, pinyin, replacement, origin: 'manual' }, priority: 3, specificity: 0 });
      }
      const hints = getReadingHints(this.#db, bookId, ordinal, analysisId);
      const ai = hints.pronunciations.map((mark) => ({ mark, priority: 0, specificity: 0 }));
      const manual: ExpressionRange[] = draft ? (JSON.parse(draft.expressions_json) as ExpressionEdit[])
        .filter(edit => edit.chapter_ordinal === ordinal && edit.chapter_hash === chapter.content_hash)
        .map(({ start, end, expression }) => ({ start, end, expression, origin: 'manual' })) : [];
      return { ...hints, ...(pauses.length && { pauses }), ...(manual.length && { expressions: [...(hints.expressions ?? []), ...manual] }),
        dictionary_revision_id: dictionaryId, pronunciations: selectPronunciations([...occurrence, ...dictionary, ...ai]),
        protected_ranges: selectPronunciations(dictionary).map(({ source, start, end }) => ({ source, start, end })) };
    });
  }

  publish(bookId: string, ordinal: number, draftId: string | null, expectedDictionaryId: string | null): void {
    this.#write(() => {
      const book = this.#book(bookId);
      if (!this.#chapter(bookId, ordinal)) throw new ReadingDraftError('invalid_anchor');
      const heads = this.#heads(bookId, book);
      if (draftId === null) {
        // A rules-only publication keeps the chapter's existing annotation snapshot.
        if (heads.dictionary_revision_id !== expectedDictionaryId) throw new ReadingDraftError('diff_stale');
        return;
      }
      if (heads.draft_id !== draftId) throw new ReadingDraftError('diff_stale');
      const draft = this.#draft(bookId, book, draftId);
      const target = draft.dictionary_revision_id;
      const base = draft.base_dictionary_revision_id;
      const atBase = heads.dictionary_revision_id === base && expectedDictionaryId === base;
      const advancedByDraft = heads.dictionary_revision_id === target
        && (expectedDictionaryId === base || expectedDictionaryId === target)
        && Boolean(this.#db.prepare('SELECT 1 FROM tts_reading_chapter_publications WHERE draft_id = ?').get(draftId));
      if (!atBase && !advancedByDraft) throw new ReadingDraftError('diff_stale');
      if (target !== null && target !== heads.dictionary_revision_id) {
        this.#db.prepare(`INSERT INTO tts_dictionary_heads (book_id, dictionary_revision_id) VALUES (?, ?)
          ON CONFLICT (book_id) DO UPDATE SET dictionary_revision_id = excluded.dictionary_revision_id`).run(bookId, target);
      }
      this.#db.prepare(`INSERT INTO tts_reading_chapter_publications (book_id, content_version, content_hash, chapter_ordinal, draft_id)
        VALUES (?, ?, ?, ?, ?) ON CONFLICT (book_id, content_version, content_hash, chapter_ordinal)
        DO UPDATE SET draft_id = excluded.draft_id WHERE draft_id <> excluded.draft_id`)
        .run(bookId, book.content_version, book.content_hash, ordinal, draftId);
    });
  }

  #book(bookId: string): BookVersion {
    const book = this.#db.prepare('SELECT content_version, content_hash FROM books WHERE id = ?').get(bookId) as BookVersion | undefined;
    if (!book) throw new ReadingDraftError('book_not_found');
    return book;
  }

  #chapter(bookId: string, ordinal: number): Chapter | undefined {
    return this.#db.prepare('SELECT ordinal, title, text, content_hash FROM chapters WHERE book_id = ? AND ordinal = ?')
      .get(bookId, ordinal) as Chapter | undefined;
  }

  #heads(bookId: string, book: BookVersion) {
    const draft = this.#db.prepare(`SELECT draft_id FROM tts_reading_draft_heads
      WHERE book_id = ? AND content_version = ? AND content_hash = ?`).get(bookId, book.content_version, book.content_hash);
    const dictionary = this.#db.prepare('SELECT dictionary_revision_id FROM tts_dictionary_heads WHERE book_id = ?').get(bookId);
    return { draft_id: (draft?.draft_id as string | undefined) ?? null,
      dictionary_revision_id: (dictionary?.dictionary_revision_id as string | undefined) ?? null };
  }

  #draft(bookId: string, book: BookVersion, id: string): Draft {
    const draft = this.#db.prepare(`SELECT id, content_version, content_hash, dictionary_revision_id, base_dictionary_revision_id,
      edit_ids_json, expressions_json, pauses_json FROM tts_reading_drafts WHERE id = ? AND book_id = ? AND content_version = ? AND content_hash = ?`)
      .get(id, bookId, book.content_version, book.content_hash) as Draft | undefined;
    if (!draft) throw new ReadingDraftError('diff_stale');
    return draft;
  }

  #edits(bookId: string, draft: Draft, ordinal: number | null = null): Edit[] {
    return this.#db.prepare(`SELECT e.id, e.chapter_ordinal, e.chapter_hash, e.source, e.start, e.end, e.original_hash,
      e.pinyin_json, e.replacement FROM json_each(?) j JOIN tts_pronunciation_edits e ON e.id = j.value
      WHERE e.book_id = ? AND e.content_version = ? AND e.content_hash = ? AND (? IS NULL OR e.chapter_ordinal = ?)
      ORDER BY j.key`).all(draft.edit_ids_json, bookId, draft.content_version, draft.content_hash, ordinal, ordinal) as Edit[];
  }

  #dictionary(bookId: string, id: string | null): { readings: DictionaryEntry[]; pauses: PauseEntry[] } {
    if (id === null) return { readings: [], pauses: [] };
    const row = this.#db.prepare('SELECT entries_json FROM tts_dictionary_revisions WHERE id = ? AND book_id = ?').get(id, bookId);
    if (!row) throw new ReadingDraftError('diff_stale');
    const entries = JSON.parse(String(row.entries_json)) as (DictionaryEntry | PauseEntry)[];
    return { readings: entries.filter(entry => 'pinyin' in entry), pauses: entries.filter(entry => 'pause_after_ms' in entry) };
  }

  #verifiedDictionary<T extends DictionaryEntry | PauseEntry>(bookId: string, entries: T[]): T[] {
    const chapters = new Map<number, Chapter | undefined>();
    return entries.filter(entry => {
      const { evidence, original } = entry;
      if (!chapters.has(evidence.chapter_ordinal)) chapters.set(evidence.chapter_ordinal, this.#chapter(bookId, evidence.chapter_ordinal));
      const chapter = chapters.get(evidence.chapter_ordinal);
      if (!chapter) return false;
      const text = sourceText(chapter, evidence.source);
      return hasOriginal(text, evidence, original) && completeWord(text, evidence.start, evidence.end, 'context' in entry ? entry.context : null)
        && ('pinyin' in entry ? validateReading(original, entry.pinyin, entry.replacement) : isPauseDuration(entry.pause_after_ms));
    });
  }

  #dictionaryChanges(bookId: string, previous: DictionaryEntry[], next: DictionaryEntry[], before: PauseEntry[], after: PauseEntry[]): number[] {
    const oldEntries = this.#verifiedDictionary(bookId, previous);
    const newEntries = this.#verifiedDictionary(bookId, next);
    const readingKey = (entry: DictionaryEntry) => JSON.stringify([entryKey(entry), entry.pinyin, entry.replacement]);
    const oldKeys = new Set(oldEntries.map(readingKey));
    const newKeys = new Set(newEntries.map(readingKey));
    const changed = [...oldEntries.filter((entry) => !newKeys.has(readingKey(entry))),
      ...newEntries.filter((entry) => !oldKeys.has(readingKey(entry)))];
    const oldPauses = this.#verifiedDictionary(bookId, before);
    const newPauses = this.#verifiedDictionary(bookId, after);
    const checkPauses = JSON.stringify(oldPauses) !== JSON.stringify(newPauses);
    if (!changed.length && !checkPauses) return [];
    const affected: number[] = [];
    const chapters = this.#db.prepare('SELECT ordinal, title, text, content_hash FROM chapters WHERE book_id = ? ORDER BY ordinal');
    for (const row of chapters.iterate(bookId)) {
      const chapter = row as Chapter;
      if (dictionaryCandidates(chapter, changed).length || (checkPauses &&
        JSON.stringify(pauseCandidates(chapter, oldPauses, [])) !== JSON.stringify(pauseCandidates(chapter, newPauses, []))))
        affected.push(chapter.ordinal);
    }
    return affected;
  }

  #read<T>(work: () => T): T {
    if (this.#db.isTransaction) return work();
    this.#db.exec('BEGIN');
    try {
      const result = work();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  #write<T>(work: () => T): T {
    if (!this.#db.isTransaction) return withImmediateTransaction(this.#db, work);
    this.#db.exec('SAVEPOINT tts_reading_drafts_write');
    try {
      const result = work();
      this.#db.exec('RELEASE tts_reading_drafts_write');
      return result;
    } catch (error) {
      this.#db.exec('ROLLBACK TO tts_reading_drafts_write; RELEASE tts_reading_drafts_write');
      throw error;
    }
  }
}
