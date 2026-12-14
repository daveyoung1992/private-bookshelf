import { validateReading } from '../analysis/reading-hints.ts';
import { ReadingPlanError } from './reading-layout.ts';

export { hasGeneratedHeading, ReadingPlanError } from './reading-layout.ts';

type Source = 'heading' | 'text';
export type ReadingRange = { source: Source; start: number; end: number };
export type ReadingPronunciation = ReadingRange & {
  original: string;
  pinyin: string[];
  replacement: string | null;
  origin?: string;
};
export type ReadingPart = ReadingRange & {
  character_id: string | null;
  sentence_start: number;
  pronunciations: ReadingPronunciation[];
};

type Dialogue = { start: number; end: number; characterId: string | null };
type ReadingBreak = { source: Source; offset: number; kind: 'pause' | 'sentence' };
export type ChapterPlanInput = {
  title: string;
  text: string;
  language?: string;
  heading?: boolean;
  dialogue?: Dialogue[];
  pronunciations?: ReadingPronunciation[];
  protected_ranges?: ReadingRange[];
  breaks?: ReadingBreak[];
  limit?: number;
  /** Offline preview only. Never depend on instantaneous capacity, quota, or account holds. */
  fits?: (part: ReadingPart, text: string) => boolean;
};
type Diagnostic = {
  code:
    | 'forced_break'
    | 'invalid_dialogue'
    | 'invalid_break'
    | 'invalid_pronunciation'
    | 'pronunciation_boundary_conflict'
    | 'pronunciation_conflict'
    | 'replacement_unverified';
  source: Source;
  offset: number;
};
type ChapterPlan = { parts: ReadingPart[]; diagnostics: Diagnostic[] };

const MAX_PARTS = 64;
const MAX_WINDOW_UTF16 = 16_384;
const MAX_CODE_POINTS = 240;
const AUDIBLE_TEXT = /[\p{L}\p{N}\p{S}]/u;
const LINES = /[^\r\n\u2028\u2029]+/gu;
const ABBREVIATION = /(?:^|\s)([A-Z]{1,2}[a-z]{0,5}|[a-z]{1,3})\.\s*$/u;
const SENTENCE_END = /^[。.!！？?…]/u;
const SEMICOLON = /^[；;]/u;
const COMMA = /^[，,、]/u;
const COLON = /^[:：]/u;
const SPACE = /^\s+$/u;

function sentenceSegmenter(language?: string): Intl.Segmenter {
  try {
    return new Intl.Segmenter([language || 'en', 'en'], { granularity: 'sentence' });
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return new Intl.Segmenter('en', { granularity: 'sentence' });
  }
}

function indexGraphemes(text: string) {
  const values: string[] = [];
  const offsets: number[] = [];
  const points = [0];
  const indexes = new Map<number, number>();
  const openQuotes = new Set<number>();
  const closeQuotes = new Set<number>();
  const asciiQuotes = new Set<string>();
  for (const { segment, index } of new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(text)) {
    const position = values.length;
    indexes.set(index, position);
    offsets.push(index);
    points.push(points[position]! + [...segment].length);
    values.push(segment);
    if (/^[\r\n\u2028\u2029]/u.test(segment)) asciiQuotes.clear();
    if (segment === '"' || segment === "'") {
      const followsWord = /[\p{L}\p{N}\p{M}]$/u.test(values[position - 1] ?? '');
      const precedesWord = /^[\p{L}\p{N}]/u.test(text.slice(index + 1, index + 3));
      if (segment === "'" && followsWord && (precedesWord || !asciiQuotes.has(segment))) continue;
      if (asciiQuotes.delete(segment)) closeQuotes.add(position);
      else {
        asciiQuotes.add(segment);
        openQuotes.add(position);
      }
    } else if (/^[\p{Ps}\p{Pi}]/u.test(segment)) openQuotes.add(position);
    else if (/^[\p{Pe}\p{Pf}]/u.test(segment)) closeQuotes.add(position);
  }
  indexes.set(text.length, values.length);
  offsets.push(text.length);
  return { values, offsets, points, indexes, openQuotes, closeQuotes };
}

type Graphemes = ReturnType<typeof indexGraphemes>;

function* baselineSentences(
  text: string,
  { values, closeQuotes, openQuotes, indexes }: Graphemes,
  segmenter: Intl.Segmenter,
) {
  for (const block of text.matchAll(LINES)) {
    const blockEnd = block.index + block[0].length;
    let from = indexes.get(block.index)!;
    const end = indexes.get(blockEnd)!;
    for (const raw of segmenter.segment(block[0])) {
      const rawEnd = block.index + raw.index + raw.segment.length;
      if (rawEnd < blockEnd && ABBREVIATION.test(raw.segment)) continue;
      // ICU can include an opening quote immediately following terminal punctuation.
      // In that case the quote belongs to the next sentence, including nested openers.
      let offset = rawEnd;
      while (!indexes.has(offset)) offset++;
      let to = indexes.get(offset)!;
      if (to < end) {
        while (to > from && SPACE.test(values[to - 1]!)) to--;
        while (to > from && openQuotes.has(to - 1)) to--;
        while (closeQuotes.has(to)) to++;
      }
      while (from < to && SPACE.test(values[from]!)) from++;
      if (from < to) yield { from, to };
      from = Math.max(from, to);
    }
  }
}

function dialogueRuns(length: number, dialogue: Dialogue[], indexes: Map<number, number>, diagnostics: Diagnostic[]) {
  const events = new Map<number, Array<{ id: string | null; delta: number }>>();
  function add(at: number, id: string | null, delta: number) {
    if (!events.has(at)) events.set(at, []);
    events.get(at)!.push({ id, delta });
  }
  for (const { start, end, characterId } of dialogue) {
    const from = indexes.get(start);
    const to = indexes.get(end);
    if (from === undefined || to === undefined || from >= to) {
      diagnostics.push({ code: 'invalid_dialogue', source: 'text', offset: start });
      continue;
    }
    add(from, characterId, 1);
    add(to, characterId, -1);
  }
  const active = new Map<string | null, number>();
  const runs: Array<{ from: number; characterId: string | null }> = [{ from: 0, characterId: null }];
  for (const [from, changes] of [...events].sort(([a], [b]) => a - b)) {
    for (const { id, delta } of changes) {
      const count = (active.get(id) ?? 0) + delta;
      if (count) active.set(id, count);
      else active.delete(id);
    }
    if (from === length) break;
    const characterId = active.size === 1 ? (active.keys().next().value ?? null) : null;
    if (runs.at(-1)!.characterId === characterId) continue;
    if (from === 0) runs[0]!.characterId = characterId;
    else runs.push({ from, characterId });
  }
  return runs;
}

// Match complete words and their immediate contexts. Never assign a global reading to a polyphone.
const FIXED_READINGS = [
  ['相声', 0, '相', ['xiang4'], '向'],
  ['相聲', 0, '相', ['xiang4'], '向'],
  ['相遇', 0, '相', ['xiang1'], null],
  ['重重迷雾', 0, '重重', ['chong2', 'chong2'], '崇崇'],
  ['重重迷霧', 0, '重重', ['chong2', 'chong2'], '崇崇'],
  ['重重地', 0, '重重', ['zhong4', 'zhong4'], null],
  ['不甚了了', 2, '了了', ['liao3', 'liao3'], null],
  ['了了心愿', 0, '了了', ['liao3', 'le5'], null],
  ['了了心願', 0, '了了', ['liao3', 'le5'], null],
  ['走了。', 1, '了', ['le5'], null],
] as const;
const words = new Intl.Segmenter('zh', { granularity: 'word' });
function fixedReadings(text: string, source: Source): ReadingPronunciation[] {
  const result: ReadingPronunciation[] = [];
  const tokens = words.segment(text);
  for (const [context, shift, original, pinyin, replacement] of FIXED_READINGS) {
    for (let i = text.indexOf(context); i >= 0; i = text.indexOf(context, i + 1)) {
      if (tokens.containing(i)?.index !== i) continue;
      if (context.startsWith('相') && tokens.containing(i)?.segment !== context) continue;
      const start = i + shift;
      result.push({
        source,
        start,
        end: start + original.length,
        original,
        pinyin: [...pinyin],
        replacement,
        origin: 'dictionary',
      });
    }
  }
  return result;
}

function annotationPriority(origin?: string) {
  switch (origin) {
    case 'manual':
      return 3;
    case 'confirmed':
    case 'proper_name':
    case 'name':
      return 2;
    case 'fixed':
      return 2;
    case 'dictionary':
      return 1;
    default:
      return 0;
  }
}

type Mark = { value: ReadingPronunciation; from: number; to: number; priority: number };

function selectPronunciations(
  source: Source,
  text: string,
  graphemes: Graphemes,
  hard: number[],
  candidates: ReadingPronunciation[],
  diagnostics: Diagnostic[],
) {
  const marks: Mark[] = [];
  const report = (code: Diagnostic['code'], offset: number) => diagnostics.push({ code, source, offset });
  for (const value of candidates) {
    const { start, end, original, pinyin, replacement, origin } = value;
    const from = graphemes.indexes.get(start);
    const to = graphemes.indexes.get(end);
    if (
      from === undefined ||
      to === undefined ||
      from >= to ||
      text.slice(start, end) !== original ||
      !validateReading(original, pinyin, null)
    ) {
      report('invalid_pronunciation', start);
      continue;
    }
    if ((hard[lowerBound(hard, from + 1)] ?? Infinity) < to) {
      report('pronunciation_boundary_conflict', start);
      continue;
    }
    const priority = annotationPriority(origin);
    const usableReplacement = replacement !== null && priority > 0 && validateReading(original, pinyin, replacement);
    if (replacement !== null && !usableReplacement) report('replacement_unverified', start);
    const normalized = {
      ...value,
      pinyin: pinyin.map((syllable) => syllable.replaceAll('ü', 'v')),
      replacement: usableReplacement ? replacement : null,
    };
    marks.push({ value: normalized, from, to, priority });
  }
  marks.sort((a, b) => b.priority - a.priority || b.to - b.from - (a.to - a.from) || a.from - b.from);
  const occupied = new Uint8Array(graphemes.values.length);
  const selected: Mark[] = [];
  for (let i = 0; i < marks.length; ) {
    const rank = marks[i]!;
    const group: Mark[] = [];
    while (
      i < marks.length &&
      marks[i]!.priority === rank.priority &&
      marks[i]!.to - marks[i]!.from === rank.to - rank.from
    ) {
      const mark = marks[i++]!;
      // A higher-priority mark or an unresolved conflict already owns this range.
      if (!occupied.subarray(mark.from, mark.to).includes(1)) group.push(mark);
      else report('pronunciation_conflict', mark.value.start);
    }
    for (let j = 0; j < group.length; ) {
      const first = group[j++]!;
      let end = first.to;
      let conflict = false;
      while (j < group.length && group[j]!.from < end) {
        const other = group[j++]!;
        if (
          other.from !== first.from ||
          other.value.replacement !== first.value.replacement ||
          other.value.pinyin.join(' ') !== first.value.pinyin.join(' ')
        )
          conflict = true;
        end = Math.max(end, other.to);
      }
      occupied.fill(1, first.from, end);
      if (conflict) report('pronunciation_conflict', first.value.start);
      else selected.push(first);
    }
  }
  return selected.sort((a, b) => a.from - b.from);
}

function lowerBound(values: number[], target: number) {
  let left = 0;
  let right = values.length;
  while (left < right) {
    const mid = Math.floor((left + right) / 2);
    if (values[mid]! < target) left = mid + 1;
    else right = mid;
  }
  return left;
}

function punctuationRank(values: string[], closeQuotes: Set<number>, boundary: number) {
  let at = boundary - 1;
  while (closeQuotes.has(at)) at--;
  const point = values[at] ?? '';
  if (SENTENCE_END.test(point)) return 4;
  if (SEMICOLON.test(point)) return 3;
  if (COMMA.test(point)) return 2;
  return 0;
}

function compileSource(
  source: Source,
  text: string,
  input: ChapterPlanInput,
  limit: number,
  segmenter: Intl.Segmenter,
  diagnostics: Diagnostic[],
): ReadingPart[] {
  const graphemes = indexGraphemes(text);
  const { values, offsets, points, indexes, closeQuotes, openQuotes } = graphemes;
  const sentences = [...baselineSentences(text, graphemes, segmenter)];
  const runs = dialogueRuns(values.length, source === 'text' ? (input.dialogue ?? []) : [], indexes, diagnostics);
  const hard = [...new Set([...sentences.flatMap(({ from, to }) => [from, to]), ...runs.map(({ from }) => from)])].sort(
    (a, b) => a - b,
  );
  const marks = selectPronunciations(
    source,
    text,
    graphemes,
    hard,
    [...(input.pronunciations ?? []).filter((mark) => mark.source === source), ...fixedReadings(text, source)],
    diagnostics,
  );
  const protectedEdges = new Uint8Array(values.length + 1);
  for (const mark of marks) protectedEdges.fill(1, mark.from + 1, mark.to);
  for (const range of input.protected_ranges ?? []) {
    if (range.source !== source) continue;
    const from = indexes.get(range.start);
    const to = indexes.get(range.end);
    if (from === undefined || to === undefined || from >= to) throw new ReadingPlanError('invalid_anchor');
    if ((hard[lowerBound(hard, from + 1)] ?? Infinity) < to || points[to]! - points[from]! > limit) {
      throw new ReadingPlanError('unsplittable');
    }
    protectedEdges.fill(1, from + 1, to);
  }

  const pauses = new Set<number>();
  const extraSentences = new Set<number>();
  for (const hint of input.breaks ?? []) {
    if (hint.source !== source) continue;
    const at = indexes.get(hint.offset);
    if (
      (hint.kind !== 'pause' && hint.kind !== 'sentence') ||
      at === undefined ||
      at === 0 ||
      at === values.length ||
      protectedEdges[at]
    ) {
      diagnostics.push({ code: 'invalid_break', source, offset: hint.offset });
      continue;
    }
    // Move a hint past its closing quotes without crossing a role or sentence boundary.
    const hardIndex = lowerBound(hard, at);
    const stop = hard[hardIndex] ?? values.length;
    let boundary = at;
    while (boundary < stop && closeQuotes.has(boundary)) boundary++;
    if (protectedEdges[boundary]) continue;
    if (
      hint.kind === 'sentence' &&
      (punctuationRank(values, closeQuotes, boundary) >= 3 || COLON.test(values[boundary - 1]!))
    ) {
      extraSentences.add(boundary);
    } else pauses.add(boundary);
  }

  const parts: ReadingPart[] = [];
  let run = 0;
  let nextMark = 0;
  function emit(from: number, to: number, sentenceStart: number) {
    while (from < to && !protectedEdges[from + 1] && SPACE.test(values[from]!)) from++;
    while (to > from && !protectedEdges[to - 1] && SPACE.test(values[to - 1]!)) to--;
    const start = offsets[from]!;
    const end = offsets[to]!;
    if (!AUDIBLE_TEXT.test(text.slice(start, end))) return;
    function candidate(until: number): ReadingPart {
      const pronunciations: ReadingPronunciation[] = [];
      for (let index = nextMark; marks[index] && marks[index]!.from < until; index++) {
        const mark = marks[index]!;
        if (mark.from < from || mark.to > until) throw new ReadingPlanError('unsplittable');
        pronunciations.push(mark.value);
      }
      return {
        source,
        start,
        end: offsets[until]!,
        sentence_start: offsets[sentenceStart]!,
        character_id: runs[run]!.characterId,
        pronunciations,
      };
    }
    const proposed = candidate(to);
    if (input.fits && !input.fits(proposed, text.slice(start, end))) {
      // Search only within this rejected clip. Preserve every unaffected sentence and protected word.
      const cuts: Array<{ index: number; rank: number }> = [];
      for (let cut = to - 1; cut > from; cut--) {
        if (protectedEdges[cut] || !AUDIBLE_TEXT.test(text.slice(start, offsets[cut]))) continue;
        const risk = openQuotes.has(cut - 1) || closeQuotes.has(cut) || SENTENCE_END.test(values[cut]!);
        const rank = risk ? -1 : punctuationRank(values, closeQuotes, cut) || Number(pauses.has(cut));
        cuts.push({ index: cut, rank });
      }
      const choice = cuts
        .sort((a, b) => b.rank - a.rank)
        .find(({ index }) => input.fits!(candidate(index), text.slice(start, offsets[index])));
      if (!choice) throw new ReadingPlanError('unsplittable');
      if (choice.rank <= 0) diagnostics.push({ code: 'forced_break', source, offset: offsets[choice.index]! });
      emit(from, choice.index, sentenceStart);
      emit(choice.index, to, sentenceStart);
      return;
    }
    nextMark += proposed.pronunciations.length;
    parts.push(proposed);
  }

  function splitUnit(from: number, to: number, sentenceStart: number) {
    if (!AUDIBLE_TEXT.test(text.slice(offsets[from], offsets[to]))) return;
    while (to > from && !protectedEdges[to - 1] && SPACE.test(values[to - 1]!)) to--;
    while (from < to) {
      while (from < to && !protectedEdges[from + 1] && SPACE.test(values[from]!)) from++;
      const budget = points[from]! + limit;
      if (points[to]! <= budget) {
        emit(from, to, sentenceStart);
        break;
      }
      let fallback = 0;
      let lastLegal = 0;
      let best = 0;
      let bestRank = 0;
      for (let cut = from + 1; cut < to && points[cut]! <= budget; cut++) {
        if (protectedEdges[cut]) continue;
        lastLegal = cut;
        if (openQuotes.has(cut - 1) || closeQuotes.has(cut) || SENTENCE_END.test(values[cut]!)) continue;
        fallback = cut;
        const rank = punctuationRank(values, closeQuotes, cut) || Number(pauses.has(cut));
        if (rank > 0 && rank >= bestRank) {
          best = cut;
          bestRank = rank;
        }
      }
      const cut = best || fallback || lastLegal;
      if (!cut) throw new ReadingPlanError('unsplittable');
      if (!best) diagnostics.push({ code: 'forced_break', source, offset: offsets[cut]! });
      emit(from, cut, sentenceStart);
      from = cut;
    }
  }

  const extra = [...extraSentences].sort((a, b) => a - b);
  for (const { from, to } of sentences) {
    let start = from;
    let hint = lowerBound(extra, start + 1);
    while (start < to) {
      while (runs[run + 1] && runs[run + 1]!.from <= start) run++;
      const end = Math.min(to, runs[run + 1]?.from ?? to, extra[hint] ?? to);
      splitUnit(start, end, from);
      start = end;
      if (start === extra[hint]) hint++;
    }
  }

  let cursor = 0;
  for (const { start, end } of parts) {
    if (start < cursor || AUDIBLE_TEXT.test(text.slice(cursor, start))) throw new ReadingPlanError('unsplittable');
    cursor = end;
  }
  if (nextMark !== marks.length || AUDIBLE_TEXT.test(text.slice(cursor))) throw new ReadingPlanError('unsplittable');
  return parts;
}

export function compileChapterPlan(input: ChapterPlanInput): ChapterPlan {
  const limit = input.limit ?? MAX_CODE_POINTS;
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > MAX_CODE_POINTS ||
    !input.text.isWellFormed() ||
    (input.heading && !input.title.isWellFormed())
  )
    throw new ReadingPlanError('invalid_anchor');
  for (const range of input.protected_ranges ?? []) validateRange(range);
  const segmenter = sentenceSegmenter(input.language);
  const diagnostics: Diagnostic[] = [];
  const parts = input.heading ? compileSource('heading', input.title, input, limit, segmenter, diagnostics) : [];
  for (const part of compileSource('text', input.text, input, limit, segmenter, diagnostics)) parts.push(part);
  return { parts, diagnostics };
}

function validateRange({ source, start, end }: ReadingRange) {
  if (
    (source !== 'text' && source !== 'heading') ||
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end <= start
  ) {
    throw new ReadingPlanError('invalid_anchor');
  }
}

function firstPart(parts: ReadingPart[], range: ReadingRange) {
  let left = 0;
  let right = parts.length;
  while (left < right) {
    const mid = Math.floor((left + right) / 2);
    const part = parts[mid]!;
    if (part.source < range.source || (part.source === range.source && part.start < range.start)) left = mid + 1;
    else right = mid;
  }
  return left;
}

/** The caller validates the input range against its pinned source. Only whole canonical parts are returned. */
export function pageParts(
  plan: { parts: ReadingPart[] },
  range: ReadingRange,
): { parts: ReadingPart[]; next_offset: number | null } {
  validateRange(range);
  const parts: ReadingPart[] = [];
  for (let index = firstPart(plan.parts, range); index < plan.parts.length; index++) {
    const part = plan.parts[index]!;
    if (part.source !== range.source || part.end > range.end) break;
    if (parts.length === MAX_PARTS || part.end - range.start > MAX_WINDOW_UTF16) {
      return { parts, next_offset: part.start };
    }
    parts.push(part);
  }
  return { parts, next_offset: null };
}

export function resolveExactPart(plan: { parts: ReadingPart[] }, range: ReadingRange): ReadingPart | undefined {
  validateRange(range);
  const part = plan.parts[firstPart(plan.parts, range)];
  return part?.source === range.source && part.start === range.start && part.end === range.end ? part : undefined;
}
