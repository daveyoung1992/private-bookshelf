import { crc32, deflateSync } from 'node:zlib';
import { writeEpubZip } from '../src/epub-zip.ts';

function coverPng() {
  function chunk(name: string, data: Buffer) {
    const header = Buffer.alloc(8);
    header.writeUInt32BE(data.length);
    header.write(name, 4);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([header.subarray(4), data])));
    return Buffer.concat([header, data, crc]);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(2);
  header.writeUInt32BE(3, 4);
  header[8] = 8;
  header[9] = 2;
  const row = Buffer.from([0, 35, 86, 62, 219, 189, 139]);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header), chunk('IDAT', deflateSync(Buffer.concat([row, row, row]))), chunk('IEND', Buffer.alloc(0)),
  ]);
}

export function epubFixture(options: { fixedLayout?: boolean; encrypted?: boolean; style?: string } = {}) {
  const files = new Map<string, Uint8Array>();
  const add = (path: string, text: string) => files.set(path, Buffer.from(text));
  const xhtml = (title: string, body: string) => `<?xml version="1.0" encoding="UTF-8"?>
    <html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>${title}</title>
    <link rel="stylesheet" href="style.css" type="text/css"/></head><body>${body}</body></html>`;
  add('mimetype', 'application/epub+zip');
  add('META-INF/container.xml', `<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0">
    <rootfiles><rootfile full-path="OEBPS/package.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`);
  if (options.encrypted) add('META-INF/encryption.xml', `<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><EncryptedData xmlns="http://www.w3.org/2001/04/xmlenc#">
    <EncryptionMethod Algorithm="https://example.org/example-encryption"/><CipherData><CipherReference URI="OEBPS/one.xhtml"/></CipherData>
    </EncryptedData></encryption>`);
  add('OEBPS/package.opf', `<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
    <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
      <dc:identifier id="uid">urn:example:morning-station</dc:identifier><dc:title>晨雾站台</dc:title>
      <dc:creator>沈青</dc:creator><dc:language>zh-CN</dc:language><dc:description>站长收到一封迟到的信。</dc:description>
      <meta property="dcterms:modified">2026-01-01T00:00:00Z</meta>
      ${options.fixedLayout ? '<meta property="rendition:layout">pre-paginated</meta>' : ''}
    </metadata>
    <manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
      <item id="one" href="one.xhtml" media-type="application/xhtml+xml"/>
      <item id="two" href="two.xhtml" media-type="application/xhtml+xml"/>
      <item id="css" href="style.css" media-type="text/css"/>
      <item id="cover" href="cover.png" media-type="image/png" properties="cover-image"/></manifest>
    <spine><itemref idref="one"/><itemref idref="two"/></spine></package>`);
  add('OEBPS/nav.xhtml', xhtml('目录', '<nav epub:type="toc"><ol><li><a href="one.xhtml#station">站台</a></li><li><a href="two.xhtml#letter">来信</a></li></ol></nav>'));
  add('OEBPS/one.xhtml', xhtml('站台', '<h1 id="station">站台</h1><p class="opening">清晨的雾还没有散。</p><p>站长把门打开。</p><img src="cover.png" alt="站台图案"/>'));
  add('OEBPS/two.xhtml', xhtml('来信', '<h1 id="letter">来信</h1><p>他把信交给站长。</p><p>远处传来了汽笛声。</p>'));
  add('OEBPS/style.css', options.style ?? '.opening { font-weight: bold; margin-top: 1em; }');
  files.set('OEBPS/cover.png', coverPng());
  return writeEpubZip(files);
}
