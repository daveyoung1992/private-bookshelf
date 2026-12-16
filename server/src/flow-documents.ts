import { createHash } from 'node:crypto';
import { JSDOM } from 'jsdom';
import { marked } from 'marked';
import type { ConvertedBook } from './converted-book.ts';
import { readDocumentZip } from './epub-zip.ts';

const XHTML = 'http://www.w3.org/1999/xhtml';
const XLINK = 'http://www.w3.org/1999/xlink';
const XML = 'http://www.w3.org/XML/1998/namespace';
const DC = 'http://purl.org/dc/elements/1.1/';
const WORD = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const STRICT_WORD = 'http://purl.oclc.org/ooxml/wordprocessingml/main';
const OFFICE_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const STRICT_REL = 'http://purl.oclc.org/ooxml/officeDocument/relationships';
const PACKAGE_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const DRAWING = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const STRICT_DRAWING = 'http://purl.oclc.org/ooxml/drawingml/main';
const VML = 'urn:schemas-microsoft-com:vml';
const MC = 'http://schemas.openxmlformats.org/markup-compatibility/2006';
const MAX_DEPTH = 96;
const MAX_CHAPTERS = 5000;

type Chapter = ConvertedBook['chapters'][number];
type Metadata = Pick<ConvertedBook, 'title' | 'author' | 'summary' | 'language'>;
type Parser = Pick<DOMParser, 'parseFromString'>;

const validXml = (text: string) => text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ud800-\udfff\ufffe\uffff]/gu, '');
const xml = (text: string) => validXml(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const clean = (text: string | null | undefined) => validXml(text ?? '').replace(/\s+/gu, ' ').trim() || undefined;
const textOf = (node: Element | undefined) => clean(node?.textContent);
const children = (node: Element | undefined, name?: string) => Array.from(node?.children ?? [])
  .filter((child) => !name || (child.localName === name && child.namespaceURI === node?.namespaceURI));
const first = (node: Element | undefined, name: string) => children(node, name)[0];
const attribute = (node: Element | undefined, name: string) => node?.getAttributeNS(node.namespaceURI, name) ?? undefined;
const attr = (name: string, value: string | null | undefined) => value ? ` ${name}="${xml(value)}"` : '';
const fragment = (value: string | null | undefined) => value?.startsWith('#') && value.length > 1 ? value : undefined;

function decode(bytes: Buffer, markup?: 'html' | 'xml'): string {
  const prefix = bytes.toString('latin1', 0, 1024);
  const declared = markup === 'xml' ? /^<\?xml\s+[^?]*\bencoding\s*=\s*['"]([^'"]+)/iu.exec(prefix)?.[1]
    : markup === 'html' ? /<meta\b[^>]*\bcharset\s*=\s*['"]?([a-z0-9_.:-]+)/iu.exec(prefix)?.[1]
    : undefined;
  const encoding = /^(?:\xff\xfe|<\x00\?\x00)/u.test(prefix) ? 'utf-16le'
    : /^(?:\xfe\xff|\x00<\x00\?)/u.test(prefix) ? 'utf-16be'
    : prefix.startsWith('\xef\xbb\xbf') ? 'utf-8' : declared ?? 'utf-8';
  return new TextDecoder(encoding, { fatal: markup === 'xml' }).decode(bytes);
}

function checkDepth(root: Element): void {
  const pending: [Element, number][] = [[root, 0]];
  while (pending.length) {
    const [element, depth] = pending.pop()!;
    if (depth > MAX_DEPTH) throw new Error('文档结构嵌套过深。');
    for (const child of element.children) pending.push([child, depth + 1]);
  }
}

function readXml(parser: Parser, bytes: Buffer): Element {
  let source = decode(bytes, 'xml');
  const prolog = /^(?:[\t\n\r ]|<!--[\s\S]*?-->|<\?[\s\S]*?\?>)*/u.exec(source)![0];
  if (source.startsWith('<!DOCTYPE', prolog.length)) {
    const declaration = /^<!DOCTYPE\s+[\w:.-]+(?:\s+(?:SYSTEM\s+(?:"[^"<>]*"|'[^'<>]*')|PUBLIC\s+(?:"[^"<>]*"|'[^'<>]*')\s+(?:"[^"<>]*"|'[^'<>]*')))?\s*>/u
      .exec(source.slice(prolog.length));
    if (!declaration) throw new Error('文档 XML 含有不支持的实体声明。');
    source = prolog + source.slice(prolog.length + declaration[0].length);
  }
  const root = parser.parseFromString(source, 'application/xml').documentElement;
  if (root.localName === 'parsererror') throw new Error('文档 XML 格式无效。');
  checkDepth(root);
  return root;
}

function imageExtension(bytes: Buffer): string | undefined {
  if (bytes.length < 12) return;
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg';
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'webp';
}

function base64(value: string): Buffer | undefined {
  const encoded = value.replace(/\s/gu, '');
  if (encoded.length % 4 !== 1 && /^[a-z0-9+/]+={0,2}$/iu.test(encoded)) return Buffer.from(encoded, 'base64');
}

class Images {
  readonly files = new Map<string, Buffer>();

  add(bytes: Buffer | undefined): string | undefined {
    const extension = bytes && imageExtension(bytes);
    if (!bytes || !extension) return;
    const key = `image-${createHash('sha256').update(bytes).digest('hex')}.${extension}`;
    if (!this.files.has(key)) this.files.set(key, bytes);
    return key;
  }

  source(src: string | null | undefined): string | undefined {
    if (!src) return;
    if (this.files.has(src)) return src;
    const data = /^data:image\/(?:png|jpeg|jpg|webp);base64,([\s\S]+)$/iu.exec(src.trim());
    if (data) return this.add(base64(data[1]));
  }
}

const HTML_ELEMENTS = new Set(`a abbr address article aside b bdi bdo blockquote br caption cite code col colgroup dd
  del details dfn div dl dt em figcaption figure footer h1 h2 h3 h4 h5 h6 header hgroup hr i img ins kbd li main
  mark nav ol p pre q rp rt ruby s samp section small span strong sub summary sup table tbody td tfoot th thead
  time tr u ul var wbr`.split(/\s+/u));
const HTML_VOID = new Set(['br', 'col', 'hr', 'img', 'wbr']);
const HTML_SKIP = new Set(`applet audio canvas embed form frame frameset iframe link math noscript object script select
  style svg template textarea title video`.split(/\s+/u));
const HEADING_CONTAINERS = new Set(['article', 'div', 'header', 'hgroup', 'main', 'section']);

const isHtml = (node: Element) => node.namespaceURI === XHTML || !node.namespaceURI;
const headingLevel = (node: Element) => /^h[1-6]$/u.test(node.localName) ? Number(node.localName[1]) : 0;
const anchorAttr = (node: Element) => attr('id', node.getAttribute('id') ?? node.getAttributeNS(XML, 'id'));

function safeHtml(node: Node, images: Images): string {
  if (node.nodeType === 3 || node.nodeType === 4) return xml(node.nodeValue ?? '');
  if (node.nodeType === 11) return Array.from(node.childNodes, (child) => safeHtml(child, images)).join('');
  if (node.nodeType !== 1) return '';
  const element = node as Element;
  const tag = element.localName.toLowerCase();
  if (!isHtml(element) || HTML_SKIP.has(tag)) return '';
  if (tag === 'img') {
    const source = images.source(element.getAttribute('src'));
    const alt = element.getAttribute('alt');
    return source ? `<img${anchorAttr(element)}${attr('src', source)} alt="${xml(alt ?? '')}"/>` : xml(alt ?? '');
  }
  const content = HTML_VOID.has(tag) ? '' : Array.from(node.childNodes, (child) => safeHtml(child, images)).join('');
  if (!HTML_ELEMENTS.has(tag)) return content;
  let attrs = anchorAttr(element) + attr('lang', element.getAttribute('lang') ?? element.getAttributeNS(XML, 'lang'))
    + attr('title', element.getAttribute('title'));
  const direction = element.getAttribute('dir');
  if (direction && /^(?:ltr|rtl|auto)$/u.test(direction)) attrs += attr('dir', direction);
  if (tag === 'a') attrs += attr('href', fragment(element.getAttribute('href')));
  const numbers = tag === 'td' || tag === 'th' ? ['colspan', 'rowspan'] : tag === 'ol' ? ['start'] : tag === 'li' ? ['value'] : [];
  for (const name of numbers) {
    const value = element.getAttribute(name);
    if (value && /^-?\d{1,6}$/u.test(value)) attrs += attr(name, value);
  }
  return HTML_VOID.has(tag) ? `<${tag}${attrs}/>` : `<${tag}${attrs}>${content}</${tag}>`;
}

function htmlHeadings(body: Element): Element[] {
  return children(body).flatMap((node) => {
    if (!isHtml(node)) return [];
    if (headingLevel(node) && textOf(node)) return [node];
    return HEADING_CONTAINERS.has(node.localName) ? htmlHeadings(node) : [];
  });
}

function htmlChapters(body: Element, headings: Element[], images: Images): Chapter[] {
  const level = headings.reduce((min, node) => Math.min(min, headingLevel(node)), Infinity);
  const starts = headings.filter((node) => headingLevel(node) === level);
  if (starts.length > MAX_CHAPTERS) throw new Error('文档章节数超出限制。');
  const range = body.ownerDocument.createRange();
  const chapters: Chapter[] = [];
  for (let index = 0; index < Math.max(1, starts.length); index++) {
    if (index === 0) range.setStart(body, 0);
    else range.setStartBefore(starts[index]);
    if (starts[index + 1]) range.setEndBefore(starts[index + 1]);
    else range.setEnd(body, body.childNodes.length);
    chapters.push({ title: textOf(starts[index]), html: safeHtml(range.cloneContents(), images).trim() });
  }
  return chapters;
}

function htmlBook(root: Element, images: Images, metadata: Metadata = {}, cover?: string): ConvertedBook {
  const head = first(root, 'head');
  const body = first(root, 'body');
  if (!isHtml(root) || root.localName !== 'html' || !body) throw new Error('文档缺少 HTML 正文。');
  checkDepth(body);
  const meta = new Map<string, string>();
  for (const node of children(head, 'meta')) {
    const name = (node.getAttribute('name') ?? node.getAttribute('property') ?? node.getAttribute('http-equiv'))?.toLowerCase();
    const value = clean(node.getAttribute('content'));
    if (name && value && !meta.has(name)) meta.set(name, value);
  }
  for (const node of body.querySelectorAll('script, style, template, svg, math, iframe, object')) node.remove();
  const headings = htmlHeadings(body);
  const explicitTitle = metadata.title ?? textOf(first(head, 'title')) ?? meta.get('og:title');
  const firstH1 = headings.find((node) => headingLevel(node) === 1);
  const title = explicitTitle ?? textOf(firstH1);
  // A single opening book title belongs to the preface of the first chapter.
  if (firstH1 && firstH1 === headings[0] && headings.length > 1 && title === textOf(firstH1)
    && !headings.slice(1).some((node) => headingLevel(node) === 1)) headings.shift();
  const coverLink = children(head, 'link').find((node) => node.getAttribute('rel')?.toLowerCase() === 'cover');
  cover ??= images.source(meta.get('cover')) ?? images.source(meta.get('cover-image'))
    ?? images.source(coverLink?.getAttribute('href')) ?? images.source(meta.get('og:image'));
  return {
    title,
    author: metadata.author ?? meta.get('author') ?? meta.get('dc.creator'),
    summary: metadata.summary ?? meta.get('description') ?? meta.get('dc.description') ?? meta.get('og:description'),
    language: metadata.language ?? clean(root.getAttribute('lang') ?? root.getAttributeNS(XML, 'lang'))
      ?? meta.get('dc.language') ?? meta.get('content-language'),
    chapters: htmlChapters(body, headings, images),
    images: images.files,
    cover,
  };
}

function markdownBook(parser: Parser, bytes: Buffer, images: Images): ConvertedBook {
  let source = decode(bytes);
  const metadata: Record<string, string | undefined> = {};
  const frontMatter = /^---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/u.exec(source);
  if (frontMatter) {
    const entries = [...frontMatter[1].matchAll(/^([a-z][a-z-]*):[ \t]*(.*)((?:\n[ \t]+[^\n]*)*)/gimu)];
    if (entries.length) {
      source = source.slice(frontMatter[0].length);
      for (const [, key, raw, lines] of entries) {
        const value = /^[|>][-+]?\s*$/u.test(raw) ? lines : raw;
        const trimmed = value.trim();
        const unquoted = trimmed.replace(/^(?:"([\s\S]*)"|'([\s\S]*)')$/u, '$1$2');
        metadata[key.toLowerCase()] = clean(unquoted);
      }
    }
  }
  return htmlBook(parser.parseFromString(marked.parse(source, { async: false }), 'text/html').documentElement, images, {
    title: metadata.title,
    author: metadata.author,
    summary: metadata.summary ?? metadata.description,
    language: metadata.language ?? metadata.lang,
  }, images.source(metadata.cover));
}

const FB2_TAGS = new Map(Object.entries({
  a: 'a', annotation: 'aside', cite: 'blockquote', code: 'code', emphasis: 'em', epigraph: 'blockquote',
  p: 'p', poem: 'blockquote', stanza: 'div', strong: 'strong', strikethrough: 's', style: 'span', sub: 'sub',
  subtitle: 'h3', sup: 'sup', table: 'table', td: 'td', 'text-author': 'p', th: 'th', tr: 'tr', v: 'p',
}));
const FB2 = 'http://www.gribuser.ru/xml/fictionbook/2.0';
const href = (node: Element | undefined) => node?.getAttributeNS(XLINK, 'href') ?? node?.getAttribute('href');

function fb2Book(root: Element, images: Images): ConvertedBook {
  const bodies = children(root, 'body');
  if (root.localName !== 'FictionBook' || (root.namespaceURI && root.namespaceURI !== FB2) || !bodies.length) {
    throw new Error('文档缺少 FB2 正文。');
  }
  const info = first(first(root, 'description'), 'title-info');
  const title = textOf(first(info, 'book-title'));
  const author = children(info, 'author').map((node) => ['first-name', 'middle-name', 'last-name']
    .map((name) => textOf(first(node, name))).filter(Boolean).join(' ') || textOf(first(node, 'nickname')))
    .filter(Boolean).join(', ') || undefined;
  const annotation = first(info, 'annotation');
  const summary = children(annotation).map(textOf).filter(Boolean).join(' ') || textOf(annotation);
  const binaries = new Map<string, Element>();
  for (const node of children(root, 'binary')) {
    const id = node.getAttribute('id');
    if (id && !binaries.has(id)) binaries.set(id, node);
  }
  const resolved = new Map<string, string | undefined>();
  function image(node: Element | undefined): string | undefined {
    const id = fragment(href(node))?.slice(1);
    if (!id) return;
    if (!resolved.has(id)) resolved.set(id, images.add(base64(binaries.get(id)?.textContent ?? '')));
    return resolved.get(id);
  }
  function render(node: Node, depth: number): string {
    if (node.nodeType === 3 || node.nodeType === 4) return xml(node.nodeValue ?? '');
    if (node.nodeType !== 1) return '';
    const element = node as Element;
    if (element.namespaceURI !== root.namespaceURI) return '';
    const name = element.localName;
    if (name === 'image') {
      const src = image(element);
      const alt = xml(element.getAttribute('alt') ?? element.getAttribute('title') ?? '');
      return src ? `<img${anchorAttr(element)} src="${src}" alt="${alt}"/>` : alt;
    }
    if (name === 'empty-line') return '<br/>';
    const content = Array.from(node.childNodes, (child) => render(child, name === 'section' ? depth + 1 : depth)).join('');
    if (name === 'title') {
      const heading = `h${Math.min(6, depth)}`;
      const lines = children(element, 'p').map((p) => Array.from(p.childNodes, (child) => render(child, depth)).join(''));
      return `<${heading}${anchorAttr(element)}>${lines.length ? lines.join('<br/>') : content}</${heading}>`;
    }
    const tag = name === 'section' ? 'section' : FB2_TAGS.get(name);
    return tag ? `<${tag}${anchorAttr(element)}${tag === 'a' ? attr('href', fragment(href(element))) : ''}>${content}</${tag}>` : content;
  }
  const sectionTitle = (section: Element) => children(first(section, 'title'), 'p').map(textOf).filter(Boolean).join(' ')
    || textOf(first(section, 'title'));
  const chapters: Chapter[] = [];
  for (const body of bodies) {
    const start = chapters.length;
    let pending: string[] = [];
    for (const node of body.childNodes) {
      if (node.nodeType === 1 && (node as Element).namespaceURI === root.namespaceURI && (node as Element).localName === 'section') {
        chapters.push({ title: sectionTitle(node as Element) ?? (chapters.length === start ? sectionTitle(body) : undefined),
          html: pending.join('') + render(node, 0) });
        pending = [];
      } else {
        pending.push(render(node, 1));
      }
    }
    if (chapters.length === start) chapters.push({ title: sectionTitle(body), html: pending.join('').trim() });
    else chapters[chapters.length - 1].html += pending.join('');
  }
  if (chapters.length > MAX_CHAPTERS) throw new Error('文档章节数超出限制。');
  return { title, author, summary, language: textOf(first(info, 'lang')), chapters, images: images.files,
    cover: image(first(first(info, 'coverpage'), 'image')) };
}

function packagePath(from: string, target: string): string | undefined {
  if (!target || target.startsWith('//') || /[?#\\]/u.test(target)) return;
  const parts = target.startsWith('/') ? [] : from.split('/').slice(0, -1);
  try {
    for (const value of target.replace(/^\//u, '').split('/')) {
      const part = decodeURIComponent(value);
      if (!part || /[:/\\\u0000-\u001f\u007f]/u.test(part)) return;
      if (part === '..') {
        if (!parts.length) return;
        parts.pop();
      } else if (part !== '.') parts.push(part);
    }
    return parts.join('/') || undefined;
  } catch {
    return;
  }
}

type Relation = { type: string; path?: string };

function relations(root: Element | undefined, source: string): Map<string, Relation> {
  const result = new Map<string, Relation>();
  for (const entry of children(root, 'Relationship')) {
    if (entry.namespaceURI !== PACKAGE_REL) continue;
    const id = entry.getAttribute('Id');
    if (!id || result.has(id)) continue;
    const type = entry.getAttribute('Type') ?? '';
    const mode = entry.getAttribute('TargetMode');
    result.set(id, { type, path: !mode || mode === 'Internal' ? packagePath(source, entry.getAttribute('Target') ?? '') : undefined });
  }
  return result;
}

function relationType(relation: Relation, name: string): boolean {
  return relation.type === `${OFFICE_REL}/${name}` || relation.type === `${STRICT_REL}/${name}`;
}

function docxBook(parser: Parser, bytes: Buffer, images: Images): ConvertedBook {
  const files = readDocumentZip(bytes);
  const part = (path: string | undefined) => {
    const file = path && files.get(path);
    return file ? readXml(parser, file) : undefined;
  };
  const packageRelations = [...relations(part('_rels/.rels'), '').values()];
  const mainPath = packageRelations.find((entry) => relationType(entry, 'officeDocument'))?.path
    ?? 'word/document.xml';
  const main = part(mainPath);
  const word = main?.namespaceURI;
  const body = first(main, 'body');
  if (main?.localName !== 'document' || (word !== WORD && word !== STRICT_WORD) || !body) {
    throw new Error('文档缺少 DOCX 正文。');
  }
  const lastSlash = mainPath.lastIndexOf('/') + 1;
  const documentRelations = relations(part(`${mainPath.slice(0, lastSlash)}_rels/${mainPath.slice(lastSlash)}.rels`), mainPath);
  const related = (name: string) => [...documentRelations.values()].find((entry) => relationType(entry, name))?.path;
  const styles = part(related('styles') ?? `${mainPath.slice(0, lastSlash)}styles.xml`);
  const core = part(packageRelations.find((entry) => entry.type === `${PACKAGE_REL}/metadata/core-properties`)?.path
    ?? 'docProps/core.xml');
  const coreText = (name: string) => textOf(core?.getElementsByTagNameNS(DC, name)[0]);
  const styleById = new Map(children(styles, 'style').map((style) => [attribute(style, 'styleId'), style]));
  const drawingById = new Map<string, string | undefined>();
  let title = coreText('title');
  const defaultLanguage = attribute(first(first(first(first(styles, 'docDefaults'), 'rPrDefault'), 'rPr'), 'lang'), 'val');
  let contentLanguage: string | undefined;

  function paragraphTag(p: Element, properties: Element | undefined): string {
    const visited = new Set<string>();
    let styleId = attribute(first(properties, 'pStyle'), 'val');
    let outline = attribute(first(properties, 'outlineLvl'), 'val');
    while (styleId && !visited.has(styleId)) {
      visited.add(styleId);
      const style = styleById.get(styleId);
      const name = attribute(first(style, 'name'), 'val') ?? styleId;
      if (/^title$/iu.test(name)) {
        title ??= clean(Array.from(p.getElementsByTagNameNS(word!, 't'), (node) => node.textContent).join(''));
        return 'p';
      }
      outline ??= attribute(first(first(style, 'pPr'), 'outlineLvl'), 'val');
      const heading = /^heading\s*([1-9])$/iu.exec(name) ?? /^heading([1-9])$/iu.exec(styleId);
      if (heading && outline === undefined) outline = String(Number(heading[1]) - 1);
      styleId = attribute(first(style, 'basedOn'), 'val');
    }
    return outline && /^[0-8]$/u.test(outline) ? `h${Math.min(6, Number(outline) + 1)}` : 'p';
  }

  function drawing(node: Element): string {
    const parts = Array.from(node.getElementsByTagName('*'));
    const alt = parts.find((element) => element.localName === 'docPr');
    const label = alt?.getAttribute('descr') ?? alt?.getAttribute('title') ?? '';
    const rendered: string[] = [];
    for (const element of parts) {
      const namespace = element.namespaceURI;
      const embedded = element.localName === 'blip' && (namespace === DRAWING || namespace === STRICT_DRAWING);
      const legacy = element.localName === 'imagedata' && namespace === VML;
      if (!embedded && !legacy) continue;
      const name = embedded ? 'embed' : 'id';
      const id = element.getAttributeNS(OFFICE_REL, name) ?? element.getAttributeNS(STRICT_REL, name);
      const relation = id && documentRelations.get(id);
      if (!id || !relation || !relation.path || !relationType(relation, 'image')) continue;
      if (!drawingById.has(id)) drawingById.set(id, images.add(files.get(relation.path)));
      const src = drawingById.get(id);
      if (src) rendered.push(`<img src="${src}" alt="${xml(label)}"/>`);
    }
    return rendered.join('') || xml(label);
  }

  function render(node: Element): string {
    if (node.namespaceURI === MC && node.localName === 'AlternateContent') {
      for (const branch of children(node)) {
        if (branch.namespaceURI !== MC || !['Choice', 'Fallback'].includes(branch.localName)) continue;
        const html = children(branch).map(render).join('');
        if (html) return html;
      }
      return '';
    }
    if (node.namespaceURI !== word) return '';
    const name = node.localName;
    const content = () => children(node).map(render).join('');
    switch (name) {
      case 't': return xml(node.textContent ?? '');
      case 'tab': return '&#9;';
      case 'br': case 'cr': return '<br/>';
      case 'noBreakHyphen': return '\u2011';
      case 'softHyphen': return '\u00ad';
      case 'drawing': case 'pict': return drawing(node);
      case 'bookmarkStart': {
        const id = attribute(node, 'name');
        return id ? `<span${attr('id', id)}></span>` : '';
      }
      case 'hyperlink': {
        const anchor = attribute(node, 'anchor');
        return anchor ? `<a${attr('href', `#${anchor}`)}>${content()}</a>` : content();
      }
      case 'r': {
        const properties = first(node, 'rPr');
        contentLanguage ??= attribute(first(properties, 'lang'), 'val');
        let html = content();
        for (const [property, tag] of [['b', 'strong'], ['i', 'em'], ['strike', 's'], ['u', 'u']]) {
          const formatting = first(properties, property);
          const value = attribute(formatting, 'val');
          if (formatting && !/^(?:0|false|off|none)$/iu.test(value ?? '')) html = `<${tag}>${html}</${tag}>`;
        }
        const alignment = attribute(first(properties, 'vertAlign'), 'val');
        if (alignment === 'superscript') html = `<sup>${html}</sup>`;
        if (alignment === 'subscript') html = `<sub>${html}</sub>`;
        return html;
      }
      case 'p': {
        const tag = paragraphTag(node, first(node, 'pPr'));
        return `<${tag}>${content()}</${tag}>`;
      }
      case 'tbl': return `<table><tbody>${content()}</tbody></table>`;
      case 'tr': return `<tr>${content()}</tr>`;
      case 'tc': return `<td${attr('colspan', attribute(first(first(node, 'tcPr'), 'gridSpan'), 'val'))}>${content()}</td>`;
      case 'sdt': return children(node, 'sdtContent').map(render).join('');
      case 'body': case 'sdtContent': case 'customXml': case 'smartTag': case 'ins': case 'moveTo': case 'fldSimple':
        return content();
      default: return '';
    }
  }

  const rendered = render(body);
  const thumbnail = packageRelations.find((entry) => entry.type === `${PACKAGE_REL}/metadata/thumbnail`)?.path;
  return htmlBook(parser.parseFromString(rendered, 'text/html').documentElement, images, {
    title,
    author: coreText('creator'),
    summary: coreText('description'),
    language: coreText('language') ?? defaultLanguage ?? contentLanguage,
  }, images.add(thumbnail ? files.get(thumbnail) : undefined));
}

export async function readFlowDocument(bytes: Buffer, extension: string): Promise<ConvertedBook> {
  // DOMParser creates inert documents. The host window has no resource loader or script execution enabled.
  const { window } = new JSDOM();
  const parser = new window.DOMParser();
  const images = new Images();
  try {
    switch (extension) {
      case 'fb2': return fb2Book(readXml(parser, bytes), images);
      case 'docx': return docxBook(parser, bytes, images);
      case 'md': case 'markdown': return markdownBook(parser, bytes, images);
      case 'html': case 'htm': return htmlBook(parser.parseFromString(decode(bytes, 'html'), 'text/html').documentElement, images);
      case 'xhtml': return htmlBook(readXml(parser, bytes), images);
      default: throw new Error(`不支持的文档格式：${extension}`);
    }
  } finally {
    window.close();
  }
}
