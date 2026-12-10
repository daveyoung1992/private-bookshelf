import { createChapterCleanup, InvalidCleanup, type CleanupEdit } from "./txt-cleanup.ts";
import type { ParsedChapter } from "./txt-import-worker.ts";

export type EpubTextNode = { value: string };
// A null part is a newline introduced by an XHTML block boundary.
export type EpubTextPart = EpubTextNode | null;

function normalizeLines(text: string): string {
  return text.replace(/[^\S\n]+/gu, " ").replace(/ *\n */gu, "\n").replace(/\n+/gu, "\n").trim();
}

export function extractEpubText(parts: EpubTextPart[]): string {
  return normalizeLines(parts.map((part) => part === null ? "\n" : part.value.replace(/[\t\r\n ]+/gu, " ")).join(""));
}

type Span = { part: EpubTextPart; offset: number; length: number; start: number; end: number };

// Project normalized offsets back into the sanitized text nodes. Collapsed
// whitespace shared by multiple nodes and structural newlines are read-only.
function* sourceSpans(parts: EpubTextPart[]): Generator<Span, undefined> {
  let offset = 0;
  let space: Span | undefined;
  for (const part of parts) {
    if (part === null) {
      space = { part: null, offset, length: 1, start: 0, end: 0 };
      continue;
    }
    for (const run of part.value.matchAll(/\s+|\S+/gu)) {
      const start = run.index;
      const end = start + run[0].length;
      if (/^\s/u.test(run[0])) {
        space = { part: space ? null : part, offset, length: 1, start, end };
        continue;
      }
      if (space && offset) {
        yield space;
        offset++;
      }
      space = undefined;
      yield { part, offset, length: end - start, start, end };
      offset += end - start;
    }
  }
  return undefined;
}

const spanEnd = (span: Span) => span.offset + span.length;
const rawOffset = (span: Span, offset: number) => offset === spanEnd(span) ? span.end : span.start + offset - span.offset;

function editText(parts: EpubTextPart[], fail: (reason: string) => never) {
  const spans = sourceSpans(parts);
  let current = spans.next().value;
  let previous: Span | undefined;
  let pending: { part: EpubTextNode; end: number; output: string } | undefined;

  function advance() {
    previous = current;
    current = spans.next().value;
  }

  function finish() {
    if (!pending) return;
    pending.part.value = pending.output + pending.part.value.slice(pending.end);
    pending = undefined;
  }

  function write({ start, end, value }: CleanupEdit) {
    if (value.includes("\n")) fail("would insert a line break into an XHTML text node");
    while (current && spanEnd(current) <= start) advance();
    let first = current;
    let last = current;
    if (start === end) {
      const left = current && current.offset < start ? current : previous;
      if (left?.part && current?.part && left.part !== current.part) fail("has an ambiguous insertion point between XHTML text nodes");
      first = last = current?.part ? current : left;
    } else {
      while (last && spanEnd(last) < end) {
        if (!last.part || last.part !== first?.part) fail("matches across XHTML text nodes or block boundaries");
        advance();
        last = current;
      }
    }
    if (!first?.part || last?.part !== first.part) return fail("matches across XHTML text nodes or block boundaries");
    const part = first.part;
    if (pending?.part !== part) {
      finish();
      pending = { part, end: 0, output: "" };
    }
    const from = rawOffset(first, start);
    pending.output += part.value.slice(pending.end, from) + value;
    pending.end = rawOffset(last, end);
  }

  return { write, finish };
}

type CleanupSession = ReturnType<typeof createChapterCleanup>;

export function cleanEpubChapter(
  session: CleanupSession, original: ParsedChapter, parts: EpubTextPart[], heading: EpubTextNode | undefined,
): ParsedChapter {
  const { chapter } = session.apply(original, (current, rule, index, replaceRule) => {
    const fail = (reason: string): never => {
      throw new InvalidCleanup(`EPUB cleanup rule ${index} in chapter ${original.ordinal} ${reason}`);
    };
    if (rule.target === "title") {
      const visible = heading && extractEpubText([heading]) === current.title ? heading : undefined;
      let editor: ReturnType<typeof editText> | undefined;
      const result = replaceRule(visible ? (edit) => {
        if (edit.value.includes("\n")) fail("would leave an invalid chapter title");
        (editor ??= editText([visible], fail)).write(edit);
      } : undefined);
      if (result.changed) {
        if (!result.output.trim() || result.output.length > 300 || /\n/u.test(result.output)) {
          return fail("would leave an invalid chapter title");
        }
        current.title = result.output.replace(/\s+/gu, " ").trim();
        if (editor) {
          editor.finish();
          current.text = extractEpubText(parts);
        }
      }
      return result;
    }
    let editor: ReturnType<typeof editText> | undefined;
    const result = replaceRule((edit) => (editor ??= editText(parts, fail)).write(edit));
    if (editor) {
      editor.finish();
      current.text = extractEpubText(parts);
      if (current.text !== normalizeLines(result.output)) fail("cannot be written back without changing nearby text");
    }
    return result;
  });
  return chapter;
}
