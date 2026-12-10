import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, lstatSync, mkdtempSync, rmSync } from 'node:fs';
import { mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

let memoryDirectory: string | undefined;

export function readingFileDirectory(dbPath: string): string {
  if (dbPath !== ':memory:') return `${resolve(dbPath)}.files`;
  if (!memoryDirectory) {
    const directory = mkdtempSync(join(tmpdir(), 'pbs-reading-files-'));
    process.once('exit', () => rmSync(directory, { recursive: true, force: true }));
    memoryDirectory = directory;
  }
  return memoryDirectory;
}

export function readingFilePath(dbPath: string, hash: string): string {
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error('invalid reading file hash');
  return join(readingFileDirectory(dbPath), hash);
}

export function readReadingFile(dbPath: string, hash: string): Promise<Buffer> {
  return readFile(readingFilePath(dbPath, hash));
}

export function hasReadingFile(dbPath: string, hash: string, maxBytes = Infinity): boolean {
  try {
    const file = lstatSync(readingFilePath(dbPath, hash));
    return file.isFile() && file.size > 0 && file.size <= maxBytes;
  } catch {
    return false;
  }
}

/** Call inside the publication transaction so an unreferenced file cannot be removed before the commit. */
export function hasReadingFiles(dbPath: string, ...hashes: string[]): boolean {
  return hashes.every((hash) => hasReadingFile(dbPath, hash));
}

export async function verifyReadingFile(dbPath: string, hash: string): Promise<boolean> {
  if (!hasReadingFile(dbPath, hash)) return false;
  try {
    const digest = createHash('sha256');
    for await (const chunk of createReadStream(readingFilePath(dbPath, hash))) digest.update(chunk);
    return digest.digest('hex') === hash;
  } catch {
    return false;
  }
}

export async function saveReadingFile(dbPath: string, bytes: Uint8Array): Promise<string> {
  const hash = createHash('sha256').update(bytes).digest('hex');
  const directory = readingFileDirectory(dbPath);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const destination = readingFilePath(dbPath, hash);
  const temporary = join(directory, `.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600, flush: true });
    await rename(temporary, destination);
    if (process.platform !== 'win32') {
      // Persist the rename and the directory itself before SQLite can refer to it.
      for (const path of [directory, dirname(directory)]) {
        const handle = await open(path, 'r');
        try { await handle.sync(); }
        finally { await handle.close(); }
      }
    }
  } finally {
    await rm(temporary, { force: true });
  }
  return hash;
}
