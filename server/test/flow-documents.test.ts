import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import { packageDocument, type ConvertedBook } from '../src/converted-book.ts';
import { parseEpub } from '../src/epub-document.ts';
import { writeEpubZip } from '../src/epub-zip.ts';
import { readFlowDocument } from '../src/flow-documents.ts';

const XHTML = 'http://www.w3.org/1999/xhtml';
// A generated one-pixel RGB PNG.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGOQLTwBAAIFAVfNiBupAAAAAElFTkSuQmCC', 'base64');
const DATA_IMAGE = `data:image/png;base64,${PNG.toString('base64')}`;
const EXTERNAL = 'https://external.invalid';

function assertFragments(book: ConvertedBook): string[] {
  const keys: string[] = [];
  for (const chapter of book.chapters) {
    const { window } = new JSDOM(`<body xmlns="${XHTML}">${chapter.html}</body>`, { contentType: 'application/xhtml+xml' });
    try {
      assert.equal(window.document.querySelector('html, head, body body'), null);
      assert.equal(window.document.querySelector('script, style, iframe, svg, object, [onload], [style], [srcset]'), null);
      for (const image of window.document.querySelectorAll('img')) {
        const source = image.getAttribute('src')!;
        assert.match(source, /^[a-z0-9_-]+\.(?:png|jpg|webp)$/u);
        assert.ok(book.images?.get(source));
        keys.push(source);
      }
      for (const link of window.document.querySelectorAll('a[href]')) assert.match(link.getAttribute('href')!, /^#/u);
    } finally {
      window.close();
    }
  }
  if (book.cover) assert.ok(book.images?.has(book.cover));
  return keys;
}

function assertImage(book: ConvertedBook, key: string | undefined): void {
  assert.ok(key);
  assert.deepEqual(book.images?.get(key), PNG);
}

test('FB2 reads title-info, preserves body and nested sections, and resolves binary images and cover', async () => {
  const input = `<?xml version="1.0" encoding="windows-1251"?>
    <FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0" xmlns:xlink="http://www.w3.org/1999/xlink">
      <description><title-info>
        <book-title>${String.fromCharCode(0xca, 0xed, 0xe8, 0xe3, 0xe0)}</book-title>
        <author><first-name>Ada</first-name><middle-name>M.</middle-name><last-name>Example</last-name></author>
        <author><nickname>Free Quill</nickname></author>
        <annotation><p>One line.</p><p>Another &amp; last.</p></annotation>
        <lang>ru</lang><coverpage><image xlink:href="#front"/></coverpage>
      </title-info></description>
      <body><title><p>Volume</p></title><epigraph><p>Prelude</p></epigraph>
        <section id="one"><title><p>First</p><p>Door</p></title><p>A &lt; B <emphasis>quietly</emphasis></p>
          <image xlink:href="#front"/><section id="inner"><title><p>Inner</p></title><p>Nested text.</p></section>
        </section>
        <section><title><p>Second</p></title><p><a xlink:href="#inner">Local note</a>
          <a xlink:href="${EXTERNAL}/path">Other note</a></p><image xlink:href="${EXTERNAL}/skip" alt="Missing view"/>
        </section>
      </body>
      <body name="notes"><section><title><p>Notes</p></title><p>Third body text.</p></section></body>
      <binary id="front" content-type="image/png">${PNG.toString('base64')}</binary>
    </FictionBook>`;
  const book = await readFlowDocument(Buffer.from(input, 'latin1'), 'fb2');
  assert.equal(book.title, 'Книга');
  assert.equal(book.author, 'Ada M. Example, Free Quill');
  assert.equal(book.summary, 'One line. Another & last.');
  assert.equal(book.language, 'ru');
  assert.deepEqual(book.chapters.map(({ title }) => title), ['First Door', 'Second', 'Notes']);
  assert.match(book.chapters[0].html, /<blockquote><p>Prelude<\/p><\/blockquote>[\s\S]*<em>quietly<\/em>/u);
  assert.match(book.chapters[0].html, /<section id="inner"><h2>Inner<\/h2>/u);
  assert.match(book.chapters[1].html, /href="#inner"[\s\S]*Other note[\s\S]*Missing view/u);
  assert.doesNotMatch(book.chapters[1].html, /external\.invalid/u);
  assert.deepEqual(assertFragments(book), [book.cover]);
  assertImage(book, book.cover);
  const packaged = parseEpub(packageDocument(book, 'fixture.fb2'));
  assert.deepEqual(packaged.chapters.map(({ title }) => title), ['First Door', 'Second', 'Notes']);
  assert.deepEqual(packaged.cover, PNG);
});

test('Markdown aliases keep front matter, GFM blocks, Unicode, and embedded images', async () => {
  const input = Buffer.from(`---
title: "晨光"
author: '石桥'
summary: >
  天亮了。
  新的一页。
lang: zh-CN
cover: ${DATA_IMAGE}
---
# 晨光

一段前言。

## 城门

**打开** & 合上。😀 ![照片](${DATA_IMAGE})

| 项目 | 内容 |
| --- | --- |
| 甲 | 乙 |

## 山路

- 先走
- 再停

[旧页](${EXTERNAL}/page)

<script>drop me</script>
`);
  const book = await readFlowDocument(input, 'md');
  assert.deepEqual(await readFlowDocument(input, 'markdown'), book);
  assert.equal(book.title, '晨光');
  assert.equal(book.author, '石桥');
  assert.equal(book.summary, '天亮了。 新的一页。');
  assert.equal(book.language, 'zh-CN');
  assert.deepEqual(book.chapters.map(({ title }) => title), ['城门', '山路']);
  assert.match(book.chapters[0].html, /<p>一段前言。<\/p>[\s\S]*<strong>打开<\/strong> &amp; 合上。😀/u);
  assert.match(book.chapters[0].html, /<table>[\s\S]*<td>乙<\/td>/u);
  assert.match(book.chapters[1].html, /<ul>[\s\S]*<li>再停<\/li>[\s\S]*旧页/u);
  assert.doesNotMatch(book.chapters[1].html, /external\.invalid|drop me/u);
  assert.deepEqual(assertFragments(book), [book.cover]);
  assertImage(book, book.cover);
});

test('HTML aliases preserve nested headings and never load external assets', async (t) => {
  let requests = 0;
  const server = createServer((_request, response) => {
    requests++;
    response.end('');
  });
  server.listen(0, '127.0.0.1');
  t.after(() => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const external = `http://127.0.0.1:${address.port}`;
  const disguised = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg"><image href="${external}/svg"/></svg>`).toString('base64');
  const input = Buffer.from(`<!doctype html><html lang="fr"><head><meta charset="windows-1252">
    <title>Caf\xe9</title><meta name="author" content="A. Example"><meta name="description" content="Un livre.">
    <base href="${external}/base/"><meta http-equiv="refresh" content="0;url=${external}/refresh">
    <link rel="stylesheet" href="${external}/sheet"><link rel="cover" href="${DATA_IMAGE}"></head>
    <body><main><h1>Caf\xe9</h1><section><h2>Un</h2><p id="note">Texte &amp; d\xe9but<br>Suite
      <img src="${DATA_IMAGE}" alt="&quot;Photo&quot;" srcset="${external}/srcset 2x" onload="alert(1)">
      <img src="images/relative.png" alt="Absente"><img src="data:image/png;base64,${disguised}"></section>
    <section><h2>Deux</h2><a href="#note">Note</a><a href="javascript:alert(1)">Autre</a>
      <p style="background:url('${external}/css')">Fin</p>
      <script src="${external}/script"></script><iframe src="${external}/frame"></iframe>
      <img src="${external}/image"><svg><use href="${external}/use"/></svg></section></main></body></html>`, 'latin1');
  const book = await readFlowDocument(input, 'html');
  assert.deepEqual(await readFlowDocument(input, 'htm'), book);
  await new Promise<void>((resolve) => setTimeout(resolve, 25));
  assert.equal(requests, 0);
  assert.equal(book.title, 'Café');
  assert.equal(book.author, 'A. Example');
  assert.equal(book.summary, 'Un livre.');
  assert.equal(book.language, 'fr');
  assert.deepEqual(book.chapters.map(({ title }) => title), ['Un', 'Deux']);
  assert.match(book.chapters[0].html, /Texte &amp; début<br\/>Suite[\s\S]*alt="&quot;Photo&quot;"[\s\S]*Absente/u);
  assert.match(book.chapters[1].html, /<a href="#note">Note<\/a><a>Autre<\/a>/u);
  assert.doesNotMatch(book.chapters.map(({ html }) => html).join(''), /127\.0\.0\.1|javascript:|relative\.png/u);
  assert.deepEqual(assertFragments(book), [book.cover]);
  assertImage(book, book.cover);
  assert.equal(book.images?.size, 1);
});

test('XHTML keeps XML semantics and rejects malformed XML and entity definitions', async () => {
  const source = `<?xml version="1.0"?>
    <!DOCTYPE x:html SYSTEM "${EXTERNAL}/ignored.dtd">
    <x:html xmlns:x="${XHTML}" xml:lang="en">
      <x:head><x:title>XML book</x:title></x:head>
      <x:body><x:div><x:h1>Opening</x:h1><x:p/><x:p><![CDATA[<Literal> & text]]></x:p>
        <x:img src="${DATA_IMAGE}"/><x:hr/></x:div></x:body></x:html>`;
  const input = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(source, 'utf16le')]);
  const book = await readFlowDocument(input, 'xhtml');
  assert.equal(book.title, 'XML book');
  assert.equal(book.language, 'en');
  assert.equal(book.chapters[0].title, 'Opening');
  assert.match(book.chapters[0].html, /<p><\/p><p>&lt;Literal&gt; &amp; text<\/p>/u);
  assert.match(book.chapters[0].html, /<hr\/>/u);
  assertImage(book, assertFragments(book)[0]);
  await assert.rejects(readFlowDocument(Buffer.from('<html><body><p></body></html>'), 'xhtml'), /XML/u);
  const entity = `<!DOCTYPE FictionBook [<!ENTITY external SYSTEM "${EXTERNAL}/book">]><FictionBook><body>&external;</body></FictionBook>`;
  await assert.rejects(readFlowDocument(Buffer.from(entity), 'fb2'), /实体声明/u);
});

test('unheaded HTML remains one chapter with readable text', async () => {
  const book = await readFlowDocument(Buffer.from('<p>Only text &nbsp; &#x1f642;</p><hr>'), 'html');
  assert.equal(book.chapters.length, 1);
  assert.equal(book.chapters[0].title, undefined);
  assert.equal(book.chapters[0].html, '<p>Only text \u00a0 🙂</p><hr/>');
  assert.deepEqual(assertFragments(book), []);
});

const WORD = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const OFFICE_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const DRAWING = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const MC = 'http://schemas.openxmlformats.org/markup-compatibility/2006';
const relationships = (content: string) => `<Relationships xmlns="${PACKAGE_REL}">${content}</Relationships>`;

function docxFixture(parts: Record<string, string | Buffer>): Buffer {
  // Extra EPUB markers satisfy the shared test ZIP writer. The DOCX reader opens the OPC parts below.
  return writeEpubZip(new Map([
    ['mimetype', Buffer.from('application/epub+zip')],
    ['META-INF/container.xml', Buffer.from('<container/>')],
    ...Object.entries(parts).map(([path, data]): [string, Buffer] => [path, Buffer.isBuffer(data) ? data : Buffer.from(data)]),
  ]));
}

test('DOCX follows internal OPC relations and preserves properties, styled chapters, text, tables, and drawings', async () => {
  const image = (id: string) => `<w:drawing><wp:inline><wp:docPr descr="Station &amp; signal"/><a:graphic><a:blip r:embed="${id}"/></a:graphic></wp:inline></w:drawing>`;
  const doc = docxFixture({
    '[Content_Types].xml': `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="png" ContentType="image/png"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Override PartName="/book/story.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`,
    '_rels/.rels': relationships(`<Relationship Id="doc" Type="${OFFICE_REL}/officeDocument" Target="/book/story.xml"/>
      <Relationship Id="meta" Type="${PACKAGE_REL}/metadata/core-properties" Target="metadata/core.xml"/>
      <Relationship Id="thumb" Type="${PACKAGE_REL}/metadata/thumbnail" Target="media/small%20cover.png"/>`),
    'metadata/core.xml': `<cp:coreProperties xmlns:cp="${PACKAGE_REL}/metadata/core-properties" xmlns:d="http://purl.org/dc/elements/1.1/">
      <d:title>Station Notes</d:title><d:creator>Sam Example</d:creator><d:description>A small memoir.</d:description><d:language>en-GB</d:language>
      </cp:coreProperties>`,
    'book/_rels/story.xml.rels': relationships(`<Relationship Id="styles" Type="${OFFICE_REL}/styles" Target="chapters.xml"/>
      <Relationship Id="local" Type="${OFFICE_REL}/image" Target="../media/small%20cover.png"/>
      <Relationship Id="remote" Type="${OFFICE_REL}/image" Target="${EXTERNAL}/external.png" TargetMode="External"/>
      <Relationship Id="traversal" Type="${OFFICE_REL}/image" Target="%2e%2e/%2e%2e/media/small%20cover.png"/>
      <Relationship Id="link" Type="${OFFICE_REL}/hyperlink" Target="${EXTERNAL}/site" TargetMode="External"/>`),
    'book/chapters.xml': `<w:styles xmlns:w="${WORD}"><w:style w:styleId="Heading1"><w:name w:val="heading 1"/>
      <w:pPr><w:outlineLvl w:val="0"/></w:pPr></w:style><w:style w:styleId="SectionStyle"><w:basedOn w:val="Heading1"/></w:style></w:styles>`,
    'book/story.xml': `<w:document xmlns:w="${WORD}" xmlns:a="${DRAWING}" xmlns:r="${OFFICE_REL}" xmlns:mc="${MC}"
      xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">
      <w:body><w:p><w:r><w:t>Prologue.</w:t></w:r></w:p>
        <w:p><w:pPr><w:pStyle w:val="SectionStyle"/></w:pPr><w:r><w:t>The Crossing</w:t></w:r></w:p>
        <w:p><w:bookmarkStart w:name="marker"/><w:r><w:rPr><w:b/><w:i/></w:rPr><w:t>Stop &amp; wait</w:t><w:br/><w:t>Now.</w:t></w:r>
          <w:r><mc:AlternateContent><mc:Choice Requires="a">${image('local')}</mc:Choice>
            <mc:Fallback>${image('remote')}</mc:Fallback></mc:AlternateContent></w:r>
        </w:p>
        <w:tbl><w:tr><w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr><w:p><w:r><w:t>Cell &lt; 4</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
        <w:p><w:pPr><w:outlineLvl w:val="0"/></w:pPr><w:r><w:t>The Signal</w:t></w:r></w:p>
        <w:p><w:hyperlink r:id="link"><w:r><w:t>Visible link</w:t></w:r></w:hyperlink><w:hyperlink w:anchor="marker">
          <w:r><w:t>Marker</w:t></w:r></w:hyperlink><w:r>${image('remote')}${image('traversal')}</w:r></w:p>
        <w:del><w:r><w:delText>Deleted text.</w:delText></w:r></w:del>
      </w:body></w:document>`,
    'media/small cover.png': PNG,
  });
  const book = await readFlowDocument(doc, 'docx');
  assert.equal(book.title, 'Station Notes');
  assert.equal(book.author, 'Sam Example');
  assert.equal(book.summary, 'A small memoir.');
  assert.equal(book.language, 'en-GB');
  assert.deepEqual(book.chapters.map(({ title }) => title), ['The Crossing', 'The Signal']);
  assert.match(book.chapters[0].html, /^<p>Prologue\.<\/p><h1>The Crossing<\/h1>/u);
  assert.match(book.chapters[0].html, /<em><strong>Stop &amp; wait<br\/>Now\.<\/strong><\/em>/u);
  assert.match(book.chapters[0].html, /<table><tbody><tr><td colspan="2"><p>Cell &lt; 4<\/p>/u);
  assert.match(book.chapters[1].html, /Visible link<a href="#marker">Marker<\/a>/u);
  assert.doesNotMatch(book.chapters[1].html, /external\.invalid|Deleted text|<img/u);
  assert.deepEqual(assertFragments(book), [book.cover]);
  assertImage(book, book.cover);
  assert.equal(book.images?.size, 1);
  const packaged = parseEpub(packageDocument(book, 'fixture.docx'));
  assert.deepEqual(packaged.chapters.map(({ title }) => title), ['The Crossing', 'The Signal']);
  assert.deepEqual(packaged.cover, PNG);
});

test('DOCX rejects a non-ZIP file or ZIP without a Word body', async () => {
  await assert.rejects(readFlowDocument(Buffer.from('broken'), 'docx'), /ZIP/u);
  await assert.rejects(readFlowDocument(docxFixture({ 'word/document.xml': '<document/>' }), 'docx'), /DOCX 正文/u);
});
