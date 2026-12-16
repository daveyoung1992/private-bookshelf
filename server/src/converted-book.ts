import { writeEpubZip } from './epub-zip.ts';

export type ConvertedBook = {
  title?: string;
  author?: string;
  summary?: string;
  language?: string;
  chapters: { title?: string; html: string }[];
  images?: Map<string, Buffer>;
  cover?: string;
};

function xml(value = '') {
  return value.toWellFormed().replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/gu, '')
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

/** An intermediate package only. parseEpub must validate and sanitize it before publication. */
export function packageDocument(book: ConvertedBook, filename: string): Buffer {
  if (!book.chapters.length || book.chapters.length > 5000) throw new Error('invalid chapter count');
  const title = book.title?.trim() || filename.slice(0, filename.lastIndexOf('.'));
  const files = new Map<string, Buffer>();
  files.set('mimetype', Buffer.from('application/epub+zip'));
  files.set('META-INF/container.xml', Buffer.from(`<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><rootfiles><rootfile full-path="EPUB/book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`));
  const manifest: string[] = [];
  const spine: string[] = [];
  const nav: string[] = [];
  for (const [index, chapter] of book.chapters.entries()) {
    const id = `section${index + 1}`;
    const label = xml(chapter.title?.trim());
    files.set(`EPUB/${id}.xhtml`, Buffer.from(`<html xmlns="http://www.w3.org/1999/xhtml"><head><title>${label}</title></head><body>${chapter.html}</body></html>`));
    manifest.push(`<item id="${id}" href="${id}.xhtml" media-type="application/xhtml+xml"/>`);
    spine.push(`<itemref idref="${id}"/>`);
    if (label) nav.push(`<li><a href="${id}.xhtml">${label}</a></li>`);
  }
  if (nav.length) {
    files.set('EPUB/nav.xhtml', Buffer.from(`<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>目录</title></head><body><nav epub:type="toc"><ol>${nav.join('')}</ol></nav></body></html>`));
    manifest.push('<item id="toc" href="nav.xhtml" properties="nav" media-type="application/xhtml+xml"/>');
  }
  for (const [name, data] of book.images ?? []) {
    if (!/^[a-z0-9_-][a-z0-9_.-]*\.(?:png|jpe?g|webp)$/i.test(name)) throw new Error('invalid image name');
    const type = name.split('.').pop()!.toLowerCase().replace(/^jpg$/, 'jpeg');
    files.set(`EPUB/${name}`, data);
    manifest.push(`<item id="img${manifest.length}" media-type="image/${type}" href="${name}"${name === book.cover ? ' properties="cover-image"' : ''}/>`);
  }
  files.set('EPUB/book.opf', Buffer.from(`<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
    <metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="uid">converted</dc:identifier>
    <dc:title>${xml(title)}</dc:title><dc:creator>${xml(book.author)}</dc:creator><dc:language>${xml(book.language || 'und')}</dc:language>
    <dc:description>${xml(book.summary)}</dc:description></metadata><manifest>${manifest.join('')}</manifest><spine>${spine.join('')}</spine></package>`));
  return writeEpubZip(files);
}
