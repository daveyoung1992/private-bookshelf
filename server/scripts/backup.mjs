/**
 * Local SQLite and reading-file backup for a Private Bookshelf instance.
 *
 * Usage:
 *   node server/scripts/backup.mjs [dbPath] [outputDir]
 *
 * Defaults: dbPath = $PBS_DB_PATH (or ./state/bookshelf.db),
 *           outputDir = ./backups (gitignored).
 *
 * `VACUUM INTO` produces a consistent snapshot even while the server is
 * running. It only reads the local database; it does not touch any remote or
 * production service. Snapshots contain user data and audit logs — keep them
 * private and never commit them.
 */
import { DatabaseSync } from 'node:sqlite';
import { copyFile, mkdtemp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { readingFileDirectory, readingFilePath } from '../src/reading-files.ts';
import { providerKeyPath } from '../src/provider-config-store.ts';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

const configuredDb = process.argv[2] ?? process.env.PBS_DB_PATH ?? 'state/bookshelf.db';
const dbPath = resolve(configuredDb);
const outputDir = resolve(process.argv[3] ?? 'backups');
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const fileName = `bookshelf-${stamp}.db`;
const dest = join(outputDir, fileName);

async function sha256(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

function referencedFiles(snapshot) {
  const db = new DatabaseSync(snapshot, { readOnly: true });
  try {
    const tables = db.prepare(`SELECT name FROM sqlite_master
      WHERE type = 'table' AND name IN ('reading_files', 'txt_book_versions')`).all();
    if (!tables.length) return [];
    const refs = tables.flatMap(({ name }) => [
      `SELECT original_hash AS hash FROM ${name}`, `SELECT epub_hash AS hash FROM ${name}`,
    ]);
    return db.prepare(`${refs.join(' UNION ')} ORDER BY hash`).all().map(({ hash }) => hash);
  } finally {
    db.close();
  }
}

function providerCredentialsExist(snapshot) {
  const db = new DatabaseSync(snapshot, { readOnly: true });
  try {
    const tables = ['provider_configs', 'provider_usage_configs'];
    return tables.some((table) => db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table) &&
      db.prepare(`SELECT 1 FROM ${table} WHERE credential IS NOT NULL LIMIT 1`).get());
  } finally { db.close(); }
}

if (configuredDb === ':memory:') {
  console.error('Cannot back up an in-memory database; set PBS_DB_PATH to a file.');
  process.exit(1);
}

const source = await stat(dbPath).catch(() => null);
if (!source?.isFile()) {
  console.error(`Database not found: ${dbPath}`);
  process.exit(1);
}

await mkdir(outputDir, { recursive: true });
// SQLite refuses to overwrite an existing VACUUM INTO target. Use a temp
// directory, then move the finished snapshot into place atomically.
const tempDir = await mkdtemp(join(tmpdir(), 'pbs-backup-'));
const tempFile = join(tempDir, fileName);
try {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`VACUUM INTO '${tempFile.replaceAll("'", "''")}'`);
  } finally {
    db.close();
  }
  const finalTmp = `${dest}.${randomUUID().slice(0, 8)}.tmp`;
  const files = [];
  try {
    for (const hash of referencedFiles(tempFile)) {
      const dir = readingFileDirectory(finalTmp);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const copy = readingFilePath(finalTmp, hash);
      await copyFile(readingFilePath(dbPath, hash), copy);
      if (await sha256(copy) !== hash) throw new Error('reading file checksum mismatch');
      files.push({ sha256: hash, bytes: (await stat(copy)).size });
    }
    await copyFile(tempFile, finalTmp);
    const hasProviderKey = providerCredentialsExist(tempFile);
    if (hasProviderKey) {
      const key = await readFile(providerKeyPath(dbPath));
      if (key.length !== 32) throw new Error('Cannot back up provider credentials without their encryption key.');
      await writeFile(providerKeyPath(finalTmp), key, { mode: 0o600, flag: 'wx' });
    }
    const manifest = {
      created_at: new Date().toISOString(),
      source: basename(dbPath),
      file: fileName,
      bytes: (await stat(finalTmp)).size,
      sha256: await sha256(finalTmp),
      reading_files: files,
      ...(hasProviderKey && { provider_key: basename(providerKeyPath(dest)) }),
      note: 'Local snapshot; contains user data and audit logs. Never commit.',
    };
    await writeFile(`${finalTmp}.manifest.json`, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
    if (files.length) await rename(readingFileDirectory(finalTmp), readingFileDirectory(dest));
    if (hasProviderKey) await rename(providerKeyPath(finalTmp), providerKeyPath(dest));
    await rename(finalTmp, dest);
    await rename(`${finalTmp}.manifest.json`, `${dest}.manifest.json`);
  } finally {
    await rm(finalTmp, { force: true });
    await rm(readingFileDirectory(finalTmp), { recursive: true, force: true });
    await rm(`${finalTmp}.manifest.json`, { force: true });
    await rm(providerKeyPath(finalTmp), { force: true });
  }
  console.log(`Backup written: ${dest}`);
  console.log(`Reading files: ${files.length}`);

  // Keep a bounded local history; never delete anything outside backups/.
  const keep = Number(process.env.PBS_BACKUP_KEEP ?? 14) || 14;
  const snapshots = (await readdir(outputDir)).filter((f) => f.startsWith('bookshelf-') && f.endsWith('.db')).sort();
  for (const old of snapshots.slice(0, Math.max(0, snapshots.length - keep))) {
    await rm(join(outputDir, old)).catch(() => undefined);
    await rm(`${join(outputDir, old)}.manifest.json`).catch(() => undefined);
    await rm(providerKeyPath(join(outputDir, old))).catch(() => undefined);
    await rm(readingFileDirectory(join(outputDir, old)), { recursive: true, force: true }).catch(() => undefined);
  }
} finally {
  await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
}
