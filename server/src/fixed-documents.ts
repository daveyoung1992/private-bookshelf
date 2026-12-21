import { fileURLToPath } from 'node:url';
import type { Canvas, SKRSContext2D } from '@napi-rs/canvas';
import type { PDFPageProxy } from 'pdfjs-dist';
import { bookCoverType, MAX_COVER_BYTES } from './book-covers.ts';
import type { ConvertedBook } from './converted-book.ts';
import { readDocumentZip } from './epub-zip.ts';
import { MAX_DOCUMENT_BYTES } from './import-staging.ts';

const MAX_PAGES = 1000;
const MAX_RASTER_SIDE = 16_384;
const MAX_RASTER_PIXELS = 32 * 1024 ** 2;
const MAX_PDF_PAGE_SIDE = 2400;
const MAX_PAGE_TEXT = 128 * 1024;
// Leave room for the generated EPUB's package, navigation and ZIP headers.
const MAX_OUTPUT_BYTES = MAX_DOCUMENT_BYTES - 4 * 1024 ** 2;
const limitError = () => Object.assign(new Error('PDF 或 CBZ 超过导入资源限制。'), { code: 'DOCUMENT_LIMIT' });
const encrypted = () => Object.assign(new Error('不支持导入加密的 PDF。'), { code: 'DOCUMENT_ENCRYPTED' });
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const pathOrder = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

const validXml = (value: string) => value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ud800-\udfff\ufffe\uffff]/gu, '');
const escapeXml = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

function metadataText(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return;
  const text = value.replace(/\s+/gu, ' ').trim().slice(0, max);
  return validXml(text).trim() || undefined;
}

function checkRasterSize(width: number, height: number): void {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 ||
      Math.max(width, height) > MAX_RASTER_SIDE || width * height > MAX_RASTER_PIXELS) throw limitError();
}

function fixedBook() {
  const chapters: ConvertedBook['chapters'] = [];
  const images = new Map<string, Buffer>();
  const book: ConvertedBook = { chapters, images };
  let outputBytes = 0;
  return {
    book,
    addPage(image: Buffer, extension: string, text = '') {
      const ordinal = chapters.length + 1;
      const filename = `page-${ordinal}.${extension}`;
      const title = `第 ${ordinal} 页`;
      const html = `<figure style="margin:0"><img src="${filename}" alt="${title}原图" ` +
        `style="display:block;max-width:100%;height:auto;margin:0 auto"/><figcaption>${title}</figcaption></figure>` +
        (text ? `<details><summary>朗读文本</summary><p>${text}</p></details>` : '');
      outputBytes += image.length + Buffer.byteLength(html);
      if (outputBytes > MAX_OUTPUT_BYTES) throw limitError();
      if (ordinal === 1 && bookCoverType(image)) book.cover = filename;
      images.set(filename, image);
      chapters.push({ title, html });
    },
  };
}

type RasterExtension = 'png' | 'jpg' | 'webp';

function readRasterSize(bytes: Buffer, extension: RasterExtension): [number, number] | undefined {
  if (bytes.length <= MAX_COVER_BYTES && bookCoverType(bytes) !== `image/${extension === 'jpg' ? 'jpeg' : extension}`) return;
  if (extension === 'png') {
    if (bytes.length >= 45 && bytes.subarray(0, 8).equals(pngSignature) && bytes.readUInt32BE(8) === 13 &&
        bytes.toString('ascii', 12, 16) === 'IHDR' && bytes.toString('ascii', bytes.length - 8, bytes.length - 4) === 'IEND') {
      return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
    }
    return;
  }
  if (extension === 'jpg') {
    if (bytes.length < 6 || bytes.readUInt16BE(0) !== 0xffd8 || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) return;
    for (let offset = 2; offset + 2 < bytes.length;) {
      if (bytes[offset++] !== 0xff) return;
      while (bytes[offset] === 0xff) offset++;
      const marker = bytes[offset++];
      if (marker === 0x01) continue;
      if (marker < 0xc0 || marker === 0xda || offset + 2 > bytes.length) return;
      const size = bytes.readUInt16BE(offset);
      if (size < 2 || offset + size > bytes.length) return;
      if (marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return size >= 8 ? [bytes.readUInt16BE(offset + 5), bytes.readUInt16BE(offset + 3)] : undefined;
      }
      offset += size;
    }
    return;
  }
  if (bytes.length < 25 || bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.readUInt32LE(4) !== bytes.length - 8 ||
      bytes.toString('ascii', 8, 12) !== 'WEBP') return;
  const chunk = bytes.toString('ascii', 12, 16);
  if (chunk === 'VP8X' && bytes.length >= 30) return [bytes.readUIntLE(24, 3) + 1, bytes.readUIntLE(27, 3) + 1];
  if (chunk === 'VP8L' && bytes[20] === 0x2f) {
    const size = bytes.readUInt32LE(21);
    return [(size & 0x3fff) + 1, ((size >>> 14) & 0x3fff) + 1];
  }
  if (chunk === 'VP8 ' && bytes.length >= 30 && bytes.readUIntBE(23, 3) === 0x9d012a) {
    return [bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff];
  }
}

function readCbz(bytes: Buffer): ConvertedBook {
  const pages = [...readDocumentZip(bytes)].flatMap(([path, image]) => {
    if (path.split('/').some((part) => part.startsWith('.') || part.toLowerCase() === '__macosx')) return [];
    const match = /\.(png|jpe?g|webp)$/iu.exec(path);
    if (!match) return [];
    const extension = match[1].toLowerCase().replace('jpeg', 'jpg') as RasterExtension;
    return [{ path, image, extension }];
  });
  if (!pages.length) throw new Error('CBZ 没有支持的图片页（PNG、JPEG 或 WebP）。');
  if (pages.length > MAX_PAGES) throw limitError();
  pages.sort((a, b) => pathOrder.compare(a.path, b.path) || (a.path < b.path ? -1 : 1));
  const { book, addPage } = fixedBook();
  for (const { image, extension } of pages) {
    const dimensions = readRasterSize(image, extension);
    if (!dimensions) throw new Error('CBZ 图片页无效，或内容与文件扩展名不符。');
    checkRasterSize(...dimensions);
    addPage(image, extension);
  }
  return book;
}

async function readPdfText(page: PDFPageProxy): Promise<string> {
  type TextContent = Awaited<ReturnType<PDFPageProxy['getTextContent']>>;
  const reader = (page.streamTextContent() as ReadableStream<TextContent>).getReader();
  const parts: string[] = [];
  let length = 0;
  let done = false;
  try {
    for (;;) {
      const packet = await reader.read();
      if (packet.done) {
        done = true;
        break;
      }
      for (const item of packet.value.items) {
        if (!('str' in item)) continue;
        length += item.str.length + Number(item.hasEOL);
        if (length > MAX_PAGE_TEXT) throw limitError();
        if (item.str) parts.push(item.str);
        if (item.hasEOL) parts.push('\n');
      }
    }
    const text = validXml(parts.join('')).trim();
    return /[\p{L}\p{N}]/u.test(text) ? escapeXml(text).replaceAll('\n', '<br/>') : '';
  } finally {
    if (!done) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

type CanvasSurface = { canvas: Canvas | null; context: SKRSContext2D | null };

async function readPdf(bytes: Buffer): Promise<ConvertedBook> {
  const { getDocument, PasswordException, VerbosityLevel } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const { createCanvas } = await import('@napi-rs/canvas');
  const packageUrl = import.meta.resolve('pdfjs-dist/package.json');
  const { book, addPage } = fixedBook();
  // PDF.js also allocates intermediate surfaces for masks and transparency groups.
  class CanvasFactory {
    create(width: number, height: number): CanvasSurface {
      checkRasterSize(width, height);
      const canvas = createCanvas(width, height);
      return { canvas, context: canvas.getContext('2d') };
    }

    reset({ canvas }: CanvasSurface, width: number, height: number): void {
      checkRasterSize(width, height);
      if (canvas) {
        canvas.width = width;
        canvas.height = height;
      }
    }

    destroy(surface: CanvasSurface): void {
      if (surface.canvas) surface.canvas.width = surface.canvas.height = 1;
      surface.canvas = surface.context = null;
    }

    getNoAlphaContext(canvas: Canvas): SKRSContext2D {
      return canvas.getContext('2d', { alpha: false });
    }
  }
  const task = getDocument({
    data: Uint8Array.from(bytes),
    CanvasFactory,
    // The Node binary-data factory reads PDF.js's own named assets from disk.
    cMapUrl: fileURLToPath(new URL('cmaps/', packageUrl)),
    standardFontDataUrl: fileURLToPath(new URL('standard_fonts/', packageUrl)),
    wasmUrl: fileURLToPath(new URL('wasm/', packageUrl)),
    useWorkerFetch: false,
    useSystemFonts: false,
    enableXfa: false,
    stopAtErrors: true,
    verbosity: VerbosityLevel.ERRORS,
    maxImageSize: MAX_RASTER_PIXELS,
    canvasMaxAreaInBytes: MAX_RASTER_PIXELS * 4,
  });
  try {
    const pdf = await task.promise;
    if (!pdf.numPages || pdf.numPages > MAX_PAGES) throw limitError();
    const { info } = await pdf.getMetadata();
    const { Title, Author, Subject, Language, EncryptFilterName } = info as Record<string, unknown>;
    // An empty user password can open encrypted PDFs without a password challenge.
    if (EncryptFilterName) throw encrypted();
    book.title = metadataText(Title, 300);
    book.author = metadataText(Author, 300);
    book.summary = metadataText(Subject, 5000);
    const language = metadataText(Language, 80);
    if (language && /^[a-z]{2,8}(?:-[a-z0-9]{1,8}){0,8}$/iu.test(language)) book.language = language;

    for (let ordinal = 1; ordinal <= pdf.numPages; ordinal++) {
      const page = await pdf.getPage(ordinal);
      const size = page.getViewport({ scale: 1 });
      if (!Number.isFinite(size.width) || !Number.isFinite(size.height) || size.width <= 0 || size.height <= 0) throw limitError();
      const scale = Math.min(2, MAX_PDF_PAGE_SIDE / Math.max(size.width, size.height));
      const viewport = page.getViewport({ scale });
      const width = Math.ceil(viewport.width);
      const height = Math.ceil(viewport.height);
      checkRasterSize(width, height);
      const canvas = createCanvas(width, height);
      try {
        const text = await readPdfText(page);
        // Render the page and annotation appearances without creating DOM or scripting layers.
        await page.render({ canvas: canvas as unknown as HTMLCanvasElement, viewport }).promise;
        addPage(await canvas.encode('jpeg', 90), 'jpg', text);
      } finally {
        canvas.width = canvas.height = 1;
        page.cleanup();
      }
    }
    return book;
  } catch (error) {
    if (error instanceof PasswordException) throw encrypted();
    throw error;
  } finally {
    await task.destroy();
  }
}

export async function readFixedDocument(bytes: Buffer, extension: string): Promise<ConvertedBook> {
  if (!bytes.length || bytes.length > MAX_DOCUMENT_BYTES) throw limitError();
  const format = extension.toLowerCase().replace(/^\./u, '');
  if (format === 'pdf') return readPdf(bytes);
  if (format === 'cbz') return readCbz(bytes);
  throw new Error('仅支持 PDF 或 CBZ 文档。');
}
