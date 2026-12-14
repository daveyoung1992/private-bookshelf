import { createHash } from "node:crypto";
import { DOMParser, type Element, type Node } from "../vendor/xmldom/lib/index.js";
import { bookCoverType, MAX_COVER_BYTES } from "./book-covers.ts";
import { EpubZipError, readEpubZip, writeEpubZip } from "./epub-zip.ts";
import { cleanEpubChapter, extractEpubText, type EpubTextNode, type EpubTextPart } from "./epub-cleanup.ts";
import { CleanupInputError, countCodePoints, createChapterCleanup, InvalidCleanup, readCleanupRules,
  type CleanupRule, type CleanupStat, type CleanupTrace } from "./txt-cleanup.ts";

const XHTML = "http://www.w3.org/1999/xhtml";
const OPF = "http://www.idpf.org/2007/opf";
const EPUB = "http://www.idpf.org/2007/ops";
const DC = "http://purl.org/dc/elements/1.1/";
const NCX = "http://www.daisy.org/z3986/2005/ncx/";
const CONTAINER = "urn:oasis:names:tc:opendocument:xmlns:container";
const XML = "http://www.w3.org/XML/1998/namespace";
const XML_ENCRYPTION = "http://www.w3.org/2001/04/xmlenc#";
const MIME_OPF = "application/oebps-package+xml";
const MAX_XML_BYTES = 8 * 1024 * 1024;
const MAX_CSS_CHARS = 512 * 1024;
const MAX_DEPTH = 96;
const MAX_CHAPTERS = 5000;

const errors = {
  EPUB_INVALID_XML: "EPUB 中的 XML 文档格式无效或含有不支持的声明。",
  EPUB_INVALID_PACKAGE: "EPUB 缺少有效的容器或书籍清单。",
  EPUB_UNSUPPORTED_VERSION: "仅支持导入 EPUB 2 或 EPUB 3。",
  EPUB_DRM: "不支持导入加密或带 DRM 的 EPUB。",
  EPUB_FIXED_LAYOUT: "不支持导入固定版式 EPUB。",
  EPUB_EXTERNAL_CONTENT: "EPUB 书籍清单引用了外部资源。",
  EPUB_MISSING_CHAPTER: "EPUB 缺少可读取的章节，或阅读顺序引用了不存在的章节。",
  EPUB_NO_TEXT: "EPUB 全书没有可朗读的正文。",
  EPUB_UNSUPPORTED_CHAPTER: "EPUB 的阅读顺序中包含不支持的章节格式。",
  EPUB_LIMIT_EXCEEDED: "EPUB 的文档大小或结构超过导入限制。",
} as const;

export class EpubDocumentError extends Error {
  readonly name = "EpubDocumentError";
  readonly code: keyof typeof errors;

  constructor(code: keyof typeof errors) {
    super(errors[code]);
    this.code = code;
  }
}

const warnings = {
  links: "已移除外部链接或无法定位到阅读包内的链接。",
  content: "已移除不支持或不安全的内容及属性。",
  styles: "已移除不支持的样式，仅保留安全的排版样式。",
  images: "已移除不支持或无法读取的图片。",
  cover: "EPUB 中声明的封面不可用。",
  fonts: "已移除 EPUB 中的混淆字体，阅读时使用设备字体。",
  navigation: "部分目录条目不可用，已用章节补充阅读目录。",
} as const;

type Chapter = { ordinal: number; title: string; text: string; word_count: number };
export type ParsedEpub = {
  title: string;
  author: string;
  language: string;
  summary?: string;
  warnings: string[];
  chapters: Chapter[];
  cover: Buffer | null;
  reader: Buffer;
  cleanup?: never;
};

export type EpubCleanupOptions = { rules: CleanupRule[]; chapter: number };
export type EpubCleanup = {
  error: string | null;
  stats: CleanupStat[];
  trace: CleanupTrace[];
  originalChapter: Chapter | null;
};
export type ParsedEpubWithCleanup = Omit<ParsedEpub, "reader" | "cleanup"> & (
  | { reader: Buffer; cleanup: EpubCleanup & { error: null } }
  | { reader: null; cleanup: EpubCleanup & { error: string } }
);

type ManifestEntry = { path: string; mediaType: string; properties: string[] };
type SpineEntry = { path: string; ordinal: number; id: string; filename: string; nonlinear: boolean; spread: string };
type Resource = { id: string; filename: string; mediaType: string };
type NavigationEntry = { label: string; href: string | null; children: NavigationEntry[] };
type Reference = { path: string; fragment: string };

const tokens = (value: string | null) => (value ?? "").trim().split(/\s+/u);
const isElement = (node: Node): node is Element => node.nodeType === 1;
const elements = (node: Node) => Array.from(node.childNodes).filter(isElement);
const children = (node: Element, name: string, namespace = node.namespaceURI) =>
  elements(node).filter((child) => child.localName === name && child.namespaceURI === namespace);
const first = (node: Element, name: string, namespace = node.namespaceURI) => children(node, name, namespace)[0];
const validXmlChars = (value: string) => value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ud800-\udfff\ufffe\uffff]/gu, "");
const xml = (value: string) => validXmlChars(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;").replaceAll('"', "&quot;");
const plain = (value: string | null | undefined, max: number) =>
  validXmlChars(value ?? "").replace(/\s+/gu, " ").trim().slice(0, max).trim();
const languageTag = (value: string) => /^[a-z]{2,8}(?:-[a-z0-9]{1,8}){0,8}$/i.test(value) ? value : "";

function readXml(bytes: Buffer, xhtmlDocument = false): Element {
  if (bytes.length > MAX_XML_BYTES) throw new EpubDocumentError("EPUB_LIMIT_EXCEEDED");
  let root: Element | null;
  try {
    const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le" :
      bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be" : "utf-8";
    const source = new TextDecoder(encoding, { fatal: true }).decode(bytes);
    // EPUB 2 commonly declares the legacy XHTML or NCX DTD. Remove simple declarations
    // before parsing; entity definitions and internal subsets are unsupported.
    let prepared = source;
    const doctype = /<!DOCTYPE/iu.exec(source);
    if (doctype) {
      const prolog = source.slice(0, doctype.index);
      const declaration = /^<!DOCTYPE\s+(?:html|ncx)(?:\s+(?:SYSTEM\s+(?:"[^"<>]*"|'[^'<>]*')|PUBLIC\s+(?:"[^"<>]*"|'[^'<>]*')\s+(?:"[^"<>]*"|'[^'<>]*')))?\s*>/u.exec(source.slice(doctype.index));
      if (!declaration || prolog.replace(/<\?[^?]*(?:\?(?!>)[^?]*)*\?>|<!--[\s\S]*?-->/gu, "").trim()) {
        throw new EpubDocumentError("EPUB_INVALID_XML");
      }
      prepared = prolog + source.slice(doctype.index + declaration[0].length);
      if (/<!doctype/iu.test(prepared)) throw new EpubDocumentError("EPUB_INVALID_XML");
    }
    root = new DOMParser({ onError() { throw new EpubDocumentError("EPUB_INVALID_XML"); } })
      .parseFromString(prepared, xhtmlDocument ? "application/xhtml+xml" : "application/xml").documentElement;
  } catch {
    throw new EpubDocumentError("EPUB_INVALID_XML");
  }
  if (!root) throw new EpubDocumentError("EPUB_INVALID_XML");
  const pending = [{ element: root, depth: 1 }];
  while (pending.length) {
    const { element, depth } = pending.pop()!;
    if (depth > MAX_DEPTH) throw new EpubDocumentError("EPUB_LIMIT_EXCEEDED");
    for (const child of elements(element)) pending.push({ element: child, depth: depth + 1 });
  }
  return root;
}

function externalReference(value: string): boolean {
  return /^(?:[a-z][a-z0-9+.-]*:|\/\/)/iu.test(value.trim());
}

function resolveReference(from: string, value: string): Reference | null {
  const source = value.trim();
  if (!source || externalReference(source)) return null;
  const separator = source.indexOf("#");
  const pathname = separator === -1 ? source : source.slice(0, separator);
  if (pathname.startsWith("/") || /[?\\]/u.test(pathname)) return null;
  try {
    const fragment = separator === -1 ? "" : decodeURIComponent(source.slice(separator + 1));
    if (!pathname) return { path: from, fragment };
    const path = from.split("/").slice(0, -1);
    for (const segment of pathname.split("/")) {
      const part = decodeURIComponent(segment);
      if (!part || /[\u0000-\u001f\u007f/\\:]/u.test(part)) return null;
      if (part === ".") continue;
      if (part === "..") {
        if (!path.length) return null;
        path.pop();
      } else {
        path.push(part);
      }
    }
    return path.length ? { path: path.join("/"), fragment } : null;
  } catch {
    return null;
  }
}

function anchorId(value: string): string | null {
  if (!value || value.length > 256 || /[\u0000-\u001f\u007f]/u.test(value)) return null;
  return /^[a-z0-9_-]+$/iu.test(value) ? `pbs-id-${value}` : `pbs-fragment-${Buffer.from(value).toString("hex")}`;
}

const ELEMENTS = new Set(`a abbr address article aside b bdi bdo blockquote br caption cite code col colgroup
  dd del details dfn div dl dt em figcaption figure footer h1 h2 h3 h4 h5 h6 header hgroup hr i img ins kbd
  li main mark nav ol p pre q rp rt ruby s samp section small span strong sub summary sup table tbody td
  tfoot th thead time tr u ul var wbr`.split(/\s+/u));
const VOID = new Set(["br", "col", "hr", "img", "wbr"]);
const BLOCK = new Set(`address article aside blockquote br caption dd details div dl dt figcaption figure footer
  h1 h2 h3 h4 h5 h6 header hgroup hr li main nav ol p pre section summary table td th tr ul`.split(/\s+/u));
const EPUB_TYPES = new Set(["noteref", "footnote", "endnote", "footnotes", "endnotes", "backlink", "toc", "pagebreak"]);
const CSS_PROPERTIES = new Set(`background-color border border-bottom border-bottom-color border-bottom-style
  border-bottom-width border-collapse border-color border-left border-left-color border-left-style border-left-width
  border-radius border-right border-right-color border-right-style border-right-width border-spacing border-style
  border-top border-top-color border-top-style border-top-width border-width box-sizing break-after break-before
  break-inside caption-side clear color column-count column-gap column-width direction display float font font-family
  font-size font-style font-variant font-weight height hyphens letter-spacing line-height list-style-position
  list-style-type margin margin-bottom margin-left margin-right margin-top max-height max-width min-height min-width
  object-fit orphans overflow-wrap padding padding-bottom padding-left padding-right padding-top page-break-after
  page-break-before page-break-inside ruby-align ruby-position table-layout text-align text-align-last text-combine-upright
  text-decoration text-decoration-color text-decoration-line text-decoration-style text-emphasis text-indent
  text-orientation text-transform unicode-bidi vertical-align white-space widows width word-break word-spacing
  writing-mode`.split(/\s+/u));

function withoutCssComments(css: string, warn: () => void): string {
  const parts: string[] = [];
  let start = 0;
  for (let open = css.indexOf("/*", start); open !== -1; open = css.indexOf("/*", start)) {
    parts.push(css.slice(start, open), " ");
    const close = css.indexOf("*/", open + 2);
    if (close === -1) {
      warn();
      return parts.join("");
    }
    start = close + 2;
  }
  parts.push(css.slice(start));
  return parts.join("");
}

function cssDeclarations(input: string, warn: () => void): string {
  const kept: string[] = [];
  for (const declaration of input.split(";")) {
    if (!declaration.trim()) continue;
    const colon = declaration.indexOf(":");
    const name = declaration.slice(0, colon).trim().toLowerCase();
    const value = declaration.slice(colon + 1).trim();
    if (colon < 1 || !CSS_PROPERTIES.has(name) || !/^[a-z0-9_ .#%,+\-\t\r\n'"/]+(?:\s*!important)?$/iu.test(value)) {
      warn();
      continue;
    }
    kept.push(`${name}:${value}`);
  }
  return kept.join(";");
}

function cssRules(input: string, warn: () => void): string {
  if (input.length > MAX_CSS_CHARS) {
    warn();
    return "";
  }
  const css = withoutCssComments(input, warn);
  const kept: string[] = [];
  let start = 0;
  let open = 0;
  let depth = 0;
  let nested = false;
  for (let index = 0; index < css.length; index++) {
    const character = css[index];
    if (character === "{" && depth++ === 0) {
      open = index;
      nested = false;
    } else if (character === "{") {
      nested = true;
    } else if (character === "}" && depth > 0 && --depth === 0) {
      const selector = css.slice(start, open).trim();
      if (nested || !/^[a-z0-9_*#.,>+~\-\s]+$/iu.test(selector)) {
        warn();
      } else {
        const declarations = cssDeclarations(css.slice(open + 1, index), warn);
        if (declarations) kept.push(`${selector.replace(/#([a-z0-9_-]+)/giu, "#pbs-id-$1")}{${declarations}}`);
      }
      start = index + 1;
    } else if (character === ";" && depth === 0) {
      warn();
      start = index + 1;
    }
  }
  if (css.slice(start).trim()) warn();
  return kept.join("\n");
}

const RASTER_TYPES = new Map([["image/png", "png"], ["image/jpeg", "jpg"], ["image/webp", "webp"]]);
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function rasterMatches(bytes: Buffer, mediaType: string): boolean {
  if (mediaType === "image/png") {
    return bytes.length >= 45 && bytes.subarray(0, 8).equals(PNG_SIGNATURE) && bytes.readUInt32BE(8) === 13 &&
      bytes.toString("ascii", 12, 16) === "IHDR" && bytes.toString("ascii", bytes.length - 8, bytes.length - 4) === "IEND";
  }
  if (mediaType === "image/jpeg") {
    return bytes.length >= 6 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff &&
      bytes[bytes.length - 2] === 0xff && bytes[bytes.length - 1] === 0xd9;
  }
  return mediaType === "image/webp" && bytes.length >= 20 && bytes.toString("latin1", 0, 4) === "RIFF" &&
    bytes.readUInt32LE(4) === bytes.length - 8 && bytes.toString("latin1", 8, 12) === "WEBP" &&
    ["VP8 ", "VP8L", "VP8X"].includes(bytes.toString("latin1", 12, 16));
}

// Bound browser decode cost independently of the ZIP's byte limits.
function rasterDimensions(bytes: Buffer, mediaType: string): [width: number, height: number] | null {
  if (mediaType === "image/png") return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
  if (mediaType === "image/jpeg") {
    for (let offset = 2; offset + 8 < bytes.length;) {
      if (bytes[offset++] !== 0xff) return null;
      while (bytes[offset] === 0xff) offset++;
      const marker = bytes[offset++];
      if (marker === 0x01) continue;
      if (marker === 0xda || marker === 0xd9 || offset + 2 > bytes.length) return null;
      const size = bytes.readUInt16BE(offset);
      if (size < 2 || offset + size > bytes.length) return null;
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return size >= 8 ? [bytes.readUInt16BE(offset + 5), bytes.readUInt16BE(offset + 3)] : null;
      }
      offset += size;
    }
    return null;
  }
  const firstChunk = bytes.toString("latin1", 12, 16);
  if (firstChunk === "VP8X" && bytes.length >= 30) return [bytes.readUIntLE(24, 3) + 1, bytes.readUIntLE(27, 3) + 1];
  if (firstChunk === "VP8L" && bytes.length >= 25) {
    const dimensions = bytes.readUInt32LE(21);
    return [(dimensions & 0x3fff) + 1, ((dimensions >>> 14) & 0x3fff) + 1];
  }
  if (firstChunk === "VP8 " && bytes.length >= 30) return [bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff];
  return null;
}

const MAX_RASTER_SIDE = 16_384;
const MAX_RASTER_PIXELS = 32 * 1024 ** 2;

type RenderContext = {
  files: Map<string, Buffer>;
  byPath: Map<string, ManifestEntry>;
  spine: Map<string, SpineEntry>;
  output: Map<string, Buffer>;
  resources: Map<string, Resource | null>;
  warn: (kind: keyof typeof warnings) => void;
};

function localHref(from: string, href: string, spine: Map<string, SpineEntry>, bareFragment: boolean): string | null {
  const reference = resolveReference(from, href);
  const target = reference && spine.get(reference.path);
  if (!reference || !target) return null;
  const fragment = anchorId(reference.fragment);
  if (reference.fragment && !fragment) return null;
  return `${bareFragment && fragment && reference.path === from ? "" : target.filename}${fragment ? `#${fragment}` : ""}`;
}

function addResource(path: string, ctx: RenderContext, allowed: "raster" | "style"): Resource | null {
  const entry = ctx.byPath.get(path);
  const bytes = ctx.files.get(path);
  const extension = entry && (allowed === "raster" ? RASTER_TYPES.get(entry.mediaType) :
    entry.mediaType === "text/css" ? "css" : undefined);
  if (!entry || !bytes || !extension) return null;
  if (ctx.resources.has(path)) return ctx.resources.get(path) ?? null;
  ctx.resources.set(path, null);
  let data: Buffer;
  if (allowed === "style") {
    if (bytes.length > MAX_CSS_CHARS) return null;
    try {
      const rules = cssRules(new TextDecoder("utf-8", { fatal: true }).decode(bytes), () => ctx.warn("styles"));
      if (!rules) return null;
      data = Buffer.from(rules);
    } catch {
      return null;
    }
  } else {
    const valid = bytes.length <= MAX_COVER_BYTES ? bookCoverType(bytes) === entry.mediaType : rasterMatches(bytes, entry.mediaType);
    if (!valid) return null;
    const dimensions = rasterDimensions(bytes, entry.mediaType);
    if (!dimensions) return null;
    const [width, height] = dimensions;
    if (!width || !height || Math.max(width, height) > MAX_RASTER_SIDE || width * height > MAX_RASTER_PIXELS) return null;
    data = bytes;
  }
  const id = `resource-${ctx.resources.size}`;
  const filename = `${id}.${extension}`;
  const resource = { id, filename, mediaType: entry.mediaType };
  ctx.resources.set(path, resource);
  ctx.output.set(`EPUB/${filename}`, data);
  return resource;
}

const documentStart = '<?xml version="1.0" encoding="UTF-8"?>\n';
function xhtml(title: string, body: string, options: { html?: string; body?: string; head?: string } = {}): string {
  return `${documentStart}<html xmlns="${XHTML}" xmlns:epub="${EPUB}"${options.html ?? ""}><head><title>${xml(title)}</title>${options.head ?? ""}</head><body${options.body ?? ""}>${body}</body></html>`;
}

type CleanChapter = (original: Chapter, text: EpubTextPart[], heading: EpubTextNode | undefined) => Chapter | null;

function renderChapter(entry: SpineEntry, navTitle: string | undefined, ctx: RenderContext, clean?: CleanChapter) {
  const root = readXml(ctx.files.get(entry.path)!, true);
  const ns = root.namespaceURI;
  if (root.localName !== "html" || (ns !== XHTML && ns !== null)) {
    throw new EpubDocumentError("EPUB_UNSUPPORTED_CHAPTER");
  }
  const body = first(root, "body");
  if (!body) throw new EpubDocumentError("EPUB_MISSING_CHAPTER");
  const head = first(root, "head");
  const textParts: EpubTextPart[] = [];
  const markup: (string | EpubTextNode)[] = [];
  const ids = new Set<string>();
  let heading = "";
  let headingNode: EpubTextNode | undefined;
  const styleWarning = () => ctx.warn("styles");

  function attributes(el: Element, tag: string): string {
    const out = new Map<string, string>();
    for (const attribute of Array.from(el.attributes)) {
      const name = attribute.name;
      const value = attribute.value;
      if (name === "xmlns" || name.startsWith("xmlns:")) continue;
      if (attribute.namespaceURI === EPUB && attribute.localName === "type") {
        const semantic = tokens(value).filter((part) => EPUB_TYPES.has(part)).join(" ");
        if (semantic) out.set("epub:type", semantic);
        continue;
      }
      if ((attribute.namespaceURI === XML && attribute.localName === "lang") || name === "lang") {
        const lang = languageTag(value);
        if (lang) out.set("lang", lang);
      } else if (name === "id" || (name === "name" && tag === "a") ||
          (attribute.namespaceURI === XML && attribute.localName === "id")) {
        // Prefer id over the legacy HTML name when both are present.
        const rawId = el.getAttribute("id") || el.getAttributeNS(XML, "id") || value;
        const id = anchorId(rawId);
        if (id && !ids.has(id)) {
          ids.add(id);
          out.set("id", id);
        }
      } else if (name === "class" && /^[a-z0-9_\s-]{1,512}$/iu.test(value)) {
        out.set(name, tokens(value).join(" "));
      } else if (name === "title" || (name === "alt" && tag === "img")) {
        out.set(name, plain(value, 1024));
      } else if (name === "dir" && /^(?:ltr|rtl|auto)$/u.test(value)) {
        out.set(name, value);
      } else if (name === "style") {
        if (value.length > MAX_CSS_CHARS) {
          styleWarning();
          continue;
        }
        const safe = cssDeclarations(withoutCssComments(value, styleWarning), styleWarning);
        if (safe) out.set(name, safe);
      } else if (name === "href" && tag === "a") {
        const href = localHref(entry.path, value, ctx.spine, true);
        if (href) out.set(name, href);
        else ctx.warn("links");
      } else if (name === "src" && tag === "img") {
        const reference = resolveReference(entry.path, value);
        const asset = reference && !reference.fragment && addResource(reference.path, ctx, "raster");
        if (asset) out.set(name, asset.filename);
        else ctx.warn("images");
      } else if (((tag === "img" && (name === "width" || name === "height")) ||
          ((tag === "td" || tag === "th") && (name === "rowspan" || name === "colspan")) ||
          ((tag === "col" || tag === "colgroup") && name === "span") ||
          (tag === "ol" && name === "start") || (tag === "li" && name === "value")) && /^\d{1,5}$/u.test(value)) {
        out.set(name, value);
      } else if (name === "align" && /^(?:left|right|center|justify)$/u.test(value)) {
        out.set(name, value);
      } else if (name === "scope" && tag === "th" && /^(?:row|col|rowgroup|colgroup)$/u.test(value)) {
        out.set(name, value);
      } else {
        ctx.warn("content");
      }
    }
    if (tag === "img" && !out.has("src")) {
      ctx.warn("images");
      return "";
    }
    return [...out].map(([name, value]) => ` ${name}="${xml(value)}"`).join("");
  }

  function render(node: Node): void {
    if (node.nodeType === 3 || node.nodeType === 4) {
      const part = { value: validXmlChars(node.nodeValue ?? "") };
      textParts.push(part);
      markup.push(part);
      return;
    }
    if (node.nodeType === 7) ctx.warn("content");
    if (!isElement(node)) return;
    const tag = node.localName ?? "";
    if (node.namespaceURI === ns && tag === "style") {
      const css = cssRules(node.textContent ?? "", styleWarning);
      if (css) markup.push(`<style>${xml(css)}</style>`);
      return;
    }
    if (node.namespaceURI !== ns || !ELEMENTS.has(tag)) {
      ctx.warn("content");
      return;
    }
    const attrs = attributes(node, tag);
    if (tag === "img" && !attrs) return;
    if (BLOCK.has(tag)) textParts.push(null);
    if (VOID.has(tag)) {
      markup.push(`<${tag}${attrs}/>`);
      return;
    }
    const start = textParts.length;
    markup.push(`<${tag}${attrs}>`);
    for (const child of Array.from(node.childNodes)) render(child);
    if (!heading && /^h[1-6]$/u.test(tag)) {
      const parts = textParts.slice(start);
      heading = plain(extractEpubText(parts), 300);
      const visible = parts.filter((part) => part?.value.trim());
      if (visible.length === 1) headingNode = visible[0] ?? undefined;
    }
    if (BLOCK.has(tag)) textParts.push(null);
    markup.push(`</${tag}>`);
  }

  const htmlAttrs = attributes(root, "html");
  const bodyAttrs = attributes(body, "body");
  for (const node of Array.from(body.childNodes)) render(node);
  const text = extractEpubText(textParts);
  const title = navTitle || heading || plain(head && first(head, "title")?.textContent, 300) || `第${entry.ordinal}章`;
  const original = { ordinal: entry.ordinal, title, text, word_count: countCodePoints(text) };
  const chapter = clean ? clean(original, textParts, headingNode) : original;
  const css: string[] = [];
  if (head) {
    for (const node of Array.from(head.childNodes)) {
      if (node.nodeType === 7) ctx.warn("content");
      if (!isElement(node)) continue;
      if (node.namespaceURI === ns && node.localName === "style") {
        const safe = cssRules(node.textContent ?? "", styleWarning);
        if (safe) css.push(`<style>${xml(safe)}</style>`);
      } else if (node.namespaceURI === ns && node.localName === "link" &&
          tokens(node.getAttribute("rel")).map((token) => token.toLowerCase()).includes("stylesheet")) {
        const reference = resolveReference(entry.path, node.getAttribute("href") ?? "");
        const resource = reference && !reference.fragment && addResource(reference.path, ctx, "style");
        if (resource) css.push(`<link rel="stylesheet" type="text/css" href="${resource.filename}"/>`);
        else styleWarning();
      } else if (node.namespaceURI !== ns || node.localName !== "title") {
        // Head metadata is never copied. In particular, base and refresh alter navigation.
        if (node.localName !== "meta" || node.hasAttribute("http-equiv")) ctx.warn("content");
      }
    }
  }
  if (chapter) {
    const content = markup.map((part) => typeof part === "string" ? part : xml(part.value)).join("");
    const bytes = Buffer.from(xhtml(chapter.title, content, { html: htmlAttrs, body: bodyAttrs, head: css.join("") }));
    ctx.output.set(`EPUB/${entry.filename}`, bytes);
  }
  return { original, chapter: chapter ?? original };
}

const FONT_TYPES = new Set([
  "font/otf", "font/ttf", "font/woff", "font/woff2", "application/vnd.ms-opentype", "application/font-sfnt",
  "application/font-woff", "application/font-woff2", "application/x-font-otf", "application/x-font-ttf",
  "application/x-font-opentype", "application/x-font-woff", "application/x-font-woff2",
]);
const FONT_OBFUSCATION = new Set(["http://www.idpf.org/2008/embedding", "http://ns.adobe.com/pdf/enc#RC"]);

function checkFontObfuscation(ctx: RenderContext): void {
  const bytes = ctx.files.get("META-INF/encryption.xml");
  if (!bytes) return;
  let root: Element;
  try {
    root = readXml(bytes);
  } catch (error) {
    if (!(error instanceof EpubDocumentError) || error.code !== "EPUB_INVALID_XML") throw error;
    throw new EpubDocumentError("EPUB_DRM");
  }
  const encryptedItems = elements(root);
  if (root.localName !== "encryption" || root.namespaceURI !== CONTAINER || root.hasAttributeNS(XML, "base") || !encryptedItems.length) {
    throw new EpubDocumentError("EPUB_DRM");
  }
  const seen = new Set<string>();
  for (const item of encryptedItems) {
    const method = first(item, "EncryptionMethod", XML_ENCRYPTION);
    const cipher = first(item, "CipherData", XML_ENCRYPTION);
    const reference = cipher && first(cipher, "CipherReference", XML_ENCRYPTION);
    const algorithm = method?.getAttribute("Algorithm") ?? "";
    const uri = reference?.getAttribute("URI") ?? "";
    const target = resolveReference("encryption.xml", uri);
    const font = target && ctx.byPath.get(target.path);
    if (item.namespaceURI !== XML_ENCRYPTION || item.localName !== "EncryptedData" || elements(item).length !== 2 ||
        !method || elements(method).length || !FONT_OBFUSCATION.has(algorithm) || !cipher || elements(cipher).length !== 1 ||
        !reference || elements(reference).length || !target || uri.includes("#") || !font || !FONT_TYPES.has(font.mediaType) ||
        !/\.(?:otf|ttf|woff2?)$/iu.test(font.path) || !ctx.files.get(font.path)?.length || seen.has(font.path) ||
        [item, method, cipher, reference].some((element) => element.hasAttributeNS(XML, "base"))) {
      throw new EpubDocumentError("EPUB_DRM");
    }
    seen.add(font.path);
  }
  ctx.warn("fonts");
}

function hasFixedLayout(packageRoot: Element, metadata: Element, spine: Element, files: Map<string, Buffer>): boolean {
  const renditionPrefixes = new Set(["rendition"]);
  const prefix = packageRoot.getAttribute("prefix") ?? "";
  for (const [, name] of prefix.matchAll(/([\w-]+):\s+http:\/\/www\.idpf\.org\/vocab\/rendition\/#(?=\s|$)/gu)) {
    renditionPrefixes.add(name);
  }
  const renditionProperty = (property: string, local: string) => {
    const [prefix, name, extra] = property.split(":");
    return extra === undefined && renditionPrefixes.has(prefix) && name === local;
  };
  const metadataFixed = children(metadata, "meta").some((meta) => {
    const property = meta.getAttribute("property") ?? "";
    const name = meta.getAttribute("name")?.toLowerCase();
    const content = meta.getAttribute("content")?.trim().toLowerCase();
    return (renditionProperty(property, "layout") && plain(meta.textContent, 40) === "pre-paginated") ||
      (name === "fixed-layout" && content === "true");
  });
  if (metadataFixed || children(spine, "itemref").some((item) =>
    tokens(item.getAttribute("properties")).some((property) => renditionProperty(property, "layout-pre-paginated")))) return true;
  const appleOptions = files.get("META-INF/com.apple.ibooks.display-options.xml");
  if (!appleOptions) return false;
  const displayOptions = readXml(appleOptions);
  return elements(displayOptions).some((platform) => elements(platform).some((option) =>
    option.localName === "option" && option.getAttribute("name") === "fixed-layout" &&
    plain(option.textContent, 40).toLowerCase() === "true"));
}

function readNavigation(entry: ManifestEntry, ctx: RenderContext, navTitles: Map<string, NavigationEntry>): NavigationEntry[] {
  const bytes = ctx.files.get(entry.path);
  if (!bytes) {
    ctx.warn("navigation");
    return [];
  }
  try {
    const root = readXml(bytes, entry.mediaType === "application/xhtml+xml");
    function add(label: string, target: string, nested: NavigationEntry[]): NavigationEntry[] {
      const href = localHref(entry.path, target, ctx.spine, false);
      if (target && !href) ctx.warn("navigation");
      if (!label || (!href && !nested.length)) return nested;
      const item = { label, href, children: nested };
      if (href) {
        const reference = resolveReference(entry.path, target)!;
        if (!navTitles.has(reference.path) || !reference.fragment) navTitles.set(reference.path, item);
      }
      return [item];
    }
    if (entry.mediaType === "application/x-dtbncx+xml" && root.localName === "ncx" && root.namespaceURI === NCX) {
      const map = first(root, "navMap");
      function points(container: Element): NavigationEntry[] {
        return children(container, "navPoint").flatMap((point) => {
          const label = first(point, "navLabel");
          return add(plain(label && first(label, "text")?.textContent, 300),
            first(point, "content")?.getAttribute("src") ?? "", points(point));
        });
      }
      if (map) return points(map);
    }
    if (entry.mediaType === "application/xhtml+xml" && root.localName === "html" && root.namespaceURI === XHTML) {
      const toc = Array.from(root.getElementsByTagNameNS(XHTML, "nav")).find((nav) =>
        tokens(nav.getAttributeNS(EPUB, "type")).includes("toc"));
      const list = toc && first(toc, "ol");
      function items(container: Element): NavigationEntry[] {
        return children(container, "li").flatMap((li) => {
          const link = first(li, "a");
          const label = link ?? first(li, "span");
          const nested = first(li, "ol");
          return add(plain(label?.textContent, 300), link?.getAttribute("href") ?? "", nested ? items(nested) : []);
        });
      }
      if (list) return items(list);
    }
  } catch (error) {
    if (!(error instanceof EpubDocumentError) || error.code !== "EPUB_INVALID_XML") throw error;
  }
  ctx.warn("navigation");
  return [];
}

function serializeNavigation(entries: NavigationEntry[], covered: Set<string>): string {
  return entries.map(({ label, href, children }) => {
    if (href) covered.add(href.split("#", 1)[0]);
    const text = href ? `<a href="${xml(href)}">${xml(label)}</a>` : `<span>${xml(label)}</span>`;
    return `<li>${text}${children.length ? `<ol>${serializeNavigation(children, covered)}</ol>` : ""}</li>`;
  }).join("");
}

function coverPath(packageRoot: Element, packagePath: string, metadata: Element, manifest: Map<string, ManifestEntry>, ctx: RenderContext): string | null {
  const modern = [...manifest.values()].find((entry) => entry.properties.includes("cover-image"));
  if (modern) return modern.path;
  const legacy = children(metadata, "meta").find((meta) => meta.getAttribute("name")?.toLowerCase() === "cover");
  if (legacy) {
    const candidate = manifest.get(legacy.getAttribute("content") ?? "");
    if (candidate) return candidate.path;
    ctx.warn("cover");
  }
  const guide = first(packageRoot, "guide");
  const cover = guide && children(guide, "reference").find((ref) => tokens(ref.getAttribute("type")).includes("cover"));
  if (cover) {
    // The guide is relative to the package file. A legacy reference can point to an XHTML cover page.
    const reference = resolveReference(packagePath, cover.getAttribute("href") ?? "");
    const candidate = reference && ctx.byPath.get(reference.path);
    if (candidate && RASTER_TYPES.has(candidate.mediaType)) return candidate.path;
    const bytes = candidate && ctx.files.get(candidate.path);
    if (candidate?.mediaType === "application/xhtml+xml" && bytes) {
      try {
        const page = readXml(bytes, true);
        for (const image of Array.from(page.getElementsByTagNameNS(XHTML, "img"))) {
          const link = resolveReference(candidate.path, image.getAttribute("src") ?? "");
          const resource = link && ctx.byPath.get(link.path);
          if (resource && RASTER_TYPES.has(resource.mediaType)) return resource.path;
        }
      } catch (error) {
        if (!(error instanceof EpubDocumentError) || error.code !== "EPUB_INVALID_XML") throw error;
      }
    }
    ctx.warn("cover");
  }
  return null;
}

const compactReadingText = (text: string) => text.replace(/\s/gu, "");
const readingLines = (text: string) => text.split(/\r\n|[\r\n\u2028\u2029]/u).map(compactReadingText).filter(Boolean);

/** Verify the actual published spine and body against the chapter offsets used by the reader. */
export function verifyReadingEpubLayout(bytes: Buffer, bookId: string, chapters: Array<Pick<Chapter, "ordinal" | "title" | "text">>): boolean {
  const mismatch = () => new EpubDocumentError("EPUB_INVALID_PACKAGE");
  const files = readEpubZip(bytes);
  const container = readXml(files.get("META-INF/container.xml") ?? Buffer.alloc(0));
  const rootfiles = first(container, "rootfiles");
  const rootfile = rootfiles && children(rootfiles, "rootfile").find((item) => {
    const type = item.getAttribute("media-type");
    // The TXT reading generator historically omitted media-type.
    return type === MIME_OPF || (!type && item.getAttribute("full-path") === "EPUB/book.opf");
  });
  const path = rootfile?.getAttribute("full-path") ?? "";
  const packageBytes = files.get(path);
  if (!packageBytes || container.localName !== "container" || container.namespaceURI !== CONTAINER) throw mismatch();
  const root = readXml(packageBytes);
  const metadata = first(root, "metadata");
  const manifest = first(root, "manifest");
  const spine = first(root, "spine");
  if (root.localName !== "package" || root.namespaceURI !== OPF || !metadata || !manifest || !spine) throw mismatch();
  const generated = path === "EPUB/book.opf" && root.getAttribute("unique-identifier") === "book" &&
    children(metadata, "identifier", DC).some((id) => id.getAttribute("id") === "book" && id.textContent === bookId);
  const items = new Map<string, string>();
  for (const item of children(manifest, "item")) {
    const id = item.getAttribute("id");
    const ref = resolveReference(path, item.getAttribute("href") ?? "");
    if (!id || items.has(id) || !ref || ref.fragment) throw mismatch();
    items.set(id, ref.path);
  }
  const order = children(spine, "itemref");
  if (order.length !== chapters.length || !order.length || order.length > MAX_CHAPTERS) throw mismatch();
  const visited = new Set<string>();
  const decoration = (element: Element) => element.hasAttribute("cfi-inert") || /^(style|script)$/iu.test(element.localName ?? "");
  const textParts: EpubTextPart[] = [];
  function collect(node: Node) {
    if (node.nodeType === 3 || node.nodeType === 4) textParts.push({ value: node.nodeValue ?? "" });
    if (!isElement(node) || decoration(node)) return;
    const block = BLOCK.has(node.localName ?? "");
    if (block) textParts.push(null);
    for (const child of Array.from(node.childNodes)) collect(child);
    if (block && !VOID.has(node.localName ?? "")) textParts.push(null);
  }
  const sameLines = (actual: string[], expected: string[]) =>
    actual.length === expected.length && actual.every((line, index) => line === expected[index]);
  for (const [index, item] of order.entries()) {
    const chapter = chapters[index]!;
    const member = items.get(item.getAttribute("idref") ?? "");
    const document = member && files.get(member);
    if (!member || !document || visited.has(member) || chapter.ordinal !== index + 1) throw mismatch();
    visited.add(member);
    const html = readXml(document, true);
    const body = first(html, "body");
    if (html.localName !== "html" || html.namespaceURI !== XHTML || !body) throw mismatch();
    if (generated) {
      if (member !== `EPUB/chapter-${chapter.ordinal}.xhtml`) throw mismatch();
      const [heading, ...paragraphs] = elements(body).filter((element) => !decoration(element));
      if (heading?.localName !== "h1" || paragraphs.some((element) => element.localName !== "p")) throw mismatch();
      // Check the whole body, including loose text and inline nodes, before separating the h1.
      textParts.length = 0;
      collect(body);
      const rendered = compactReadingText(extractEpubText(textParts));
      textParts.length = 0;
      collect(heading);
      const title = compactReadingText(extractEpubText(textParts));
      if (title !== compactReadingText(chapter.title) || rendered !== title + compactReadingText(chapter.text)) throw mismatch();
      const lines = paragraphs.map((paragraph) => {
        textParts.length = 0;
        collect(paragraph);
        return compactReadingText(extractEpubText(textParts));
      }).filter(Boolean);
      if (!sameLines(lines, chapter.text.split(/\r?\n/u).map(compactReadingText).filter(Boolean))) throw mismatch();
    } else {
      textParts.length = 0;
      collect(body);
      if (!sameLines(readingLines(extractEpubText(textParts)), readingLines(chapter.text))) throw mismatch();
    }
  }
  return generated;
}

export function parseEpub(bytes: Buffer): ParsedEpub;
export function parseEpub(bytes: Buffer, options: EpubCleanupOptions): ParsedEpubWithCleanup;
export function parseEpub(bytes: Buffer, options: EpubCleanupOptions | undefined): ParsedEpub | ParsedEpubWithCleanup;
export function parseEpub(bytes: Buffer, options?: EpubCleanupOptions): ParsedEpub | ParsedEpubWithCleanup {
  const files = readEpubZip(bytes);
  for (const path of files.keys()) {
    if (/^(?:meta-inf\/(?:encryption\.xml|rights\.xml|license\.lcpl)|license\.lcpl)$/iu.test(path) && path !== "META-INF/encryption.xml") {
      throw new EpubDocumentError("EPUB_DRM");
    }
  }
  const containerBytes = files.get("META-INF/container.xml");
  if (!containerBytes) throw new EpubDocumentError("EPUB_INVALID_PACKAGE");
  const container = readXml(containerBytes);
  const rootfiles = first(container, "rootfiles");
  const rootfile = rootfiles && children(rootfiles, "rootfile").find((item) => item.getAttribute("media-type") === MIME_OPF);
  const packagePath = rootfile?.getAttribute("full-path") ?? "";
  if (externalReference(packagePath)) throw new EpubDocumentError("EPUB_EXTERNAL_CONTENT");
  const packageBytes = files.get(packagePath);
  if (container.localName !== "container" || container.namespaceURI !== CONTAINER || !packageBytes) {
    throw new EpubDocumentError("EPUB_INVALID_PACKAGE");
  }
  const packageRoot = readXml(packageBytes);
  const metadata = first(packageRoot, "metadata");
  const manifestRoot = first(packageRoot, "manifest");
  const spineRoot = first(packageRoot, "spine");
  if (packageRoot.localName !== "package" || packageRoot.namespaceURI !== OPF || !metadata || !manifestRoot) {
    throw new EpubDocumentError("EPUB_INVALID_PACKAGE");
  }
  if (!/^[23]\.[0-9]+$/u.test(packageRoot.getAttribute("version") ?? "")) {
    throw new EpubDocumentError("EPUB_UNSUPPORTED_VERSION");
  }
  if (!spineRoot) throw new EpubDocumentError("EPUB_MISSING_CHAPTER");
  if (hasFixedLayout(packageRoot, metadata, spineRoot, files)) throw new EpubDocumentError("EPUB_FIXED_LAYOUT");

  if ([container, rootfiles, rootfile, packageRoot, manifestRoot].some((element) =>
    externalReference(element?.getAttributeNS(XML, "base") ?? ""))) {
    throw new EpubDocumentError("EPUB_EXTERNAL_CONTENT");
  }

  const manifest = new Map<string, ManifestEntry>();
  const byPath = new Map<string, ManifestEntry>();
  const spine = new Map<string, SpineEntry>();
  const output = new Map<string, Buffer>();
  const warningKinds = new Set<keyof typeof warnings>();
  const ctx: RenderContext = { files, byPath, spine, output, resources: new Map(), warn: (kind) => warningKinds.add(kind) };
  for (const item of children(manifestRoot, "item")) {
    const id = item.getAttribute("id");
    const href = item.getAttribute("href") ?? "";
    if (externalReference(href) || externalReference(item.getAttributeNS(XML, "base") ?? "")) {
      throw new EpubDocumentError("EPUB_EXTERNAL_CONTENT");
    }
    const mediaType = item.getAttribute("media-type");
    const reference = resolveReference(packagePath, href);
    if (!id || manifest.has(id) || !reference || reference.fragment || !mediaType || byPath.has(reference.path)) {
      throw new EpubDocumentError("EPUB_INVALID_PACKAGE");
    }
    const entry = { path: reference.path, mediaType, properties: tokens(item.getAttribute("properties")) };
    if (entry.properties.includes("remote-resources")) ctx.warn("content");
    manifest.set(id, entry);
    byPath.set(entry.path, entry);
  }

  checkFontObfuscation(ctx);
  const spineItems = children(spineRoot, "itemref");
  if (spineItems.length > MAX_CHAPTERS) throw new EpubDocumentError("EPUB_LIMIT_EXCEEDED");
  for (const [index, item] of spineItems.entries()) {
    const entry = manifest.get(item.getAttribute("idref") ?? "");
    if (!entry || !files.has(entry.path)) throw new EpubDocumentError("EPUB_MISSING_CHAPTER");
    if (entry.mediaType !== "application/xhtml+xml" && entry.mediaType !== "text/html") {
      throw new EpubDocumentError("EPUB_UNSUPPORTED_CHAPTER");
    }
    if (spine.has(entry.path)) throw new EpubDocumentError("EPUB_INVALID_PACKAGE");
    const ordinal = index + 1;
    const id = `chapter-${ordinal}`;
    const spread = tokens(item.getAttribute("properties")).find((part) =>
      ["page-spread-left", "page-spread-right", "rendition:page-spread-center"].includes(part)) ?? "";
    spine.set(entry.path, { path: entry.path, ordinal, id, filename: `${id}.xhtml`, nonlinear: item.getAttribute("linear") === "no", spread });
  }
  if (![...spine.values()].some((entry) => !entry.nonlinear)) throw new EpubDocumentError("EPUB_MISSING_CHAPTER");

  const title = plain(first(metadata, "title", DC)?.textContent, 300) || "未命名 EPUB";
  const author = plain(children(metadata, "creator", DC).map((creator) => plain(creator.textContent, 200)).filter(Boolean).join("、"), 200);
  const language = languageTag(plain(first(metadata, "language", DC)?.textContent, 80)) || "und";
  const description = first(metadata, "description", DC)?.textContent ?? "";
  const summary = plain(description.replace(/<[^<>]*>/gu, " ").replace(/[<>]/gu, ""), 5000);

  const navTitles = new Map<string, NavigationEntry>();
  const nav = [...manifest.values()].find((item) => item.properties.includes("nav"));
  const ncx = manifest.get(spineRoot.getAttribute("toc") ?? "") ??
    [...manifest.values()].find((item) => item.mediaType === "application/x-dtbncx+xml");
  let navigation = nav ? readNavigation(nav, ctx, navTitles) : [];
  if (!navigation.length && ncx) navigation = readNavigation(ncx, ctx, navTitles);
  const chapterEntries = [...spine.values()];
  let cleanupError: string | null = null;
  let session: ReturnType<typeof createChapterCleanup> | undefined;
  if (options) {
    try {
      session = createChapterCleanup(readCleanupRules(options.rules), options.chapter, chapterEntries.length, true);
    } catch (error) {
      if (!(error instanceof InvalidCleanup) && !(error instanceof CleanupInputError)) throw error;
      cleanupError = error.message;
    }
  }
  const clean: CleanChapter | undefined = options && ((original, parts, heading) => {
    if (!session || cleanupError) return null;
    try {
      return cleanEpubChapter(session, original, parts, heading);
    } catch (error) {
      if (!(error instanceof InvalidCleanup)) throw error;
      cleanupError = error.message;
      return null;
    }
  });
  const rendered = chapterEntries.map((entry) => {
    const navTitle = navTitles.get(entry.path);
    const result = renderChapter(entry, navTitle?.label, ctx, clean);
    if (navTitle) navTitle.label = result.chapter.title;
    const member = output.get(`EPUB/${entry.filename}`);
    if (clean && member && member.length > MAX_XML_BYTES &&
        (result.chapter.title !== result.original.title || result.chapter.text !== result.original.text)) {
      cleanupError = `EPUB cleanup exceeds the XHTML size limit in chapter ${entry.ordinal}`;
    }
    return result;
  });
  const originals = rendered.map(({ original }) => original);
  const chapters = rendered.map(({ chapter }) => chapter);
  const hasText = (chapter: Chapter) => /[\p{L}\p{N}]/u.test(chapter.text);
  if (!originals.some(hasText)) throw new EpubDocumentError("EPUB_NO_TEXT");
  if (!cleanupError && !chapters.some(hasText)) cleanupError = "EPUB cleanup would remove all readable text";

  const sourceCover = coverPath(packageRoot, packagePath, metadata, manifest, ctx);
  const coverResource = sourceCover ? addResource(sourceCover, ctx, "raster") : null;
  const coverBytes = sourceCover && coverResource ? files.get(sourceCover)! : null;
  const cover = coverBytes && bookCoverType(coverBytes) === coverResource?.mediaType ? coverBytes : null;
  if (sourceCover && !cover) ctx.warn("cover");

  const metadataResult = { title, author, language, ...(summary ? { summary } : {}), warnings: [...warningKinds].map((kind) => warnings[kind]), cover };
  const originalChapter = options ? originals[options.chapter - 1] ?? null : null;
  const failed = (error: string): ParsedEpubWithCleanup => ({
    ...metadataResult, chapters: originals, reader: null, cleanup: { error, stats: [], trace: [], originalChapter },
  });
  if (cleanupError) return failed(cleanupError);

  const direction = spineRoot.getAttribute("page-progression-direction");
  const readerSpine = chapterEntries.map(({ id, nonlinear, spread }) =>
    `<itemref idref="${id}"${nonlinear ? ' linear="no"' : ""}${spread ? ` properties="${spread}"` : ""}/>`).join("");
  const chapterManifest = chapterEntries.map(({ id, filename }) =>
    `<item id="${id}" href="${filename}" media-type="application/xhtml+xml"/>`).join("");
  const resourceManifest = [...ctx.resources.values()].flatMap((resource) => resource ? [
    `<item id="${resource.id}" href="${resource.filename}" media-type="${resource.mediaType}"${resource === coverResource ? ' properties="cover-image"' : ""}/>`,
  ] : []).join("");
  const covered = new Set<string>();
  const toc = serializeNavigation(navigation, covered) + chapterEntries.map(({ filename, ordinal }) =>
    covered.has(filename) ? "" : `<li><a href="${filename}">${xml(chapters[ordinal - 1].title)}</a></li>`).join("");
  const identifier = createHash("sha256").update(bytes).digest("hex");
  output.set("mimetype", Buffer.from("application/epub+zip"));
  output.set("META-INF/container.xml", Buffer.from(`${documentStart}<container xmlns="${CONTAINER}" version="1.0"><rootfiles><rootfile full-path="EPUB/book.opf" media-type="${MIME_OPF}"/></rootfiles></container>`));
  output.set("EPUB/book.opf", Buffer.from(`${documentStart}<package xmlns="${OPF}" version="3.0" unique-identifier="book"><metadata xmlns:dc="${DC}"><dc:identifier id="book">urn:sha256:${identifier}</dc:identifier><dc:title>${xml(title)}</dc:title>${author ? `<dc:creator>${xml(author)}</dc:creator>` : ""}<dc:language>${xml(language)}</dc:language><meta property="dcterms:modified">1970-01-01T00:00:00Z</meta></metadata><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>${chapterManifest}${resourceManifest}</manifest><spine${direction === "rtl" || direction === "ltr" ? ` page-progression-direction="${direction}"` : ""}>${readerSpine}</spine></package>`));
  output.set("EPUB/nav.xhtml", Buffer.from(xhtml(title, `<nav epub:type="toc"><h1>${xml(title)}</h1><ol>${toc}</ol></nav>`)));
  let reader: Buffer;
  try {
    reader = writeEpubZip(output);
  } catch (error) {
    if (!options || !(error instanceof EpubZipError)) throw error;
    return failed(`EPUB cleanup could not write the reading package: ${error.message}`);
  }
  return options ? { ...metadataResult, chapters, reader, cleanup: {
    error: null, stats: session!.stats, trace: session!.trace, originalChapter,
  } } : { ...metadataResult, chapters, reader };
}