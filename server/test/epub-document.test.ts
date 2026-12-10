import assert from "node:assert/strict";
import { test } from "node:test";
import { crc32 } from "node:zlib";
import { DOMParser } from "../vendor/xmldom/lib/index.js";
import { EpubDocumentError, parseEpub } from "../src/epub-document.ts";
import { EpubZipError, readEpubZip, writeEpubZip } from "../src/epub-zip.ts";
import type { CleanupRule } from "../src/txt-cleanup.ts";

const OPF = "http://www.idpf.org/2007/opf";
const XHTML = "http://www.w3.org/1999/xhtml";
const EPUB = "http://www.idpf.org/2007/ops";
const metadata = `<dc:title>样书 &amp; EPUB</dc:title><dc:creator>作者</dc:creator><dc:language>zh-CN</dc:language>`;
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAC0lEQVR4nGNgQAYAAA4AAamRc7EAAAAASUVORK5CYII=", "base64");
const jpeg = Buffer.from("/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYxLjE5LjEwMQD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABLAAEBAAAAAAAAAAAAAAAAAAAACAEBAAAAAAAAAAAAAAAAAAAAABABAAAAAAAAAAAAAAAAAAAAABEBAAAAAAAAAAAAAAAAAAAAAP/AABEIAAIAAgMBIgACEQADEQD/2gAMAwEAAhEDEQA/AJ/AB//Z", "base64");
const webp = Buffer.from("UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoCAAIAAgA0JaQAA3AA/vv9UAA=", "base64");

const item = (id: string, href: string, type = "application/xhtml+xml", properties = "") =>
  `<item id="${id}" href="${href}" media-type="${type}"${properties ? ` properties="${properties}"` : ""}/>`;
const html = (body: string, head = "", bodyAttrs = "") =>
  `<html xmlns="${XHTML}" xmlns:epub="${EPUB}"><head><title>文件标题</title>${head}</head><body ${bodyAttrs}>${body}</body></html>`;
const toc = (items: string) => html(`<nav epub:type="toc"><ol>${items}</ol></nav>`);
const entry = (href: string, label: string) => `<li><a href="${href}">${label}</a></li>`;

function fixture(options: {
  manifest?: string;
  spine?: string;
  bookMetadata?: string;
  files?: Record<string, string | Buffer>;
  version?: string;
  spineAttrs?: string;
  guide?: string;
} = {}): Buffer {
  const files: Record<string, string | Buffer> = {
    mimetype: "application/epub+zip",
    "META-INF/container.xml": `<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><rootfiles><rootfile full-path="Book/package.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`,
    "Book/package.opf": `<package xmlns="${OPF}" xmlns:dc="http://purl.org/dc/elements/1.1/" version="${options.version ?? "3.0"}"><metadata>${options.bookMetadata ?? metadata}</metadata><manifest>${options.manifest ?? item("chapter", "Chapter.xhtml")}</manifest><spine ${options.spineAttrs ?? ""}>${options.spine ?? '<itemref idref="chapter"/>'}</spine>${options.guide ?? ""}</package>`,
    "Book/Chapter.xhtml": html("<p>段落。</p>"),
    ...options.files,
  };
  return writeEpubZip(new Map(Object.entries(files).map(([path, data]) => [path, Buffer.from(data)])));
}

function readResult(reader: Buffer) {
  const zip = readEpubZip(reader);
  const text = (path: string) => zip.get(`EPUB/${path}`)!.toString("utf8");
  const xml = (path: string) => new DOMParser({ onError: (_level, message) => assert.fail(message) })
    .parseFromString(text(path), "application/xml");
  return { zip, text, xml };
}

const rule = (find: string, replacement = "", options: Partial<CleanupRule> = {}): CleanupRule => ({
  name: find, find, replacement, regex: false, multiline: false, crossline: false, enabled: true,
  target: "text", chapter_ordinal: null, ...options,
});

const errorCode = (code: EpubDocumentError["code"]) => (error: unknown) =>
  error instanceof EpubDocumentError && error.code === code && !error.message.includes("private.example");

test("EPUB3 metadata and TOC fragments share the normalized EPUB spine order", () => {
  const result = parseEpub(fixture({
    manifest: item("chapter", "Chapter.xhtml") + item("notes", "Text/%E7%AC%94%E8%AE%B0.xhtml") +
      item("nav", "toc.xhtml", undefined, "nav") + item("cover", "Pictures/cover.png", "image/png", "cover-image"),
    spine: '<itemref idref="notes" linear="no"/><itemref idref="chapter"/>',
    spineAttrs: 'page-progression-direction="rtl"',
    bookMetadata: `${metadata}<dc:description>&lt;p&gt;内容简介&lt;/p&gt;</dc:description>`,
    files: {
      "Book/Chapter.xhtml": html('<h1>第一节</h1><p id="chapter">甲&amp;乙 <em>在读</em>。</p><a href="Text/%E7%AC%94%E8%AE%B0.xhtml#%E6%B3%A8">看笔记</a>'),
      "Book/Text/笔记.xhtml": html('<p id="注">笔记😀</p><p><a href="../Chapter.xhtml#chapter">返回</a></p>'),
      "Book/toc.xhtml": toc(`<li><span>分组</span><ol>${entry("Chapter.xhtml#chapter", "正文")}${entry("Text/%E7%AC%94%E8%AE%B0.xhtml#%E6%B3%A8", "笔记")}</ol></li>`),
      "Book/Pictures/cover.png": png,
      "Book/unused.js": "arbitrary payload",
    },
  }));
  assert.equal(result.title, "样书 & EPUB");
  assert.equal(result.author, "作者");
  assert.equal(result.language, "zh-CN");
  assert.equal(result.summary, "内容简介");
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(result.cover, png);
  assert.deepEqual(result.chapters, [
    { ordinal: 1, title: "笔记", text: "笔记😀\n返回", word_count: 6 },
    { ordinal: 2, title: "正文", text: "第一节\n甲&乙 在读。\n看笔记", word_count: 15 },
  ]);

  const { zip, text, xml } = readResult(result.reader);
  assert.deepEqual([...zip.keys()].sort(), ["EPUB/book.opf", "EPUB/chapter-1.xhtml", "EPUB/chapter-2.xhtml",
    "EPUB/nav.xhtml", "EPUB/resource-1.png", "META-INF/container.xml", "mimetype"]);
  const spine = xml("book.opf").getElementsByTagNameNS(OPF, "spine")[0];
  assert.equal(spine.getAttribute("page-progression-direction"), "rtl");
  assert.deepEqual(Array.from(spine.getElementsByTagNameNS(OPF, "itemref"), (ref) => [ref.getAttribute("idref"), ref.getAttribute("linear")]),
    [["chapter-1", "no"], ["chapter-2", null]]);
  assert.match(text("chapter-1.xhtml"), /id="pbs-fragment-e6b3a8"/);
  assert.match(text("chapter-1.xhtml"), /href="chapter-2.xhtml#pbs-id-chapter"/);
  assert.match(text("chapter-2.xhtml"), /href="chapter-1.xhtml#pbs-fragment-e6b3a8"/);
  assert.match(text("nav.xhtml"), /<span>分组<\/span><ol><li><a href="chapter-2.xhtml#pbs-id-chapter">正文/);
});

test("EPUB2 NCX, legacy DTDs, entities and cover metadata import", () => {
  const result = parseEpub(fixture({
    version: "2.0",
    manifest: item("chapter", "Chapter.xhtml") + item("ncx", "toc.ncx", "application/x-dtbncx+xml") +
      item("cover", "cover.jpg", "image/jpeg"),
    spineAttrs: 'toc="ncx"',
    bookMetadata: `${metadata}<meta name="cover" content="cover"/>`,
    files: {
      "Book/Chapter.xhtml": `<?xml version="1.0"?><!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.1//EN" "http://www.w3.org/TR/xhtml11/DTD/xhtml11.dtd">${html('<a name="legacy"/><p>one&nbsp;two</p><a href="#legacy">back</a>')}`,
      "Book/toc.ncx": '<!DOCTYPE ncx PUBLIC "-//NISO//DTD ncx 2005-1//EN" "http://www.daisy.org/example.dtd"><ncx xmlns="http://www.daisy.org/z3986/2005/ncx/"><navMap><navPoint><navLabel><text>NCX title</text></navLabel><content src="Chapter.xhtml#legacy"/></navPoint></navMap></ncx>',
      "Book/cover.jpg": jpeg,
    },
  }));
  assert.equal(result.chapters[0].title, "NCX title");
  assert.equal(result.chapters[0].text, "one two\nback");
  assert.deepEqual(result.cover, jpeg);
  assert.deepEqual(result.warnings, []);
  const { text } = readResult(result.reader);
  assert.doesNotMatch(text("chapter-1.xhtml"), /<!DOCTYPE|dtd|&nbsp;/i);
  assert.match(text("chapter-1.xhtml"), /href="#pbs-id-legacy"/);
  assert.match(text("nav.xhtml"), /href="chapter-1.xhtml#pbs-id-legacy"/);
});

test("rebuilt XHTML, CSS and manifest have no active content or uncontrolled URLs", () => {
  const result = parseEpub(fixture({
    manifest: item("chapter", "Chapter.xhtml") + item("style", "Styles/main.css", "text/css") +
      item("img", "Images/local.webp", "image/webp") + item("fake", "Images/fake.png", "image/png") +
      item("svg", "Images/active.svg", "image/svg+xml") + item("other", "off-spine.xhtml"),
    files: {
      "Book/Chapter.xhtml": `<?xml-stylesheet href="https://private.example/processing"?>${html(`
        <?legacy href="https://private.example/pi"?>
        <script>script payload</script><form action="https://private.example/form"><button>form payload</button></form>
        <iframe src="https://private.example/iframe"/><object data="https://private.example/object"/>
        <svg xmlns="http://www.w3.org/2000/svg"><script>svg payload</script></svg>
        <p class="first" id="heading" onclick="evil()" style="margin: 1em; background-image: url(https://private.example/bg); color: red">安全正文。</p>
        <a href="jav&#x61;script:alert(1)" target="_top">脚本链接</a><a href="//private.example/a">外链</a>
        <a href="%2e%2e/%2e%2e/cross.xhtml">越界</a><a href="off-spine.xhtml">其他</a>
        <a href="#heading" ping="https://private.example/ping">回到段落</a>
        <img width="20" src="Images/local.webp" srcset="https://private.example/srcset 2x" onerror="evil()"/>
        <img src="Images/fake.png"/><img src="Images/active.svg"/><img src="data:image/svg+xml,evil"/>
      `, '<meta http-equiv="refresh" content="0;URL=https://private.example/refresh"/><base href="https://private.example/base"/><link rel="stylesheet" href="Styles/main.css"/><link rel="stylesheet" href="https://private.example/style"/>', 'id="body" onload="evil()"')}`,
      "Book/Styles/main.css": '@import "https://private.example/import"; .first { text-indent: 2em; behavior: url(evil); color: \\72 ed; } #heading { line-height: 1.4; } @media screen {.first{color:yellow}}',
      "Book/Images/local.webp": webp,
      "Book/Images/fake.png": '<svg xmlns="http://www.w3.org/2000/svg"><script>fake payload</script></svg>',
      "Book/Images/active.svg": "<svg/>\n",
      "Book/off-spine.xhtml": html("<script>unused</script>"),
    },
  }));
  const { zip, text, xml } = readResult(result.reader);
  const chapter = text("chapter-1.xhtml");
  assert.doesNotMatch(chapter, /<script|<form|<svg|<iframe|<object|<base|<\?(?!xml version)|onload|onclick|onerror|srcset|target=|ping=|javascript:|private\.example/i);
  assert.doesNotMatch(result.chapters[0].text, /payload/);
  assert.match(chapter, /<p class="first" id="pbs-id-heading" style="margin:1em;color:red">安全正文。/);
  assert.match(chapter, /href="#pbs-id-heading"/);
  assert.match(chapter, /<img width="20" src="resource-1.webp"\/>/);
  assert.deepEqual(zip.get("EPUB/resource-1.webp"), webp);
  const stylesheet = xml("chapter-1.xhtml").getElementsByTagNameNS(XHTML, "link")[0]?.getAttribute("href");
  assert.ok(stylesheet);
  assert.equal(text(stylesheet), ".first{text-indent:2em}\n#pbs-id-heading{line-height:1.4}");
  assert.deepEqual([...zip.keys()].filter((path) => /resource/.test(path)), ["EPUB/resource-1.webp", `EPUB/${stylesheet}`]);
  assert.equal(xml("chapter-1.xhtml").documentElement?.namespaceURI, XHTML);
  assert.equal(new Set(result.warnings).size, result.warnings.length);
  assert.equal(result.warnings.length, 4);
  assert.doesNotMatch(result.warnings.join(" "), /private\.example|payload/);
});

test("unsafe cover declarations are omitted and WebP legacy guide cover pages resolve", () => {
  const manifest = item("chapter", "Chapter.xhtml") + item("cover", "Images/art.webp", "image/webp");
  const guide = '<guide><reference type="cover" href="Chapter.xhtml"/></guide>';
  const valid = parseEpub(fixture({ manifest, guide, files: {
    "Book/Chapter.xhtml": html('<img src="Images/art.webp"/><p>正文。</p>'), "Book/Images/art.webp": webp,
  } }));
  assert.deepEqual(valid.cover, webp);
  assert.match(readResult(valid.reader).text("book.opf"), /properties="cover-image"/);
  const invalid = parseEpub(fixture({
    manifest: `${manifest}${item("evil", "fake.png", "image/png", "cover-image")}`,
    files: { "Book/fake.png": "fake private.example payload" },
  }));
  assert.equal(invalid.cover, null);
  assert.deepEqual(invalid.warnings, ["EPUB 中声明的封面不可用。"]);
  assert.equal(readResult(invalid.reader).zip.size, 5);
});

test("a small raster file with oversized declared dimensions is removed", () => {
  const oversized = Buffer.from(png);
  oversized.writeUInt32BE(10_000, 16);
  oversized.writeUInt32BE(10_000, 20);
  oversized.writeUInt32BE(crc32(oversized.subarray(12, 29)), 29);
  const result = parseEpub(fixture({
    manifest: item("chapter", "Chapter.xhtml") + item("art", "huge.png", "image/png", "cover-image"),
    files: { "Book/Chapter.xhtml": html('<p>正文。</p><img src="huge.png"/>'), "Book/huge.png": oversized },
  }));
  const { zip, text } = readResult(result.reader);
  assert.deepEqual(result.warnings, ["已移除不支持或无法读取的图片。", "EPUB 中声明的封面不可用。"]);
  assert.equal(result.cover, null);
  assert.equal(zip.size, 5);
  assert.doesNotMatch(text("chapter-1.xhtml"), /<img/);
});

test("DRM, fixed-layout, external manifest and missing chapter failures carry safe codes", () => {
  for (const path of ["META-INF/encryption.xml", "META-INF/rights.xml", "META-INF/license.lcpl"]) {
    assert.throws(() => parseEpub(fixture({ files: { [path]: "private.example" } })), errorCode("EPUB_DRM"));
  }
  assert.throws(() => parseEpub(fixture({ bookMetadata: `${metadata}<meta property="rendition:layout">pre-paginated</meta>` })), errorCode("EPUB_FIXED_LAYOUT"));
  assert.throws(() => parseEpub(fixture({ spine: '<itemref idref="chapter" properties="rendition:layout-pre-paginated"/>' })), errorCode("EPUB_FIXED_LAYOUT"));
  assert.throws(() => parseEpub(fixture({ files: { "META-INF/com.apple.ibooks.display-options.xml": '<display_options><platform name="*"><option name="fixed-layout">true</option></platform></display_options>' } })), errorCode("EPUB_FIXED_LAYOUT"));
  assert.throws(() => parseEpub(fixture({ manifest: item("chapter", "https://private.example/chapter.xhtml") })), errorCode("EPUB_EXTERNAL_CONTENT"));
  assert.throws(() => parseEpub(fixture({ manifest: item("chapter", "DoesNotExist.xhtml") })), errorCode("EPUB_MISSING_CHAPTER"));
  assert.throws(() => parseEpub(fixture({ spine: "" })), errorCode("EPUB_MISSING_CHAPTER"));
  assert.throws(() => parseEpub(fixture({ manifest: item("chapter", "Chapter.xhtml", "image/svg+xml") })), errorCode("EPUB_UNSUPPORTED_CHAPTER"));
  assert.throws(() => parseEpub(Buffer.from("not a ZIP")), EpubZipError);
});

test("only EPUB 2 and 3 are supported, and image-only publications have no readable text", () => {
  for (const version of ["", "1.0", "4.0"]) {
    assert.throws(() => parseEpub(fixture({ version })), errorCode("EPUB_UNSUPPORTED_VERSION"));
  }
  assert.equal(parseEpub(fixture({ version: "3.3" })).chapters.length, 1);
  assert.throws(() => parseEpub(fixture({
    manifest: item("chapter", "Chapter.xhtml") + item("art", "cover.png", "image/png"),
    files: { "Book/Chapter.xhtml": html('<img src="cover.png" alt="封面"/>'), "Book/cover.png": png },
  })), errorCode("EPUB_NO_TEXT"));
});

test("standard EPUB and Adobe font obfuscation can be imported with the fonts removed", () => {
  const idpf = "http://www.idpf.org/2008/embedding";
  const adobe = "http://ns.adobe.com/pdf/enc#RC";
  const encrypted = (algorithm: string, uri: string) => `<enc:EncryptedData><enc:EncryptionMethod Algorithm="${algorithm}"/><enc:CipherData><enc:CipherReference URI="${uri}"/></enc:CipherData></enc:EncryptedData>`;
  const encryptedBook = (content: string) => fixture({
    manifest: item("chapter", "Chapter.xhtml") + item("font-a", "Fonts/local.otf", "font/otf") +
      item("font-b", "Fonts/local.ttf", "application/x-font-ttf"),
    files: {
      "META-INF/encryption.xml": `<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container" xmlns:enc="http://www.w3.org/2001/04/xmlenc#">${content}</encryption>`,
      "Book/Fonts/local.otf": Buffer.alloc(1040, 0x9c),
      "Book/Fonts/local.ttf": Buffer.alloc(1024, 0x9c),
    },
  });
  const obfuscated = parseEpub(encryptedBook(encrypted(idpf, "Book/Fonts/local.otf") + encrypted(adobe, "Book/Fonts/local.ttf")));
  assert.deepEqual(obfuscated.warnings, ["已移除 EPUB 中的混淆字体，阅读时使用设备字体。"]);
  assert.equal(readResult(obfuscated.reader).zip.size, 5);
  for (const invalid of [
    encrypted(idpf, "Book/Chapter.xhtml"), encrypted(adobe, "Book/Fonts/missing.ttf"),
    encrypted(idpf, "https://private.example/font.otf"), encrypted(idpf, "Book/Fonts/local.otf#part"),
    encrypted(idpf, "Book/Fonts/local.otf") + encrypted("http://www.w3.org/2001/04/xmlenc#aes256-cbc", "Book/Fonts/local.ttf"),
    encrypted(idpf, "Book/Fonts/local.otf").replace("URI=", 'xml:base="https://private.example/" URI='),
  ]) {
    assert.throws(() => parseEpub(encryptedBook(invalid)), errorCode("EPUB_DRM"));
  }
});

test("cleanup removes a whole ad line and writes titles and escaped replacements into the reading EPUB", () => {
  const source = fixture({
    manifest: item("chapter", "Chapter.xhtml") + item("notes", "notes.xhtml") + item("nav", "toc.xhtml", undefined, "nav") +
      item("art", "art.png", "image/png") + item("css", "main.css", "text/css"),
    spine: '<itemref idref="chapter"/><itemref idref="notes" linear="no"/>',
    files: {
      "Book/Chapter.xhtml": html(`<h1 id="start"><b>旧题</b></h1><p>开场😀</p><p class="banner" id="ad">广告</p>
        <p><em>广告</em>留在正文。</p><p>这是正文，广告</p><p>章节　 &amp;  图</p>
        <img src="art.png"/><a href="notes.xhtml#note">看注释</a><script>隐藏广告</script>`,
      '<link rel="stylesheet" href="main.css"/>'),
      "Book/notes.xhtml": html('<p id="note">广告</p><a href="Chapter.xhtml#ad">返回</a>'),
      "Book/toc.xhtml": toc(`<li><span>分组</span><ol>${entry("Chapter.xhtml#start", "旧题")}${entry("notes.xhtml#note", "注释")}</ol></li>`),
      "Book/art.png": png,
      "Book/main.css": ".banner { margin: 0; } #ad { text-align: center; }",
    },
  });
  const original = parseEpub(source);
  const result = parseEpub(source, { chapter: 1, rules: [
    rule("^广告$", "", { regex: true, crossline: true, multiline: true, chapter_ordinal: 1 }),
    rule("旧题", "新题 & 附录", { target: "title" }),
    rule("(章节) & (图)", "$2<$1> & <script>", { regex: true }),
    rule("<章节>", "$&"),
    rule("隐藏广告"),
    rule("开场", "", { enabled: false }),
  ] });
  assert.equal(result.cleanup.error, null);
  assert.deepEqual(result.cleanup.originalChapter, original.chapters[0]);
  assert.deepEqual(result.cleanup.stats.map(({ matches }) => matches), [1, 1, 1, 1, 0, 0]);
  assert.deepEqual(result.cleanup.trace.slice(0, 2).map(({ before, after }) => [before, after]), [
    [original.chapters[0].text, original.chapters[0].text.replace("\n广告\n", "\n")], ["旧题", "新题 & 附录"],
  ]);
  assert.ok(result.reader);
  const { zip, text, xml } = readResult(result.reader);
  const chapter = text("chapter-1.xhtml");
  assert.match(chapter, /<title>新题 &amp; 附录<\/title>/);
  assert.match(chapter, /<h1 id="pbs-id-start"><b>新题 &amp; 附录<\/b><\/h1>/);
  assert.match(chapter, /<p class="banner" id="pbs-id-ad"><\/p>/);
  assert.match(chapter, /<em>广告<\/em>留在正文。/);
  assert.match(chapter, /<p>这是正文，广告<\/p>/);
  assert.match(chapter, /图\$&amp; &amp; &lt;script&gt;/);
  assert.doesNotMatch(chapter, /<script|隐藏广告/);
  assert.match(text("chapter-2.xhtml"), /href="chapter-1.xhtml#pbs-id-ad"/);
  assert.match(text("nav.xhtml"), /<span>分组<\/span><ol><li><a href="chapter-1.xhtml#pbs-id-start">新题 &amp; 附录<\/a>/);
  assert.match(text("book.opf"), /<itemref idref="chapter-2" linear="no"\/>/);
  const image = xml("chapter-1.xhtml").getElementsByTagNameNS(XHTML, "img")[0]?.getAttribute("src");
  const stylesheet = xml("chapter-1.xhtml").getElementsByTagNameNS(XHTML, "link")[0]?.getAttribute("href");
  assert.deepEqual(zip.get(`EPUB/${image}`), png);
  assert.equal(text(stylesheet!), ".banner{margin:0}\n#pbs-id-ad{text-align:center}");
  assert.deepEqual(result.chapters[1], original.chapters[1]);
  assert.deepEqual(parseEpub(result.reader).chapters, result.chapters);
});

test("cleanup preserves a mixed-markup heading while updating its chapter title and navigation label", () => {
  const result = parseEpub(fixture({
    manifest: item("chapter", "Chapter.xhtml") + item("nav", "toc.xhtml", undefined, "nav"),
    files: {
      "Book/Chapter.xhtml": html('<h1 id="head">旧<em>题</em></h1><p>正文</p>'),
      "Book/toc.xhtml": toc(entry("Chapter.xhtml#head", "旧题") + entry("Chapter.xhtml", "旧题")),
    },
  }), { chapter: 1, rules: [rule("旧题", "新题", { target: "title" })] });
  assert.ok(result.reader);
  const { text } = readResult(result.reader);
  assert.match(text("chapter-1.xhtml"), /<title>新题<\/title>.*<h1 id="pbs-id-head">旧<em>题<\/em><\/h1>/);
  assert.match(text("nav.xhtml"), /href="chapter-1.xhtml">新题<\/a>/);
  assert.deepEqual(result.chapters[0], { ordinal: 1, title: "新题", text: "旧题\n正文", word_count: 5 });
  assert.deepEqual(parseEpub(result.reader).chapters, result.chapters);
});

test("cleanup blocks unsafe normalized ranges and returns the complete original preview", () => {
  const source = fixture({
    manifest: item("chapter", "Chapter.xhtml") + item("second", "second.xhtml"),
    spine: '<itemref idref="chapter"/><itemref idref="second"/>',
    files: {
      "Book/Chapter.xhtml": html('<p>保留</p><p>可删</p>'),
      "Book/second.xhtml": html('<p>甲</p><p>乙<em>丙</em> 丁&nbsp;<b> 戊</b></p>'),
    },
  });
  const { chapters } = parseEpub(source);
  for (const unsafe of [
    rule("甲\n乙", "", { crossline: true }), rule("乙丙"), rule("丁 戊"),
    rule("(?<=乙)(?=丙)", "插入", { regex: true }), rule("甲", "甲\n乙"),
  ]) {
    const result = parseEpub(source, { chapter: 2, rules: [rule("可删"), unsafe] });
    assert.equal(result.reader, null);
    assert.match(result.cleanup.error ?? "", /EPUB cleanup rule 2 in chapter 2.*(?:XHTML text node|block boundaries)/);
    assert.deepEqual(result.cleanup.stats, []);
    assert.deepEqual(result.cleanup.trace, []);
    assert.deepEqual(result.cleanup.originalChapter, chapters[1]);
    assert.deepEqual(result.chapters, chapters);
  }
});

test("cleanup preflights the rule list and rejects invalid titles and empty chapters", () => {
  const source = fixture();
  const examples: [CleanupRule[], RegExp][] = [
    [Array(21).fill(rule("段落")), /at most 20/],
    [[rule("[", "", { regex: true })], /invalid regex in cleanup rule 1/],
    [[rule("段落", "", { chapter_ordinal: 2 })], /targets a missing chapter/],
    [[rule("文件标题", "", { target: "title" })], /invalid chapter title/],
    [[rule("段落。")], /empty chapter 1 text/],
    [[rule("段落")], /remove all readable text/],
  ];
  for (const [rules, error] of examples) {
    const result = parseEpub(source, { chapter: 1, rules });
    assert.equal(result.reader, null);
    assert.match(result.cleanup.error ?? "", error);
    assert.equal(result.cleanup.originalChapter?.text, "段落。");
    assert.deepEqual(result.chapters, parseEpub(source).chapters);
  }
  assert.deepEqual(parseEpub(source, { chapter: 1, rules: [] }).reader, parseEpub(source).reader);
});

test("DTD subsets and broken chapter XML never reach the Reader or the error message", () => {
  const dtd = '<!DOCTYPE html [<!ENTITY secret SYSTEM "https://private.example/xxe">]>';
  for (const chapter of [`${dtd}${html("<p>&secret;</p>")}`, html("<private.example>")]) {
    assert.throws(() => parseEpub(fixture({ files: { "Book/Chapter.xhtml": chapter } })), errorCode("EPUB_INVALID_XML"));
  }
});
