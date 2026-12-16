import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export const MAX_IMPORT_BYTES = 20 * 1024 * 1024;
export const IMPORT_TTL_MS = 60 * 60 * 1000;

export const MAX_DOCUMENT_BYTES = 64 * 1024 * 1024;
const documentExtensions = new Set(['epub', 'mobi', 'azw', 'azw3', 'pdf', 'cbz', 'fb2', 'md', 'markdown', 'html', 'htm', 'xhtml', 'docx']);

export function documentExtension(filename: string): string | null {
  const match = /^.+\.([a-z0-9]+)$/i.exec(filename);
  const extension = match?.[1].toLowerCase();
  return extension && documentExtensions.has(extension) ? extension : null;
}

function limit(format: ImportFormat) {
  return format === 'TXT' ? MAX_IMPORT_BYTES : MAX_DOCUMENT_BYTES;
}

type ImportFormat = 'TXT' | 'EPUB';

export class ImportError extends Error {
  readonly status: number;
  readonly code?: string;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function importFilename(req: IncomingMessage, url: URL, format: ImportFormat): string {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/octet-stream') {
    throw new ImportError(415, 'expected application/octet-stream');
  }
  const filename = (url.searchParams.get('filename') ?? req.headers['x-upload-filename'] ?? '').toString().trim();
  const extension = format === 'TXT' ? 'txt' : documentExtension(filename);
  if (!extension) throw new ImportError(400, 'unsupported book filename');
  if (filename.length > 255 || filename.length <= extension.length + 1 ||
      !filename.toLowerCase().endsWith(`.${extension}`) || /[/\\\p{Cc}]/u.test(filename)) {
    throw new ImportError(400, `filename must be a .${extension} basename`);
  }
  if (Number(req.headers['content-length']) > limit(format)) throw tooLarge(format);
  return filename;
}

export async function stageImport(req: IncomingMessage, path: string, format: ImportFormat) {
  const hash = createHash('sha256');
  let size = 0;
  const counter = new Transform({ transform(chunk: Buffer, _encoding, callback) {
    size += chunk.length;
    if (size > limit(format)) {
      callback(tooLarge(format));
      return;
    }
    hash.update(chunk);
    callback(null, chunk);
  } });
  await pipeline(req.iterator({ destroyOnReturn: false }), counter, createWriteStream(path, { mode: 0o600 }));
  if (!size) throw new ImportError(400, `${format} upload is empty`);
  return { size, sha256: hash.digest('hex') };
}

export async function discardImport(directory: string): Promise<void> {
  try { await rm(directory, { recursive: true, force: true }); }
  catch { console.error('[private-bookshelf] failed to remove staged book import'); }
}

function tooLarge(format: ImportFormat): ImportError {
  return new ImportError(413, `${format} upload exceeds ${limit(format) / 1024 ** 2} MiB`);
}
