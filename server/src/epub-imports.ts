import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { Worker } from 'node:worker_threads';
import { bookContentHash, createBook, parseBookInput, readChapterText, replaceBookChapters, sameChapterText } from './admin.ts';
import { recordAudit } from './audit.ts';
import type { ImportTaskSnapshot } from './admin-tasks.ts';
import { bookCoverType, setBookCover } from './book-covers.ts';
import { getAdminBook, withImmediateTransaction, type BookContentIdentity } from './db.ts';
import type { EpubImportResult, EpubImportWork, EpubPreviewContent } from './epub-import-worker.ts';
import { queuePendingReadingFile, retainPublishedFile } from './reading-file-gc.ts';
import { normalizeDocument } from './convert-document.ts';
import { discardImport, documentExtension, importFilename, ImportError, IMPORT_TTL_MS, MAX_DOCUMENT_BYTES, stageImport } from './import-staging.ts';
import { hasReadingFile, hasReadingFiles, readReadingFile, saveReadingFile, verifyReadingFile } from './reading-files.ts';
import { CleanupInputError, readCleanupRules, SAMPLE_LENGTH, textSample, type CleanupRule } from './txt-cleanup.ts';
import type { CleanupTrial } from './txt-import-worker.ts';
import type { User } from './types.ts';

const MAX_TASKS = 2;
const PREVIEW_TIMEOUT_MS = 20_000;

class StaleEpubRevision extends ImportError {
  constructor() { super(409, 'book content version changed; start a new revision'); }
}

type Receipt = { id: string; title: string; enabled: boolean; version?: number };
type StoredReceipt = { id: string; title: string; enabled: number; version: number; preview_revision: number | null };
type RuleSnapshot = {
  original_hash: string;
  source_hash: string | null;
  rules_json: string | null;
};
type VersionSource = BookContentIdentity & RuleSnapshot & {
  original_name: string;
  epub_hash: string;
  file_content_hash: string;
};
type RevisionBase = { bookId: string; source: VersionSource };
type Task = {
  id: string;
  ownerId: string;
  directory: string;
  sourcePath: string;
  normalized: { sourcePath: string; sourceHash: string };
  readerPath: string;
  filename: string;
  size: number;
  sha256: string;
  parsed: EpubPreviewContent;
  originals: EpubPreviewContent['chapters'];
  rules: CleanupRule[];
  revision: number;
  updatedAt: string;
  traceOrdinal: number;
  base?: RevisionBase;
  pending?: boolean;
  confirmation?: Promise<Receipt>;
  expiry?: NodeJS.Timeout;
};

function digest(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function previewInWorker(workerData: EpubImportWork): Promise<EpubPreviewContent> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./epub-import-worker.ts', import.meta.url), {
      workerData, resourceLimits: { maxOldGenerationSizeMb: 256 },
    });
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      const fail = () => reject(new ImportError(422, 'EPUB preview timed out'));
      void worker.terminate().then(fail, fail);
    }, PREVIEW_TIMEOUT_MS);
    worker.once('message', (result: EpubImportResult) => {
      clearTimeout(timeout);
      if (timedOut) return;
      if ('error' in result) reject(new ImportError(422, result.error, result.code));
      else resolve(result.content);
    });
    const failed = () => {
      clearTimeout(timeout);
      if (!timedOut) reject(new ImportError(422, 'unable to read EPUB'));
    };
    worker.once('error', failed);
    worker.once('exit', failed);
  });
}

function chapterOrdinal(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new ImportError(400, 'invalid chapter ordinal');
  }
  return value;
}

function sampledChapter(chapter: EpubPreviewContent['chapters'][number]) {
  const text = textSample(chapter.text, SAMPLE_LENGTH);
  return { title: chapter.title, text, truncated: text.length < chapter.text.length };
}

export class EpubImports {
  private readonly db: DatabaseSync;
  private readonly dbPath: string;
  private readonly tasks = new Map<string, Task>();
  private preparing = 0;

  private readonly onNewBook?: (bookId: string, adminId: string) => void;

  constructor(db: DatabaseSync, dbPath: string, onNewBook?: (bookId: string, adminId: string) => void) {
    this.onNewBook = onNewBook;
    this.db = db;
    this.dbPath = dbPath;
    db.exec(`CREATE TABLE IF NOT EXISTS epub_import_receipts (
      id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      title TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 0, version INTEGER NOT NULL DEFAULT 1,
      preview_revision INTEGER
    );
    CREATE TABLE IF NOT EXISTS epub_rule_sets (
      book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE, version INTEGER NOT NULL,
      source_hash TEXT NOT NULL, rules_json TEXT NOT NULL, created_at TEXT NOT NULL, restored_from INTEGER,
      PRIMARY KEY (book_id, version)
    )`);
    if (!db.prepare('PRAGMA table_info(epub_rule_sets)').all().some((column) => column.name === 'restored_from')) {
      db.exec('ALTER TABLE epub_rule_sets ADD COLUMN restored_from INTEGER');
    }
    const columns = db.prepare('PRAGMA table_info(epub_import_receipts)').all();
    if (!columns.some((column) => column.name === 'enabled')) {
      db.exec('ALTER TABLE epub_import_receipts ADD COLUMN enabled INTEGER NOT NULL DEFAULT 0');
    }
    if (!columns.some((column) => column.name === 'version')) {
      db.exec('ALTER TABLE epub_import_receipts ADD COLUMN version INTEGER NOT NULL DEFAULT 1');
    }
    if (!columns.some((column) => column.name === 'preview_revision')) {
      db.exec('ALTER TABLE epub_import_receipts ADD COLUMN preview_revision INTEGER');
    }
  }

  taskSnapshots(ownerId: string): ImportTaskSnapshot[] {
    return [...this.tasks.values()].filter((task) => task.ownerId === ownerId).map((task) => ({
      id: task.id,
      format: 'epub',
      category: task.base || task.pending || task.rules.length ? 'cleanup' : 'import',
      phase: task.confirmation ? 'publishing' : task.pending ? 'previewing'
        : task.parsed.cleanup?.error ? 'invalid_preview' : 'awaiting_confirmation',
      updated_at: task.updatedAt,
      book_id: task.base?.bookId ?? null,
      content_version: task.base?.source.content_version ?? null,
    }));
  }

  async upload(req: IncomingMessage, url: URL, admin: User, assertAdmin?: () => void) {
    const filename = importFilename(req, url, 'EPUB');
    return this.prepare(admin, filename, (path) => stageImport(req, path, 'EPUB'), assertAdmin);
  }

  canRevise(bookId: string): boolean {
    const source = this.versionSource(bookId);
    if (!source) return false;
    try {
      this.currentRules(source);
      return true;
    } catch (error) {
      if (error instanceof ImportError) return false;
      throw error;
    }
  }

  async revise(admin: User, bookId: string, assertAdmin?: () => void) {
    const source = this.versionSource(bookId);
    if (!source) throw new ImportError(404, 'book not found');
    const rules = this.currentRules(source);
    return this.prepare(admin, source.original_name, async (path) => {
      const original = await this.stageOriginal(path, source.original_hash);
      if (source.epub_hash !== source.original_hash && !await verifyReadingFile(this.dbPath, source.epub_hash)) {
        throw new ImportError(409, 'current EPUB is missing or damaged');
      }
      return original;
    }, assertAdmin, rules, { bookId, source });
  }

  async get(admin: User, id: string, chapter: string | null, rule?: string | null) {
    const task = this.task(admin, id);
    const ordinal = chapter === null ? 1 : chapterOrdinal(Number(chapter));
    const preview = this.preview(task, ordinal);
    const ruleIndex = rule == null ? null : Number(rule);
    if (ruleIndex !== null && (!Number.isSafeInteger(ruleIndex) || ruleIndex < 1 || ruleIndex > task.rules.length)) {
      throw new ImportError(400, 'invalid cleanup rule index');
    }
    const retrace = task.rules.length && !task.parsed.cleanup?.error && ordinal !== task.traceOrdinal;
    if (ruleIndex === null && !retrace) return preview;
    this.beginPreview(task);
    try {
      const rules = ruleIndex === null ? task.rules : task.rules.slice(0, ruleIndex);
      const parsed = await this.tryCleanup(task, rules, ordinal);
      const error = parsed.cleanup?.error ?? null;
      preview.sample.cleanup_trace = parsed.cleanup?.trace ?? [];
      if (ruleIndex === null && error) throw new ImportError(422, error);
      if (ruleIndex !== null) {
        const chapter = parsed.chapters[ordinal - 1];
        preview.sample.trial = { rule_index: ruleIndex, error, sample: error ? null : {
          ...sampledChapter(chapter), title_truncated: false,
        } };
      }
      return preview;
    } finally {
      this.endPreview(task);
    }
  }

  async update(admin: User, id: string, body: Record<string, unknown>, assertAdmin?: () => void) {
    const task = this.task(admin, id);
    let rules = task.rules;
    if (body.cleanup_rules !== undefined) {
      try { rules = readCleanupRules(body.cleanup_rules); }
      catch (error) {
        if (error instanceof CleanupInputError) throw new ImportError(400, error.message);
        throw error;
      }
    }
    const ordinal = body.chapter === undefined ? 1 : chapterOrdinal(body.chapter);
    if (ordinal > task.parsed.chapters.length) throw new ImportError(404, 'preview chapter not found');
    this.beginPreview(task);
    const revision = task.revision + 1;
    const readerPath = join(task.directory, `reader-${revision}.epub`);
    try {
      const parsed = await this.tryCleanup(task, rules, ordinal, readerPath);
      assertAdmin?.();
      if (!this.tasks.has(id)) throw new ImportError(404, 'import not found');
      if (task.base) this.checkBase(task.base);
      const previousReaderPath = task.readerPath;
      const update = { readerPath, parsed, rules, revision, traceOrdinal: ordinal };
      const preview = this.preview({ ...task, ...update }, ordinal);
      recordAudit(this.db, {
        actor_id: admin.id, actor_username: admin.username, action: 'admin.epub.preview',
        target: id, outcome: parsed.cleanup?.error ? 'failure' : 'success', detail: `revision=${revision}`,
      });
      Object.assign(task, update);
      // Draft removal will reclaim any old reader file left behind.
      void rm(previousReaderPath, { force: true }).catch(() => {});
      return preview;
    } catch (error) {
      if (error instanceof StaleEpubRevision) await this.remove(task);
      else await rm(readerPath, { force: true });
      throw error;
    } finally {
      this.endPreview(task);
    }
  }

  cover(admin: User, id: string) {
    const cover = this.task(admin, id).parsed.cover;
    const contentType = cover && bookCoverType(cover);
    if (!cover || !contentType) throw new ImportError(404, 'cover not found');
    return { contentType, bytes: Buffer.from(cover.buffer, cover.byteOffset, cover.byteLength) };
  }

  async confirm(admin: User, id: string, body: Record<string, unknown>, beforeCommit?: () => void) {
    const saved = this.db.prepare(`SELECT book_id AS id, title, enabled, version, preview_revision
      FROM epub_import_receipts WHERE id = ? AND owner_id = ?`).get(id, admin.id) as StoredReceipt | undefined;
    if (saved) {
      if (saved.preview_revision !== null && body.revision !== saved.preview_revision) {
        throw new ImportError(409, 'import preview revision changed');
      }
      return { created: false, book: this.receipt(saved.id, saved.title, saved.enabled === 1, saved.version) };
    }
    const task = this.task(admin, id);
    if (task.pending || ((task.base || task.revision > 1) && body.revision !== task.revision)) {
      throw new ImportError(409, 'import preview revision changed');
    }
    if (task.base && task.revision === 1) throw new ImportError(409, 'run an EPUB cleanup preview before publishing');
    if (task.parsed.cleanup?.error) throw new ImportError(422, 'import preview is invalid');
    if (task.confirmation) return { created: false, book: await task.confirmation };
    task.updatedAt = new Date().toISOString();
    task.confirmation = this.publish(task, admin, body, beforeCommit);
    try {
      const book = await task.confirmation;
      await this.remove(task);
      return { created: !task.base, book };
    } catch (error) {
      if (error instanceof StaleEpubRevision) await this.remove(task);
      throw error;
    } finally {
      task.confirmation = undefined;
      if (this.tasks.has(id)) this.expireLater(task);
    }
  }

  async discard(admin: User, id: string) {
    const task = this.task(admin, id);
    if (task.confirmation || task.pending) throw new ImportError(409, 'import is busy');
    await this.remove(task);
  }

  async discardBookDrafts(bookId: string): Promise<void> {
    const drafts = [...this.tasks.values()].filter(({ base }) => base?.bookId === bookId);
    await Promise.all(drafts.map((draft) => this.remove(draft)));
  }

  async close() {
    await Promise.all([...this.tasks.values()].map((task) => this.remove(task)));
  }

  private reserveSlot(): void {
    if (this.tasks.size + this.preparing >= MAX_TASKS) throw new ImportError(429, 'too many active EPUB imports');
    this.preparing++;
  }

  private async stageOriginal(path: string, hash: string) {
    const bytes = await readReadingFile(this.dbPath, hash).catch(() => null);
    if (!bytes?.length || bytes.length > MAX_DOCUMENT_BYTES || digest(bytes) !== hash) {
      throw new ImportError(409, 'stored original EPUB is missing or damaged');
    }
    await writeFile(path, bytes, { flag: 'wx', mode: 0o600 });
    return { size: bytes.length, sha256: hash };
  }

  private async prepare(
    admin: User, filename: string, stage: (path: string) => Promise<{ size: number; sha256: string }>,
    assertAdmin?: () => void, rules: CleanupRule[] = [], base?: RevisionBase,
  ) {
    this.reserveSlot();
    let directory: string | undefined;
    try {
      directory = await mkdtemp(join(tmpdir(), 'pbs-epub-import-'));
      const sourcePath = join(directory, 'original');
      const readerPath = join(directory, 'reader.epub');
      const source = await stage(sourcePath);
      const normalized = await normalizeDocument(filename, sourcePath, source.sha256);
      const { originals, ...parsed } = await previewInWorker({
        ...normalized, readerPath, rules, traceOrdinal: 1, includeOriginals: true,
      });
      assertAdmin?.();
      if (!parsed.chapters.length) throw new ImportError(422, 'EPUB does not contain readable chapters');
      if (base) {
        this.checkBase(base);
        if (!parsed.cleanup?.error && !sameChapterText(parsed.chapters, readChapterText(this.db, base.bookId))) {
          throw new ImportError(409, 'stored EPUB and rules cannot reproduce the current chapters');
        }
      }
      const task: Task = {
        ...source, id: randomUUID(), ownerId: admin.id, directory, sourcePath, normalized, readerPath, filename, parsed,
        originals: originals ?? parsed.chapters, revision: 1, updatedAt: new Date().toISOString(), traceOrdinal: 1, rules, base,
      };
      const preview = this.preview(task, 1);
      recordAudit(this.db, {
        actor_id: admin.id, actor_username: admin.username, action: base ? 'admin.epub.revise' : 'admin.epub.upload',
        target: base?.bookId ?? task.id, outcome: 'success',
        detail: base ? `base_version=${base.source.content_version}` : `bytes=${task.size}`,
      });
      this.tasks.set(task.id, task);
      this.expireLater(task);
      return preview;
    } catch (error) {
      if (directory) await discardImport(directory);
      throw error;
    } finally {
      this.preparing--;
    }
  }

  private task(admin: User, id: string): Task {
    const task = this.tasks.get(id);
    if (!task || task.ownerId !== admin.id) throw new ImportError(404, 'import not found');
    return task;
  }

  private beginPreview(task: Task): void {
    if (task.pending || task.confirmation) throw new ImportError(409, 'import is busy');
    task.pending = true;
    task.updatedAt = new Date().toISOString();
  }

  private endPreview(task: Task): void {
    task.pending = false;
    if (this.tasks.has(task.id)) this.expireLater(task);
  }

  private async tryCleanup(task: Task, rules: CleanupRule[], traceOrdinal: number, readerPath?: string) {
    try {
      return await previewInWorker({ ...task.normalized, readerPath, rules, traceOrdinal });
    } catch (error) {
      if (!(error instanceof ImportError)) throw error;
      return {
        ...task.parsed, chapters: task.originals, readerHash: null,
        cleanup: { error: error.message, stats: [], trace: [], originalChapter: task.originals[traceOrdinal - 1] ?? null },
      };
    }
  }

  private expireLater(task: Task) {
    task.updatedAt = new Date().toISOString();
    clearTimeout(task.expiry);
    task.expiry = setTimeout(() => {
      if (!task.confirmation && !task.pending) void this.remove(task);
    }, IMPORT_TTL_MS).unref();
  }

  private async remove(task: Task) {
    this.tasks.delete(task.id);
    clearTimeout(task.expiry);
    await discardImport(task.directory);
  }

  private preview(task: Task, ordinal: number) {
    const { title, author, language, summary, warnings, chapters, cover, cleanup } = task.parsed;
    const selected = chapters[ordinal - 1];
    const original = task.originals[ordinal - 1];
    if (!selected || !original) throw new ImportError(404, 'preview chapter not found');
    const { text: original_text, title: original_title, truncated: original_truncated } = sampledChapter(original);
    const duplicate_book_ids = this.db.prepare('SELECT book_id FROM reading_files WHERE original_hash = ? ORDER BY book_id')
      .all(task.sha256).map((row) => String(row.book_id));
    const cleanup_error = cleanup?.error ?? null;
    return {
      id: task.id, filename: task.filename, sha256: task.sha256, size_bytes: task.size,
      ...(task.base ? { book_id: task.base.bookId, base_version: task.base.source.content_version } : {}),
      suggested_title: title || task.filename.slice(0, task.filename.lastIndexOf('.')), suggested_author: author, language, summary, warnings,
      duplicate_book_ids, status: cleanup_error ? 'invalid' as const : 'ready' as const, revision: task.revision,
      trial_required: Boolean(task.base && task.revision === 1),
      cleanup_rules: task.rules, cleanup_stats: cleanup?.stats ?? [], cleanup_error, error: cleanup_error,
      chapter_count: chapters.length, has_cover: cover !== null,
      chapters: chapters.map(({ ordinal, title, word_count }) => ({ ordinal, title, word_count })),
      sample: {
        ordinal, ...sampledChapter(selected), original_title, original_text, original_truncated,
        cleanup_trace: task.traceOrdinal === ordinal ? cleanup?.trace ?? [] : [],
        trial: null as ({ rule_index: number } & Pick<CleanupTrial, 'error' | 'sample'>) | null,
      },
    };
  }

  private versionSource(bookId: string): VersionSource | undefined {
    return this.db.prepare(`SELECT b.content_version, b.content_hash, f.original_name, f.original_hash, f.epub_hash,
      f.content_hash AS file_content_hash, s.source_hash, s.rules_json
      FROM books b LEFT JOIN reading_files f ON f.book_id = b.id
      LEFT JOIN epub_rule_sets s ON s.book_id = b.id AND s.version = b.content_version WHERE b.id = ?`)
      .get(bookId) as VersionSource | undefined;
  }

  private hasVersionFiles(source: VersionSource): boolean {
    return Boolean(source.original_name && documentExtension(source.original_name) && source.file_content_hash === source.content_hash
      && hasReadingFile(this.dbPath, source.original_hash, MAX_DOCUMENT_BYTES) && hasReadingFile(this.dbPath, source.epub_hash));
  }

  private currentRules(source: VersionSource): CleanupRule[] {
    if (!this.hasVersionFiles(source)) throw new ImportError(409, 'book has no usable original EPUB and reading file');
    return this.storedRules(source, source.content_version === 1);
  }

  private storedRules(source: RuleSnapshot, legacy = false): CleanupRule[] {
    if (legacy && source.rules_json === null && source.source_hash === null) return [];
    if (source.source_hash !== source.original_hash || source.rules_json === null) {
      throw new ImportError(409, 'stored EPUB rules do not match the original');
    }
    try { return readCleanupRules(JSON.parse(source.rules_json)); }
    catch (error) {
      if (!(error instanceof SyntaxError || error instanceof CleanupInputError)) throw error;
      throw new ImportError(409, 'invalid stored EPUB cleanup rules');
    }
  }

  private checkBase({ bookId, source }: RevisionBase): void {
    if (!isDeepStrictEqual(this.versionSource(bookId), source)) throw new StaleEpubRevision();
  }

  private async publish(task: Task, admin: User, body: Record<string, unknown>, beforeCommit?: () => void): Promise<Receipt> {
    if ('chapters' in body || 'cleanup_rules' in body) throw new ImportError(400, 'confirm uses the previewed chapters and rules');
    const { parsed } = task;
    const { chapters } = parsed;
    if (task.base) {
      return this.publishRevision(task, task.base, admin, beforeCommit);
    }
    if (body.use_cover !== undefined && typeof body.use_cover !== 'boolean') throw new ImportError(400, 'invalid cover selection');
    const input = parseBookInput({
      ...body, title: body.title ?? (parsed.title || task.filename.slice(0, task.filename.lastIndexOf('.'))),
      author: body.author ?? parsed.author, language: body.language ?? parsed.language,
      summary: body.summary ?? parsed.summary, enabled: false,
    }, false);
    if (!input.title) throw new ImportError(400, 'title is required');
    const [original, { reader, readerHash }] = await Promise.all([readFile(task.sourcePath), this.readReader(task)]);
    if (digest(original) !== task.sha256) throw new ImportError(409, 'staged EPUB hash changed');
    beforeCommit?.();
    queuePendingReadingFile(this.db, task.sha256);
    queuePendingReadingFile(this.db, readerHash);
    const [originalHash, epubHash] = await Promise.all([
      saveReadingFile(this.dbPath, original), saveReadingFile(this.dbPath, reader),
    ]);
    const id = `book-${randomUUID()}`;
    const now = new Date().toISOString();
    beforeCommit?.();
    const book = createBook(this.db, { ...input, chapters }, {
      id, now, onCreate: (created) => {
        if (!hasReadingFiles(this.dbPath, originalHash, epubHash)) throw new ImportError(409, 'reading files changed; retry confirmation');
        this.db.prepare(`INSERT INTO reading_files (book_id, original_hash, epub_hash, original_name, content_hash)
          VALUES (?, ?, ?, ?, ?)`).run(created.id, originalHash, epubHash, task.filename, created.contentHash);
        retainPublishedFile(this.db, originalHash);
        retainPublishedFile(this.db, epubHash);
        if (parsed.cover && body.use_cover !== false) setBookCover(this.db, created.id, parsed.cover);
        this.writeRuleSet(id, 1, originalHash, task.rules, now);
        this.writeReceipt(task, id, created.title, created.enabled, 1);
        this.onNewBook?.(id, admin.id);
        recordAudit(this.db, {
          actor_id: admin.id, actor_username: admin.username, action: 'admin.epub.confirm',
          target: created.id, outcome: 'success', detail: `chapters=${chapters.length}`,
        });
      },
    });
    return this.receipt(book.id, book.title, book.enabled, 1);
  }

  private async readReader(task: Task) {
    const reader = await readFile(task.readerPath).catch(() => null);
    const readerHash = task.parsed.readerHash;
    if (!reader || !readerHash || digest(reader) !== readerHash) throw new ImportError(409, 'staged reading EPUB is missing or damaged');
    return { reader, readerHash };
  }

  private async publishRevision(
    task: Task, base: RevisionBase, admin: User, beforeCommit?: () => void,
  ): Promise<Receipt & { version: number }> {
    const { bookId, source } = base;
    const { chapters } = task.parsed;
    this.checkBase(base);
    const [originalIntact, readerIntact] = await Promise.all([
      verifyReadingFile(this.dbPath, source.original_hash),
      verifyReadingFile(this.dbPath, source.epub_hash),
    ]);
    if (!originalIntact || !readerIntact) {
      throw new ImportError(409, 'stored EPUB original or current reading file is damaged');
    }
    const { reader, readerHash } = await this.readReader(task);
    beforeCommit?.();
    this.checkBase(base);
    queuePendingReadingFile(this.db, readerHash);
    const epubHash = await saveReadingFile(this.dbPath, reader);
    return withImmediateTransaction(this.db, () => {
      beforeCommit?.();
      this.checkBase(base);
      if (!hasReadingFiles(this.dbPath, source.original_hash, epubHash)) throw new ImportError(409, 'reading files changed; retry confirmation');
      const book = getAdminBook(this.db, bookId)!;
      const previous = readChapterText(this.db, bookId);
      const contentChanged = !sameChapterText(chapters, previous);
      const version = source.content_version + 1;
      const contentHash = contentChanged ? bookContentHash({ ...book,
        chapters: chapters.map(({ title, text }) => ({ title, text })),
      }, { bookId, version }) : source.content_hash;
      const now = new Date().toISOString();
      const written = this.db.prepare(`UPDATE books SET content_version = ?, content_hash = ?, updated_at = ?
        WHERE id = ? AND content_version = ? AND content_hash = ?`)
        .run(version, contentHash, now, bookId, source.content_version, source.content_hash);
      if (written.changes !== 1) throw new StaleEpubRevision();
      if (contentChanged) replaceBookChapters(this.db, bookId, chapters);
      this.db.prepare('UPDATE reading_files SET epub_hash = ?, content_hash = ? WHERE book_id = ?').run(epubHash, contentHash, bookId);
      retainPublishedFile(this.db, epubHash);
      if (epubHash !== source.epub_hash) queuePendingReadingFile(this.db, source.epub_hash);
      this.writeRuleSet(bookId, version, source.original_hash, task.rules, now);
      this.writeReceipt(task, bookId, book.title, book.enabled, version);
      recordAudit(this.db, {
        actor_id: admin.id, actor_username: admin.username, action: 'admin.epub.publish_revision',
        target: bookId, outcome: 'success', detail: `version=${version} chapters=${chapters.length}`,
      });
      return { id: bookId, title: book.title, enabled: book.enabled, version };
    });
  }

  private receipt(id: string, title: string, enabled: boolean, version: number): Receipt {
    return { id, title, enabled, ...(version > 1 ? { version } : {}) };
  }

  private writeReceipt(task: Task, bookId: string, title: string, enabled: boolean, version: number): void {
    this.db.prepare(`INSERT INTO epub_import_receipts (id, owner_id, book_id, title, enabled, version, preview_revision)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(task.id, task.ownerId, bookId, title, enabled ? 1 : 0, version,
      task.base || task.revision > 1 ? task.revision : null);
  }

  private writeRuleSet(
    bookId: string, version: number, sourceHash: string, rules: CleanupRule[], now: string,
  ): void {
    this.db.prepare(`INSERT INTO epub_rule_sets (book_id, version, source_hash, rules_json, created_at)
      VALUES (?, ?, ?, ?, ?)`).run(bookId, version, sourceHash, JSON.stringify(rules), now);
  }
}

export type EpubImportPreview = Awaited<ReturnType<EpubImports['get']>>;
