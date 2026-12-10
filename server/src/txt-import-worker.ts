import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { parentPort, workerData } from "node:worker_threads";
import { EpubZipError, readEpubZip } from "./epub-zip.ts";
import { readerEpub } from "./reader-epub.ts";
import { cleanChapters, countCodePoints, SAMPLE_LENGTH, textSample, type CleanupRule, type CleanupTrace } from "./txt-cleanup.ts";

type Encoding = "utf-8" | "gb18030";
export type PreviewSettings = {
  encoding: "auto" | Encoding;
  chapter_rule: "auto" | "paragraphs" | "none" | { pattern: string };
  cleanup_rules: CleanupRule[];
};
export type ParsedChapter = { ordinal: number; title: string; text: string; word_count: number };
export type SourceSpan = { start: number; end: number };
export type ParsedImport = {
  detected_encoding: Encoding | null;
  chapters: ParsedChapter[];
  source_spans: SourceSpan[];
  suggested_author: string | null;
  error: string | null;
};
export type CleanupTrial = {
  trace: CleanupTrace[];
  sample: { text: string; title: string; truncated: boolean; title_truncated: boolean } | null;
  error: string | null;
};
type HistoricalEpub = { path: string; hash: string };
export type EpubResult = Uint8Array | { error: string };
export type ImportWork =
  | { action: "parse"; path: string; settings: Pick<PreviewSettings, "encoding" | "chapter_rule"> }
  | { action: "cleanup"; chapters: ParsedChapter[]; rules: CleanupRule[]; traceOrdinal: number }
  | { action: "trial"; chapter: ParsedChapter; rules: CleanupRule[]; chapterCount: number }
  | { action: "epub"; book: Parameters<typeof readerEpub>[0]; chapters: ParsedChapter[]; historical?: HistoricalEpub };

const HEADING = /^(?:第[\d０-９零〇一二三四五六七八九十百千万两壹贰叁肆伍陆柒捌玖拾佰仟]+[章节卷回部篇集]|chapter\s+\d+\b|(?:序章|楔子|前言|后记|尾声|番外)(?=\s|[:：]|$))/iu;
const MAX_CHAPTERS = 5000;

class InvalidText extends Error {}

function parse(bytes: Buffer, settings: Pick<PreviewSettings, "encoding" | "chapter_rule">): ParsedImport {
  let encoding: Encoding | null = null;
  try {
    let text: string;
    const hasBom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
    if (settings.encoding === "auto" && !hasBom) {
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        encoding = "utf-8";
      } catch {
        text = new TextDecoder("gb18030", { fatal: true }).decode(bytes);
        encoding = "gb18030";
      }
    } else {
      const selected = settings.encoding === "auto" ? "utf-8" : settings.encoding;
      text = new TextDecoder(selected, { fatal: true }).decode(bytes);
      encoding = selected;
    }
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(text)) {
      throw new InvalidText("file contains unsupported control characters");
    }
    if (!text.trim()) throw new InvalidText("file has no text");
    text = text.replace(/\r\n?/g, "\n");
    const header = text.slice(0, 4096).split("\n", 30);
    let suggestedAuthor: string | null = null;
    for (const line of header) {
      if (HEADING.test(line.trim())) break;
      const author = line.match(/^(?:\s*作者|.{1,150}[\/／]\s*作者)\s*[:：]\s*([^』」】\]\n]{1,80})\s*[』」】\]]?\s*$/u)?.[1].trim();
      if (author) {
        suggestedAuthor = author;
        break;
      }
    }
    return { detected_encoding: encoding, ...splitChapters(text, settings.chapter_rule), suggested_author: suggestedAuthor, error: null };
  } catch (error) {
    if (error instanceof InvalidText || encoding === null) {
      return { detected_encoding: encoding, chapters: [], source_spans: [], suggested_author: null, error: error instanceof InvalidText ? error.message : "unable to decode file with selected encoding" };
    }
    throw error;
  }
}

function splitChapters(text: string, rule: PreviewSettings["chapter_rule"]) {
  const chapters: ParsedChapter[] = [];
  const source_spans: SourceSpan[] = [];
  // Use physical lines so the anchors are stable across supported decodings.
  let line = 0;
  let newline = text.indexOf("\n");
  function lineAt(offset: number): number {
    while (newline !== -1 && newline < offset) {
      line++;
      newline = text.indexOf("\n", newline + 1);
    }
    return line;
  }
  function add(title: string, sectionStart: number, bodyStart: number, end: number) {
    if (chapters.length >= MAX_CHAPTERS) throw new InvalidText(`chapter limit is ${MAX_CHAPTERS}`);
    const body = text.slice(bodyStart, end);
    chapters.push({ ordinal: chapters.length + 1, title, text: body, word_count: countCodePoints(body) });
    source_spans.push({ start: lineAt(sectionStart), end: lineAt(end - 1) + 1 });
  }

  if (rule === "paragraphs") {
    let start = 0;
    for (const separator of text.matchAll(/\n(?:[^\S\n]*\n)+/gu)) {
      if (separator.index > start) add(`第${chapters.length + 1}章`, start, start, separator.index);
      start = separator.index + separator[0].length;
    }
    if (start < text.length) add(`第${chapters.length + 1}章`, start, start, text.length);
    return { chapters, source_spans };
  }

  if (rule !== "none") {
    let heading = HEADING;
    if (typeof rule === "object") {
      try { heading = new RegExp(rule.pattern, "u"); }
      catch { throw new InvalidText("invalid chapter heading pattern"); }
    }
    let title: string | undefined;
    let sectionStart = 0;
    let start = 0;
    let lineStart = 0;
    while (lineStart < text.length) {
      const newline = text.indexOf("\n", lineStart);
      const lineEnd = newline === -1 ? text.length : newline;
      const next = newline === -1 ? text.length : newline + 1;
      const line = text.slice(lineStart, lineEnd).trim();
      if (line && line.length <= 300 && heading.test(line)) {
        const preceding = text.slice(start, lineStart);
        if (title || preceding.trim()) add(title ?? "序言", sectionStart, start, lineStart);
        title = line;
        sectionStart = lineStart;
        start = next;
      }
      lineStart = next;
    }
    if (title) add(title, sectionStart, start, text.length);
  }
  if (!chapters.length) add("正文", 0, 0, text.length);
  return { chapters, source_spans };
}

async function verifyHistoricalEpub({ path, hash }: HistoricalEpub, epub: Buffer, chapterCount: number): Promise<string | null> {
  // The two generated files can differ in the book metadata and navigation
  // title. Limit the read to the size expected for this rendered content.
  const file = await lstat(path).catch(() => null);
  const archivedBytes = file?.isFile() && file.size <= epub.byteLength + 64 * 1024
    ? await readFile(path).catch(() => null) : null;
  if (!archivedBytes || createHash("sha256").update(archivedBytes).digest("hex") !== hash) {
    return "historical EPUB is missing or damaged";
  }
  try {
    const archived = readEpubZip(archivedBytes);
    const rebuilt = readEpubZip(epub);
    const container = "META-INF/container.xml";
    const oldPackage = archived.get("EPUB/book.opf")?.toString();
    const packageXml = rebuilt.get("EPUB/book.opf")!.toString();
    // Keep the book identifier and the ordered spine and manifest.
    const structure = (opf: string) => opf.replace(/<\/dc:identifier>.*?<\/metadata>/su, "</dc:identifier></metadata>");
    const mismatch = "rebuilt chapters differ from the historical EPUB";
    if (archived.size !== rebuilt.size || !archived.get(container)?.equals(rebuilt.get(container)!)
      || !oldPackage || structure(oldPackage) !== structure(packageXml)) return mismatch;
    for (let ordinal = 1; ordinal <= chapterCount; ordinal++) {
      const member = `EPUB/chapter-${ordinal}.xhtml`;
      if (!archived.get(member)?.equals(rebuilt.get(member)!)) return mismatch;
    }
    return null;
  } catch (error) {
    if (!(error instanceof EpubZipError)) throw error;
    return `cannot verify the historical EPUB: ${error.message}`;
  }
}

const work = workerData as ImportWork;
if (work.action === "parse") {
  parentPort!.postMessage(parse(await readFile(work.path), work.settings));
} else if (work.action === "cleanup") {
  parentPort!.postMessage(cleanChapters(work.chapters, work.rules, work.traceOrdinal, work.chapters.length, true));
} else if (work.action === "trial") {
  const result = cleanChapters([work.chapter], work.rules, work.chapter.ordinal, work.chapterCount, false);
  const chapter = result.chapters?.[0];
  const text = chapter ? textSample(chapter.text, SAMPLE_LENGTH) : "";
  const title = chapter ? textSample(chapter.title, SAMPLE_LENGTH) : "";
  const trial: CleanupTrial = {
    trace: result.trace, error: result.error,
    sample: chapter ? { text, title, truncated: text.length < chapter.text.length, title_truncated: title.length < chapter.title.length } : null,
  };
  parentPort!.postMessage(trial);
} else {
  const epub = readerEpub(work.book, work.chapters);
  const error = work.historical ? await verifyHistoricalEpub(work.historical, epub, work.chapters.length) : null;
  if (error) {
    parentPort!.postMessage({ error } satisfies EpubResult);
  } else {
    const transferable = epub.byteOffset === 0 && epub.byteLength === epub.buffer.byteLength
      ? epub : Uint8Array.from(epub);
    parentPort!.postMessage(transferable, [transferable.buffer as ArrayBuffer]);
  }
}
