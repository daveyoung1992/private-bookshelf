import { crc32 } from 'node:zlib';
import type { Book, Chapter } from './types.ts';

const xml = (text: string) => text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '')
  .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

function storedZip(files: Array<[string, string]>): Buffer {
  const entries: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  let directorySize = 0;
  for (const [path, content] of files) {
    const name = Buffer.from(path);
    const data = Buffer.from(content);
    const checksum = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(33, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(20, 4);
    local.copy(central, 6, 4, 30);
    central.writeUInt32LE(offset, 42);
    entries.push(local, name, data);
    directory.push(central, name);
    offset += local.length + name.length + data.length;
    directorySize += central.length + name.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directorySize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...entries, ...directory, end]);
}

export function readerEpub(
  book: Pick<Book, 'id' | 'title' | 'author' | 'language' | 'updatedAt'>,
  chapters: Array<Pick<Chapter, 'ordinal' | 'title' | 'text'>>,
): Buffer {
  const title = xml(book.title);
  const xhtml = (heading: string, body: string) => `<?xml version="1.0" encoding="UTF-8"?>\n<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>${heading}</title></head><body>${body}</body></html>`;
  const items = chapters.map((chapter) => ({ chapter, id: `chapter-${chapter.ordinal}`, title: xml(chapter.title) }));
  return storedZip([
    ['mimetype', 'application/epub+zip'],
    ['META-INF/container.xml', '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="EPUB/book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'],
    ['EPUB/book.opf', `<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="book"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="book">${xml(book.id)}</dc:identifier><dc:title>${title}</dc:title>${book.author ? `<dc:creator>${xml(book.author)}</dc:creator>` : ''}<dc:language>${xml(book.language)}</dc:language><meta property="dcterms:modified">${new Date(book.updatedAt).toISOString().slice(0, 19)}Z</meta></metadata><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>${items.map(({ id }) => `<item id="${id}" href="${id}.xhtml" media-type="application/xhtml+xml"/>`).join('')}</manifest><spine>${items.map(({ id }) => `<itemref idref="${id}"/>`).join('')}</spine></package>`],
    ['EPUB/nav.xhtml', xhtml(title, `<nav epub:type="toc"><h1>${title}</h1><ol>${items.map(({ id, title }) => `<li><a href="${id}.xhtml">${title}</a></li>`).join('')}</ol></nav>`)],
    ...items.map(({ chapter, id, title }): [string, string] => [`EPUB/${id}.xhtml`, xhtml(title, `<h1>${title}</h1>${chapter.text.split(/\r?\n/).filter((line) => line.trim()).map((line) => `<p>${xml(line)}</p>`).join('')}`)]),
  ]);
}
