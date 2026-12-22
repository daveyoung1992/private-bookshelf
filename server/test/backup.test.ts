import assert from 'node:assert/strict';
import { fork, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, cp, mkdir, mkdtemp, readFile, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readEpubZip } from '../src/epub-zip.ts';
import { ProviderConfigStore, providerKeyPath } from '../src/provider-config-store.ts';
import { readerEpub } from '../src/reader-epub.ts';
import { readingFileDirectory, readingFilePath, saveReadingFile } from '../src/reading-files.ts';

const script = fileURLToPath(new URL('../scripts/backup.mjs', import.meta.url));
const manifestPath = (path: string) => `${path}.manifest.json`;
const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex');

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'pbs-backup-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'source.db');
  const output = join(root, 'backups');
  const db = new DatabaseSync(source);
  db.exec('CREATE TABLE books (title TEXT); INSERT INTO books VALUES (\'合成书\')');
  db.close();
  return { root, source, output };
}

test('OIDC alone includes the separate decryption key in backup and can be restored', async t => {
  const { source, output } = await fixture(t);
  const credential = randomUUID();
  const db = new DatabaseSync(source);
  new ProviderConfigStore(db, source, 'oidc').set('oidc', 'site', { issuer: 'https://id.example' }, credential);
  db.close();
  successful(run(source, output));
  const copy = await onlyDatabase(output);
  assert.equal((await readFile(copy)).includes(credential), false);
  const restored = new DatabaseSync(copy, { readOnly: true });
  try {
    assert.equal(new ProviderConfigStore(restored, copy, 'oidc').get('oidc', 'site')?.credential, credential);
  } finally { restored.close(); }
});

async function bookFixture(t: TestContext) {
  const paths = await fixture(t);
  const original = Buffer.from('第一章 雨停了\n站台上响起了铃声。');
  const book = { id: 'fixture', title: '合成书', author: '', language: 'zh-CN', updatedAt: '2025-01-01' };
  const chapter = { ordinal: 1, title: '雨停了', text: '站台上响起了铃声。' };
  const epub = readerEpub(book, [chapter]);
  const historicalEpub = readerEpub(book, [{ ...chapter, text: '站台上响起了旧铃声。' }]);
  const originalHash = await saveReadingFile(paths.source, original);
  const epubHash = await saveReadingFile(paths.source, epub);
  const historicalHash = await saveReadingFile(paths.source, historicalEpub);
  const credential = randomUUID();
  const db = new DatabaseSync(paths.source);
  try {
    db.exec(`CREATE TABLE reading_files (original_hash TEXT, epub_hash TEXT);
      CREATE TABLE txt_book_versions (original_hash TEXT, epub_hash TEXT);`);
    db.prepare('INSERT INTO reading_files VALUES (?, ?)').run(originalHash, epubHash);
    db.prepare('INSERT INTO txt_book_versions VALUES (?, ?)').run(originalHash, historicalHash);
    new ProviderConfigStore(db, paths.source).set('ai', 'fixture', {}, credential);
    new ProviderConfigStore(db, paths.source, 'usage').set('tts', 'fixture', {}, credential);
  } finally {
    db.close();
  }
  return { ...paths, original, epub, historicalEpub, originalHash, epubHash, historicalHash, credential };
}

function backupEnv(keep?: string) {
  const env = { ...process.env };
  delete env.PBS_BACKUP_KEEP;
  if (keep !== undefined) env.PBS_BACKUP_KEEP = keep;
  return env;
}

function run(source: string, output: string, keep?: string, preload?: string) {
  const result = spawnSync(process.execPath, [...(preload ? ['--import', preload] : []), script, source, output], {
    env: backupEnv(keep), encoding: 'utf8', timeout: 10_000,
  });
  assert.ifError(result.error);
  return result;
}

function successful(result: ReturnType<typeof run>) {
  assert.equal(result.status, 0, result.stderr);
}

async function databases(output: string) {
  return (await readdir(output)).filter((name) => name.endsWith('Z.db')).sort();
}

async function onlyDatabase(output: string) {
  const names = await databases(output);
  assert.equal(names.length, 1);
  return join(output, names[0]!);
}

test('rejects invalid retention before creating an output directory or changing any backup artifacts', async (t) => {
  const { root, source, output } = await fixture(t);
  successful(run(source, output));
  const entries = (await readdir(output)).sort();
  const previous = await onlyDatabase(output);
  const previousDb = await readFile(previous);
  const previousManifest = await readFile(manifestPath(previous));
  const absent = join(root, 'unused');
  for (const keep of ['-1', '0', '1.5', '', 'bad', '1e2', '+1', '0x10', ' 1', '1\n', '9007199254740992']) {
    const result = run(source, output, keep);
    assert.equal(result.status, 1, JSON.stringify(keep));
    assert.match(result.stderr, /PBS_BACKUP_KEEP/);
    assert.deepEqual((await readdir(output)).sort(), entries);
  }
  assert.deepEqual(await readFile(previous), previousDb);
  assert.deepEqual(await readFile(manifestPath(previous)), previousManifest);
  assert.equal(run(source, absent, '0').status, 1);
  await assert.rejects(readdir(absent), { code: 'ENOENT' });
});

test('retains 14 complete snapshots by default and keeps distinct names in the same millisecond', async (t) => {
  const { root, source, output } = await fixture(t);
  const preload = join(root, 'clock.mjs');
  await writeFile(preload, 'Date.now = () => Date.parse("2025-01-01T00:00:00.000Z");\n');
  for (let index = 0; index < 15; index += 1) successful(run(source, output, undefined, preload));
  const names = await databases(output);
  assert.equal(names.length, 14);
  assert.equal(names[0], 'bookshelf-2025-01-01T00-00-00-001Z.db');
  assert.equal(names.at(-1), 'bookshelf-2025-01-01T00-00-00-014Z.db');
});

test('retains one complete snapshot and restores a synthetic book, its historical EPUB and credentials', async (t) => {
  const f = await bookFixture(t);
  successful(run(f.source, f.output, '1'));
  const previous = await onlyDatabase(f.output);
  successful(run(f.source, f.output, '1'));
  const snapshot = await onlyDatabase(f.output);
  assert.notEqual(snapshot, previous);
  assert.deepEqual((await readdir(f.output)).sort(), [
    '.pbs-backup.lock', basename(snapshot), basename(readingFileDirectory(snapshot)),
    basename(manifestPath(snapshot)), basename(providerKeyPath(snapshot)),
  ].sort());
  const manifest = JSON.parse(await readFile(manifestPath(snapshot), 'utf8'));
  const database = await readFile(snapshot);
  assert.equal(manifest.file, basename(snapshot));
  assert.equal(manifest.bytes, database.length);
  assert.equal(manifest.sha256, digest(database));
  assert.deepEqual(manifest.reading_files, [f.original, f.epub, f.historicalEpub]
    .map((bytes) => ({ sha256: digest(bytes), bytes: bytes.length }))
    .sort((a, b) => a.sha256.localeCompare(b.sha256)));

  const restoreDir = join(f.root, 'restored');
  await mkdir(restoreDir);
  const restored = join(restoreDir, 'bookshelf.db');
  await copyFile(snapshot, restored);
  await cp(readingFileDirectory(snapshot), readingFileDirectory(restored), { recursive: true });
  assert.equal(manifest.provider_key, basename(providerKeyPath(snapshot)));
  await copyFile(join(f.output, manifest.provider_key), providerKeyPath(restored));
  const db = new DatabaseSync(restored, { readOnly: true });
  try {
    assert.equal(db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
    assert.equal(db.prepare('SELECT title FROM books').get()?.title, '合成书');
    const current = db.prepare('SELECT * FROM reading_files').get()!;
    assert.deepEqual(await readFile(readingFilePath(restored, String(current.original_hash))), f.original);
    const epub = await readFile(readingFilePath(restored, String(current.epub_hash)));
    assert.match(readEpubZip(epub).get('EPUB/chapter-1.xhtml')!.toString(), /站台上响起了铃声。/);
    const history = db.prepare('SELECT epub_hash FROM txt_book_versions').get()!;
    assert.deepEqual(await readFile(readingFilePath(restored, String(history.epub_hash))), f.historicalEpub);
    assert.equal(new ProviderConfigStore(db, restored).get('ai', 'fixture')?.credential, f.credential);
    assert.equal(new ProviderConfigStore(db, restored, 'usage').get('tts', 'fixture')?.credential, f.credential);
  } finally {
    db.close();
  }
});

test('keeps incomplete, corrupt and unrelated artifacts while rotating verified groups', async (t) => {
  const f = await bookFixture(t);
  const mutations = [
    (path: string) => unlink(manifestPath(path)),
    (path: string) => writeFile(path, 'invalid SQLite bytes'),
    (path: string) => writeFile(readingFilePath(path, f.epubHash), 'damaged EPUB'),
    (path: string) => unlink(readingFilePath(path, f.historicalHash)),
    (path: string) => unlink(providerKeyPath(path)),
    (path: string) => writeFile(providerKeyPath(path), Buffer.alloc(32)),
  ];
  const damaged = [];
  for (const mutate of mutations) {
    successful(run(f.source, f.output));
    const name = (await databases(f.output)).at(-1)!;
    await mutate(join(f.output, name));
    damaged.push(name);
  }
  successful(run(f.source, f.output));
  const complete = (await databases(f.output)).at(-1)!;
  const orphan = 'bookshelf-2020-01-01T00-00-00-000Z.db.manifest.json';
  const unrelated = 'bookshelf-manual.db';
  await writeFile(join(f.output, orphan), '{}');
  await writeFile(join(f.output, unrelated), 'user file');
  const before = (await readdir(f.output)).filter((name) => !name.startsWith(complete));
  const result = run(f.source, f.output, '1');
  successful(result);
  for (const name of damaged) assert.ok(result.stderr.includes(`Leaving incomplete or invalid backup ${name}`), result.stderr);
  assert.match(result.stderr, /Leaving incomplete or invalid backup bookshelf-2020/);
  assert.equal(result.stderr.includes(unrelated), false);
  const after = await readdir(f.output);
  assert.equal(after.some((name) => name.startsWith(complete)), false);
  for (const name of before) assert.ok(after.includes(name), name);
  assert.equal((await databases(f.output)).length, damaged.length + 1);
});

test('leaves previous backups alone when a new backup cannot be verified', async (t) => {
  const f = await bookFixture(t);
  successful(run(f.source, f.output, '1'));
  const before = (await readdir(f.output)).sort();
  await writeFile(providerKeyPath(f.source), Buffer.alloc(32));
  let result = run(f.source, f.output, '1');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /could not be restored with the backup encryption key/);
  assert.deepEqual((await readdir(f.output)).sort(), before);
  await writeFile(readingFilePath(f.source, f.epubHash), 'damaged EPUB');
  result = run(f.source, f.output, '1');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Reading file checksum mismatch/);
  assert.deepEqual((await readdir(f.output)).sort(), before);
});

test('excludes concurrent runs and recovers after interruption before manifest publication', async (t) => {
  const { root, source, output } = await fixture(t);
  successful(run(source, output, '1'));
  const previous = await onlyDatabase(output);
  const preload = join(root, 'interrupt.mjs');
  await writeFile(preload, `import { promises as fs } from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const rename = fs.rename;
    fs.rename = async (from, to) => {
      if (to.endsWith('.manifest.json')) {
        process.send('ready');
        await new Promise((resolve) => process.once('message', resolve));
      }
      return rename(from, to);
    };
    syncBuiltinESMExports();\n`);
  const child = fork(script, [source, output], { execArgv: ['--import', preload], env: backupEnv('1'), silent: true });
  const closed = once(child, 'close');
  t.after(async () => { child.kill('SIGKILL'); await closed; });
  const [message] = await once(child, 'message', { signal: AbortSignal.timeout(10_000) });
  assert.equal(message, 'ready');
  const paused = (await readdir(output)).sort();
  const interrupted = join(output, (await databases(output)).find((name) => name !== basename(previous))!);
  assert.ok(paused.includes(basename(manifestPath(previous))));
  assert.ok(!paused.includes(basename(manifestPath(interrupted))));

  const concurrent = run(source, output, '1');
  assert.equal(concurrent.status, 1);
  assert.match(concurrent.stderr, /Another backup is running/);
  assert.deepEqual((await readdir(output)).sort(), paused);

  child.kill('SIGKILL');
  assert.deepEqual(await closed, [null, 'SIGKILL']);
  const recovered = run(source, output, '1');
  successful(recovered);
  assert.ok(recovered.stderr.includes(`Leaving incomplete or invalid backup ${basename(interrupted)}`));
  assert.match(recovered.stderr, /Leaving incomplete backup staging artifact/);
  const remaining = await databases(output);
  assert.equal(remaining.length, 2);
  assert.ok(remaining.includes(basename(interrupted)));
  assert.ok(!remaining.includes(basename(previous)));
  const complete = remaining.find((name) => name !== basename(interrupted))!;
  assert.equal(JSON.parse(await readFile(manifestPath(join(output, complete)), 'utf8')).file, complete);
});

test('warns on a cleanup failure and retries it on the next run', async (t) => {
  const { root, source, output } = await fixture(t);
  successful(run(source, output, '1'));
  const previous = await onlyDatabase(output);
  const preload = join(root, 'cleanup-failure.mjs');
  await writeFile(preload, `import { promises as fs } from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const unlink = fs.unlink;
    fs.unlink = async (path) => {
      if (path === ${JSON.stringify(manifestPath(previous))}) throw new Error('simulated unlink failure');
      return unlink(path);
    };
    syncBuiltinESMExports();\n`);
  const result = run(source, output, '1', preload);
  successful(result);
  assert.match(result.stderr, /Could not remove backup .*simulated unlink failure/);
  assert.equal((await databases(output)).length, 2);
  assert.ok(await readFile(manifestPath(previous)));
  successful(run(source, output, '1'));
  assert.equal((await databases(output)).length, 1);
  await assert.rejects(readFile(previous), { code: 'ENOENT' });
});
