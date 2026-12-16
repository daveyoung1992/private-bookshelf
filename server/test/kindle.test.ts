import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { JSDOM } from "jsdom";
import { bookCoverType } from "../src/book-covers.ts";
import { normalizeDocument } from "../src/convert-document.ts";
import { readEpubZip } from "../src/epub-zip.ts";
import { readKindle } from "../src/kindle.ts";
import type { ConvertedBook } from "../src/converted-book.ts";

const NONE = 0xffffffff;
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jH/0AAAAASUVORK5CYII=", "base64");
const XHTML = "http://www.w3.org/1999/xhtml";

type HeaderOptions = {
  version?: number;
  compression?: number;
  encryption?: number;
  encoding?: number;
  textLength?: number;
  textRecords?: number;
  resources?: number;
  skel?: number;
  frag?: number;
  ncx?: number;
  fdst?: number;
  huff?: number;
  exth?: [number, string | number | Buffer][];
};

function uint32(value: number): Buffer {
  const result = Buffer.alloc(4);
  result.writeUInt32BE(value);
  return result;
}

function header(options: HeaderOptions): Buffer {
  const fields = (options.exth ?? []).map(([type, value]) => {
    const data = typeof value === "number" ? uint32(value) : Buffer.from(value);
    return Buffer.concat([uint32(type), uint32(data.length + 8), data]);
  });
  const fallbackTitle = Buffer.from("試作本");
  const exth = fields.length ? Buffer.concat([
    Buffer.from("EXTH"), uint32(12 + fields.reduce((sum, field) => sum + field.length, 0)), uint32(fields.length), ...fields,
  ]) : Buffer.alloc(0);
  const record = Buffer.alloc(264);
  record.writeUInt16BE(options.compression ?? 1, 0);
  record.writeUInt32BE(options.textLength ?? 0, 4);
  record.writeUInt16BE(options.textRecords ?? 1, 8);
  record.writeUInt16BE(4096, 10);
  record.writeUInt16BE(options.encryption ?? 0, 12);
  record.write("MOBI", 16);
  record.writeUInt32BE(record.length - 16, 20);
  record.writeUInt32BE(options.encoding ?? 65001, 28);
  record.writeUInt32BE(1, 32);
  record.writeUInt32BE(options.version ?? 6, 36);
  record.writeUInt32BE(record.length + exth.length, 84);
  record.writeUInt32BE(fallbackTitle.length, 88);
  record[95] = 17;
  record.writeUInt32BE(options.resources ?? NONE, 108);
  record.writeUInt32BE(options.huff ?? NONE, 112);
  record.writeUInt32BE(options.huff === undefined ? 0 : 2, 116);
  record.writeUInt32BE(fields.length ? 64 : 0, 128);
  record.writeUInt32BE(options.fdst ?? NONE, 192);
  record.writeUInt32BE(options.ncx ?? NONE, 244);
  record.writeUInt32BE(options.frag ?? NONE, 248);
  record.writeUInt32BE(options.skel ?? NONE, 252);
  record.writeUInt32BE(NONE, 260);
  return Buffer.concat([record, exth, fallbackTitle]);
}

function pdb(records: Buffer[]): Buffer {
  const table = Buffer.alloc(80 + 8 * records.length);
  table.write("BOOKMOBI", 60);
  table.writeUInt16BE(records.length, 76);
  let offset = table.length;
  records.forEach((record, i) => {
    table.writeUInt32BE(offset, 78 + i * 8);
    offset += record.length;
  });
  return Buffer.concat([table, ...records]);
}

function palmDoc(plain: Buffer): Buffer {
  const chunks = [];
  for (let i = 0; i < plain.length; i += 8) {
    const bytes = plain.subarray(i, i + 8);
    chunks.push(Buffer.from([bytes.length]), bytes);
  }
  return Buffer.concat(chunks);
}

function varint(value: number): Buffer {
  const parts = [(value & 127) | 128];
  while ((value >>>= 7) !== 0) parts.unshift(value & 127);
  return Buffer.from(parts);
}

function cnc(texts: string[]): Buffer {
  return Buffer.concat(texts.flatMap((text) => [varint(Buffer.byteLength(text)), Buffer.from(text)]));
}

function index(tags: [number, number][], entries: { name: string; values: number[] }[], strings?: Buffer) {
  const tagx = Buffer.concat([
    Buffer.from("TAGX"), uint32(12 + (tags.length + 1) * 4), uint32(1),
    ...tags.map(([tag, values], i) => Buffer.from([tag, values, 1 << i, 0])), Buffer.from([0, 0, 0, 1]),
  ]);
  const root = Buffer.alloc(64);
  root.write("INDX");
  root.writeUInt32BE(root.length, 4);
  root.writeUInt32BE(1, 24);
  root.writeUInt32BE(65001, 28);
  root.writeUInt32BE(strings ? 1 : 0, 52);
  const data = Buffer.alloc(64);
  data.write("INDX");
  data.writeUInt32BE(data.length, 4);
  data.writeUInt32BE(entries.length, 24);
  const idxt = Buffer.alloc(4 + entries.length * 2);
  idxt.write("IDXT");
  let offset = data.length;
  const rows = entries.map(({ name, values }, i) => {
    const key = Buffer.from(name);
    const row = Buffer.concat([Buffer.from([key.length]), key, Buffer.from([(1 << tags.length) - 1]), ...values.map(varint)]);
    idxt.writeUInt16BE(offset, 4 + i * 2);
    offset += row.length;
    return row;
  });
  data.writeUInt32BE(offset, 20);
  return [Buffer.concat([root, tagx]), Buffer.concat([data, ...rows, idxt]), ...(strings ? [strings] : [])];
}

function legacy() {
  const first = '<h1>巻頭</h1><p>カナ&nbsp;と挿絵<img recindex="00001"><br>続き</p>';
  const other = '<h1>本文見出し</h1><p><ruby>山<rp>（</rp><rt>やま</rt><rp>）</rp></ruby> &amp; 川。</p>';
  const page = "<mbp:pagebreak/>";
  const source = (toc: string, a: string, b: string) => `<html><head><guide><reference type="toc" title="目次" filepos="${toc}"></guide></head><body>前書き${page}<p><a filepos="${a}">第一章</a></p><p><a filepos="${b}">第二章</a></p>${page}${first}${page}<p>同じ章の次のページ</p>${other}<script>secret()</script><p onclick="bad()">終わり<img src="https://example.invalid/bad.jpg"></p></body></html>`;
  const template = source("0000000000", "0000000000", "0000000000");
  const at = (value: string) => String(Buffer.byteLength(template.slice(0, template.indexOf(value)))).padStart(10, "0");
  const html = Buffer.from(source(at('<p><a filepos='), at(first), at(other)));
  const split = html.indexOf(Buffer.from("カナ")) + 1;
  return pdb([header({ compression: 2, textLength: html.length, textRecords: 2, resources: 3,
    exth: [[100, "著者"], [103, "丘 &amp; 山"], [201, 0], [503, "日本語の本"], [524, "ja-JP"]] }),
  palmDoc(html.subarray(0, split)), palmDoc(html.subarray(split)), PNG]);
}

function kf8(combo = false) {
  const skeleton = Buffer.from(`<html xmlns="${XHTML}"><head/><body></body></html>`);
  const part = Buffer.from('<h1 id="one">本文一</h1><p>月<br/><img src="kindle:embed:0001?mime=image/png"/></p><h2 id="two">本文二</h2><p><img src="kindle:flow:0001?mime=image/svg+xml"/>星</p>');
  const tocOffset = Buffer.byteLength("目次一") + 1;
  const ncx = index([[1, 1], [3, 1], [4, 1], [6, 2]], [
    { name: "0", values: [0, 0, 0, 0, 0] },
    { name: "1", values: [0, tocOffset, 0, 0, part.indexOf("<h2")] },
  ], cnc(["目次一", "目次二"]));
  const skel = index([[1, 1], [6, 2]], [{ name: "SKEL", values: [1, 0, skeleton.length] }]);
  const frag = index([[2, 1], [4, 1], [6, 2]], [{ name: String(skeleton.indexOf("</body>")), values: [0, 0, 0, part.length] }]);
  const main = Buffer.concat([skeleton, part]);
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><image href="kindle:embed:0002?mime=image/png"/></svg>');
  const raw = Buffer.concat([main, svg]);
  const fdst = Buffer.concat([Buffer.from("FDST"), uint32(12), uint32(2), uint32(0), uint32(main.length), uint32(main.length), uint32(raw.length)]);
  const exth: HeaderOptions["exth"] = [[100, "著者"], [201, 1], [503, "新しい本"]];
  const prefix = combo ? [header({ resources: 2, exth: [[121, 5]] }), Buffer.from("legacy"), PNG, PNG, Buffer.from("BOUNDARY")] : [];
  return pdb([...prefix, header({ version: 8, textLength: raw.length, skel: 2, frag: 4, ncx: 6, fdst: 9,
    resources: combo ? NONE : 10, exth }), raw, ...skel, ...frag, ...ncx, fdst, ...(combo ? [] : [PNG, PNG])]);
}

function huffBook(phrase: Buffer, literal: boolean, input: number, declared?: number): Buffer {
  const huff = Buffer.alloc(16 + 1024 + 256);
  huff.write("HUFF");
  huff.writeUInt32BE(16, 8);
  huff.writeUInt32BE(16 + 1024, 12);
  for (let i = 0; i < 256; i++) huff.writeUInt32BE((i >= 128 ? 512 : 0) + 129, 16 + i * 4);
  const cdic = Buffer.alloc(16 + 4 + 2 + phrase.length + 2);
  cdic.write("CDIC");
  cdic.writeUInt32BE(16, 4);
  cdic.writeUInt32BE(2, 8);
  cdic.writeUInt32BE(1, 12);
  cdic.writeUInt16BE(4, 16);
  cdic.writeUInt16BE(6 + phrase.length, 18);
  cdic.writeUInt16BE((literal ? 0x8000 : 0) + phrase.length, 20);
  phrase.copy(cdic, 22);
  cdic.writeUInt16BE(0x8000, 22 + phrase.length);
  return pdb([header({ compression: 17480, huff: 2, textLength: declared ?? phrase.length }), Buffer.from([input]), huff, cdic]);
}

function strictChapter(html: string): Element {
  assert.doesNotMatch(html, /<(?:html|head|body)\b/i);
  const { window } = new JSDOM("");
  const doc = new window.DOMParser().parseFromString(`<chapter xmlns="${XHTML}">${html}</chapter>`, "application/xhtml+xml");
  window.close();
  assert.equal(doc.documentElement.localName, "chapter", doc.documentElement.textContent ?? undefined);
  return doc.documentElement;
}

async function convert(bytes: Buffer): Promise<ConvertedBook> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: bytes });
    worker.once("error", reject);
    worker.once("exit", (code) => {
      if (code !== 0) reject(new Error(`Kindle test worker exited with code ${code}`));
    });
    worker.once("message", (result) => {
      if (result.error) reject(Object.assign(new Error(result.error, { cause: result.cause }), { code: result.code }));
      else resolve(result.book);
    });
  });
}

if (!isMainThread) {
  try {
    parentPort!.postMessage({ book: await readKindle(Buffer.from(workerData)) });
  } catch (error) {
    const e = error as Error & { code?: string };
    parentPort!.postMessage({ error: e.message, code: e.code, cause: e.cause });
  }
} else {
  test("PalmDOC and byte-based Japanese guide produce logical chapters with local illustrations", async () => {
    const book = await convert(legacy());
    assert.deepEqual([book.title, book.author, book.language, book.summary], ["日本語の本", "著者", "ja-JP", "丘 & 山"]);
    assert.deepEqual(book.chapters.map((chapter) => chapter.title), [undefined, "第一章", "第二章"]);
    const first = strictChapter(book.chapters[1].html);
    const second = strictChapter(book.chapters[2].html);
    assert.match(first.textContent!, /カナ\u00a0と挿絵.*同じ章の次のページ/s);
    assert.equal(first.querySelector("img")?.getAttribute("src"), book.cover);
    assert.deepEqual(Buffer.from(book.images!.get(book.cover!)!), PNG);
    assert.equal(second.querySelector("ruby rt")?.textContent, "やま");
    assert.match(second.textContent!, / & 川。/);
    assert.doesNotMatch(book.chapters[2].html, /secret\(|onclick|https:\/\//);
  });

  test("AZW3 and hybrid MOBI use the KF8 spine, NCX targets and raster illustrations", async () => {
    for (const combo of [false, true]) {
      const book = await convert(kf8(combo));
      assert.equal(book.title, "新しい本");
      assert.equal(book.language, "ja");
      assert.deepEqual(book.chapters.map((chapter) => chapter.title), ["目次一", "目次二"]);
      assert.match(strictChapter(book.chapters[0].html).textContent!, /本文一月/);
      assert.equal(strictChapter(book.chapters[0].html).querySelector("img")?.getAttribute("src"), "image-1.png");
      assert.equal(strictChapter(book.chapters[1].html).querySelector("img")?.getAttribute("src"), "image-2.png");
      assert.equal(book.cover, "image-2.png");
      assert.deepEqual([...book.images!.keys()].sort(), ["image-1.png", "image-2.png"]);
    }
  });

  test("legacy AZW uses binary NCX with aligned CNCX padding and two entries on one page", async () => {
    const html = Buffer.from("<h1>序</h1><p>序文</p><p>第一段落</p><p>第二段落</p>");
    const strings = cnc(["第一章", "第二章!"]);
    const labels = Buffer.concat([strings, Buffer.alloc(3)]);
    const ncx = index([[1, 1], [3, 1], [4, 1]], [
      { name: "0", values: [html.indexOf("<p>第一"), 0, 0] },
      { name: "1", values: [html.indexOf("<p>第二"), Buffer.byteLength("第一章") + 1, 0] },
    ], labels);
    const book = await convert(pdb([header({ textLength: html.length, ncx: 2 }), html, ...ncx]));
    assert.deepEqual(book.chapters.map((chapter) => chapter.title), ["序", "第一章", "第二章!"]);
    assert.match(strictChapter(book.chapters[1].html).textContent!, /第一段落/);
  });

  test("Kindle JPEG resources trim one to three alignment zeros after EOI", async () => {
    const start = Buffer.from("ffd8ffc0000b080001000101011100ffda0008010100003f00", "hex");
    const end = Buffer.from([0xff, 0xd9]);
    const jpegs = Array.from({ length: 4 }, (_, i) => Buffer.concat([start, Buffer.alloc(i + 1), end]));
    const padded = jpegs.map((jpeg) => Buffer.concat([jpeg, Buffer.alloc((4 - jpeg.length % 4) % 4)]));
    const garbage = Buffer.from(padded.find((jpeg, i) => jpeg.length > jpegs[i].length)!);
    garbage[garbage.length - 1] = 0x20;
    const text = Buffer.from('<p><img recindex="1"><img recindex="2"><img recindex="3"><img recindex="4"><img recindex="5"></p>');
    const book = await convert(pdb([header({ textLength: text.length, resources: 2, exth: [[201, 2]] }), text, ...padded, garbage]));
    for (const [index, jpeg] of jpegs.entries()) {
      const actual = Buffer.from(book.images!.get(`image-${index + 1}.jpg`)!);
      assert.equal(bookCoverType(actual), "image/jpeg");
      assert.deepEqual(actual, jpeg);
      if (padded[index].length !== jpeg.length) assert.equal(bookCoverType(padded[index]), null);
    }
    assert.equal(book.cover, "image-3.jpg");
    assert.deepEqual(Buffer.from(book.images!.get("image-5.jpg")!), garbage);
  });

  test("Windows-31J text and legacy metadata preserve Japanese with no directory", async () => {
    const japanese = Buffer.from([0x93, 0xfa, 0x96, 0x7b]); // 日本
    const text = Buffer.concat([Buffer.from("<h1>"), japanese, Buffer.from("</h1><p>"), japanese, Buffer.from("</p>")]);
    const book = await convert(pdb([header({ encoding: 932, textLength: text.length, exth: [[503, japanese], [100, japanese]] }), text]));
    assert.equal(book.title, "日本");
    assert.equal(book.author, "日本");
    assert.equal(book.chapters[0].title, "日本");
    assert.equal(strictChapter(book.chapters[0].html).textContent, "日本日本");
  });

  test("rejects DRM in either rendition", async () => {
    const text = Buffer.from("<p>test</p>");
    await assert.rejects(convert(pdb([header({ encryption: 2 }), text])), { code: "KINDLE_DRM" });
    const hybrid = pdb([header({ exth: [[121, 3]] }), text, Buffer.from("BOUNDARY"), header({ version: 8, encryption: 1 }), text]);
    await assert.rejects(convert(hybrid), { code: "KINDLE_DRM" });
  });

  test("the isolated conversion process accepts a 58 MiB MOBI and packages its chapters and cover", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "pbs-kindle-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const path = join(dir, "synthetic.mobi");
    const text = Buffer.from('<h1>大きな本</h1><p>本文<img recindex="00001"></p>');
    const book = pdb([header({ textLength: text.length, resources: 2, exth: [[201, 0]] }), text, PNG,
      Buffer.alloc(58 * 1024 ** 2, 42)]);
    await writeFile(path, book);
    const result = await normalizeDocument("synthetic.mobi", path, createHash("sha256").update(book).digest("hex"));
    const zip = readEpubZip(await readFile(result.sourcePath));
    assert.match(zip.get("EPUB/section1.xhtml")!.toString(), /大きな本.*image-1\.png/s);
    assert.match(zip.get("EPUB/book.opf")!.toString(), /properties="cover-image"/);
    assert.deepEqual(zip.get("EPUB/image-1.png"), PNG);
  });

  test("bounds actual HUFF/CDIC expansion, rejects cyclic phrases and handles a valid phrase", async () => {
    const phrase = Buffer.from("<p>圧縮あり</p>");
    const book = await convert(huffBook(phrase, true, 0x7f));
    assert.equal(strictChapter(book.chapters[0].html).textContent, "圧縮あり");
    await assert.rejects(convert(huffBook(Buffer.alloc(10_000, 65), true, 0)), { code: "KINDLE_LIMIT_EXCEEDED" });
    await assert.rejects(convert(huffBook(Buffer.from([0]), false, 0)), { code: "KINDLE_INVALID" });
  });

  test("rejects oversized declarations and broken record tables, and recovers from truncated optional NCX", async () => {
    const text = Buffer.from("<p>本</p>");
    await assert.rejects(convert(pdb([header({ textLength: 33 * 1024 ** 2 }), text])), { code: "KINDLE_LIMIT_EXCEEDED" });
    const broken = pdb([header({ textLength: text.length }), text]);
    broken.writeUInt32BE(broken.length + 1, 86);
    await assert.rejects(convert(broken), { code: "KINDLE_INVALID" });
    const ncx = index([[1, 1]], [{ name: "0", values: [0] }]);
    ncx[1][67] = 0;
    const book = await convert(pdb([header({ textLength: text.length, ncx: 2 }), text, ...ncx]));
    assert.equal(strictChapter(book.chapters[0].html).textContent, "本");
  });
}
