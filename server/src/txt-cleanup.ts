import type { ParsedChapter } from "./txt-import-worker.ts";

const MAX_RULES = 20;
const MAX_ORDINAL = 5000;
const MAX_OUTPUT = 24 * 1024 * 1024;
const MAX_MATCHES_PER_RULE = 1_000_000;
const TRACE_LENGTH = 500;
export const SAMPLE_LENGTH = 2000;
const UNSUPPORTED = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/u;

export type CleanupRule = {
  name: string;
  find: string;
  replacement: string;
  regex: boolean;
  multiline: boolean;
  crossline: boolean;
  enabled: boolean;
  target: "text" | "title";
  chapter_ordinal: number | null;
};

export type CleanupStat = { rule_index: number; matches: number; changed: number; chapters_changed: number };
export type CleanupTrace = Omit<CleanupStat, "chapters_changed"> & {
  before: string;
  after: string;
  before_truncated: boolean;
  after_truncated: boolean;
};
export type CleanupResult =
  | { error: null; chapters: ParsedChapter[]; stats: CleanupStat[]; chapter_stats: CleanupStat[][]; trace: CleanupTrace[] }
  | { error: string; chapters: null; stats: []; chapter_stats: []; trace: [] };

export class CleanupInputError extends Error {}
export class InvalidCleanup extends Error {}

export type CleanupEdit = { start: number; end: number; value: string };
type ReplaceRule = (onEdit?: (edit: CleanupEdit) => void) => { output: string; matches: number; changed: number };
type WriteChapterRule = (chapter: ParsedChapter, rule: CleanupRule, ruleIndex: number, replaceRule: ReplaceRule) =>
  Pick<CleanupStat, "matches" | "changed">;

export function readCleanupRules(value: unknown): CleanupRule[] {
  if (!Array.isArray(value) || value.length > MAX_RULES) {
    throw new CleanupInputError(`cleanup_rules must be an array of at most ${MAX_RULES} rules`);
  }
  return value.map((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new CleanupInputError(`invalid cleanup rule ${index + 1}`);
    }
    const { name, find, replacement, regex, multiline, crossline, enabled, target, chapter_ordinal } = entry as Record<string, unknown>;
    if (typeof name !== "string" || !name.trim() || name.length > 80 || !name.isWellFormed()
      || typeof find !== "string" || !find.length || find.length > 300 || !find.isWellFormed()
      || typeof replacement !== "string" || replacement.length > 1000 || !replacement.isWellFormed()
      || UNSUPPORTED.test(replacement)
      || typeof regex !== "boolean" || typeof multiline !== "boolean" || typeof crossline !== "boolean"
      || typeof enabled !== "boolean" || (target !== "text" && target !== "title")
      || (chapter_ordinal !== null && (typeof chapter_ordinal !== "number" || !Number.isSafeInteger(chapter_ordinal)
        || chapter_ordinal < 1 || chapter_ordinal > MAX_ORDINAL))) {
      throw new CleanupInputError(`invalid cleanup rule ${index + 1}`);
    }
    return { name, find, replacement, regex, multiline, crossline, enabled, target, chapter_ordinal };
  });
}

export function countCodePoints(text: string): number {
  let count = 0;
  for (let offset = 0; offset < text.length; count++) {
    offset += text.codePointAt(offset)! > 0xffff ? 2 : 1;
  }
  return count;
}

export function textSample(text: string, limit: number): string {
  return [...text.slice(0, limit * 2)].slice(0, limit).join("");
}

// Expand the JavaScript replacement tokens without building an unbounded result.
function substitution(template: string, match: RegExpMatchArray, subject: string, remaining: number): string {
  let result = "";
  function append(value: string, start = 0, end = value.length) {
    if (end - start > remaining - result.length) throw new InvalidCleanup("cleanup output exceeds the size limit");
    result += value.slice(start, end);
  }
  for (let offset = 0; offset < template.length;) {
    const dollar = template.indexOf("$", offset);
    if (dollar === -1) {
      append(template, offset);
      break;
    }
    append(template, offset, dollar);
    offset = dollar + 1;
    const token = template[offset];
    if (token === "$" || token === "&" || token === "`" || token === "'") {
      offset++;
      if (token === "$") append("$");
      if (token === "&") append(match[0]);
      if (token === "`") append(subject, 0, match.index!);
      if (token === "'") append(subject, match.index! + match[0].length);
      continue;
    }
    if (token === "<" && match.groups) {
      const end = template.indexOf(">", offset + 1);
      if (end !== -1) {
        append(match.groups[template.slice(offset + 1, end)] ?? "");
        offset = end + 1;
        continue;
      }
    }
    if (token >= "0" && token <= "9") {
      const next = template[offset + 1];
      const one = Number(token);
      const two = next >= "0" && next <= "9" ? Number(token + next) : 0;
      if (two > 0 && two < match.length) {
        append(match[two] ?? "");
        offset += 2;
        continue;
      }
      if (one > 0 && one < match.length) {
        append(match[one] ?? "");
        offset++;
        continue;
      }
    }
    append("$");
  }
  return result;
}

function replace(
  subject: string, rule: CleanupRule, pattern: RegExp, remainingMatches: number,
  onEdit?: (edit: CleanupEdit) => void,
) {
  const template = rule.replacement.replace(/\r\n?/g, "\n");
  const expand = rule.regex && template.includes("$");
  let output = "";
  let offset = 0;
  let matches = 0;
  let changed = 0;
  function append(value: string, start = 0, end = value.length) {
    if (end - start > MAX_OUTPUT - output.length) throw new InvalidCleanup("cleanup output exceeds the size limit");
    output += value.slice(start, end);
  }
  function segment(start: number, end: number) {
    const text = subject.slice(start, end);
    for (const match of text.matchAll(pattern)) {
      if (++matches > remainingMatches) throw new InvalidCleanup("cleanup rule exceeds the match limit");
      const matchStart = start + match.index!;
      const value = expand ? substitution(template, match, text, MAX_OUTPUT - output.length - (matchStart - offset)) : template;
      if (value === match[0]) continue;
      changed++;
      append(subject, offset, matchStart);
      append(value);
      offset = matchStart + match[0].length;
      onEdit?.({ start: matchStart, end: offset, value });
    }
  }
  if (rule.crossline) segment(0, subject.length);
  else {
    // Each LF-delimited line is an independent match subject. Preserve separators.
    let start = 0;
    for (let newline = subject.indexOf("\n"); newline !== -1; newline = subject.indexOf("\n", start)) {
      segment(start, newline);
      start = newline + 1;
    }
    segment(start, subject.length);
  }
  if (changed) append(subject, offset);
  return { output: changed ? output : subject, matches, changed };
}

export function failedCleanup(error: string): CleanupResult {
  return { error, chapters: null, stats: [], chapter_stats: [], trace: [] };
}

export function createChapterCleanup(rules: CleanupRule[], traceOrdinal: number, chapterCount: number, validateFinal: boolean) {
  const stats: CleanupStat[] = rules.map((_, index) => ({ rule_index: index + 1, matches: 0, changed: 0, chapters_changed: 0 }));
  const totalLengths = rules.map(() => 0);
  const patterns = rules.map((rule, index) => {
    if (!rule.enabled) return null;
    if (rule.chapter_ordinal !== null && rule.chapter_ordinal > chapterCount) {
      throw new InvalidCleanup(`cleanup rule ${index + 1} targets a missing chapter`);
    }
    const find = rule.regex ? rule.find : rule.find.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    try { return new RegExp(find, `gu${rule.regex && rule.multiline ? "m" : ""}${rule.regex && rule.crossline ? "s" : ""}`); }
    catch { throw new InvalidCleanup(`invalid regex in cleanup rule ${index + 1}`); }
  });
  const trace: CleanupTrace[] = [];

  function apply(original: ParsedChapter, writeRule?: WriteChapterRule) {
    const chapter = { ...original };
    const chapterStats = rules.map((rule, index) => {
      const before = chapter[rule.target];
      const stat = stats[index];
      const pattern = patterns[index];
      let matches = 0;
      let changed = 0;
      if (pattern && (rule.chapter_ordinal === null || rule.chapter_ordinal === chapter.ordinal)) {
        const replaceRule: ReplaceRule = (onEdit) => replace(before, rule, pattern, MAX_MATCHES_PER_RULE - stat.matches, onEdit);
        if (writeRule) {
          ({ matches, changed } = writeRule(chapter, rule, index + 1, replaceRule));
        } else {
          const result = replaceRule();
          chapter[rule.target] = result.output;
          ({ matches, changed } = result);
        }
      }
      totalLengths[index] += chapter.text.length + chapter.title.length;
      if (totalLengths[index] > MAX_OUTPUT) throw new InvalidCleanup("cleanup output exceeds the size limit");
      const after = chapter[rule.target];
      const chapters_changed = before === after ? 0 : 1;
      stat.matches += matches;
      stat.changed += changed;
      stat.chapters_changed += chapters_changed;
      if (chapter.ordinal === traceOrdinal) {
        const beforeSample = textSample(before, TRACE_LENGTH);
        const afterSample = textSample(after, TRACE_LENGTH);
        trace.push({
          rule_index: index + 1, matches, changed, before: beforeSample, after: afterSample,
          before_truncated: beforeSample.length < before.length, after_truncated: afterSample.length < after.length,
        });
      }
      return { rule_index: index + 1, matches, changed, chapters_changed };
    });
    if (validateFinal) {
      if (chapter.text !== original.text && !chapter.text.trim() && original.text.trim()) {
        throw new InvalidCleanup(`cleanup would empty chapter ${chapter.ordinal} text`);
      }
      if (chapter.title !== original.title && (!chapter.title.trim() || chapter.title.length > 300 || /\n/u.test(chapter.title))) {
        throw new InvalidCleanup(`cleanup would leave chapter ${chapter.ordinal} with an invalid title`);
      }
    }
    if (chapter.text !== original.text) chapter.word_count = countCodePoints(chapter.text);
    return { chapter, chapterStats };
  }

  return { apply, stats, trace };
}

export function cleanChapters(
  originals: ParsedChapter[], rules: CleanupRule[], traceOrdinal: number, chapterCount: number,
  validateFinal: boolean,
): CleanupResult {
  try {
    const cleanup = createChapterCleanup(rules, traceOrdinal, chapterCount, validateFinal);
    const chapterStats: CleanupStat[][] = [];
    const chapters = originals.map((original) => {
      const result = cleanup.apply(original);
      chapterStats.push(result.chapterStats);
      return result.chapter;
    });
    return { error: null, chapters, stats: cleanup.stats, chapter_stats: chapterStats, trace: cleanup.trace };
  } catch (error) {
    if (error instanceof InvalidCleanup) return failedCleanup(error.message);
    throw error;
  }
}
