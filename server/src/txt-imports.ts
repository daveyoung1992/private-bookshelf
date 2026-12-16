import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { Worker } from "node:worker_threads";
import {
  AdminInputError, bookContentHash, createBook, parseBookInput, readChapterText, replaceBookChapters, sameChapterText,
} from "./admin.ts";
import { recordAudit } from "./audit.ts";
import type { ImportTaskSnapshot } from './admin-tasks.ts';
import { getAdminBook, withImmediateTransaction, type BookContentIdentity } from "./db.ts";
import { hasReadingFile, hasReadingFiles, readReadingFile, readingFilePath, saveReadingFile, verifyReadingFile } from "./reading-files.ts";
import { CleanupInputError, failedCleanup, readCleanupRules, SAMPLE_LENGTH, textSample, type CleanupResult } from "./txt-cleanup.ts";
import type { CleanupTrial, EpubResult, ImportWork, ParsedChapter, ParsedImport, PreviewSettings, SourceSpan } from "./txt-import-worker.ts";
import type { User } from "./types.ts";

import { discardImport as discard, importFilename, ImportError, IMPORT_TTL_MS as TTL_MS,
  MAX_IMPORT_BYTES as MAX_BYTES, stageImport } from './import-staging.ts';

const MAX_TASKS = 4;
const PREVIEW_TIMEOUT_MS = 8000;
const EPUB_TIMEOUT_MS = 30000;

class StaleRevision extends ImportError {
  constructor() { super(409, "book content version changed; start a new revision"); }
}

type BookReceipt = { id: string; title: string; enabled: boolean; start_ordinal: number; version?: number };
type VersionSummary = { version: number; content_hash: string; created_at: string; chapter_count: number };
type BookVersion = VersionSummary & { current: boolean; can_download: boolean; can_restore: boolean; restored_from?: number };
type VersionRules = {
  chapter_count: number;
  source_hash: string | null;
  encoding: string | null;
  chapter_rule_json: string | null;
  cleanup_rules_json: string | null;
  rule_start_ordinal: number | null;
  restored_from: number | null;
  chapter_rule?: string | null;
  legacy_start_ordinal?: number | null;
};
type VersionState = BookContentIdentity & VersionRules & {
  created_at: string;
  original_name: string | null;
  original_hash: string | null;
  epub_hash: string | null;
  file_content_hash: string | null;
};
type HistoricalVersion = VersionSummary & VersionRules & { original_hash: string; epub_hash: string };
type RevisionSource = VersionState & { original_name: string; original_hash: string; epub_hash: string };
type Restore = { target: HistoricalVersion; beforeCommit?: () => void };
type RuleSnapshot = { settings: PreviewSettings; parsed: ParsedImport; start: number; cleanup: CleanupResult | null };
type RevisionBase = {
  bookId: string;
  source: RevisionSource;
  spans: SourceSpan[];
  legacy?: { settings: PreviewSettings; encoding: ParsedImport["detected_encoding"]; start: number };
};
type Task = {
  id: string;
  owner: string;
  directory: string;
  path: string;
  filename: string;
  size: number;
  sha256: string;
  revision: number;
  updatedAt: string;
  settings: PreviewSettings;
  parsed: ParsedImport;
  cleanup: CleanupResult | null;
  traceOrdinal: number;
  startOrdinal: number;
  base?: RevisionBase;
  updating: boolean;
  trials: number;
  confirmation?: Promise<BookReceipt>;
  expiry?: NodeJS.Timeout;
};

function workInThread<T>(work: ImportWork): Promise<T> {
  return new Promise((resolve, reject) => {
    const cleanup = work.action === "cleanup" || work.action === "trial";
    const operation = cleanup ? "chapter cleanup" : work.action === "parse" ? "chapter parsing" : "EPUB generation";
    const worker = new Worker(new URL("./txt-import-worker.ts", import.meta.url), {
      workerData: work, resourceLimits: cleanup ? { maxOldGenerationSizeMb: 192 } : undefined,
    });
    // Keep both kinds of user-supplied regex off the request thread.
    let timedOut = false;
    const deadline = setTimeout(() => {
      timedOut = true;
      const fail = () => reject(new ImportError(422, `${operation} timed out`));
      void worker.terminate().then(fail, fail);
    }, work.action === "epub" ? EPUB_TIMEOUT_MS : PREVIEW_TIMEOUT_MS);
    worker.once("message", (value: T) => {
      clearTimeout(deadline);
      if (!timedOut) resolve(value);
    });
    const failed = () => {
      clearTimeout(deadline);
      if (!timedOut) reject(new ImportError(422, `${operation} worker failed`));
    };
    worker.once("error", failed);
    worker.once("exit", failed);
  });
}

function chapterOrdinal(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new ImportError(400, "invalid chapter ordinal");
  }
  return value;
}

function versionNumber(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new ImportError(400, "invalid book version");
  return value;
}

function sameParsing(a: PreviewSettings, b: PreviewSettings): boolean {
  if (a.encoding !== b.encoding) return false;
  const left = a.chapter_rule;
  const right = b.chapter_rule;
  return typeof left === "object" && typeof right === "object" ? left.pattern === right.pattern : left === right;
}

function settingsFrom(body: Record<string, unknown>, previous: PreviewSettings): PreviewSettings {
  const encoding = body.encoding === undefined ? previous.encoding : body.encoding;
  const rule = body.chapter_rule === undefined ? previous.chapter_rule : body.chapter_rule;
  let cleanup_rules = previous.cleanup_rules;
  if (body.cleanup_rules !== undefined) {
    try { cleanup_rules = readCleanupRules(body.cleanup_rules); }
    catch (error) {
      if (error instanceof CleanupInputError) throw new ImportError(400, error.message);
      throw error;
    }
  }
  if (encoding !== "auto" && encoding !== "utf-8" && encoding !== "gb18030") {
    throw new ImportError(400, "invalid encoding");
  }
  let chapter_rule: PreviewSettings["chapter_rule"];
  if (rule === "auto" || rule === "paragraphs" || rule === "none") chapter_rule = rule;
  else if (rule && typeof rule === "object" && "pattern" in rule && typeof rule.pattern === "string"
    && rule.pattern.trim() && rule.pattern.length <= 300) {
    chapter_rule = { pattern: rule.pattern };
  } else throw new ImportError(400, "invalid chapter rule");
  const settings: PreviewSettings = { encoding, chapter_rule, cleanup_rules };
  if (body.cleanup_rules === undefined && !sameParsing(settings, previous)
    && cleanup_rules.some((entry) => entry.chapter_ordinal !== null)) {
    throw new ImportError(400, "resubmit cleanup_rules when changing parsing settings with chapter-scoped rules");
  }
  return settings;
}

// Locate the chapter containing an old chapter's first source line. For a
// removed chapter, use the next retained chapter or the previous one at EOF.
function chapterAtLine(spans: SourceSpan[], line: number): number {
  let lower = 0;
  let upper = spans.length;
  while (lower < upper) {
    const midpoint = Math.floor((lower + upper) / 2);
    if (spans[midpoint].start <= line) lower = midpoint + 1;
    else upper = midpoint;
  }
  if (lower > 0 && spans[lower - 1].end > line) return lower;
  return Math.min(lower + 1, spans.length);
}

function rawChapterRule(rule: PreviewSettings["chapter_rule"]): string {
  return typeof rule === "object" ? rule.pattern : rule;
}

function storedSettings(state: VersionRules): { settings: PreviewSettings; start: number } {
  const defaults: PreviewSettings = { encoding: "auto", chapter_rule: "auto", cleanup_rules: [] };
  const start = state.rule_start_ordinal ?? state.legacy_start_ordinal;
  if (start == null || !Number.isSafeInteger(start) || start < 1 || state.chapter_count < 1) {
    throw new ImportError(409, "invalid stored TXT start chapter or chapter count");
  }
  try {
    const rule = state.chapter_rule;
    if (state.source_hash === null) {
      const chapter_rule = rule === "auto" || rule === "paragraphs" || rule === "none" ? rule : { pattern: rule };
      return { settings: settingsFrom({ chapter_rule }, defaults), start };
    }
    if ((state.encoding !== "utf-8" && state.encoding !== "gb18030")
      || state.chapter_rule_json === null || state.cleanup_rules_json === null) {
      throw new ImportError(409, "incomplete stored TXT import rules");
    }
    return { settings: settingsFrom({
      encoding: state.encoding,
      chapter_rule: JSON.parse(state.chapter_rule_json),
      cleanup_rules: JSON.parse(state.cleanup_rules_json),
    }, defaults), start };
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof ImportError)) throw error;
    throw new ImportError(409, "invalid stored TXT import rules");
  }
}

function publishedChapters(baseline: Pick<RuleSnapshot, "parsed" | "cleanup">, start: number): ParsedChapter[] {
  const previewed = baseline.cleanup?.chapters ?? baseline.parsed.chapters;
  if (start > previewed.length) throw new ImportError(400, "invalid import start ordinal");
  return previewed.slice(start - 1).map((chapter, index) => ({ ...chapter, ordinal: index + 1 }));
}

function revisionBase(bookId: string, source: RevisionSource, baseline: RuleSnapshot): RevisionBase {
  const { start, parsed, settings } = baseline;
  return {
    bookId, source, spans: parsed.source_spans.slice(start - 1),
    legacy: source.source_hash === null ? { settings, encoding: parsed.detected_encoding, start } : undefined,
  };
}

export class TxtImports {
  private readonly tasks = new Map<string, Task>();
  private readonly restoring = new Set<string>();
  private uploads = 0;
  private trials = 0;
  private readonly db: DatabaseSync;
  private readonly dbPath: string;

  private readonly onNewBook?: (bookId: string, adminId: string) => void;

  constructor(db: DatabaseSync, dbPath: string, onNewBook?: (bookId: string, adminId: string) => void) {
    this.onNewBook = onNewBook;
    this.db = db;
    this.dbPath = dbPath;
    db.exec(`CREATE TABLE IF NOT EXISTS txt_import_receipts (
      id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      title TEXT NOT NULL, enabled INTEGER NOT NULL, start_ordinal INTEGER NOT NULL DEFAULT 1,
      version INTEGER NOT NULL DEFAULT 1
    )`);
    db.exec(`CREATE TABLE IF NOT EXISTS txt_import_rule_sets (
      book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      version INTEGER NOT NULL, preview_revision INTEGER NOT NULL, source_hash TEXT NOT NULL,
      encoding TEXT NOT NULL, chapter_rule_json TEXT NOT NULL, cleanup_rules_json TEXT NOT NULL,
      start_ordinal INTEGER NOT NULL, created_at TEXT NOT NULL, restored_from INTEGER,
      PRIMARY KEY (book_id, version)
    )`);
    if (!db.prepare("PRAGMA table_info(txt_import_rule_sets)").all().some((column) => column.name === "restored_from")) {
      db.exec("ALTER TABLE txt_import_rule_sets ADD COLUMN restored_from INTEGER");
    }
    const columns = db.prepare("PRAGMA table_info(txt_import_receipts)").all();
    if (!columns.some((column) => column.name === "start_ordinal")) {
      db.exec("ALTER TABLE txt_import_receipts ADD COLUMN start_ordinal INTEGER NOT NULL DEFAULT 1");
    }
    if (!columns.some((column) => column.name === "version")) {
      db.exec("ALTER TABLE txt_import_receipts ADD COLUMN version INTEGER NOT NULL DEFAULT 1");
    }
    db.exec("CREATE INDEX IF NOT EXISTS txt_import_receipts_book_version_idx ON txt_import_receipts(book_id, version)");
  }

  taskSnapshots(ownerId: string): ImportTaskSnapshot[] {
    return [...this.tasks.values()].filter((task) => task.owner === ownerId).map((task) => ({
      id: task.id,
      format: 'txt',
      category: task.base || task.updating || task.trials || task.settings.cleanup_rules.length ? 'cleanup' : 'import',
      phase: task.confirmation ? 'publishing' : task.updating || task.trials ? 'previewing'
        : task.parsed.error || task.cleanup?.error ? 'invalid_preview' : 'awaiting_confirmation',
      updated_at: task.updatedAt,
      book_id: task.base?.bookId ?? null,
      content_version: task.base?.source.content_version ?? null,
    }));
  }

  listVersions(bookId: string): { versions: BookVersion[]; can_revise: boolean } {
    const state = this.versionState(bookId);
    if (!state) throw new ImportError(404, "book not found");
    const can_revise = this.canRevise(state);
    const current: BookVersion = {
      version: state.content_version, content_hash: state.content_hash, created_at: state.created_at,
      chapter_count: state.chapter_count, current: true, can_download: this.readableHash(state) !== null, can_restore: false,
      ...(state.restored_from === null ? {} : { restored_from: state.restored_from }),
    };
    const history = this.historicalVersions(bookId, state.content_version);
    const versions: BookVersion[] = [current, ...history.map((entry) => {
      const { version, content_hash, created_at, chapter_count, restored_from } = entry;
      const can_download = hasReadingFile(this.dbPath, entry.epub_hash);
      return {
        version, content_hash, created_at, chapter_count, current: false, can_download,
        can_restore: can_download && can_revise && this.hasRestoreRules(state, entry),
        ...(restored_from === null ? {} : { restored_from }),
      };
    })];
    return { versions, can_revise };
  }

  versionFile(bookId: string, version: number): { hash: string; title: string } {
    version = versionNumber(version);
    const state = this.versionState(bookId);
    if (!state) throw new ImportError(404, "book not found");
    if (version > state.content_version) throw new ImportError(404, "book version not found");
    const hash = version === state.content_version ? this.readableHash(state)
      : this.historicalVersions(bookId, state.content_version, version)[0]?.epub_hash;
    if (!hash || !hasReadingFile(this.dbPath, hash)) throw new ImportError(404, "book version reading file not found");
    return { hash, title: getAdminBook(this.db, bookId)!.title };
  }

  async restoreVersion(admin: User, bookId: string, version: number, expectedCurrent: number, beforeCommit?: () => void): Promise<BookReceipt> {
    version = versionNumber(version);
    expectedCurrent = versionNumber(expectedCurrent);
    const source = this.versionState(bookId);
    if (!source) throw new ImportError(404, "book not found");
    if (source.content_version !== expectedCurrent) throw new StaleRevision();
    if (version === expectedCurrent) throw new ImportError(409, "book version is already current");
    const target = this.historicalVersions(bookId, expectedCurrent, version)[0];
    if (!target) throw new ImportError(404, "book version not found");
    if (!this.canRevise(source) || !this.hasRestoreRules(source, target)) {
      throw new ImportError(409, "book version has no usable original TXT and import rules");
    }
    if (!hasReadingFile(this.dbPath, target.epub_hash)) throw new ImportError(409, "historical EPUB is missing or damaged");
    if (this.restoring.has(bookId)) throw new ImportError(409, "book version restore is busy");
    if (this.tasks.size + this.uploads >= MAX_TASKS) throw new ImportError(429, "too many active TXT imports");
    this.restoring.add(bookId);
    this.uploads++;
    let directory: string | undefined;
    try {
      directory = await mkdtemp(join(tmpdir(), "pbs-txt-import-"));
      const { path } = await this.stageOriginal(directory, source.original_hash);
      this.checkBase(bookId, source);
      const base = revisionBase(bookId, source, await this.reproduce(path, source, readChapterText(this.db, bookId)));
      const baseline = await this.reproduce(path, target);
      const chapters = publishedChapters(baseline, baseline.start);
      return await this.publishRevision(baseline, base, admin, baseline.start, chapters, { target, beforeCommit });
    } finally {
      this.uploads--;
      if (directory) await discard(directory);
      this.restoring.delete(bookId);
    }
  }

  async revise(admin: User, bookId: string): Promise<TxtImportPreview> {
    const source = this.versionState(bookId);
    if (!source) throw new ImportError(404, "book not found");
    if (!this.canRevise(source)) throw new ImportError(409, "book has no usable original TXT and import baseline");
    if (this.tasks.size + this.uploads >= MAX_TASKS) throw new ImportError(429, "too many active TXT imports");
    this.uploads++;
    let directory: string | undefined;
    try {
      directory = await mkdtemp(join(tmpdir(), "pbs-txt-import-"));
      const { path, size } = await this.stageOriginal(directory, source.original_hash);
      this.checkBase(bookId, source);
      const current = readChapterText(this.db, bookId);
      const baseline = await this.reproduce(path, source, current);
      this.checkBase(bookId, source);
      const { settings, parsed, start, cleanup } = baseline;
      const task: Task = {
        id: randomUUID(), owner: admin.id, directory, path, filename: source.original_name,
        size, sha256: source.original_hash, revision: 1, updatedAt: new Date().toISOString(), settings, parsed, cleanup,
        traceOrdinal: start, startOrdinal: start, updating: false, trials: 0,
        base: revisionBase(bookId, source, baseline),
      };
      recordAudit(this.db, {
        actor_id: admin.id, actor_username: admin.username, action: "admin.import.revise",
        target: bookId, outcome: "success", detail: `base_version=${source.content_version}`,
      });
      const preview = this.preview(task, start);
      this.tasks.set(task.id, task);
      this.expireLater(task);
      return preview;
    } catch (error) {
      if (directory) await discard(directory);
      throw error;
    } finally {
      this.uploads--;
    }
  }

  async upload(req: IncomingMessage, url: URL, admin: User) {
    const filename = importFilename(req, url, 'TXT');
    if (this.tasks.size + this.uploads >= MAX_TASKS) throw new ImportError(429, "too many active TXT imports");
    this.uploads++;
    let directory: string | undefined;
    try {
      directory = await mkdtemp(join(tmpdir(), "pbs-txt-import-"));
      const path = join(directory, "source.txt");
      const source = await stageImport(req, path, 'TXT');
      const settings: PreviewSettings = { encoding: "auto", chapter_rule: "auto", cleanup_rules: [] };
      const parsed = await this.parse(path, settings);
      const task: Task = {
        ...source, id: randomUUID(), owner: admin.id, directory, path, filename,
        revision: 1, updatedAt: new Date().toISOString(), settings, parsed, cleanup: null,
        traceOrdinal: 1, startOrdinal: 1, updating: false, trials: 0,
      };
      recordAudit(this.db, {
        actor_id: admin.id, actor_username: admin.username, action: "admin.import.upload",
        target: task.id, outcome: "success", detail: `bytes=${task.size}`,
      });
      const preview = this.preview(task, 1);
      this.tasks.set(task.id, task);
      this.expireLater(task);
      return preview;
    } catch (error) {
      if (directory) await discard(directory);
      throw error;
    } finally {
      this.uploads--;
    }
  }

  async get(admin: User, id: string, chapter: string | null, rule?: string | null) {
    const task = this.task(admin, id);
    const ordinal = chapterOrdinal(chapter === null ? task.startOrdinal : Number(chapter));
    const preview = this.preview(task, ordinal);
    const ruleIndex = rule == null ? null : Number(rule);
    const rules = task.settings.cleanup_rules;
    if (ruleIndex !== null && (!Number.isSafeInteger(ruleIndex) || ruleIndex < 1 || ruleIndex > rules.length)) {
      throw new ImportError(400, "invalid cleanup rule index");
    }
    const original = task.parsed.chapters[ordinal - 1];
    if (original && preview.sample && (ruleIndex !== null || (task.cleanup?.error === null && ordinal !== task.traceOrdinal))) {
      if (this.trials >= MAX_TASKS) throw new ImportError(429, "too many active cleanup trials");
      this.trials++;
      task.trials++;
      try {
        let result: CleanupTrial;
        try {
          result = await workInThread<CleanupTrial>({
            action: "trial", chapter: original, rules: ruleIndex === null ? rules : rules.slice(0, ruleIndex),
            chapterCount: task.parsed.chapters.length,
          });
        } catch (error) {
          if (!(error instanceof ImportError)) throw error;
          result = { error: error.message, trace: [], sample: null };
        }
        if (ruleIndex === null && result.error) throw new ImportError(422, result.error);
        preview.sample.cleanup_trace = result.trace;
        if (ruleIndex !== null) {
          preview.sample.trial = { rule_index: ruleIndex, error: result.error, sample: result.sample };
        }
      } finally {
        this.trials--;
        task.trials--;
        if (this.tasks.has(id)) this.expireLater(task);
      }
    }
    return preview;
  }

  async update(admin: User, id: string, body: Record<string, unknown>) {
    const task = this.task(admin, id);
    if (task.confirmation || task.updating) throw new ImportError(409, "import is busy");
    const settings = settingsFrom(body, task.settings);
    const requested = body.chapter === undefined ? null : chapterOrdinal(body.chapter);
    task.updating = true;
    task.updatedAt = new Date().toISOString();
    try {
      const parsed = sameParsing(settings, task.settings) ? task.parsed : await this.parse(task.path, settings);
      const startOrdinal = task.base && parsed.source_spans.length
        ? chapterAtLine(parsed.source_spans, task.base.spans[0].start) : 1;
      const ordinal = requested !== null && requested <= parsed.chapters.length ? requested : startOrdinal;
      const cleanup = await this.clean(parsed, settings, ordinal);
      const revision = task.revision + 1;
      recordAudit(this.db, {
        actor_id: admin.id, actor_username: admin.username, action: "admin.import.preview",
        target: id, outcome: "success", detail: `revision=${revision}`,
      });
      Object.assign(task, { parsed, settings, cleanup, traceOrdinal: ordinal, startOrdinal, revision });
      return this.preview(task, ordinal);
    } finally {
      task.updating = false;
      this.expireLater(task);
    }
  }

  async confirm(admin: User, id: string, body: Record<string, unknown>) {
    const receipt = this.db.prepare(`SELECT r.book_id AS id, r.title, r.enabled, r.start_ordinal, r.version,
      NULLIF(s.preview_revision, 0) AS preview_revision
      FROM txt_import_receipts r LEFT JOIN txt_import_rule_sets s ON s.book_id = r.book_id AND s.version = r.version
      WHERE r.id = ? AND r.owner_id = ?`).get(id, admin.id) as
      (Omit<BookReceipt, "enabled" | "version"> & { enabled: number; preview_revision: number | null; version: number }) | undefined;
    if (receipt) {
      const { preview_revision, enabled, version, ...book } = receipt;
      if (preview_revision !== null && body.revision !== preview_revision) throw new ImportError(409, "import preview revision changed");
      return { created: false, book: { ...book, enabled: enabled === 1, ...(version > 1 ? { version } : {}) } };
    }
    const task = this.task(admin, id);
    if (task.updating || body.revision !== task.revision) throw new ImportError(409, "import preview revision changed");
    if (task.confirmation) return { created: false, book: await task.confirmation };
    if (task.parsed.error || task.cleanup?.error) throw new ImportError(422, "import preview is invalid");
    task.updatedAt = new Date().toISOString();
    task.confirmation = this.publish(task, admin, body);
    try {
      const book = await task.confirmation;
      await this.removeTask(task);
      return { created: !task.base, book };
    } catch (error) {
      if (error instanceof StaleRevision) await this.removeTask(task);
      throw error;
    } finally {
      task.confirmation = undefined;
      if (this.tasks.has(id)) this.expireLater(task);
    }
  }

  async discard(admin: User, id: string): Promise<void> {
    const task = this.task(admin, id);
    if (task.updating || task.confirmation || task.trials) throw new ImportError(409, "import is busy");
    await this.removeTask(task);
  }

  async discardBookDrafts(bookId: string): Promise<void> {
    const drafts = [...this.tasks.values()].filter(({ base }) => base?.bookId === bookId);
    await Promise.all(drafts.map((draft) => this.removeTask(draft)));
  }

  async close() {
    const tasks = [...this.tasks.values()];
    this.tasks.clear();
    await Promise.all(tasks.map((task) => {
      clearTimeout(task.expiry);
      return discard(task.directory);
    }));
  }

  private task(admin: User, id: string): Task {
    const task = this.tasks.get(id);
    if (!task || task.owner !== admin.id) throw new ImportError(404, "import not found");
    return task;
  }

  private async removeTask(task: Task): Promise<void> {
    this.tasks.delete(task.id);
    clearTimeout(task.expiry);
    await discard(task.directory);
  }

  private expireLater(task: Task): void {
    task.updatedAt = new Date().toISOString();
    clearTimeout(task.expiry);
    task.expiry = setTimeout(() => {
      if (task.updating || task.confirmation || task.trials) return;
      void this.removeTask(task);
    }, TTL_MS).unref();
  }

  private versionState(bookId: string): VersionState | undefined {
    return this.db.prepare(`SELECT b.content_version, b.content_hash, b.chapter_rule,
      COALESCE(s.created_at, b.created_at) AS created_at,
      (SELECT COUNT(*) FROM chapters c WHERE c.book_id = b.id) AS chapter_count,
      f.original_name, f.original_hash, f.epub_hash, f.content_hash AS file_content_hash,
      s.source_hash, s.encoding, s.chapter_rule_json, s.cleanup_rules_json, s.start_ordinal AS rule_start_ordinal, s.restored_from,
      (SELECT r.start_ordinal FROM txt_import_receipts r WHERE r.book_id = b.id AND r.version = 1
        ORDER BY r.rowid LIMIT 1) AS legacy_start_ordinal
      FROM books b LEFT JOIN reading_files f ON f.book_id = b.id
      LEFT JOIN txt_import_rule_sets s ON s.book_id = b.id AND s.version = b.content_version
      WHERE b.id = ?`).get(bookId) as VersionState | undefined;
  }

  private historicalVersions(bookId: string, current: number, version?: number): HistoricalVersion[] {
    return this.db.prepare(`SELECT v.version, v.content_hash, v.created_at, v.chapter_count, v.original_hash, v.epub_hash,
      s.source_hash, s.encoding, s.chapter_rule_json, s.cleanup_rules_json, s.start_ordinal AS rule_start_ordinal, s.restored_from
      FROM txt_book_versions v LEFT JOIN txt_import_rule_sets s ON s.book_id = v.book_id AND s.version = v.version
      WHERE v.book_id = ? AND v.version < ? ${version === undefined ? '' : 'AND v.version = ?'} ORDER BY v.version DESC`)
      .all(bookId, current, ...(version === undefined ? [] : [version])) as HistoricalVersion[];
  }

  private readableHash(state: VersionState): string | null {
    return state.file_content_hash === state.content_hash && state.epub_hash && hasReadingFile(this.dbPath, state.epub_hash)
      ? state.epub_hash : null;
  }

  private hasRestoreRules(source: RevisionSource, target: HistoricalVersion): boolean {
    if (target.original_hash !== source.original_hash || target.source_hash !== target.original_hash) return false;
    try {
      storedSettings(target);
      return true;
    } catch (error) {
      if (error instanceof ImportError) return false;
      throw error;
    }
  }

  private async stageOriginal(directory: string, hash: string): Promise<{ path: string; size: number }> {
    const bytes = hasReadingFile(this.dbPath, hash, MAX_BYTES)
      ? await readReadingFile(this.dbPath, hash).catch(() => null) : null;
    if (!bytes?.length || bytes.length > MAX_BYTES || createHash("sha256").update(bytes).digest("hex") !== hash) {
      throw new ImportError(409, "stored original TXT is missing or damaged");
    }
    const path = join(directory, "source.txt");
    await writeFile(path, bytes, { flag: "wx", mode: 0o600 });
    return { path, size: bytes.length };
  }

  private canRevise(state: VersionState): state is RevisionSource {
    return Boolean(state.original_name && /\.txt$/iu.test(state.original_name) && state.original_hash && state.epub_hash
      && state.file_content_hash === state.content_hash
      && (state.source_hash !== null ? state.source_hash === state.original_hash
        : state.content_version === 1 && state.chapter_rule && state.legacy_start_ordinal != null)
      && hasReadingFile(this.dbPath, state.original_hash, MAX_BYTES)
      && hasReadingFile(this.dbPath, state.epub_hash));
  }

  private checkBase(bookId: string, source: RevisionSource): void {
    const current = this.versionState(bookId);
    if (!current || current.content_version !== source.content_version || current.content_hash !== source.content_hash
      || current.file_content_hash !== source.file_content_hash || current.original_name !== source.original_name
      || current.original_hash !== source.original_hash || current.epub_hash !== source.epub_hash
      || current.source_hash !== source.source_hash || current.encoding !== source.encoding
      || current.chapter_rule_json !== source.chapter_rule_json || current.cleanup_rules_json !== source.cleanup_rules_json
      || current.rule_start_ordinal !== source.rule_start_ordinal
      || (source.source_hash === null && (current.chapter_rule !== source.chapter_rule
        || current.legacy_start_ordinal !== source.legacy_start_ordinal))) {
      throw new StaleRevision();
    }
  }

  private async reproduce(path: string, state: VersionRules, current?: ReturnType<typeof readChapterText>): Promise<RuleSnapshot> {
    const { settings, start } = storedSettings(state);
    const candidates = [settings];
    if (state.source_hash === null) {
      // Legacy receipts omitted encoding and stored custom patterns as plain text.
      candidates.push({ ...settings, encoding: "gb18030" });
      if (typeof settings.chapter_rule === "string") {
        const chapter_rule = { pattern: settings.chapter_rule };
        candidates.push({ ...settings, chapter_rule }, { ...settings, chapter_rule, encoding: "gb18030" });
      }
    }
    for (const candidate of candidates) {
      const parsed = await this.parse(path, candidate);
      if (parsed.error || parsed.chapters.length !== start - 1 + state.chapter_count) continue;
      const cleanup = await this.clean(parsed, candidate, start);
      if (cleanup?.error) continue;
      const chapters = cleanup?.chapters ?? parsed.chapters;
      if (chapters.length === parsed.chapters.length && (!current || sameChapterText(chapters.slice(start - 1), current))) {
        return { parsed, cleanup, settings: { ...candidate, encoding: parsed.detected_encoding! }, start };
      }
    }
    throw new ImportError(409, `stored TXT and rules cannot reproduce the ${current ? "current" : "historical"} chapters`);
  }

  private async clean(parsed: ParsedImport, settings: PreviewSettings, ordinal: number): Promise<CleanupResult | null> {
    if (parsed.error || !settings.cleanup_rules.length) return null;
    try {
      return await workInThread<CleanupResult>({
        action: "cleanup", chapters: parsed.chapters, rules: settings.cleanup_rules, traceOrdinal: ordinal,
      });
    } catch (error) {
      if (!(error instanceof ImportError)) throw error;
      return failedCleanup(error.message);
    }
  }

  private async parse(path: string, settings: PreviewSettings): Promise<ParsedImport> {
    try { return await workInThread<ParsedImport>({ action: "parse", path, settings }); }
    catch (error) {
      if (error instanceof ImportError) return { chapters: [], source_spans: [], detected_encoding: null, suggested_author: null, error: error.message };
      throw error;
    }
  }

  private preview(task: Task, ordinal: number) {
    const { chapters: originals, detected_encoding, suggested_author, error: parse_error } = task.parsed;
    const cleanup_error = task.cleanup?.error ?? null;
    const error = parse_error ?? cleanup_error;
    const chapters = task.cleanup?.chapters ?? originals;
    const original = originals[ordinal - 1];
    const selected = chapters[ordinal - 1];
    if (!selected && !parse_error) throw new ImportError(404, "preview chapter not found");
    const duplicateBookIds = this.db.prepare("SELECT book_id FROM reading_files WHERE original_hash = ? ORDER BY book_id")
      .all(task.sha256).map((row) => String(row.book_id));
    const text = selected ? textSample(selected.text, SAMPLE_LENGTH) : "";
    const original_text = original ? textSample(original.text, SAMPLE_LENGTH) : "";
    return {
      id: task.id, filename: task.filename, size_bytes: task.size, sha256: task.sha256,
      ...(task.base ? { book_id: task.base.bookId, base_version: task.base.source.content_version, start_ordinal: task.startOrdinal } : {}),
      duplicate_book_ids: duplicateBookIds, status: error ? "invalid" : "ready", revision: task.revision,
      ...task.settings, detected_encoding, suggested_author, chapter_count: chapters.length,
      chapters: chapters.map(({ ordinal, title, word_count }) => ({ ordinal, title, word_count })),
      sample: selected && original ? {
        ordinal, title: selected.title, text, truncated: text.length < selected.text.length,
        original_title: original.title, original_text, original_truncated: original_text.length < original.text.length,
        cleanup_stats: task.cleanup?.chapter_stats[ordinal - 1] ?? [],
        cleanup_trace: task.traceOrdinal === ordinal ? task.cleanup?.trace ?? [] : [],
        trial: null as ({ rule_index: number } & Pick<CleanupTrial, "error" | "sample">) | null,
      } : null,
      cleanup_stats: task.cleanup?.stats ?? [], parse_error, cleanup_error, error,
    };
  }

  private async publish(task: Task, admin: User, body: Record<string, unknown>): Promise<BookReceipt> {
    if ("chapters" in body || "cleanup_rules" in body) throw new ImportError(400, "confirm uses the previewed chapters and rules");
    const start = body.start_ordinal === undefined ? task.startOrdinal : chapterOrdinal(body.start_ordinal);
    const chapters = publishedChapters(task, start);
    if (task.base) return this.publishRevision({ ...task, receipt: task }, task.base, admin, start, chapters);
    let input;
    try {
      input = parseBookInput({
        ...body, title: body.title === undefined ? task.filename.slice(0, -4) : body.title,
        chapter_rule: rawChapterRule(task.settings.chapter_rule),
        enabled: body.enabled === undefined ? false : body.enabled,
      }, false);
      if (!input.title) throw new AdminInputError("title is required");
    } catch (error) {
      if (error instanceof AdminInputError) throw new ImportError(400, error.message);
      throw error;
    }
    const id = `book-${randomUUID()}`;
    const now = new Date().toISOString();
    const version = { id, title: input.title, author: input.author ?? '', language: input.language ?? 'zh-CN', updatedAt: now };
    const epub = await workInThread<Uint8Array>({ action: "epub", book: version, chapters });
    const originalHash = await saveReadingFile(this.dbPath, await readFile(task.path));
    if (originalHash !== task.sha256) throw new Error("staged TXT hash changed");
    const epubHash = await saveReadingFile(this.dbPath, epub);
    const book = createBook(this.db, { ...input, chapters: chapters.map(({ title, text }) => ({ title, text })) }, {
      id, now, onCreate: (created) => {
        if (!hasReadingFiles(this.dbPath, originalHash, epubHash)) throw new ImportError(409, 'reading files changed; retry confirmation');
        this.db.prepare(`INSERT INTO reading_files (book_id, original_hash, epub_hash, original_name, content_hash)
          VALUES (?, ?, ?, ?, ?)`).run(id, originalHash, epubHash, task.filename, created.contentHash);
        this.writeReceipt(task, id, created.title, created.enabled, start, 1);
        this.onNewBook?.(id, admin.id);
        this.writeRuleSet(id, 1, task.revision, originalHash, task.settings, task.parsed.detected_encoding, start, now);
        recordAudit(this.db, {
          actor_id: admin.id, actor_username: admin.username, action: "admin.import.confirm",
          target: id, outcome: "success", detail: `chapters=${chapters.length}`,
        });
      },
    });
    return { id: book.id, title: book.title, enabled: book.enabled, start_ordinal: start };
  }

  private async publishRevision(
    publication: Pick<Task, "settings" | "parsed"> & { receipt?: Pick<Task, "id" | "owner" | "revision"> },
    base: RevisionBase, admin: User, start: number, chapters: ParsedChapter[], restore?: Restore,
  ): Promise<BookReceipt> {
    const { bookId, source } = base;
    const checkBase = () => {
      this.checkBase(bookId, source);
      if (restore && !isDeepStrictEqual(
        this.historicalVersions(bookId, source.content_version, restore.target.version)[0], restore.target,
      )) throw new ImportError(409, "historical book version changed");
    };
    checkBase();
    const book = getAdminBook(this.db, bookId)!;
    // Keep the prepared restore artifact stable across retries from the same
    // book state, including retries where the commit hook rejected publication.
    const epubBook = {
      id: bookId, title: book.title, author: book.author, language: book.language,
      updatedAt: restore ? book.updatedAt : new Date().toISOString(),
    };
    const historical = restore ? { path: readingFilePath(this.dbPath, restore.target.epub_hash), hash: restore.target.epub_hash } : undefined;
    const [epub, previousFileIntact, originalIntact] = await Promise.all([
      workInThread<EpubResult>({ action: "epub", book: epubBook, chapters, historical }),
      verifyReadingFile(this.dbPath, source.epub_hash),
      verifyReadingFile(this.dbPath, source.original_hash),
    ]);
    if (!previousFileIntact) throw new ImportError(409, "current EPUB is missing or damaged");
    if (!originalIntact) throw new ImportError(409, "stored original TXT is missing or damaged");
    if ("error" in epub) throw new ImportError(409, epub.error);
    checkBase();
    const epubHash = await saveReadingFile(this.dbPath, epub);
    const spans = publication.parsed.source_spans.slice(start - 1);
    const version = source.content_version + 1;
    const chapterRule = rawChapterRule(publication.settings.chapter_rule);

    // Files are durable before the transaction exposes them. Reauthorize before
    // the transaction so the hook can use the database without a write lock.
    restore?.beforeCommit?.();
    return withImmediateTransaction(this.db, () => {
      checkBase();
      if (!hasReadingFiles(this.dbPath, source.original_hash, epubHash)) throw new ImportError(409, 'reading files changed; retry confirmation');
      const current = getAdminBook(this.db, bookId)!;
      if (book.title !== current.title || book.author !== current.author || book.language !== current.language) {
        throw new ImportError(409, "book metadata changed during publication; retry confirmation");
      }
      const now = new Date().toISOString();
      const previousChapters = readChapterText(this.db, bookId);
      const contentChanged = !sameChapterText(chapters, previousChapters);
      const contentHash = contentChanged ? bookContentHash({ ...current, chapterRule,
        chapters: chapters.map(({ title, text }) => ({ title, text })),
      }, { bookId, version }) : source.content_hash;
      const written = this.db.prepare(`UPDATE books SET content_version = ?, content_hash = ?, chapter_rule = ?, updated_at = ?
        WHERE id = ? AND content_version = ? AND content_hash = ?`)
        .run(version, contentHash, chapterRule, now, bookId, source.content_version, source.content_hash);
      if (written.changes !== 1) throw new StaleRevision();

      this.archiveVersion(bookId, source, previousChapters.length);
      if (contentChanged) replaceBookChapters(this.db, bookId, chapters);
      this.db.prepare("UPDATE reading_files SET epub_hash = ?, content_hash = ? WHERE book_id = ?")
        .run(epubHash, contentHash, bookId);
      this.migrateProgress(bookId, base.spans, previousChapters, spans, chapters);
      if (base.legacy) {
        const { settings, encoding, start: oldStart } = base.legacy;
        // Zero denotes a legacy receipt whose preview revision was never stored.
        this.writeRuleSet(bookId, source.content_version, 0, source.original_hash, settings, encoding, oldStart, source.created_at);
      }
      const restoredFrom = restore?.target.version ?? null;
      const { receipt, settings, parsed } = publication;
      this.writeRuleSet(bookId, version, receipt?.revision ?? 0, source.original_hash, settings, parsed.detected_encoding, start, now, restoredFrom);
      if (receipt) this.writeReceipt(receipt, bookId, current.title, current.enabled, start, version);
      recordAudit(this.db, {
        actor_id: admin.id, actor_username: admin.username,
        action: restore ? "admin.import.restore_version" : "admin.import.publish_revision",
        target: bookId, outcome: "success",
        detail: `version=${version} chapters=${chapters.length}${restore ? ` source_version=${restoredFrom}` : ""}`,
      });
      return { id: bookId, title: current.title, enabled: current.enabled, start_ordinal: start, version };
    });
  }

  private archiveVersion(bookId: string, source: RevisionSource, chapterCount: number): void {
    const jobs = this.db.prepare("SELECT * FROM analysis_jobs WHERE book_id = ? AND content_hash = ?").all(bookId, source.content_hash);
    const ready = jobs.some((job) => job.status === "ready");
    const characters = ready ? this.db.prepare("SELECT * FROM analysis_characters WHERE book_id = ?").all(bookId) : [];
    const segments = ready ? this.db.prepare("SELECT * FROM analysis_segments WHERE book_id = ?").all(bookId) : [];
    const analysis = jobs.length ? JSON.stringify({ jobs, characters, segments }) : null;
    this.db.prepare(`INSERT INTO txt_book_versions
      (book_id, version, content_hash, original_hash, epub_hash, chapter_count, created_at, analysis_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(bookId, source.content_version, source.content_hash, source.original_hash, source.epub_hash, chapterCount, source.created_at, analysis);
  }

  private migrateProgress(
    bookId: string, previousSpans: SourceSpan[], previousChapters: ReturnType<typeof readChapterText>,
    spans: SourceSpan[], chapters: ParsedChapter[],
  ): void {
    const progress = this.db.prepare("SELECT user_id, chapter FROM user_progress WHERE book_id = ?").all(bookId);
    const retain = this.db.prepare("UPDATE user_progress SET revision = revision + 1 WHERE user_id = ? AND book_id = ?");
    const reset = this.db.prepare(`UPDATE user_progress SET chapter = ?, position = 0, cfi = NULL, revision = revision + 1
      WHERE user_id = ? AND book_id = ?`);
    for (const row of progress) {
      const ordinal = Number(row.chapter);
      const previousSpan = previousSpans[ordinal - 1];
      const previousChapter = previousChapters[ordinal - 1];
      const target = previousSpan ? chapterAtLine(spans, previousSpan.start) : ordinal < 1 ? 1 : chapters.length;
      const chapter = chapters[target - 1];
      if (ordinal === target && previousSpan?.start === spans[target - 1].start
        && previousChapter && previousChapter.title === chapter.title && previousChapter.text === chapter.text) {
        retain.run(row.user_id, bookId);
      } else {
        reset.run(target, row.user_id, bookId);
      }
    }
  }

  private writeReceipt(task: Pick<Task, "id" | "owner">, bookId: string, title: string, enabled: boolean, start: number, version: number): void {
    this.db.prepare(`INSERT INTO txt_import_receipts (id, owner_id, book_id, title, enabled, start_ordinal, version)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(task.id, task.owner, bookId, title, enabled ? 1 : 0, start, version);
  }

  private writeRuleSet(
    bookId: string, version: number, revision: number, sourceHash: string, settings: PreviewSettings,
    encoding: ParsedImport["detected_encoding"], start: number, now: string, restoredFrom: number | null = null,
  ): void {
    this.db.prepare(`INSERT INTO txt_import_rule_sets
      (book_id, version, preview_revision, source_hash, encoding, chapter_rule_json, cleanup_rules_json, start_ordinal, created_at, restored_from)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(bookId, version, revision, sourceHash, encoding, JSON.stringify(settings.chapter_rule),
        JSON.stringify(settings.cleanup_rules), start, now, restoredFrom);
  }
}

export type TxtImportPreview = Awaited<ReturnType<TxtImports["get"]>>;
