import { setImmediate } from "node:timers/promises";
import { inflateSync } from "node:zlib";
import { JSDOM } from "jsdom";
import { MOBI } from "../../client/vendor/foliate-js/mobi.js";
import type { ConvertedBook } from "./converted-book.ts";
import { MAX_DOCUMENT_BYTES } from "./import-staging.ts";

const MIB = 1024 ** 2;
const MAX_TEXT = 32 * MIB;
const MAX_SECTION = 8 * MIB;
const MAX_RECORD = 64 * 1024;
const MAX_CHAPTERS = 5000;
const MAX_DEPTH = 96;
const NONE = 0xffffffff;
const XHTML = "http://www.w3.org/1999/xhtml";
const SVG = "http://www.w3.org/2000/svg";
const EPUB = "http://www.idpf.org/2007/ops";

type KindleErrorCode = "KINDLE_INVALID" | "KINDLE_DRM" | "KINDLE_LIMIT_EXCEEDED";
class KindleError extends Error {
  readonly code: KindleErrorCode;

  constructor(code: KindleErrorCode, options?: ErrorOptions) {
    super({
      KINDLE_INVALID: "Kindle 文件结构无效或缺少可读取的章节。",
      KINDLE_DRM: "不支持导入加密或带 DRM 的 Kindle 电子书。",
      KINDLE_LIMIT_EXCEEDED: "Kindle 文件的大小或结构超过导入限制。",
    }[code], options);
    this.name = "KindleError";
    this.code = code;
  }
}

function invalid(): never { throw new KindleError("KINDLE_INVALID"); }
function limit(): never { throw new KindleError("KINDLE_LIMIT_EXCEEDED"); }

function check(condition: unknown): asserts condition {
  if (!condition) invalid();
}

function ascii(bytes: Buffer, start: number, end: number): string {
  return bytes.toString("latin1", start, end);
}

function readContainer(bytes: Buffer) {
  if (bytes.length > MAX_DOCUMENT_BYTES) limit();
  check(bytes.length >= 78 && ascii(bytes, 60, 68) === "BOOKMOBI");
  const count = bytes.readUInt16BE(76);
  const tableEnd = 78 + count * 8;
  check(count && tableEnd <= bytes.length);
  const offsets = Array.from({ length: count }, (_, i) => bytes.readUInt32BE(78 + i * 8));
  offsets.push(bytes.length);
  check(offsets.every((offset, i) => offset >= tableEnd && (i === 0 || offset >= offsets[i - 1])));

  function record(index: number): Buffer {
    check(Number.isSafeInteger(index) && index >= 0 && index < count);
    return bytes.subarray(offsets[index], offsets[index + 1]);
  }

  function header(index: number) {
    const data = record(index);
    check(data.length >= 16);
    if (data.readUInt16BE(12)) throw new KindleError("KINDLE_DRM");
    check(data.length >= 248 && ascii(data, 16, 20) === "MOBI");
    if (data.length > MIB) limit();
    const end = 16 + data.readUInt32BE(20);
    const version = data.readUInt32BE(36);
    check(end >= 132 && end <= data.length && (version < 8 || end >= 264));
    const length = data.readUInt32BE(4);
    const textRecords = data.readUInt16BE(8);
    if (length > MAX_TEXT || textRecords > 8192) limit();
    check(textRecords && index + textRecords < count);
    const compression = data.readUInt16BE(0);
    check(compression === 1 || compression === 2 || compression === 17480);
    const encoding = data.readUInt32BE(28);
    const exth = new Map<number, Buffer[]>();
    if (data.readUInt32BE(128) & 64) {
      check(end + 12 <= data.length && ascii(data, end, end + 4) === "EXTH");
      const stop = end + data.readUInt32BE(end + 4);
      const entries = data.readUInt32BE(end + 8);
      check(stop <= data.length && stop >= end + 12 && entries <= (stop - end - 12) / 8);
      let pos = end + 12;
      for (let i = 0; i < entries; i++) {
        check(pos + 8 <= stop);
        const type = data.readUInt32BE(pos);
        const size = data.readUInt32BE(pos + 4);
        check(size >= 8 && pos + size <= stop);
        const value = data.subarray(pos + 8, pos + size);
        const values = exth.get(type);
        if (values) values.push(value);
        else exth.set(type, [value]);
        pos += size;
      }
    }
    return { index, data, end, version, length, textRecords, compression, encoding, exth };
  }

  const first = header(0);
  const boundary = first.exth.get(121)?.at(-1);
  check(!boundary || boundary.length === 4);
  const next = boundary?.readUInt32BE(0) ?? NONE;
  const selected = first.version < 8 && next !== NONE ? header(next) : first;
  check(selected === first || selected.version >= 8);
  return { selected, record, offsets };
}

type Header = ReturnType<typeof readContainer>["selected"];
type RecordReader = (index: number) => Buffer;

// Foliate's INDX reader assumes every variable-length field ends inside the record.
// Check its bounds before handing it an index, including optional navigation indices.
function validateIndex(read: RecordReader, index: number, kind: "ncx" | "guide" | "skel" | "frag"): void {
  const root = read(index);
  check(root.length >= 64 && ascii(root, 0, 4) === "INDX");
  const start = root.readUInt32BE(4);
  const rows = root.readUInt32BE(24);
  const strings = root.readUInt32BE(52);
  check(start >= 56 && start + 12 <= root.length && ascii(root, start, start + 4) === "TAGX");
  const length = root.readUInt32BE(start + 4);
  const controls = root.readUInt32BE(start + 8);
  check(length >= 12 && length % 4 === 0 && start + length <= root.length && controls <= 64);
  if (length > 1024 || rows > MAX_CHAPTERS || strings > 128) limit();
  const tags = [];
  let control = 0;
  for (let pos = start + 12; pos < start + length; pos += 4) {
    const [tag, values, mask, end] = root.subarray(pos, pos + 4);
    if (end & 1) control++;
    else {
      check(control < controls && mask && values);
      const unit = mask & -mask;
      tags.push({ tag, values, mask, unit, control, multi: mask !== unit });
    }
  }

  function variable(record: Buffer, pos: number, end: number): [number, number] {
    let value = 0;
    for (let i = 0; i < 4 && pos < end; i++) {
      const byte = record[pos++];
      value = value * 128 + (byte & 127);
      if (byte & 128) return [value, pos];
    }
    return invalid();
  }

  let stringBytes = 0;
  for (let i = 0; i < strings; i++) {
    const record = read(index + 1 + rows + i);
    stringBytes += record.length;
    if (stringBytes > MIB) limit();
    for (let pos = 0; pos < record.length;) {
      // Kindle producers can pad the last CNCX string to a four-byte boundary.
      if (record.length - pos <= 3 && record.subarray(pos).every((byte) => byte === 0)) break;
      const [size, next] = variable(record, pos, record.length);
      pos = next + size;
      check(pos <= record.length);
    }
  }

  let entries = 0;
  const parents: (number | undefined)[] = [];
  for (let i = 0; i < rows; i++) {
    const record = read(index + 1 + i);
    check(record.length >= 56 && ascii(record, 0, 4) === "INDX");
    const idxt = record.readUInt32BE(20);
    const count = record.readUInt32BE(24);
    entries += count;
    if (entries > MAX_CHAPTERS) limit();
    check(idxt >= 56 && idxt + 4 + count * 2 <= record.length && ascii(record, idxt, idxt + 4) === "IDXT");
    for (let j = 0; j < count; j++) {
      const entry = record.readUInt16BE(idxt + 4 + j * 2);
      const end = j + 1 < count ? record.readUInt16BE(idxt + 6 + j * 2) : idxt;
      check(entry >= 56 && entry < end && end <= idxt);
      const controlStart = entry + 1 + record[entry];
      let pos = controlStart + controls;
      check(pos <= end);
      const fields = tags.map(({ tag, values, mask, unit, control, multi }) => {
        const bits = record[controlStart + control] & mask;
        if (multi && bits === mask) {
          const [size, next] = variable(record, pos, end);
          pos = next;
          return { tag, count: 0, size };
        }
        return { tag, count: bits / unit * values, size: 0 };
      });
      const first = new Map<number, number>();
      for (const { tag, count, size } of fields) {
        const stop = size ? pos + size : end;
        check(stop <= end);
        for (let n = 0; size ? pos < stop : n < count; n++) {
          const [value, next] = variable(record, pos, stop);
          if (n === 0) first.set(tag, value);
          pos = next;
        }
      }
      if (kind === "skel" && (first.get(1) ?? 0) > 512) limit();
      if (kind === "ncx") parents.push(first.get(21));
    }
  }
  for (let index = 0; index < parents.length; index++) {
    let parent = parents[index];
    for (let depth = 0; parent !== undefined && parent < parents.length; depth++) {
      if (depth >= MAX_DEPTH || parent === index) invalid();
      parent = parents[parent];
    }
  }
}

function readHuffText(header: Header, read: RecordReader) {
  const start = header.data.readUInt32BE(112);
  const count = header.data.readUInt32BE(116);
  check(count >= 2 && count <= 1024);
  const huff = read(start);
  check(huff.length >= 16 && ascii(huff, 0, 4) === "HUFF");
  const fast = huff.readUInt32BE(8);
  const slow = huff.readUInt32BE(12);
  check(fast + 1024 <= huff.length && slow + 256 <= huff.length);
  const dictionary: { data: Buffer; literal: boolean; active?: boolean }[] = [];
  let total = 0;
  for (let i = 1; i < count; i++) {
    const cdic = read(start + i);
    check(cdic.length >= 16 && ascii(cdic, 0, 4) === "CDIC");
    const offset = cdic.readUInt32BE(4);
    const entries = cdic.readUInt32BE(8);
    const codeLength = cdic.readUInt32BE(12);
    if (entries > 65536) limit();
    check(offset >= 16 && codeLength <= 16 && (i === 1 || entries === total));
    total = entries;
    const size = Math.min(2 ** codeLength, total - dictionary.length);
    check(offset + size * 2 <= cdic.length);
    for (let j = 0; j < size; j++) {
      const pos = offset + cdic.readUInt16BE(offset + j * 2);
      check(pos >= offset + size * 2 && pos + 2 <= cdic.length);
      const flags = cdic.readUInt16BE(pos);
      const end = pos + 2 + (flags & 0x7fff);
      check(end <= cdic.length);
      dictionary.push({ data: cdic.subarray(pos + 2, end), literal: Boolean(flags & 0x8000) });
    }
  }
  check(total && dictionary.length === total);

  let cached = 0;
  let work = 0;
  function decode(bytes: Buffer, depth = 0): Buffer {
    if (depth > 32 || bytes.length > MAX_RECORD) limit();
    const result = Buffer.allocUnsafe(MAX_RECORD);
    let size = 0;
    for (let bit = 0; bit < bytes.length * 8;) {
      if (++work > MAX_TEXT) limit();
      const i = bit >>> 3;
      const shift = bit & 7;
      const word = ((bytes[i] << 24) | (bytes[i + 1] << 16) | (bytes[i + 2] << 8) | bytes[i + 3]);
      const bits = ((word << shift) | ((bytes[i + 4] ?? 0) >>> (8 - shift))) >>> 0;
      const cell = huff.readUInt32BE(fast + (bits >>> 24) * 4);
      let length = cell & 31;
      let value = cell >>> 8;
      check(length > 0);
      if (!(cell & 128)) {
        while (bits >>> (32 - length) < huff.readUInt32BE(slow + (length - 1) * 8)) {
          check(++length <= 32);
        }
        value = huff.readUInt32BE(slow + (length - 1) * 8 + 4);
      }
      bit += length;
      if (bit > bytes.length * 8) break;
      const entry = dictionary[value - (bits >>> (32 - length))];
      check(entry && !entry.active);
      if (!entry.literal) {
        entry.active = true;
        const data = decode(entry.data, depth + 1);
        cached += data.length;
        if (cached > 16 * MIB) limit();
        entry.data = data;
        entry.literal = true;
        entry.active = false;
      }
      if (size + entry.data.length > MAX_RECORD) limit();
      entry.data.copy(result, size);
      size += entry.data.length;
    }
    return Buffer.from(result.subarray(0, size));
  }
  return (index: number) => decode(removeTrailing(read(index + 1), header.data.readUInt32BE(240)));
}

function removeTrailing(bytes: Buffer, flags: number): Buffer {
  for (let bits = flags >>> 1; bits; bits >>>= 1) {
    if (!(bits & 1)) continue;
    let length = 0;
    for (const byte of bytes.subarray(-4)) {
      if (byte & 128) length = 0;
      length = (length << 7) | (byte & 127);
    }
    check(length && length <= bytes.length);
    bytes = bytes.subarray(0, bytes.length - length);
  }
  if (flags & 1) {
    check(bytes.length);
    const length = (bytes[bytes.length - 1] & 3) + 1;
    check(length <= bytes.length);
    bytes = bytes.subarray(0, bytes.length - length);
  }
  return bytes;
}

const validXml = (value: string) => value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ud800-\udfff\ufffe\uffff]/gu, "");
const escapeXml = (value: string) => validXml(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;").replaceAll('"', "&quot;");
const plain = (value?: string | null) => validXml(value ?? "").replace(/\s+/gu, " ").trim() || undefined;
const heading = "h1,h2,h3,h4,h5,h6";
const pageBreak = /<\s*(?:mbp:)?pagebreak\b[^>]*>(?:\s*<\/\s*(?:mbp:)?pagebreak\s*>)?/gi;
const ELEMENTS = new Set(`a abbr address article aside b bdi bdo blockquote br caption cite code col colgroup
  dd del details dfn div dl dt em figcaption figure footer h1 h2 h3 h4 h5 h6 header hr i img ins kbd li
  main mark nav ol p pre q rp rt ruby s samp section small span strong sub summary sup table tbody td
  tfoot th thead time tr u ul var wbr`.split(/\s+/u));
const VOID = new Set(["br", "col", "hr", "img", "wbr"]);
const DROP = new Set(["applet", "audio", "button", "canvas", "embed", "form", "head", "iframe", "input", "link",
  "meta", "noscript", "object", "script", "select", "style", "template", "textarea", "video", "guide", "reference"]);
const ATTRIBUTES = ["abbr", "alt", "colspan", "dir", "height", "lang", "rowspan", "scope", "start", "title", "value", "width"];
const SAFE_STYLE = new Map([
  ["writing-mode", /^(?:horizontal-tb|vertical-rl|vertical-lr)$/i],
  ["text-orientation", /^(?:mixed|upright|sideways)$/i],
  ["text-combine-upright", /^(?:none|all|digits(?: [2-4])?)$/i],
]);

function imageExtension(bytes: Buffer): string | undefined {
  if (bytes.length >= 24 && bytes.readBigUInt64BE(0) === 0x89504e470d0a1a0an && ascii(bytes, 12, 16) === "IHDR") return "png";
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpg";
  if (bytes.length >= 20 && ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 12) === "WEBP") return "webp";
}

function unpadJpeg(bytes: Buffer): Buffer {
  if (bytes.length % 4 !== 0) return bytes;
  for (let padding = 1; padding <= 3 && bytes[bytes.length - padding] === 0; padding++) {
    const end = bytes.length - padding;
    if (bytes[end - 2] === 0xff && bytes[end - 1] === 0xd9) return bytes.subarray(0, end);
  }
  return bytes;
}

function createImages(read: RecordReader, resourceStart: number, count: number) {
  const images = new Map<string, Buffer>();
  const handled = new Map<number, string | undefined>();
  function extract(index: number): string | undefined {
    if (handled.has(index)) return handled.get(index);
    if (!Number.isSafeInteger(index) || index < 0 || resourceStart + index >= count) return;
    const bytes = read(resourceStart + index);
    const extension = imageExtension(bytes);
    const name = extension ? `image-${index + 1}.${extension}` : undefined;
    handled.set(index, name);
    if (name) {
      if (bytes.length > 32 * MIB || images.size >= 3000) limit();
      images.set(name, extension === "jpg" ? unpadJpeg(bytes) : bytes);
    }
    return name;
  }
  return { images, extract };
}

type AssetLookup = (element: Element) => string | undefined;

function serializeFragment(root: ParentNode, image: AssetLookup): { html: string; hasContent: boolean } {
  let hasContent = false;
  const ids = new Set<string>();
  const anchors = new Map<Element, string>();
  for (const element of root.querySelectorAll("[id],a[name]")) {
    const value = element.getAttribute("id") || element.getAttribute("name");
    if (value && !ids.has(value) && /^[^\s\u0000-\u001f\u007f]{1,256}$/u.test(value)) {
      ids.add(value);
      anchors.set(element, value);
    }
  }
  function serialize(node: Node, depth: number): string {
    if (depth > MAX_DEPTH) limit();
    if (node.nodeType === 3 || node.nodeType === 4) {
      const text = validXml(node.nodeValue ?? "");
      hasContent ||= Boolean(text.trim());
      return escapeXml(text);
    }
    if (node.nodeType !== 1) return "";
    const element = node as Element;
    const name = element.localName.toLowerCase();
    if (DROP.has(name)) return "";
    const id = anchors.get(element);
    if (element.namespaceURI === SVG || ((element.namespaceURI === XHTML || element.namespaceURI === null) && name === "img")) {
      const source = image(element);
      if (!source) return "";
      const alt = element.getAttribute("alt") ?? "";
      hasContent = true;
      return `<img${id ? ` id="${escapeXml(id)}"` : ""} src="${source}" alt="${escapeXml(alt)}" />`;
    }
    if (element.namespaceURI !== XHTML && element.namespaceURI !== null) return "";
    const content = Array.from(element.childNodes, (child) => serialize(child, depth + 1)).join("");
    if (!ELEMENTS.has(name)) return content;
    const attributes = id ? [`id="${escapeXml(id)}"`] : [];
    for (const attr of ATTRIBUTES) {
      const value = element.getAttribute(attr);
      if (value !== null) attributes.push(`${attr}="${escapeXml(value)}"`);
    }
    const fragment = element.getAttribute("href");
    const filepos = element.getAttribute("filepos");
    const local = filepos ? `pbs-kindle-${Number(filepos)}` : fragment?.startsWith("#") ? fragment.slice(1) : undefined;
    if (name === "a" && local && ids.has(local)) attributes.push(`href="#${escapeXml(local)}"`);
    const types = element.getAttributeNS(EPUB, "type") ?? element.getAttribute("epub:type");
    if (types?.split(/\s+/u).includes("toc")) attributes.push('role="doc-toc"');
    const style = (element.getAttribute("style") ?? "").split(";").flatMap((rule) => {
      const [key, value, extra] = rule.split(":").map((part) => part.trim().toLowerCase());
      return !extra && value && SAFE_STYLE.get(key)?.test(value) ? [`${key}: ${value}`] : [];
    });
    if (style.length) attributes.push(`style="${style.join("; ")}"`);
    const prefix = `<${name}${attributes.length ? ` ${attributes.join(" ")}` : ""}`;
    return VOID.has(name) ? `${prefix} />` : `${prefix}>${content}</${name}>`;
  }
  const html = Array.from(root.childNodes, (node) => serialize(node, 1)).join("").trim();
  return { html, hasContent };
}

type Chapter = ConvertedBook["chapters"][number];
type Boundary = { element: Element; title?: string };

function bodyOf(doc: Document): Element {
  const body = doc.body ?? doc.getElementsByTagNameNS("*", "body")[0];
  check(body);
  const pending: { element: Element; depth: number }[] = [{ element: body, depth: 0 }];
  while (pending.length) {
    const { element, depth } = pending.pop()!;
    if (depth > MAX_DEPTH) limit();
    for (const child of element.children) pending.push({ element: child, depth: depth + 1 });
  }
  return body;
}

function chapterParts(body: Element, boundaries: Boundary[], image: AssetLookup): (Chapter & { hasContent: boolean })[] {
  if (boundaries.length > MAX_CHAPTERS) limit();
  if (!boundaries.length) {
    const part = serializeFragment(body, image);
    if (Buffer.byteLength(part.html) >= MAX_SECTION) limit();
    return [{ ...part, title: plain(body.querySelector(heading)?.textContent) }];
  }
  const range = body.ownerDocument.createRange();
  range.selectNodeContents(body);
  let title: string | undefined;
  const chapters: (Chapter & { hasContent: boolean })[] = [];
  function add(root: DocumentFragment) {
    const part = serializeFragment(root, image);
    if (Buffer.byteLength(part.html) >= MAX_SECTION) limit();
    chapters.push({ ...part, title: title ?? plain(root.querySelector(heading)?.textContent) });
  }
  boundaries.sort((a, b) => a.element.compareDocumentPosition(b.element) & 4 ? -1 : 1);
  for (const { element, title: nextTitle } of boundaries) {
    if (!body.contains(element) || element === body) continue;
    const end = body.ownerDocument.createRange();
    end.setEndBefore(element);
    if (range.comparePoint(end.endContainer, end.endOffset) < 0) continue;
    range.setEnd(end.endContainer, end.endOffset);
    add(range.cloneContents());
    range.collapse(false);
    range.setEnd(body, body.childNodes.length);
    title = nextTitle;
  }
  add(range.cloneContents());
  return chapters;
}

function headingBoundaries(body: Element): Boundary[] {
  const headings = Array.from(body.querySelectorAll(heading));
  const level = headings.map((element) => element.localName).sort()[0];
  return headings.filter((element) => element.localName === level).map((element) => ({ element }));
}

type LegacyNavItem = { offset?: number; label: string; children?: LegacyNavItem[] };

async function legacyChapters(raw: Buffer, mobi: MOBI, parser: DOMParser, image: AssetLookup): Promise<Chapter[]> {
  const bytes = ascii(raw, 0, raw.length);
  const pages: { start: number; end: number }[] = [];
  let pageStart = 0;
  for (const match of bytes.matchAll(pageBreak)) {
    if (pages.length >= MAX_CHAPTERS) limit();
    pages.push({ start: pageStart, end: match.index });
    pageStart = match.index + match[0].length;
  }
  pages.push({ start: pageStart, end: raw.length });
  const parse = (text: string) => parser.parseFromString(text.replace(/<(a|div|span|p)(\s+[^<>]*?)?\s*\/>/gi, "<$1$2></$1>"), "text/html");
  const parsePage = ({ start, end }: typeof pages[number]) => {
    if (end - start > MAX_SECTION) limit();
    return parse(mobi.decode(raw.subarray(start, end)));
  };
  const targets = new Map<number, string | undefined>();
  function useIndex(items?: LegacyNavItem[]) {
    for (const entry of items ?? []) {
      if (entry.offset !== undefined && entry.offset < raw.length && !targets.has(entry.offset)) {
        targets.set(entry.offset, plain(entry.label));
      }
      useIndex(entry.children);
    }
  }
  useIndex(await mobi.getNCX());
  const guide = parsePage(pages[0]).querySelector('reference[type~="toc" i][filepos]');
  if (guide) {
    const pos = Number(guide.getAttribute("filepos"));
    const page = pages.find(({ end }) => end > pos);
    if (page) {
      for (const link of parsePage(page).querySelectorAll("a[filepos]")) {
        const value = link.getAttribute("filepos")!;
        const offset = Number(value);
        const label = plain(link.textContent);
        if (/^\d+$/.test(value) && label && offset < raw.length && !targets.has(offset)) targets.set(offset, label);
      }
    }
  }
  if (targets.size > MAX_CHAPTERS) limit();
  const navigation = Array.from(targets).sort(([a], [b]) => a - b);
  const chapters: Chapter[] = [];
  let cursor = 0;
  let outputBytes = 0;
  for (const [index, page] of pages.entries()) {
    if (index && index % 32 === 0) await setImmediate();
    if (page.end - page.start > MAX_SECTION) limit();
    const chunks = [];
    const markers: { id: string; title?: string }[] = [];
    let start = page.start;
    while (cursor < navigation.length && navigation[cursor][0] < page.end) {
      const [offset, title] = navigation[cursor++];
      let position = Math.max(start, offset);
      // A filepos can point inside an opening tag. Insert before that tag.
      const open = bytes.lastIndexOf("<", position - 1);
      const close = bytes.lastIndexOf(">", position - 1);
      if (position > start && open >= start && open > close) position = open;
      const id = `pbs-kindle-${offset}`;
      chunks.push(mobi.decode(raw.subarray(start, position)), `<a id="${id}"></a>`);
      markers.push({ id, title });
      start = position;
    }
    chunks.push(mobi.decode(raw.subarray(start, page.end)));
    const body = bodyOf(parse(chunks.join("")));
    const boundaries = markers.flatMap(({ id, title }) => {
      const element = body.ownerDocument.getElementById(id);
      return element ? [{ element, title }] : [];
    });
    const parts = chapterParts(body, navigation.length ? boundaries : headingBoundaries(body), image);
    parts.forEach(({ html, title, hasContent }, i) => {
      if (!hasContent) return;
      const size = Buffer.byteLength(html);
      outputBytes += size;
      if (outputBytes > MAX_TEXT) limit();
      const previous = chapters.at(-1);
      if (navigation.length && i === 0 && previous) {
        if (Buffer.byteLength(previous.html) + size + 1 >= MAX_SECTION) limit();
        previous.html += `\n${html}`;
      } else chapters.push({ title, html });
    });
    if (chapters.length > MAX_CHAPTERS) limit();
  }
  return chapters;
}

type NavItem = { href: string; label?: string; subitems?: NavItem[] };

type Kf8Book = {
  sections: { createDocument?: () => Promise<Document>; size?: number }[];
  toc?: NavItem[];
  loadRaw(start: number, end: number): Promise<Uint8Array>;
  splitTOCHref(href: string): [number, unknown];
  resolveHref(href: string): Promise<{ index: number; anchor: (doc: Document) => Element | null } | undefined>;
};

async function kf8Chapters(book: Kf8Book, image: AssetLookup): Promise<Chapter[]> {
  const bySection = new Map<number, NavItem[]>();
  function add(items?: NavItem[], depth = 0) {
    if (depth > MAX_DEPTH) limit();
    for (const item of items ?? []) {
      if (/^kindle:pos:fid:[0-9a-v]+:off:[0-9a-v]+$/i.test(item.href)) {
        const [index] = book.splitTOCHref(item.href);
        const list = bySection.get(index);
        if (list) list.push(item);
        else bySection.set(index, [item]);
      }
      add(item.subitems, depth + 1);
    }
  }
  add(book.toc);
  const chapters: Chapter[] = [];
  let outputBytes = 0;
  for (const [index, section] of book.sections.entries()) {
    // jsdom uses live ranges with weak references. Yield between batches so
    // their targets can be collected before parsing the remaining sections.
    if (index && index % 32 === 0) await setImmediate();
    if (!section.createDocument) continue;
    if ((section.size ?? 0) > MAX_SECTION) limit();
    const doc = await section.createDocument();
    const body = bodyOf(doc);
    const items = bySection.get(index) ?? [];
    const seen = new Set<Element>();
    const boundaries: Boundary[] = [];
    let title: string | undefined;
    for (const item of items) {
      const target = await book.resolveHref(item.href);
      const element = target?.anchor(doc);
      const label = plain(item.label);
      if (element && body.contains(element) && element !== body) {
        // Kindle offsets can refer to an anchor inside the heading itself.
        const boundary = element.closest(heading) ?? element;
        if (seen.has(boundary)) continue;
        seen.add(boundary);
        boundaries.push({ element: boundary, title: label });
      } else title ??= label;
    }
    const parts = chapterParts(body, boundaries.length ? boundaries : headingBoundaries(body), image);
    for (const part of parts) {
      if (!part.hasContent) continue;
      outputBytes += Buffer.byteLength(part.html);
      if (outputBytes > MAX_TEXT) limit();
      chapters.push({ title: part.title ?? title, html: part.html });
    }
    if (chapters.length > MAX_CHAPTERS) limit();
  }
  return chapters;
}

let converting = false;

/** Called by the isolated document conversion process. Foliate uses browser globals. */
export async function readKindle(bytes: Buffer): Promise<ConvertedBook> {
  if (converting) throw new Error("Kindle conversion already in progress");
  converting = true;
  try {
    return await convert(bytes);
  } catch (cause) {
    if (cause instanceof KindleError) throw cause;
    throw new KindleError("KINDLE_INVALID", { cause });
  } finally {
    converting = false;
  }
}

async function convert(bytes: Buffer): Promise<ConvertedBook> {
  const { selected, record, offsets } = readContainer(bytes);
  const read = (index: number) => record(selected.index + index);
  const kf8 = selected.version >= 8;
  function optionalIndex(offset: number, kind: "ncx" | "guide"): number {
    const index = offset + 4 <= selected.end ? selected.data.readUInt32BE(offset) : NONE;
    if (index === 0 || index === NONE) return NONE;
    try {
      validateIndex(read, index, kind);
      return index;
    } catch (error) {
      if (!(error instanceof KindleError) || error.code !== "KINDLE_INVALID") throw error;
      return NONE;
    }
  }
  const ncx = optionalIndex(244, "ncx");
  const guide = kf8 ? optionalIndex(260, "guide") : NONE;
  if (kf8) {
    validateIndex(read, selected.data.readUInt32BE(252), "skel");
    validateIndex(read, selected.data.readUInt32BE(248), "frag");
    const fdst = selected.data.readUInt32BE(192);
    if (fdst !== NONE && fdst !== 0) {
      const flows = read(fdst);
      if (ascii(flows, 0, 4) === "FDST") {
        check(flows.length >= 12 && flows.readUInt32BE(8) <= (flows.length - 12) / 8);
        if (flows.readUInt32BE(8) > 8192) limit();
      }
    }
  }
  const huff = selected.compression === 17480 ? readHuffText(selected, read) : undefined;
  const start = offsets[selected.index];
  const file = {
    slice(from: number, to?: number) {
      return { async arrayBuffer() {
        const data = Uint8Array.from(bytes.subarray(from, to));
        // Use the bounded HUFF reader below in place of Foliate's recursive decoder.
        if (huff && from === start && data.length >= 16) data.set([0, 1]);
        return data.buffer;
      } };
    },
  };
  const { window } = new JSDOM("");
  class KindleParser extends window.DOMParser {
    parseFromString(source: string, type: DOMParserSupportedType): Document {
      if (source.length > MAX_SECTION) limit();
      let tags = 0;
      for (let pos = source.indexOf("<"); pos !== -1; pos = source.indexOf("<", pos + 1)) {
        if (++tags > 100_000) limit();
      }
      const cleaned = validXml(source).replace(/<!DOCTYPE\s+[^>\[]*(?:\[[\s\S]*?\]\s*)?>/giu, "");
      const doc = super.parseFromString(cleaned, type);
      if (type === "application/xhtml+xml" && (doc.documentElement?.namespaceURI !== XHTML || !doc.body)) {
        return super.parseFromString(cleaned, "text/html");
      }
      return doc;
    }
  }
  // Foliate's browser globals are installed only for the life of this worker conversion.
  const globals = {
    document: window.document,
    DOMParser: KindleParser,
    XMLSerializer: window.XMLSerializer,
    CSS: { escape: (value: string) => value.replace(/["\\\u0000-\u001f\u007f]/gu, (c) => `\\${c.codePointAt(0)!.toString(16)} `) },
  };
  const previous = Object.entries(globals).map(([name, value]) => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
    return { name, descriptor };
  });
  try {
    class KindleMobi extends MOBI {
      loadRecord(index: number) {
        if (kf8 && this.headers) {
          // Foliate's KF8 initialization assumes EXTH and reads both optional indices.
          this.headers.exth ??= {};
          this.headers.mobi.indx = ncx;
          this.headers.kf8.guide = guide;
        }
        return super.loadRecord(index);
      }
    }
    const mobi = new KindleMobi({ unzlib: (data: Uint8Array) => inflateSync(data, { maxOutputLength: MAX_SECTION }) });
    const book = await mobi.open(file, { metadataOnly: !kf8 }) as Kf8Book | MOBI;
    if (!kf8) mobi.headers.mobi.indx = ncx;

    // Foliate decodes the standard Windows-1252 and UTF-8 encodings itself.
    const japanese = selected.encoding === 932 ? new TextDecoder("shift_jis") : undefined;
    if (japanese) mobi.decode = (data: AllowSharedBufferSource) => japanese.decode(data);
    const metadata = mobi.getMetadata();
    const exthText = (type: number) => selected.exth.get(type)?.map((data) => {
      const field = window.document.createElement("textarea");
      field.innerHTML = japanese!.decode(data);
      return field.value;
    });

    const records: Uint8Array[] = [];
    let textBytes = 0;
    for (let i = 0; i < selected.textRecords; i++) {
      const compressed = read(i + 1);
      if (compressed.length > MAX_RECORD) limit();
      if (!huff) removeTrailing(compressed, selected.data.readUInt32BE(240));
      const data = huff ? huff(i) : await mobi.loadText(i);
      textBytes += data.length;
      if (data.length > MAX_RECORD || textBytes > MAX_TEXT) limit();
      records.push(data);
    }
    const raw = Buffer.concat(records, textBytes);
    const assets = createImages(record, record(0).readUInt32BE(108), offsets.length - 1);
    const imageURI = (uri: string | null) => {
      const embed = /^kindle:embed:([0-9a-v]+)(?:\?[^\s]*)?$/i.exec(uri ?? "");
      return embed ? assets.extract(parseInt(embed[1], 32) - 1) : undefined;
    };
    let flows: Buffer | undefined;
    if (kf8) {
      // Supply the already bounded text buffer to Foliate's KF8 skeleton/flow assembler.
      (book as Kf8Book).loadRaw = async (start, end) => {
        check(Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && start <= end && end <= raw.length);
        if (end - start > MAX_SECTION) limit();
        return new Uint8Array(raw.buffer, raw.byteOffset + start, end - start);
      };
      const fdstIndex = selected.data.readUInt32BE(192);
      if (fdstIndex !== NONE && fdstIndex !== 0) {
        const fdst = read(fdstIndex);
        if (ascii(fdst, 0, 4) === "FDST") flows = fdst;
      }
    }
    const parser = new KindleParser();
    const flowImages = new Map<number, string | undefined>();
    const svgImage = (element: Element) => {
      const inner = element.localName === "image" ? element : element.getElementsByTagNameNS(SVG, "image")[0];
      return inner && imageURI(inner.getAttribute("href") ?? inner.getAttributeNS("http://www.w3.org/1999/xlink", "href"));
    };
    function flowImage(index: number): string | undefined {
      if (flowImages.has(index)) return flowImages.get(index);
      if (!flows || index < 1 || index >= flows.readUInt32BE(8)) return;
      const start = flows.readUInt32BE(12 + index * 8);
      const end = flows.readUInt32BE(16 + index * 8);
      check(start <= end && end <= raw.length);
      let image: string | undefined;
      // A KF8 image can be an SVG flow used to wrap an embedded raster image.
      if (/^\s*(?:<\?xml[^>]*>\s*)?<svg\b/i.test(mobi.decode(raw.subarray(start, Math.min(start + 512, end))))) {
        if (end - start > MAX_SECTION) limit();
        image = svgImage(parser.parseFromString(mobi.decode(raw.subarray(start, end)), "image/svg+xml").documentElement);
      }
      flowImages.set(index, image);
      return image;
    }
    const image: AssetLookup = (element) => {
      if (element.namespaceURI === SVG) return svgImage(element);
      const index = element.getAttribute("recindex");
      if (index && /^\d+$/.test(index)) return assets.extract(Number(index) - 1);
      const source = element.getAttribute("src");
      const flow = /^kindle:flow:([0-9a-v]+)(?:\?[^\s]*)?$/i.exec(source ?? "");
      return flow ? flowImage(parseInt(flow[1], 32)) : imageURI(source);
    };
    const chapters = kf8 ? await kf8Chapters(book as Kf8Book, image)
      : await legacyChapters(raw, mobi, parser, image);
    check(chapters.length);
    if (chapters.reduce((sum, chapter) => sum + Buffer.byteLength(chapter.html), 0) > MAX_TEXT) limit();
    const coverOffset = mobi.headers.exth?.coverOffset;
    const thumbnailOffset = mobi.headers.exth?.thumbnailOffset;
    const cover = assets.extract(coverOffset) ?? assets.extract(thumbnailOffset);
    const language = plain(Array.isArray(metadata.language) ? metadata.language[0] : metadata.language);
    return {
      title: plain((japanese ? exthText(503)?.at(-1) : undefined) ?? metadata.title),
      author: plain((japanese ? exthText(100) : metadata.author)?.join(", ")),
      summary: plain((japanese ? exthText(103)?.at(-1) : metadata.description)),
      language,
      chapters,
      ...(assets.images.size ? { images: assets.images } : {}),
      ...(cover ? { cover } : {}),
    };
  } finally {
    for (const { name, descriptor } of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
    window.close();
  }
}
