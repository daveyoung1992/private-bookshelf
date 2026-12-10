import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { parentPort, workerData } from 'node:worker_threads';
import { bookCoverType } from './book-covers.ts';
import { EpubDocumentError, parseEpub, type EpubCleanup, type ParsedEpub } from './epub-document.ts';
import { EpubZipError, readEpubZip } from './epub-zip.ts';
import type { CleanupRule } from './txt-cleanup.ts';

export type EpubPreviewContent = Omit<ParsedEpub, 'reader' | 'cover' | 'summary' | 'cleanup'> & {
  summary: string;
  cover: Uint8Array | null;
  cleanup: EpubCleanup | null;
  originals?: ParsedEpub['chapters'];
  readerHash: string | null;
  matchesHistorical?: boolean;
};

export type EpubImportWork = {
  sourcePath: string;
  sourceHash: string;
  readerPath?: string;
  rules: CleanupRule[];
  traceOrdinal: number;
  includeOriginals?: boolean;
  historical?: { path: string; hash: string };
};
export type EpubImportResult = { content: EpubPreviewContent } | { error: string; code: string };

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

async function sameHistoricalReader(reader: Buffer, historical: NonNullable<EpubImportWork['historical']>): Promise<boolean> {
  // The publisher verifies the archived bytes before reusing their reference.
  if (sha256(reader) === historical.hash) return true;
  const archive = await readFile(historical.path).catch(() => null);
  if (!archive || sha256(archive) !== historical.hash) return false;
  // ZIP compression may differ across runtimes. All named files still need to match.
  const expected = readEpubZip(archive);
  const generated = readEpubZip(reader);
  return expected.size === generated.size && [...expected].every(([path, bytes]) => generated.get(path)?.equals(bytes));
}

const { sourcePath, sourceHash, readerPath, rules, traceOrdinal, includeOriginals, historical } = workerData as EpubImportWork;
try {
  const source = await readFile(sourcePath);
  if (sha256(source) !== sourceHash) {
    throw new Error('staged EPUB hash changed');
  }
  const originals = includeOriginals && rules.length ? parseEpub(source).chapters : undefined;
  const options = rules.length ? { rules, chapter: traceOrdinal } : undefined;
  const { reader, cover, cleanup, ...parsed } = parseEpub(source, options);
  const matchesHistorical = historical ? Boolean(reader && await sameHistoricalReader(reader, historical)) : undefined;
  let readerHash: string | null = null;
  if (readerPath && reader) {
    await writeFile(readerPath, reader, { flag: 'wx', mode: 0o600 });
    readerHash = sha256(reader);
  }
  const validCover = cover && bookCoverType(cover) ? cover : null;
  const warnings = [...(parsed.warnings ?? [])];
  if (cover && !validCover) warnings.push('内嵌封面无法用于书架，可在入库后手动上传封面。');
  parentPort!.postMessage({ content: {
    ...parsed, cover: validCover, summary: parsed.summary ?? '', warnings, cleanup: cleanup ?? null, originals, readerHash,
    matchesHistorical,
  } } satisfies EpubImportResult);
} catch (error) {
  const result = error instanceof EpubDocumentError ? { error: error.message, code: error.code }
    : error instanceof EpubZipError ? { error: error.message, code: 'EPUB_INVALID_ZIP' }
    : { error: 'unable to read EPUB', code: 'EPUB_PARSE_FAILED' };
  parentPort!.postMessage(result satisfies EpubImportResult);
}
