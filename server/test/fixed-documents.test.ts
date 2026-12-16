import assert from 'node:assert/strict';
import { test } from 'node:test';
import { crc32 } from 'node:zlib';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { packageDocument } from '../src/converted-book.ts';
import { parseEpub } from '../src/epub-document.ts';
import { readEpubZip } from '../src/epub-zip.ts';
import { readFixedDocument } from '../src/fixed-documents.ts';

function pdfFile(objects: string[], trailer = ''): Buffer {
  let source = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = source.length;
    source += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return `${String(offset).padStart(10, '0')} 00000 n \n`;
  });
  const xref = source.length;
  source += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.join('')}` +
    `trailer\n<< /Root 1 0 R /Size ${objects.length + 1} ${trailer} >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(source, 'latin1');
}

function stream(contents: string): string {
  return `<< /Length ${contents.length} >>\nstream\n${contents}\nendstream`;
}

function zipFile(entries: Array<[string, Buffer]>, flags = 0): Buffer {
  const localParts: Buffer[] = [];
  const directoryParts: Buffer[] = [];
  let offset = 0;
  for (const [path, data] of entries) {
    const name = Buffer.from(path);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags | 0x0800, 6);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    localParts.push(local, name, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(20, 4);
    local.copy(central, 6, 4, 30);
    central.writeUInt32LE(offset, 42);
    directoryParts.push(central, name);
    offset += local.length + name.length + data.length;
  }
  const directory = Buffer.concat(directoryParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, directory, end]);
}

function raster(format: 'png' | 'jpeg' | 'webp', color: string): Buffer {
  const canvas = createCanvas(4, 5);
  const context = canvas.getContext('2d');
  context.fillStyle = color;
  context.fillRect(0, 0, canvas.width, canvas.height);
  return format === 'png' ? canvas.encodeSync('png') : canvas.encodeSync(format);
}

test('renders PDF layout and rotation, and preserves folded text through EPUB sanitization', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected external request'); });
  const fixture = pdfFile([
    '<< /Type /Catalog /Pages 2 0 R /Lang (en-US) /OpenAction << /S /URI /URI (https://example.invalid/test) >> >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 120 80] /Contents 5 0 R /Resources << /Font << /F1 7 0 R >> >> >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 3600 2400] /Rotate 90 /Contents 6 0 R >>',
    stream('1 0 0 rg 10 10 20 20 re f\n0 0 0 rg BT /F1 12 Tf 10 58 Td (A & B < C) Tj 0 -15 Td (Second line) Tj ET'),
    stream('0 0 1 rg 10 10 20 20 re f'),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Title (Synthetic PDF) /Author (Fixture Author) /Subject (Fixture Summary) >>',
  ], '/Info 8 0 R');
  const book = await readFixedDocument(fixture, '.PDF');
  assert.equal(book.title, 'Synthetic PDF');
  assert.equal(book.author, 'Fixture Author');
  assert.equal(book.summary, 'Fixture Summary');
  assert.equal(book.language, 'en-US');
  assert.equal(book.cover, 'page-1.jpg');
  assert.deepEqual(book.chapters.map(({ title }) => title), ['第 1 页', '第 2 页']);
  assert.match(book.chapters[0].html, /<details><summary>朗读文本<\/summary><p>A &amp; B &lt; C<br\/>Second line<\/p>/u);
  assert.doesNotMatch(book.chapters[1].html, /<details>/u);
  assert.equal(fetch.mock.callCount(), 0);

  const first = await loadImage(book.images!.get('page-1.jpg')!);
  const second = await loadImage(book.images!.get('page-2.jpg')!);
  assert.deepEqual([first.width, first.height, second.width, second.height], [240, 160, 1600, 2400]);
  const preview = createCanvas(first.width, first.height).getContext('2d');
  preview.drawImage(first, 0, 0);
  const [red, green, blue] = preview.getImageData(40, 120, 1, 1).data;
  assert.ok(red > 240 && green < 20 && blue < 20, 'PDF graphics are rasterized at their original positions');

  const parsed = parseEpub(packageDocument(book, 'fixture.pdf'));
  assert.deepEqual(parsed.chapters.map(({ text }) => text), ['第 1 页\n朗读文本\nA & B < C\nSecond line', '第 2 页']);
  assert.ok(parsed.cover?.equals(book.images!.get(book.cover!)!));
  assert.deepEqual(parsed.warnings, []);
  const reader = readEpubZip(parsed.reader);
  const xhtml = [...reader].filter(([name]) => name.endsWith('.xhtml')).map(([, bytes]) => bytes.toString()).join('\n');
  assert.match(xhtml, /<details><summary>朗读文本<\/summary>/u);
  assert.doesNotMatch(xhtml, /example\.invalid/u);
});

test('rejects both protected PDFs and encrypted PDFs that open without prompting', async () => {
  // Standard Security R2 entries generated for a zero-valued file ID, with an empty or nonempty user credential.
  const credentials = [
    ['c92422687facee686e373f10b5c7d04738053152f7e2ee30e11c69ec442576ab',
      'ca1391d96ee32edafe6cd2ca685744b197741bdfafec10c060c7d7212dab2ee4'],
    ['87f2144244ab0101b5792f083fb7902b1665671bdd8bd89ee01076c248489ffe',
      '4ff6956ffef1f84b124009ad9e0491a16a1c296452a86abeb3958f4715619415'],
  ];
  const id = '0'.repeat(32);
  for (const [owner, user] of credentials) {
    const bytes = pdfFile([
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 120 80] >>',
      `<< /Filter /Standard /V 1 /R 2 /O <${owner}> /U <${user}> /P -4 >>`,
    ], `/Encrypt 4 0 R /ID [<${id}> <${id}>]`);
    await assert.rejects(readFixedDocument(bytes, 'pdf'), { code: 'DOCUMENT_ENCRYPTED', message: /加密的 PDF/u });
  }
});

test('orders CBZ paths numerically, skips metadata, and publishes readable image-only chapters', async () => {
  const first = raster('png', '#ff0000');
  const second = raster('jpeg', '#00ff00');
  const third = raster('webp', '#0000ff');
  const archive = zipFile([
    ['卷2/page10.webp', third], ['卷10/page1.png', first], ['卷2/page1.PNG', first], ['卷2/page2.JPEG', second],
    ['__MACOSX/._page1.png', Buffer.from('metadata')], ['.hidden/page.png', Buffer.from('hidden')],
    ['ComicInfo.xml', Buffer.from('<ComicInfo/>')], ['layout.svg', Buffer.from('<svg/>')],
  ]);
  const book = await readFixedDocument(archive, 'cbz');
  assert.deepEqual(book.images, new Map([
    ['page-1.png', first], ['page-2.jpg', second], ['page-3.webp', third], ['page-4.png', first],
  ]));
  assert.equal(book.cover, 'page-1.png');
  assert.match(book.chapters[2].html, /src="page-3\.webp"/u);
  assert.match(book.chapters[2].html, /<figcaption>第 3 页<\/figcaption>/u);
  const parsed = parseEpub(packageDocument(book, 'fixture.cbz'));
  assert.deepEqual(parsed.chapters.map(({ text }) => text), ['第 1 页', '第 2 页', '第 3 页', '第 4 页']);
  assert.ok(parsed.cover?.equals(first));
  assert.deepEqual(parsed.warnings, []);
});

test('rejects CBZ encryption, invalid page types, unsafe raster dimensions and excessive page counts', async () => {
  const png = raster('png', '#abcdef');
  await assert.rejects(readFixedDocument(zipFile([['page.png', png]], 1), 'cbz'), /encrypted/u);
  await assert.rejects(readFixedDocument(zipFile([['page.jpg', png]]), 'cbz'), /图片页无效/u);
  await assert.rejects(readFixedDocument(zipFile([['layout.svg', Buffer.from('<svg/>')]]), 'cbz'), /没有支持的图片页/u);

  const oversized = Buffer.from(png);
  oversized.writeUInt32BE(65_536, 16);
  oversized.writeUInt32BE(crc32(oversized.subarray(12, 29)), 29);
  const limit = { code: 'DOCUMENT_LIMIT', message: /资源限制/u };
  await assert.rejects(readFixedDocument(zipFile([['page.png', oversized]]), 'cbz'), limit);
  const pages = Array.from({ length: 1001 }, (_, index): [string, Buffer] => [`${index}.png`, png]);
  await assert.rejects(readFixedDocument(zipFile(pages), 'cbz'), limit);
});

test('rejects documents outside the PDF and CBZ contract', async () => {
  const bytes = Buffer.from('synthetic invalid input');
  await assert.rejects(readFixedDocument(bytes, 'pdf'), { name: 'InvalidPDFException' });
  await assert.rejects(readFixedDocument(bytes, 'epub'), /仅支持 PDF 或 CBZ/u);
  await assert.rejects(readFixedDocument(bytes.subarray(0, 0), 'pdf'), { code: 'DOCUMENT_LIMIT', message: /资源限制/u });
});
