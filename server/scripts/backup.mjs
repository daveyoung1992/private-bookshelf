/**
 * Back up a local SQLite database and its referenced reading files.
 * Usage: node server/scripts/backup.mjs [dbPath] [outputDir]
 * Defaults: $PBS_DB_PATH or ./state/bookshelf.db, ./backups, 14 snapshots.
 * Snapshots contain user data and audit logs. Keep them private and never commit them.
 */
import { DatabaseSync } from 'node:sqlite';
import {
  chmod, copyFile, lstat, mkdtemp, mkdir, open, readFile, readdir, realpath, rename, rm, rmdir, stat, unlink, writeFile,
} from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { readingFileDirectory, readingFilePath } from '../src/reading-files.ts';
import { ProviderConfigStore, providerKeyPath } from '../src/provider-config-store.ts';

const snapshotArtifact = /^(bookshelf-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z\.db)(?:\.manifest\.json|\.providers\.key|\.files|-(?:wal|shm|journal))?$/u;
const stagingPrefix = '.pbs-backup-stage-';
const manifestPath = (dbPath) => `${dbPath}.manifest.json`;

function backupKeep(value) {
  if (value === undefined) return 14;
  const keep = Number(value);
  if (!/^[0-9]+$/u.test(value) || !Number.isSafeInteger(keep) || keep < 1) {
    throw new Error('PBS_BACKUP_KEEP must be a positive decimal safe integer.');
  }
  return keep;
}

async function lockOutput(outputDir) {
  const path = join(outputDir, '.pbs-backup.lock');
  try {
    await (await open(path, 'wx', 0o600)).close();
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  await regularFile(path);
  // Leave the lock file in place so every invocation locks the same inode.
  // SQLite releases the lock when the connection closes or the process exits.
  const lock = new DatabaseSync(path, { timeout: 0 });
  try {
    lock.exec('BEGIN EXCLUSIVE');
    return lock;
  } catch (error) {
    lock.close();
    if (error.errcode === 5) throw new Error('Another backup is running in this output directory.');
    throw error;
  }
}

async function regularFile(path) {
  const file = await lstat(path);
  if (!file.isFile()) throw new Error(`Expected a regular file: ${basename(path)}`);
  return file;
}

async function fileMetadata(path) {
  const { size } = await regularFile(path);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return { bytes: size, sha256: hash.digest('hex') };
}

async function syncPath(path) {
  const handle = await open(path, 'r');
  try { await handle.sync(); }
  finally { await handle.close(); }
}

async function syncDirectory(path) {
  if (process.platform !== 'win32') await syncPath(path);
}

function inspectDatabase(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    if (db.prepare('PRAGMA integrity_check(1)').get()?.integrity_check !== 'ok') {
      throw new Error('SQLite integrity check failed.');
    }
    const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map(({ name }) => name));
    const refs = ['reading_files', 'txt_book_versions'].filter((table) => tables.has(table)).flatMap((table) => [
      `SELECT original_hash AS hash FROM ${table}`, `SELECT epub_hash AS hash FROM ${table}`,
    ]);
    const hashes = refs.length ? db.prepare(`${refs.join(' UNION ')} ORDER BY hash`).all().map(({ hash }) => hash) : [];
    const keyPurposes = [];
    for (const [table, purpose] of [['provider_configs', 'connection'], ['provider_usage_configs', 'usage'], ['auth_oidc_config', 'oidc']]) {
      if (tables.has(table) && db.prepare(`SELECT 1 FROM ${table} WHERE credential IS NOT NULL LIMIT 1`).get()) {
        keyPurposes.push(purpose);
      }
    }
    return { hashes, keyPurposes };
  } finally {
    db.close();
  }
}

async function verifyProviderKey(path, purposes) {
  const key = await regularFile(providerKeyPath(path));
  if (key.size !== 32 || (key.mode & 0o077) !== 0) throw new Error('Invalid provider encryption key.');
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    for (const purpose of purposes) {
      const store = new ProviderConfigStore(db, path, purpose);
      if (purpose === 'oidc') store.list('oidc');
      else {
        store.list('ai');
        store.list('tts');
      }
    }
  } catch {
    throw new Error('Provider credentials could not be restored with the backup encryption key.');
  } finally {
    db.close();
  }
}

async function readingMetadata(path, hash) {
  const file = await fileMetadata(readingFilePath(path, hash));
  if (file.sha256 !== hash) throw new Error('Reading file checksum mismatch.');
  return file;
}

async function verifySnapshot(path, entries) {
  const name = basename(path);
  if (['-wal', '-shm', '-journal'].some((suffix) => entries.has(name + suffix))) {
    throw new Error('Unexpected SQLite sidecar.');
  }
  await regularFile(manifestPath(path));
  let manifest;
  try { manifest = JSON.parse(await readFile(manifestPath(path), 'utf8')); }
  catch { throw new Error('Unreadable backup manifest.'); }
  if (manifest?.file !== name) throw new Error('Invalid backup manifest.');
  const database = await fileMetadata(path);
  if (manifest.sha256 !== database.sha256 || manifest.bytes !== database.bytes) {
    throw new Error('Database checksum or size mismatch.');
  }

  const { hashes, keyPurposes } = inspectDatabase(path);
  if (!Array.isArray(manifest.reading_files) || manifest.reading_files.length !== hashes.length) {
    throw new Error('Manifest does not account for all reading files.');
  }
  const filesDir = readingFileDirectory(path);
  if (hashes.length) {
    if (!(await lstat(filesDir)).isDirectory() || (await readdir(filesDir)).length !== hashes.length) {
      throw new Error('Unexpected reading file directory contents.');
    }
    const listed = new Map(manifest.reading_files.map((file) => [file?.sha256, file?.bytes]));
    for (const hash of hashes) {
      if ((await readingMetadata(path, hash)).bytes !== listed.get(hash)) {
        throw new Error('Reading file size or manifest entry mismatch.');
      }
    }
  } else if (entries.has(basename(filesDir))) {
    throw new Error('Unexpected reading file directory.');
  }

  const keyName = basename(providerKeyPath(path));
  if (keyPurposes.length) {
    if (manifest.provider_key !== keyName) throw new Error('Missing provider key manifest entry.');
    await verifyProviderKey(path, keyPurposes);
  } else if (manifest.provider_key !== undefined || entries.has(keyName)) {
    throw new Error('Unexpected provider key.');
  }
  return { hashes, hasProviderKey: keyPurposes.length > 0 };
}

async function createSnapshot(dbPath, outputDir, name) {
  const stage = await mkdtemp(join(outputDir, stagingPrefix));
  const path = join(stage, name);
  const dest = join(outputDir, name);
  try {
    // VACUUM INTO reads a consistent snapshot even while the server is writing.
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try { db.prepare('VACUUM INTO ?').run(path); }
    finally { db.close(); }
    await chmod(path, 0o600);
    const { hashes, keyPurposes } = inspectDatabase(path);
    const files = [];
    if (hashes.length) {
      await mkdir(readingFileDirectory(path), { mode: 0o700 });
      for (const hash of hashes) {
        const copy = readingFilePath(path, hash);
        await copyFile(readingFilePath(dbPath, hash), copy);
        files.push(await readingMetadata(path, hash));
        await syncPath(copy);
      }
      await syncDirectory(readingFileDirectory(path));
    }
    if (keyPurposes.length) {
      const sourceKey = providerKeyPath(dbPath);
      if ((await regularFile(sourceKey)).size !== 32) throw new Error('Invalid provider encryption key.');
      await copyFile(sourceKey, providerKeyPath(path));
      await chmod(providerKeyPath(path), 0o600);
      await syncPath(providerKeyPath(path));
      await verifyProviderKey(path, keyPurposes);
    }
    const database = await fileMetadata(path);
    const manifest = {
      created_at: new Date().toISOString(),
      source: basename(dbPath),
      file: name,
      ...database,
      reading_files: files,
      ...(keyPurposes.length && { provider_key: basename(providerKeyPath(dest)) }),
      note: 'Local snapshot; contains user data and audit logs. Never commit.',
    };
    await syncPath(path);
    await writeFile(manifestPath(path), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600, flush: true });
    if (hashes.length) await rename(readingFileDirectory(path), readingFileDirectory(dest));
    if (keyPurposes.length) await rename(providerKeyPath(path), providerKeyPath(dest));
    await rename(path, dest);
    await syncDirectory(outputDir);
    await rename(manifestPath(path), manifestPath(dest));
    await syncDirectory(outputDir);
    console.log(`Backup written: ${dest}`);
    console.log(`Reading files: ${files.length}`);
  } finally {
    try { await rm(stage, { recursive: true, force: true }); }
    catch (error) { console.warn(`Could not clean backup staging directory ${basename(stage)}: ${error.message}`); }
  }
}

async function rotateSnapshots(outputDir, snapshots, entries, keep) {
  // The snapshot just published always occupies one retention slot.
  let remaining = keep - 1;
  for (const name of [...snapshots].sort().reverse()) {
    const path = join(outputDir, name);
    let snapshot;
    try { snapshot = await verifySnapshot(path, entries); }
    catch (error) {
      console.warn(`Leaving incomplete or invalid backup ${name}: ${error.message}`);
      continue;
    }
    if (remaining > 0) {
      remaining -= 1;
      continue;
    }
    try {
      // Withdraw the publication marker before deleting any of its members.
      await unlink(manifestPath(path));
      await unlink(path);
      if (snapshot.hasProviderKey) await unlink(providerKeyPath(path));
      for (const hash of snapshot.hashes) await unlink(readingFilePath(path, hash));
      if (snapshot.hashes.length) await rmdir(readingFileDirectory(path));
    } catch (error) {
      console.warn(`Could not remove backup ${name}: ${error.message}`);
    }
  }
}

async function main() {
  const keep = backupKeep(process.env.PBS_BACKUP_KEEP);
  const configuredDb = process.argv[2] ?? process.env.PBS_DB_PATH ?? 'state/bookshelf.db';
  if (configuredDb === ':memory:') throw new Error('Cannot back up an in-memory database; set PBS_DB_PATH to a file.');
  const dbPath = resolve(configuredDb);
  const source = await stat(dbPath).catch(() => null);
  if (!source?.isFile()) throw new Error(`Database not found: ${dbPath}`);

  const outputDir = resolve(process.argv[3] ?? 'backups');
  await mkdir(outputDir, { recursive: true, mode: 0o700 });
  const lock = await lockOutput(outputDir);
  try {
    const entries = new Set(await readdir(outputDir));
    const snapshots = new Set();
    for (const entry of entries) {
      const match = snapshotArtifact.exec(entry);
      if (match) snapshots.add(match[1]);
      if (entry.startsWith(stagingPrefix) || /\.db\.[a-f0-9]{8}\.tmp(?:\.|$)/u.test(entry)) {
        console.warn(`Leaving incomplete backup staging artifact ${entry}`);
      }
    }
    let time = Date.now();
    let name;
    do {
      name = `bookshelf-${new Date(time).toISOString().replace(/[:.]/g, '-')}.db`;
      time += 1;
    } while (snapshots.has(name));
    const sourcePath = await realpath(dbPath);
    if (dirname(sourcePath) === await realpath(outputDir)) snapshots.delete(basename(sourcePath));
    await createSnapshot(dbPath, outputDir, name);
    await rotateSnapshots(outputDir, snapshots, entries, keep);
  } finally {
    lock.close();
  }
}

try { await main(); }
catch (error) {
  console.error(`Backup failed: ${error.message}`);
  process.exitCode = 1;
}
