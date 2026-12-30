import { AnalysisInventory, type AnalysisWindow } from './analysis-inventory.ts';
import { analyzeChapter as analyzeFresh, type AiChapterResult } from './ai-provider.ts';
import { randomUUID } from 'node:crypto';
import { nextModel, type ModelEntry } from './model-pool.ts';
import type { DatabaseSync } from 'node:sqlite';
import { withImmediateTransaction } from '../db.ts';
import { deferAiAccount, getChapterResponseTimeoutMs, readingInputs, type AiChunkCandidate, type AiConnection } from './ai-provider.ts';
import { recordAnalysisUsage } from './ai-usage.ts';
import { ReadingJobs } from './reading-jobs.ts';
import { checkRoleNames, distinctAliases, nameKey, roleEdit, roleState, type RoleMerge, type RoleState } from './role-edits.ts';
import {
  matchesReadingInput, parseReading, readLegacyReadingCheckpoint, readReadingCheckpoint, readVerifiedHints, readingHintRows,
  readingSourceDigest, readingStructureVersion,
  saveReadingCheckpoint, saveReadingHint, withReadingHeading, type BookVersion, type ReadingChapter,
  type ReadingChunk, type ReadingInput,
} from './reading-hints.ts';
import {
  activeJob, AiJobError, assertNoActiveJob, assertRequestModel, competingJob, requestModel, leaseDuration,
  maxRetries, modelPollInterval, requestFailure, sameModel, transitions, initRetryHistory, retryHistory, rememberFailure,
} from './ai-job-runtime.ts';

export { AiJobError } from './ai-job-runtime.ts';

export type { AiConnection } from './ai-provider.ts';
export type AiSelection = { accountId: string; modelId: string; configId: string };
export interface AiJobSettings {
  getModels?(): ModelEntry[];
  getDefault(): { account_id: string; model_id: string } | null;
  resolveModel(accountId: string, modelId: string): (AiConnection & {
    structured: boolean; connectionKey: string;
  }) | null;
  /** Disclosure policy: external accounts need a per-book grant. */
  checkBookAccess?(bookId: string, accountId: string): boolean;
}

export type AiUsage = { input_tokens?: number; output_tokens?: number; total_tokens?: number; calls?: number };
export type AiSpan = { start: number; end: number; quote: string };
export type AiChapter = { id: string; ordinal: number; title: string; text: string };
export type AiChapterCandidate = {
  characters: Array<{
    name: string;
    aliases?: string[];
    gender?: string | null;
    age?: string | number | null;
    personality?: string[] | string | null;
    confidence?: number | null;
    evidence?: AiSpan[];
  }>;
  dialogue: Array<{ start: number; end: number; character_name: string | null; quote?: string }>;
  usage?: AiUsage;
  reading?: ReadingChunk[];
};

export type AiChapterInput = {
  model: AiConnection;
  chapter: AiChapter;
  signal: AbortSignal;
  resolveRequestModel: () => AiConnection;
  beforeRequest: (connection?: AiConnection) => void;
  getRetryCount: () => number;
  onUsage: (usage: AiUsage) => void;
  deferIfThrottled: true;
  minStartIntervalMs?: number;
  checkpoint: {
    get: (index: number, input?: ReadingInput) => AiChunkCandidate | undefined;
    save: (index: number, candidate: AiChunkCandidate, usage: AiUsage) => void;
  };
};

export type AiJobOptions = {
  analysisWindow?: (bookId:string) => AnalysisWindow | null;
  autoStart?: boolean;
  analyzeChapter: (input: AiChapterInput) => Promise<AiChapterCandidate>;
  beforeChapterVisible?: (bookId: string, jobId: string, chapterId: string) => void;
  onChapterAnalyzed?: (bookId: string) => void;
  /** Persist the derived work alongside its input. Dispatch only after commit. */
  onAnalysisComplete?: (bookId: string, jobId: string) => void;
  /** Apply the live budget to the selected account/model before every request. */
  checkQuota?: (selection: AiSelection) => void;
  minStartIntervalMs?: number;
  retryBaseDelayMs?: number;
};

export type AiJobStatus = 'queued' | 'running' | 'paused' | 'waiting_quota' | 'ready' | 'failed' | 'canceled';
export type AiJobAction = 'pause' | 'resume' | 'cancel' | 'retry';

export type AiJob = {
  id: string;
  bookId: string;
  contentHash: string;
  contentVersion: number;
  /** Last request's account and model, initialized from the default at enqueue. */
  accountId: string;
  modelId: string;
  status: AiJobStatus;
  error: string | null;
  retryAt: string | null;
  /** Automatic retries scheduled for the first unfinished segment across model changes. */
  retryCount: number;
  maxRetry: number;
  /** Response timeout applied when a request starts at this retry count. */
  chapterResponseTimeoutMs: number;
  requestedBy: string;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
  totalChapters: number;
  completedChapters: number;
  current: boolean;
};

type JobRow = {
  id: string; book_id: string; content_hash: string; content_version: number;
  account_id: string; model_id: string; config_id: string; status: AiJobStatus; error: string | null;
  retry_at: string | null; requested_by: string; created_at: string; updated_at: string; finished_at: string | null;
  automatic: number; chapter_count: number; completed: number; is_current: number; owner: string | null; retry_count: number; retry_history: string;
};
type ChapterRow = { chapter_id: string; ordinal: number; candidate_json: string | null };
export type AiEvidence = AiSpan & { chapterId: string; paragraphIndex: number; endParagraphIndex: number };
export type AiCharacter = {
  id: string;
  name: string;
  aliases: string[];
  gender: string | null;
  age: string | number | null;
  personality: string[];
  confidence: number | null;
  evidence: AiEvidence[];
};
export type AiDialogue = AiEvidence & { characterId: string | null };
export type AiCandidate = { characters: AiCharacter[]; dialogue: AiDialogue[] };
export type AiCastAnalysis = {
  id: string; completedChapterIds: string[]; read: () => AiCandidate;
  roleSource?: { jobId: string; baseRevisionId: string | null };
};
type RoleRow = { analysis_id: string; completed: number; state_json: string };
type StoredChapter = {
  characters: Array<Omit<AiCharacter, 'id'>>;
  dialogue: Array<AiEvidence & { speaker: string | null }>;
};
export type AiRevision = AiCandidate & {
  id: string; baseRevisionId: string | null; userId: string; createdAt: string;
  published: boolean; note: string | null;
};
type RevisionRow = {
  id: string; parent_id: string | null; user_id: string; created_at: string;
  published: number; note: string | null; result_json: string;
};

const jobSelect = `SELECT j.*,
  (SELECT count(*) FROM ai_analysis_chapters c WHERE c.job_id = j.id AND c.candidate_json IS NOT NULL) AS completed,
  EXISTS(SELECT 1 FROM books b WHERE b.id = j.book_id
    AND b.content_hash = j.content_hash AND b.content_version = j.content_version) AS is_current
  FROM ai_analysis_jobs j`;

function publicJob(row: JobRow): AiJob {
  return {
    id: row.id, bookId: row.book_id, contentHash: row.content_hash, contentVersion: row.content_version,
    accountId: row.account_id, modelId: row.model_id, status: row.status, error: row.error, retryAt: row.retry_at,
    requestedBy: row.requested_by, createdAt: row.created_at, updatedAt: row.updated_at, finishedAt: row.finished_at,
    totalChapters: row.chapter_count, completedChapters: row.completed, current: row.is_current === 1,
    retryCount: row.retry_count, maxRetry: maxRetries, chapterResponseTimeoutMs: getChapterResponseTimeoutMs(row.retry_count),
  };
}

function selectionOf(row: JobRow): AiSelection {
  return { accountId: row.account_id, modelId: row.model_id, configId: row.config_id };
}

function revisionMetadata(row: Omit<RevisionRow, 'result_json'>) {
  return {
    id: row.id, baseRevisionId: row.parent_id, userId: row.user_id, createdAt: row.created_at,
    published: row.published === 1, note: row.note,
  };
}

function revisionOf(row: RevisionRow): AiRevision {
  return { ...JSON.parse(row.result_json) as AiCandidate, ...revisionMetadata(row) };
}

export class AiJobs {
  readonly readingJobs: ReadingJobs;
  private readonly db: DatabaseSync;
  private readonly settings: AiJobSettings;
  private readonly options: AiJobOptions;
  readonly inventory: AnalysisInventory;
  private readonly owner = randomUUID();
  onRoleMerge?: (merge: RoleMerge) => void;
  private readonly adminResults = new Map<string, { version: string; result: AiCandidate; chapters: { chapterId: string; ordinal: number; title: string }[] }>();
  private timer?: ReturnType<typeof setTimeout>;
  private controller?: AbortController;
  private activeId?: string;
  private activeBookId?: string;
  private started = false;
  private closed = false;

  constructor(db: DatabaseSync, settings: AiJobSettings, options: AiJobOptions) {
    this.db = db;
    this.settings = settings;
    this.options = options;
    db.exec(`
      CREATE TABLE IF NOT EXISTS ai_analysis_jobs (
        id TEXT PRIMARY KEY, book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
        content_hash TEXT NOT NULL, content_version INTEGER NOT NULL,
        account_id TEXT NOT NULL, model_id TEXT NOT NULL, config_id TEXT NOT NULL,
        status TEXT NOT NULL, error TEXT, retry_at TEXT, requested_by TEXT NOT NULL,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, finished_at TEXT,
        chapter_count INTEGER NOT NULL, owner TEXT, lease_until INTEGER, retry_count INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS ai_analysis_jobs_book_idx ON ai_analysis_jobs(book_id, created_at);
      CREATE UNIQUE INDEX IF NOT EXISTS ai_analysis_jobs_active_book_idx
        ON ai_analysis_jobs(book_id, content_hash, content_version)
        WHERE status IN ('queued', 'running', 'paused', 'waiting_quota');
      CREATE TABLE IF NOT EXISTS ai_analysis_chapters (
        job_id TEXT NOT NULL REFERENCES ai_analysis_jobs(id) ON DELETE CASCADE,
        chapter_id TEXT NOT NULL, ordinal INTEGER NOT NULL, content_hash TEXT NOT NULL,
        candidate_json TEXT, completed_sequence INTEGER, PRIMARY KEY (job_id, chapter_id), UNIQUE (job_id, ordinal)
      );
      CREATE INDEX IF NOT EXISTS ai_analysis_chapters_pending_idx ON ai_analysis_chapters(job_id, ordinal)
        WHERE candidate_json IS NULL;
      CREATE TABLE IF NOT EXISTS ai_analysis_chunks (
        job_id TEXT NOT NULL, chapter_id TEXT NOT NULL, chunk_index INTEGER NOT NULL, candidate_json TEXT NOT NULL,
        input_digest TEXT, structure_version INTEGER,
        PRIMARY KEY (job_id, chapter_id, chunk_index),
        FOREIGN KEY (job_id, chapter_id) REFERENCES ai_analysis_chapters(job_id, chapter_id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS ai_analysis_revisions (
        id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES ai_analysis_jobs(id) ON DELETE CASCADE,
        parent_id TEXT REFERENCES ai_analysis_revisions(id), user_id TEXT NOT NULL, created_at TEXT NOT NULL,
        published INTEGER NOT NULL, note TEXT, result_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ai_analysis_revisions_job_idx ON ai_analysis_revisions(job_id);
      CREATE TABLE IF NOT EXISTS ai_role_revisions (
        revision_id TEXT PRIMARY KEY REFERENCES ai_analysis_revisions(id) ON DELETE CASCADE,
        analysis_id TEXT NOT NULL, completed INTEGER NOT NULL, state_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ai_analysis_publications (
        book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE, content_hash TEXT NOT NULL,
        content_version INTEGER NOT NULL, revision_id TEXT NOT NULL REFERENCES ai_analysis_revisions(id) ON DELETE CASCADE,
        PRIMARY KEY (book_id, content_hash, content_version)
      );
      CREATE TABLE IF NOT EXISTS ai_analysis_usage (
        id INTEGER PRIMARY KEY, job_id TEXT NOT NULL, chapter_id TEXT NOT NULL,
        account_id TEXT NOT NULL, model_id TEXT NOT NULL, at TEXT NOT NULL,
        input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL, total_tokens INTEGER NOT NULL, calls INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ai_analysis_usage_account_at_idx ON ai_analysis_usage(account_id, at);
      CREATE TABLE IF NOT EXISTS ai_analysis_deferred (
        book_id TEXT PRIMARY KEY REFERENCES books(id) ON DELETE CASCADE,
        content_version INTEGER NOT NULL, content_hash TEXT NOT NULL, requested_by TEXT NOT NULL
      );
    `);
    withImmediateTransaction(db, () => {
      initRetryHistory(db, 'ai_analysis_jobs');
      if (!db.prepare(`SELECT 1 FROM pragma_table_info('ai_analysis_jobs') WHERE name = 'retry_count'`).get()) {
        db.exec('ALTER TABLE ai_analysis_jobs ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0');
      }
      if (!db.prepare(`SELECT 1 FROM pragma_table_info('ai_analysis_jobs') WHERE name = 'retry_account_id'`).get()) {
        db.exec(`ALTER TABLE ai_analysis_jobs ADD COLUMN retry_account_id TEXT;
          ALTER TABLE ai_analysis_jobs ADD COLUMN retry_model_id TEXT;`);
      }
      if (!db.prepare(`SELECT 1 FROM pragma_table_info('ai_analysis_chapters') WHERE name = 'completed_sequence'`).get()) {
        db.exec(`ALTER TABLE ai_analysis_chapters ADD COLUMN completed_sequence INTEGER;
          UPDATE ai_analysis_chapters SET completed_sequence = ordinal WHERE candidate_json IS NOT NULL;`);
      }
      if (!db.prepare(`SELECT 1 FROM pragma_table_info('ai_analysis_chunks') WHERE name = 'input_digest'`).get()) {
        db.exec('ALTER TABLE ai_analysis_chunks ADD COLUMN input_digest TEXT');
      }
      if (!db.prepare(`SELECT 1 FROM pragma_table_info('ai_analysis_chunks') WHERE name = 'structure_version'`).get()) {
        db.exec('ALTER TABLE ai_analysis_chunks ADD COLUMN structure_version INTEGER');
      }
      db.exec(`CREATE INDEX IF NOT EXISTS ai_analysis_chapters_completion_idx ON ai_analysis_chapters(job_id, completed_sequence)
        WHERE candidate_json IS NOT NULL;
        CREATE TRIGGER IF NOT EXISTS ai_analysis_chapters_record_completion
        AFTER UPDATE OF candidate_json ON ai_analysis_chapters
        WHEN OLD.candidate_json IS NULL AND NEW.candidate_json IS NOT NULL
        BEGIN
          UPDATE ai_analysis_chapters SET completed_sequence = (
            SELECT coalesce(max(completed_sequence), 0) + 1 FROM ai_analysis_chapters
            WHERE job_id = NEW.job_id AND candidate_json IS NOT NULL
          ) WHERE job_id = NEW.job_id AND chapter_id = NEW.chapter_id;
        END;`);
    });
    this.inventory = withImmediateTransaction(db, () => new AnalysisInventory(db, options.analysisWindow));
    this.readingJobs = new ReadingJobs(db, settings, options, (bookId) => this.getCastAnalysis(bookId)?.id ?? null,
      bookId => {
        this.inventory.refresh(bookId);
        this.wake();
      });
    if (options.autoStart !== false) this.startScheduler();
  }

  startScheduler(): void {
    if (this.closed || this.started) return;
    this.started = true;
    this.wake();
    this.readingJobs.startScheduler();
  }

  /** Call after committing changes to the global model selection or its availability. */
  modelSelectionChanged(): void {
    this.wake();
    this.readingJobs.wake();
  }

  list(bookId?: string): AiJob[] {
    const order = 'ORDER BY j.created_at DESC, j.rowid DESC';
    const rows = bookId === undefined ? this.db.prepare(`${jobSelect} ${order}`).all()
      : this.db.prepare(`${jobSelect} WHERE j.book_id = ? ${order}`).all(bookId);
    return (rows as JobRow[]).map(publicJob);
  }

  get(id: string): AiJob | null {
    const row = this.row(id);
    return row ? publicJob(row) : null;
  }

  start(bookId: string, userId: string, analysisBase?: string): AiJob {
    return this.enqueue(bookId, userId, false, undefined, analysisBase)!;
  }

  /** Import completion must succeed even if AI configuration or scheduling is unavailable. */
  enqueueAutomatic(bookId: string, adminId: string): AiJob | null {
    if (this.closed) return null;
    try {
      return this.enqueue(bookId, adminId, true);
    } catch (error) {
      if (!(error instanceof AiJobError)) console.error('AI automatic enqueue failed');
      return null;
    }
  }

  recoverFailedTimeouts(): number {
    const now = Date.now();
    const { changes } = withImmediateTransaction(this.db, () => this.db.prepare(`UPDATE ai_analysis_jobs AS j
      SET status = 'queued', error = NULL, retry_at = NULL, finished_at = NULL, updated_at = ?,
        owner = NULL, lease_until = NULL, retry_count = retry_count + 1, retry_account_id = NULL, retry_model_id = NULL
      WHERE j.status = 'failed' AND j.error = 'timeout' AND j.retry_count < ? AND (j.owner IS NULL OR j.lease_until <= ?)
        AND EXISTS (SELECT 1 FROM books b WHERE b.id = j.book_id AND b.content_hash = j.content_hash
          AND b.content_version = j.content_version)
        AND NOT EXISTS (SELECT 1 FROM ai_analysis_jobs other WHERE other.book_id = j.book_id
          AND other.content_hash = j.content_hash AND other.content_version = j.content_version
          AND (other.rowid > j.rowid OR (other.id <> j.id AND ${activeJob('other')})))
        AND NOT ${competingJob('tts_reading_jobs', 'j')}`)
      .run(new Date(now).toISOString(), maxRetries, now));
    this.wake();
    return Number(changes);
  }

  private enqueue(bookId: string, userId: string, automatic: boolean, expected?: BookVersion, analysisBase?: string): AiJob | null {
    const job = withImmediateTransaction(this.db, () => {
      const book = this.db.prepare('SELECT id AS book_id, content_hash, content_version FROM books WHERE id = ?')
        .get(bookId) as BookVersion | undefined;
      if (!book) throw new AiJobError('book_not_found', 404);
      // Check before returning or promoting a pre-existing automatic inventory job.
      if (analysisBase !== undefined && analysisBase !== `${book.content_version}:${book.content_hash}`) {
        throw new AiJobError('book_changed');
      }
      if (expected && (expected.content_version !== book.content_version || expected.content_hash !== book.content_hash)) return null;
      const existing = this.db.prepare(`${jobSelect} WHERE j.book_id = ? AND j.content_hash = ? AND j.content_version = ?
        AND (? OR j.status IN ('queued', 'running', 'paused', 'waiting_quota'))
        ORDER BY j.status IN ('queued', 'running', 'paused', 'waiting_quota') DESC, j.rowid DESC LIMIT 1`)
        .get(bookId, book.content_hash, book.content_version, Number(automatic)) as JobRow | undefined;
      if (!automatic) {
        const prior = this.inventory.job(bookId);
        if (prior?.automatic && prior.status !== 'canceled' && prior.status !== 'failed' &&
            this.db.prepare('SELECT 1 FROM ai_analysis_chapters WHERE job_id=? AND candidate_json IS NULL').get(prior.id)) {
          assertNoActiveJob(this.db, 'tts_reading_jobs', book);
          this.db.prepare("UPDATE ai_analysis_jobs SET automatic=0,demand_priority=0,status=CASE WHEN status='ready' THEN 'queued' ELSE status END,finished_at=NULL WHERE id=?").run(prior.id);
          return publicJob(this.row(prior.id)!);
        }
      }
      if (existing && automatic) {
        this.db.prepare('DELETE FROM ai_analysis_deferred WHERE book_id = ?').run(bookId);
        return publicJob(existing);
      }
      try {
        assertNoActiveJob(this.db, 'tts_reading_jobs', book);
        assertNoActiveJob(this.db, 'ai_analysis_jobs', book, existing?.id);
      } catch (error) {
        if (!automatic || !(error instanceof AiJobError)) throw error;
        this.db.prepare(`INSERT INTO ai_analysis_deferred (book_id, content_version, content_hash, requested_by)
          VALUES (?, ?, ?, ?) ON CONFLICT(book_id) DO UPDATE SET content_version = excluded.content_version,
          content_hash = excluded.content_hash, requested_by = excluded.requested_by`)
          .run(bookId, book.content_version, book.content_hash, userId);
        return null;
      }
      if (existing) return publicJob(existing);
      this.db.prepare('DELETE FROM ai_analysis_deferred WHERE book_id = ?').run(bookId);
      const { n } = this.db.prepare('SELECT count(*) AS n FROM chapters WHERE book_id = ?').get(bookId) as { n: number };
      if (!n) throw new AiJobError('no_chapters');
      const configured = this.settings.getDefault();
      const selected = nextModel(this.settings)?.selection;
      if (!selected && !automatic) throw new AiJobError(configured ? 'model_unavailable' : 'not_configured');
      const id = randomUUID();
      const now = new Date().toISOString();
      this.db.prepare(`INSERT INTO ai_analysis_jobs
        (id, book_id, content_hash, content_version, account_id, model_id, config_id, status, error, requested_by,
         created_at, updated_at, chapter_count) VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?)`)
        .run(id, bookId, book.content_hash, book.content_version, selected?.accountId ?? '', selected?.modelId ?? '',
          selected?.configId ?? '', selected ? null : 'not_configured', userId, now, now, n);
      this.db.prepare(`INSERT INTO ai_analysis_chapters (job_id, chapter_id, ordinal, content_hash)
        SELECT ?, id, ordinal, content_hash FROM chapters WHERE book_id = ?`).run(id, bookId);
      if (automatic) this.db.prepare('UPDATE ai_analysis_jobs SET automatic=1,demand_priority=1 WHERE id=?').run(id);
      return publicJob(this.row(id)!);
    });
    this.wake();
    return job;
  }

  action(id: string, action: AiJobAction): AiJob | null {
    if (!Object.hasOwn(transitions, action)) throw new AiJobError('invalid_action', 400);
    const transition = transitions[action];
    const job = withImmediateTransaction(this.db, () => {
      const row = this.row(id);
      if (!row) return null;
      if (transition.to === 'queued') {
        if (!row.is_current) throw new AiJobError('book_changed');
        assertNoActiveJob(this.db, 'ai_analysis_jobs', row, id);
        assertNoActiveJob(this.db, 'tts_reading_jobs', row);
      }
      if (row.status === transition.to) return publicJob(row);
      if (!transition.from.includes(row.status)) throw new AiJobError('invalid_transition');
      if (action === 'cancel') this.db.prepare("DELETE FROM tts_reading_checkpoints WHERE task_kind = 'analysis' AND task_id = ?").run(id);
      this.setStatus(id, transition.to, transition.to === 'queued' && !row.account_id ? 'not_configured' : null);
      if (action === 'retry') this.db.prepare('UPDATE ai_analysis_jobs SET retry_count = 0 WHERE id = ?').run(id);
      return publicJob(this.row(id)!);
    });
    if (this.activeId === id && (action === 'pause' || action === 'cancel')) this.controller?.abort();
    this.wake();
    return job;
  }

  result(id: string, options: { includeChapters?: boolean } = {}) {
    const row = this.row(id);
    if (!row) return null;
    const chapters = this.chapterCandidates(id);
    const latest = this.db.prepare(`SELECT * FROM ai_analysis_revisions WHERE job_id = ? ORDER BY rowid DESC LIMIT 1`)
      .get(id) as RevisionRow | undefined;
    const revisions = (this.db.prepare(`SELECT id, parent_id, user_id, created_at, published, note
      FROM ai_analysis_revisions WHERE job_id = ? ORDER BY rowid DESC`).all(id) as Array<Omit<RevisionRow, 'result_json'>>)
      .map(revisionMetadata);
    const published = row.is_current ? this.db.prepare(`SELECT p.revision_id FROM ai_analysis_publications p
      JOIN ai_analysis_revisions r ON p.revision_id = r.id WHERE r.job_id = ? AND p.book_id = ?
        AND p.content_hash = ? AND p.content_version = ?`).get(id, row.book_id, row.content_hash, row.content_version) : null;
    const candidate = mergeChapters(id, chapters);
    return {
      job: publicJob(row), chapters: options.includeChapters === false ? [] : chapters.sort((a, b) => a.ordinal - b.ordinal),
      candidate, revision: latest ? this.liveRevision(id, latest, row.completed) : null, revisions,
      publishedRevisionId: (published?.revision_id as string | undefined) ?? null,
    };
  }

  adminStatus(id: string) {
    const row = this.db.prepare(`SELECT job.*,
      (SELECT coalesce(max(c.completed_sequence), 0) FROM ai_analysis_chapters c
        WHERE c.job_id = job.id AND c.candidate_json IS NOT NULL) AS completed_sequence,
      (SELECT r.id FROM ai_analysis_revisions r WHERE r.job_id = job.id ORDER BY r.rowid DESC LIMIT 1) AS latest_revision_id,
      p.revision_id AS publication_id, r.job_id AS publication_job_id
      FROM (${jobSelect} WHERE j.id = ?) job
      LEFT JOIN ai_analysis_publications p ON job.is_current AND p.book_id = job.book_id
        AND p.content_hash = job.content_hash AND p.content_version = job.content_version
      LEFT JOIN ai_analysis_revisions r ON r.id = p.revision_id`).get(id) as (JobRow & {
      completed_sequence: number; latest_revision_id: string | null; publication_id: string | null; publication_job_id: string | null;
    }) | undefined;
    if (!row) return null;
    const { completed_sequence: completedSequence, latest_revision_id: latestRevisionId } = row;
    const publishedRevisionId = row.publication_job_id === id ? row.publication_id : null;
    const resultVersion = JSON.stringify([row.content_hash, row.content_version, row.is_current, row.completed,
      completedSequence, row.status, row.updated_at, latestRevisionId, row.publication_id]);
    return { job: publicJob(row), completedSequence, latestRevisionId, publishedRevisionId, resultVersion };
  }

  adminResult(id: string, browsing?: { page: number; characterId?: string }) {
    const status = this.adminStatus(id);
    if (!status) return null;
    const metadata = (revisionId: string | null) => {
      if (!revisionId) return null;
      const row = this.db.prepare(`SELECT id, parent_id, user_id, created_at, published, note
        FROM ai_analysis_revisions WHERE id = ?`).get(revisionId) as Omit<RevisionRow, 'result_json'>;
      return revisionMetadata(row);
    };
    const revision = metadata(status.latestRevisionId);
    const publishedRevision = status.publishedRevisionId === revision?.id ? revision : metadata(status.publishedRevisionId);
    let cached = this.adminResults.get(id);
    if (!cached || cached.version !== status.resultVersion) {
      const result = revision ? this.liveRevision(id, this.revisionRow(id, revision.id)!, status.job.completedChapters)
        : mergeChapters(id, this.chapterCandidates(id));
      const chapters = this.db.prepare(`SELECT a.chapter_id AS chapterId, a.ordinal,
        coalesce(nullif(trim(c.title), ''), '第 ' || a.ordinal || ' 章') AS title
        FROM ai_analysis_chapters a LEFT JOIN chapters c ON c.id = a.chapter_id
        WHERE a.job_id = ? AND a.candidate_json IS NOT NULL ORDER BY a.ordinal`)
        .all(id) as { chapterId: string; ordinal: number; title: string }[];
      cached = { version: status.resultVersion, result: { characters: result.characters, dialogue: result.dialogue }, chapters };
    }
    // Page changes and evidence selection reuse the same whole-book character IDs.
    this.adminResults.delete(id);
    this.adminResults.set(id, cached);
    if (this.adminResults.size > 4) this.adminResults.delete(this.adminResults.keys().next().value!);
    const { result, chapters } = cached;
    const base = { resultVersion: status.resultVersion, chapters, revision, publishedRevision };
    if (!browsing) return { ...base, result };
    const pageSize = 20;
    const dialogueCount = result.dialogue.length;
    const page = Math.min(browsing.page, Math.max(0, Math.ceil(dialogueCount / pageSize) - 1));
    const character = result.characters.find(({ id: characterId }) => characterId === browsing.characterId) ?? result.characters[0] ?? null;
    return { ...base, page, pageSize, dialogueCount, character,
      characters: result.characters.map(({ id, name }) => ({ id, name })),
      dialogue: result.dialogue.slice(page * pageSize, (page + 1) * pageSize) };
  }

  private revisionRow(id: string, revisionId: string) {
    return this.db.prepare('SELECT * FROM ai_analysis_revisions WHERE id = ? AND job_id = ?')
      .get(revisionId, id) as RevisionRow | undefined;
  }

  revision(id: string, revisionId: string): AiRevision | null {
    const row = this.revisionRow(id, revisionId);
    return row ? revisionOf(row) : null;
  }

  private roleRow(revisionId: string) {
    return this.db.prepare('SELECT * FROM ai_role_revisions WHERE revision_id=?').get(revisionId) as RoleRow | undefined;
  }

  // History is immutable. Only live readers fold later completions into the reviewed prefix.
  private liveRevision(id: string, row: RevisionRow, count: number): AiRevision {
    const role = this.roleRow(row.id);
    const saved = revisionOf(row);
    if (!role || role.completed >= count) return saved;
    const chapters = this.chapterCandidates(id, count - role.completed, role.completed);
    return { ...saved, ...mergeChapters(id, chapters, { saved, state: JSON.parse(role.state_json) }) };
  }

  /** Server-only. Check the current publication without loading its full result on every read. */
  getPublishedRevision(bookId: string): {
    id: string; read: () => AiRevision;
    /** True only when every chapter of the published job has completed. */
    complete: boolean; completedChapters: number; totalChapters: number;
  } | null {
    const published = this.db.prepare(`SELECT r.id,r.job_id FROM books b JOIN ai_analysis_publications p
      ON p.book_id = b.id AND p.content_hash = b.content_hash AND p.content_version = b.content_version
      JOIN ai_analysis_revisions r ON r.id = p.revision_id AND r.published = 1
      WHERE b.id = ?`).get(bookId) as { id: string; job_id: string } | undefined;
    if (!published) return null;
    const job = this.row(published.job_id)!;
    return {
      id: published.id,
      complete: job.chapter_count > 0 && job.completed >= job.chapter_count,
      completedChapters: job.completed,
      totalChapters: job.chapter_count,
      read: () => this.liveRevision(published.job_id, this.revisionRow(published.job_id, published.id)!,
        this.row(published.job_id)!.completed),
    };
  }

  private currentCastJob(bookId: string) {
    const published = this.getPublishedRevision(bookId);
    const job = this.db.prepare(`SELECT j.id FROM books b
      JOIN ai_analysis_jobs j ON j.book_id = b.id AND j.content_hash = b.content_hash AND j.content_version = b.content_version
      WHERE b.id = ? AND (
        (? IS NOT NULL AND j.id = (SELECT job_id FROM ai_analysis_revisions WHERE id = ?)) OR
        (? IS NULL AND EXISTS (SELECT 1 FROM ai_analysis_chapters c WHERE c.job_id = j.id AND c.candidate_json IS NOT NULL))
      ) ORDER BY j.rowid DESC LIMIT 1`).get(bookId, published?.id ?? null, published?.id ?? null, published?.id ?? null);
    if (!job) return null;
    const jobId = job.id as string;
    const role = published && this.roleRow(published.id);
    return { jobId, published, id: role?.analysis_id ?? published?.id ?? `progressive:${jobId}` };
  }

  /** Use the same characters and IDs as the reader, including unreviewed progressive jobs. */
  getBriefSource(bookId: string) {
    const binding = this.currentCastJob(bookId);
    if (!binding) return null;
    const { jobId, published, id } = binding;
    const job = this.row(jobId)!;
    return {
      id, jobId, completedChapters: job.completed,
      complete: job.chapter_count > 0 && job.completed === job.chapter_count,
      read: () => published ? published.read() : mergeChapters(jobId, this.chapterCandidates(jobId)),
    };
  }

  getCastAnalysisId(bookId: string): string | null {
    return this.currentCastJob(bookId)?.id ?? null;
  }

  getCastAnalysis(bookId: string): AiCastAnalysis | null {
    const binding = this.currentCastJob(bookId);
    if (!binding) return null;
    const { jobId, published, id } = binding;
    const completedChapterIds = this.db.prepare(`SELECT chapter_id FROM ai_analysis_chapters
      WHERE job_id = ? AND candidate_json IS NOT NULL ORDER BY ordinal`).all(jobId).map((row) => row.chapter_id as string);
    return {
      id,
      completedChapterIds,
      roleSource: { jobId, baseRevisionId: published?.id ?? null },
      read: () => published ? this.liveRevision(jobId, this.revisionRow(jobId, published.id)!, completedChapterIds.length)
        : mergeChapters(jobId, this.chapterCandidates(jobId, completedChapterIds.length)),
    };
  }

  saveRevision(id: string, input: Record<string, unknown>): AiRevision | null {
    return withImmediateTransaction(this.db, () => {
      const job = this.row(id);
      if (!job) return null;
      if (!job.is_current) throw new AiJobError('book_changed');
      const edit = input.publish === true && input.characters === undefined && input.dialogue === undefined
        ? roleEdit(input.patch) : undefined;
      if (!job.completed || (!edit && (job.status !== 'ready' || job.completed !== job.chapter_count))) {
        throw new AiJobError('job_not_ready');
      }
      const latest = this.db.prepare(`SELECT * FROM ai_analysis_revisions
        WHERE job_id = ? ORDER BY rowid DESC LIMIT 1`).get(id) as RevisionRow | undefined;
      if ((input.baseRevisionId ?? null) !== (latest?.id ?? null)) throw new AiJobError('revision_conflict');
      if (input.publish !== undefined && typeof input.publish !== 'boolean') throw new AiJobError('invalid_revision', 400);
      const userId = requiredText(input.userId, 200, 'invalid_revision');
      const note = input.note == null ? null : requiredText(input.note, 2000, 'invalid_revision');
      const binding = edit && this.currentCastJob(job.book_id);
      const baseAnalysisId = `progressive:${job.id}`;
      if (edit && (!binding || binding.jobId !== job.id ||
          (binding.published?.id ?? baseAnalysisId) !== (latest?.id ?? baseAnalysisId) ||
          (input.expectedCastRevisionId === undefined || input.expectedCastRevisionId !== (this.db.prepare("SELECT id FROM book_cast_revisions WHERE book_id=? AND state='published'").get(job.book_id)?.id ?? null)) ||
          (input.expectedCompletedChapters !== undefined && input.expectedCompletedChapters !== job.completed))) {
        throw new AiJobError('revision_conflict');
      }
      let candidate: AiCandidate;
      let state: RoleState | undefined;
      if (input.patch !== undefined) {
        if (input.characters !== undefined || input.dialogue !== undefined) throw new AiJobError('invalid_revision', 400);
        const base = latest ? this.liveRevision(id, latest, job.completed) : mergeChapters(id, this.chapterCandidates(id));
        candidate = this.patchCandidate(id, base, input.patch);
        if (edit) {
          const prior = latest && this.roleRow(latest.id);
          state = roleState(id, base, candidate, prior ? JSON.parse(prior.state_json) : undefined);
        }
      } else {
        candidate = this.reviewedCandidate(id, input);
      }
      const revision: AiRevision = { ...candidate, id: randomUUID(), baseRevisionId: latest?.id ?? null,
        userId, createdAt: new Date().toISOString(), published: input.publish === true, note };
      this.db.prepare(`INSERT INTO ai_analysis_revisions
        (id, job_id, parent_id, user_id, created_at, published, note, result_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(revision.id, id, revision.baseRevisionId, userId, revision.createdAt, Number(revision.published), note,
          JSON.stringify(candidate));
      if (revision.published) {
        // Aliases do not alter any existing dialogue. A merge must fence old plans and recordings.
        const analysisId = binding && !edit?.mergeInto ? binding.id : revision.id;
        if (state) this.db.prepare('INSERT INTO ai_role_revisions VALUES(?,?,?,?)')
          .run(revision.id, analysisId, job.completed, JSON.stringify(state));
        if (analysisId === revision.id) this.deriveReadingHints(job, revision.id, candidate);
        this.db.prepare(`INSERT INTO ai_analysis_publications (book_id, content_hash, content_version, revision_id)
          VALUES (?, ?, ?, ?) ON CONFLICT (book_id, content_hash, content_version)
          DO UPDATE SET revision_id = excluded.revision_id`).run(job.book_id, job.content_hash, job.content_version, revision.id);
        if (binding && edit?.mergeInto) this.onRoleMerge?.({ bookId: job.book_id, previous: binding.id, next: analysisId,
          source: edit.id, target: edit.mergeInto, expectedCastRevisionId: input.expectedCastRevisionId,
          expectedDraftRevisionId: input.expectedDraftRevisionId });
        if (job.completed === job.chapter_count && (!edit || edit.mergeInto)) {
          this.options.onAnalysisComplete?.(job.book_id, job.id);
        }
      }
      return revision;
    });
  }

  private deriveReadingHints(job: JobRow, revisionId: string, revised: AiCandidate): void {
    const progressive = `progressive:${job.id}`;
    const sources = [{ id: progressive, candidate: mergeChapters(job.id, this.chapterCandidates(job.id)) }];
    const published = this.getPublishedRevision(job.book_id);
    if (published && this.revisionRow(job.id, published.id)) {
      const sourceId = this.roleRow(published.id)?.analysis_id ?? published.id;
      if (sourceId !== progressive) sources.push({ id: sourceId, candidate: published.read() });
    }
    const completed = this.db.prepare(`SELECT c.id, c.title, c.text, c.ordinal, c.content_hash FROM ai_analysis_chapters a
      JOIN chapters c ON c.id = a.chapter_id AND c.ordinal = a.ordinal AND c.content_hash = a.content_hash
      WHERE a.job_id = ? AND c.book_id = ? AND a.candidate_json IS NOT NULL`).all(job.id, job.book_id) as unknown as ReadingChapter[];
    const roles = (candidate: AiCandidate) => {
      const byChapter = new Map<string, string[]>();
      for (const line of candidate.dialogue) {
        const spans = byChapter.get(line.chapterId) ?? [];
        spans.push(JSON.stringify([line.start, line.end, line.quote, line.characterId]));
        byChapter.set(line.chapterId, spans);
      }
      return new Map([...byChapter].map(([id, spans]) => [id, JSON.stringify(spans.sort())]));
    };
    const revisedRoles = roles(revised);
    for (const source of sources) {
      const sourceRoles = roles(source.candidate);
      for (const chapter of completed) {
        if (sourceRoles.get(chapter.id) !== revisedRoles.get(chapter.id)) continue;
        withReadingHeading(this.db, job, chapter);
        const digest = readingSourceDigest(chapter);
        for (const row of readingHintRows(this.db, job, chapter, source.id)) {
          const chunk = JSON.parse(row.hints_json) as ReadingChunk;
          if (chunk.sourceDigest !== digest) continue;
          const verified = readVerifiedHints(chapter, chunk);
          if (verified.breaks.length !== chunk.breaks.length || verified.pronunciations.length !== chunk.pronunciations.length) continue;
          const expressions = row.structure_version === readingStructureVersion ? chunk.expressions : undefined;
          const provenance = JSON.parse(row.provenance_json) as Record<string, unknown>;
          saveReadingHint(this.db, row.task_kind,
            { ...job, id: row.job_id, base_analysis_id: revisionId }, chapter, { ...chunk, expressions },
            { ...provenance, original_hint_id: provenance.original_hint_id ?? row.id, derived_from_hint_id: row.id }, row.structure_version);
        }
      }
    }
  }

  usage(accountId: string, since: string, modelId?: string) {
    const totals = this.db.prepare(`SELECT coalesce(sum(input_tokens), 0) AS input_tokens,
      coalesce(sum(output_tokens), 0) AS output_tokens, coalesce(sum(total_tokens), 0) AS total_tokens,
      coalesce(sum(calls), 0) AS calls FROM ai_analysis_usage
      WHERE account_id = ? AND at >= ? AND (? IS NULL OR model_id = ?)`)
      .get(accountId, since, modelId ?? null, modelId ?? null) as Required<AiUsage>;
    return { ...totals };
  }

  abortBook(bookId: string): void {
    this.readingJobs.abortBook(bookId);
    if (this.activeBookId === bookId) this.controller?.abort();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.readingJobs.close();
    clearTimeout(this.timer);
    this.controller?.abort();
    if (this.activeId) this.release(this.activeId);
  }

  private row(id: string): JobRow | undefined {
    return this.db.prepare(`${jobSelect} WHERE j.id = ?`).get(id) as JobRow | undefined;
  }

  private wake(delay = 0): void {
    if (this.closed || !this.started || this.activeId) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.tick(), delay);
    if (delay > 0) this.timer.unref();
  }

  refreshDemand(bookId: string) {
    if (this.inventory.refresh(bookId)) this.wake();
  }

  prepare(bookId:string, ordinal:number, userId?:string) {
    const job = this.inventory.job(bookId);
    if (!job) return 'unavailable';
    const chapter = this.db.prepare('SELECT candidate_json IS NOT NULL AS ready FROM ai_analysis_chapters WHERE job_id=? AND ordinal=?').get(job.id,ordinal);
    if (chapter?.ready) return 'ready';
    if (!chapter || !['queued','waiting_quota','running','ready'].includes(job.status) || !nextModel(this.settings)) return 'unavailable';
    if (userId && job.automatic) {
      this.inventory.start(job.id,userId,ordinal);
      this.refreshDemand(bookId);
    }
    if (!userId && job.automatic && !this.db.prepare(
      'SELECT 1 FROM ai_analysis_starts WHERE job_id=? AND ordinal=? AND expires>?').get(job.id,ordinal,Date.now()) &&
      !this.inventory.targets(bookId).analysis.includes(ordinal)) return 'unavailable';
    return 'preparing';
  }

  // The site's enabled model pool authorizes book analysis (docs/deployment.md).
  // Re-check the requesting admin before every dispatch, including follow-up chunks.
  assertReplacementAuthorized(bookId: string) {
    if (!this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='tts_reprocess_jobs'").get()) return;
    const denied = this.db.prepare(`SELECT 1 FROM tts_reprocess_jobs j WHERE j.book_id=?
      AND j.status IN ('running','waiting') AND NOT EXISTS (
        SELECT 1 FROM users u WHERE u.id=j.actor AND u.role='admin' AND u.disabled=0)`).get(bookId);
    if (denied) throw new AiJobError('book_not_authorized',403);
  }

  async analyzeReplacement(bookId:string, ordinal:number, signal:AbortSignal): Promise<AiChapterResult> {
    const job = this.inventory.job(bookId);
    if (!job) throw new AiJobError('book_not_found',404);
    const chapter = this.db.prepare('SELECT id,ordinal,title,text,content_hash FROM chapters WHERE book_id=? AND ordinal=?')
      .get(bookId,ordinal) as ReadingChapter | undefined;
    if (!chapter) throw new AiJobError('chapter_not_found',404);
    const task = this.row(job.id)!;
    withReadingHeading(this.db,task,chapter);
    const planned = requestModel(this.settings);
    const guard = () => {
      signal.throwIfAborted();
      this.assertReplacementAuthorized(bookId);
      if (!this.row(job.id)?.is_current || this.inventory.job(bookId)?.id !== job.id) throw new AiJobError('book_changed');
    };
    const result = await analyzeFresh({chapter,signal,model:planned.model,minStartIntervalMs:this.options.minStartIntervalMs,
      beforeRequest: connection => {
        guard();
        const current = requestModel(this.settings);
        assertRequestModel(planned,current,connection);
        this.options.checkQuota?.(planned.selection);
      },
      onUsage: usage => recordAnalysisUsage(this.db,job.id,chapter.id,planned.selection,usage),
    });
    guard();
    validateChapter(chapter,result);
    return result;
  }

  private claim(): JobRow | undefined {
    return withImmediateTransaction(this.db, () => {
      const time = Date.now();
      const now = new Date(time).toISOString();
      this.db.prepare(`UPDATE ai_analysis_jobs SET status = CASE WHEN status = 'running' THEN 'queued' ELSE status END,
        owner = NULL, lease_until = NULL, updated_at = ? WHERE lease_until <= ?`).run(now, time);
      const selection = nextModel(this.settings)?.selection;
      // A delay may belong to a different model than the last request. A NULL retry model scopes it to the account.
      const pending = this.db.prepare(`SELECT j.id, j.retry_at,
          CASE WHEN j.retry_account_id IS NOT NULL AND j.retry_model_id IS NULL THEN j.retry_account_id
            WHEN j.retry_account_id IS NULL AND (j.status = 'waiting_quota' OR j.error IS NULL) THEN j.account_id END AS deferred_account
        FROM ai_analysis_jobs j WHERE j.owner IS NULL AND NOT ${competingJob('tts_reading_jobs', 'j')}
        AND NOT EXISTS (SELECT 1 FROM ai_analysis_jobs other WHERE other.id <> j.id AND other.book_id = j.book_id
          AND other.content_version = j.content_version AND other.content_hash = j.content_hash AND ${activeJob('other')})
        AND (? OR j.error IS NULL OR j.error NOT IN ('not_configured', 'model_unavailable') OR NOT EXISTS (
          SELECT 1 FROM books b WHERE b.id = j.book_id AND b.content_version = j.content_version AND b.content_hash = j.content_hash))
        AND j.status IN ('queued', 'waiting_quota')
        AND (j.retry_at IS NULL OR j.retry_at <= ?
          OR coalesce(j.retry_account_id, j.account_id) <> ?
          OR (CASE WHEN j.retry_account_id IS NOT NULL THEN j.retry_model_id
            WHEN j.status = 'queued' AND j.error IS NOT NULL THEN j.model_id END) <> ?)
        ORDER BY j.demand_priority DESC, j.updated_at, j.rowid LIMIT 1`)
        .get(Number(Boolean(selection)), now, selection?.accountId ?? null, selection?.modelId ?? null) as
        { id: string; retry_at: string | null; deferred_account: string | null } | undefined;
      if (!pending) return;
      if (pending.deferred_account && pending.retry_at && pending.retry_at > now) {
        deferAiAccount(pending.deferred_account, Date.parse(pending.retry_at));
      }
      this.db.prepare(`UPDATE ai_analysis_jobs SET status = 'running', owner = ?, lease_until = ?, error = NULL,
        retry_at = NULL, retry_account_id = NULL, retry_model_id = NULL, updated_at = ? WHERE id = ?`)
        .run(this.owner, time + leaseDuration, now, pending.id);
      return this.row(pending.id);
    });
  }

  private async tick(): Promise<void> {
    if (this.closed || this.activeId) return;
    const job = this.claimOrPoll();
    if (!job) return;
    this.activeId = job.id;
    this.activeBookId = job.book_id;
    this.controller = new AbortController();
    const signal = this.controller.signal;
    const heartbeat = setInterval(() => {
      try {
        if (!this.renew(job.id)) this.controller?.abort();
      } catch {
        this.controller?.abort();
      }
    }, leaseDuration / 3);
    heartbeat.unref();
    try {
      await this.run(job, signal);
    } catch (error) {
      if (!this.closed && !signal.aborted) {
        try {
          this.handleFailure(job.id, error);
        } catch {
          // A busy database leaves the pending chapter recoverable under its lease.
        }
      }
    } finally {
      clearInterval(heartbeat);
      if (!this.closed) {
        try { this.release(job.id); } catch { /* Recovery follows lease expiry. */ }
      }
      this.activeId = undefined;
      this.activeBookId = undefined;
      this.controller = undefined;
      this.readingJobs.wake();
      this.wake();
    }
  }

  private claimOrPoll(): JobRow | undefined {
    try {
      const deferred = this.db.prepare(`SELECT d.* FROM ai_analysis_deferred d JOIN books b ON b.id = d.book_id
        AND b.content_version = d.content_version AND b.content_hash = d.content_hash
        WHERE NOT ${competingJob('tts_reading_jobs', 'd')} AND NOT ${competingJob('ai_analysis_jobs', 'd')}
        ORDER BY d.rowid LIMIT 1`).get() as (BookVersion & { requested_by: string }) | undefined;
      if (deferred) this.enqueue(deferred.book_id, deferred.requested_by, true, deferred);
      const job = this.claim();
      if (job) return job;
      const next = this.db.prepare(`SELECT min(due) AS at FROM (
        SELECT lease_until AS due FROM ai_analysis_jobs WHERE owner IS NOT NULL
        UNION ALL SELECT unixepoch(retry_at, 'subsec') * 1000 AS due FROM ai_analysis_jobs
        WHERE status IN ('queued', 'waiting_quota') AND owner IS NULL AND retry_at IS NOT NULL
        UNION ALL SELECT ? AS due FROM ai_analysis_jobs WHERE status = 'queued'
          AND error IN ('not_configured', 'model_unavailable')
        UNION ALL SELECT ? AS due FROM ai_analysis_deferred d JOIN books b ON b.id = d.book_id
          AND b.content_version = d.content_version AND b.content_hash = d.content_hash
        UNION ALL SELECT ? AS due FROM ai_analysis_jobs j WHERE j.status IN ('queued', 'waiting_quota')
          AND (${competingJob('tts_reading_jobs', 'j')} OR EXISTS (SELECT 1 FROM ai_analysis_jobs other
            WHERE other.id <> j.id AND other.book_id = j.book_id AND other.content_version = j.content_version
              AND other.content_hash = j.content_hash AND ${activeJob('other')}))
      )`).get(Date.now() + modelPollInterval, Date.now() + modelPollInterval, Date.now() + modelPollInterval) as { at: number | null };
      if (next.at !== null) this.wake(Math.max(0, Math.min(next.at - Date.now(), leaseDuration)));
    } catch {
      this.wake(1_000);
    }
  }

  private handleFailure(id: string, error: unknown, attempt?: AiSelection): void {
    withImmediateTransaction(this.db, () => {
      const row = this.row(id);
      if (row?.owner !== this.owner || row.status !== 'running') return;
      const history = retryHistory(row);
      const failure = requestFailure(error, attempt ?? selectionOf(row), this.settings,
        row.retry_count, this.options.retryBaseDelayMs ?? 1_000, !!attempt, history);
      if (attempt && failure.retryCount) rememberFailure(this.db, 'ai_analysis_jobs', id, history, attempt);
      this.setStatus(id, failure.status, failure.reason, failure.retryAt, this.owner, failure.retryCount, failure.retryTarget);
    });
  }

  private renew(id: string): boolean {
    return !!this.db.prepare(`UPDATE ai_analysis_jobs SET lease_until = ? WHERE id = ? AND owner = ?
      AND status = 'running' AND lease_until > ?`).run(Date.now() + leaseDuration, id, this.owner, Date.now()).changes;
  }

  private release(id: string): void {
    this.db.prepare(`UPDATE ai_analysis_jobs SET status = CASE WHEN status = 'running' THEN 'queued' ELSE status END,
      owner = NULL, lease_until = NULL WHERE id = ? AND owner = ?`).run(id, this.owner);
  }

  private setStatus(id: string, status: AiJobStatus, error: string | null = null, retryAt: string | null = null,
    owner?: string, retryCount?: number, retryTarget?: { accountId: string; modelId?: string }): void {
    const now = new Date().toISOString();
    const finishedAt = status === 'ready' || status === 'failed' || status === 'canceled' ? now : null;
    this.db.prepare(`UPDATE ai_analysis_jobs SET status = ?, error = ?, retry_at = ?, updated_at = ?, finished_at = ?,
      retry_count = coalesce(?, retry_count), retry_account_id = ?, retry_model_id = ?
      WHERE id = ? AND (? IS NULL OR (owner = ? AND status = 'running' AND lease_until > ?))`)
      .run(status, error, retryAt, now, finishedAt, retryCount ?? null, retryTarget?.accountId ?? null,
        retryTarget?.modelId ?? null, id, owner ?? null, owner ?? null, Date.now());
  }

  private assertCurrent(job: JobRow, signal: AbortSignal): void {
    signal.throwIfAborted();
    const row = this.db.prepare(`SELECT b.content_hash, b.content_version FROM ai_analysis_jobs j
      JOIN books b ON b.id = j.book_id WHERE j.id = ? AND j.status = 'running' AND j.owner = ? AND j.lease_until > ?`)
      .get(job.id, this.owner, Date.now());
    if (!row || row.content_hash !== job.content_hash || row.content_version !== job.content_version) {
      throw new AiJobError('book_changed');
    }
  }

  private bindRequest(job: JobRow, selection: AiSelection): boolean {
    return Boolean(this.db.prepare(`UPDATE ai_analysis_jobs SET account_id = ?, model_id = ?, config_id = ?, updated_at = ?
      WHERE id = ? AND status = 'running' AND owner = ? AND lease_until > ?`)
      .run(selection.accountId, selection.modelId, selection.configId, new Date().toISOString(), job.id, this.owner, Date.now()).changes);
  }

  private async run(job: JobRow, signal: AbortSignal): Promise<void> {
    let bound = selectionOf(job);
    const currentModel = () => {
      this.assertCurrent(job, signal);
      const current = requestModel(this.settings, retryHistory(this.row(job.id)!));
      if (sameModel(bound, current.selection) && bound.configId !== current.selection.configId) {
        throw new AiJobError('config_changed');
      }
      return current;
    };
    const readRetryCount = this.db.prepare('SELECT retry_count FROM ai_analysis_jobs WHERE id = ?');
    // A checkpoint commits the result and resets the count for the next segment in one transaction.
    const getRetryCount = () => (readRetryCount.get(job.id) as { retry_count: number }).retry_count;
    for (;;) {
      this.assertCurrent(job, signal);
      const pending = this.inventory.next(job) as { chapter_id: string; ordinal: number; content_hash: string } | undefined;
      if (!pending) {
        withImmediateTransaction(this.db, () => {
          this.assertCurrent(job, signal);
          this.setStatus(job.id, 'ready', null, null, this.owner);
        });
        return;
      }
      const chapter = this.db.prepare(`SELECT id, ordinal, title, text, content_hash FROM chapters
        WHERE id = ? AND book_id = ? AND ordinal = ? AND content_hash = ?`)
        .get(pending.chapter_id, job.book_id, pending.ordinal, pending.content_hash) as ReadingChapter | undefined;
      if (!chapter) throw new AiJobError('book_changed');
      withReadingHeading(this.db, job, chapter);
      const publication = this.getPublishedRevision(job.book_id)?.id ?? null;
      const guardChapter = () => {
        this.assertCurrent(job, signal);
        const current = this.getPublishedRevision(job.book_id)?.id ?? null;
        if (current !== publication && !(current && this.roleRow(current) && this.revisionRow(job.id, current))) {
          throw new AiJobError('revision_conflict');
        }
        if (!this.db.prepare(`SELECT 1 FROM chapters WHERE id = ? AND book_id = ? AND ordinal = ?
          AND content_hash = ? AND title = ? AND text = ?`).get(chapter.id, job.book_id, chapter.ordinal,
          chapter.content_hash, chapter.title, chapter.text)) throw new AiJobError('book_changed');
      };
      const initial = currentModel();
      let planned = initial;
      let requested: AiSelection | undefined;
      let rejectedPreflight = false;
      const resolveRequestModel = () => {
        requested = undefined;
        planned = currentModel();
        return planned.model;
      };
      const beforeRequest = (connection = planned.model) => {
        requested = undefined;
        rejectedPreflight = true;
        withImmediateTransaction(this.db, () => {
          guardChapter();
          const current = currentModel();
          assertRequestModel(planned, current, connection);
          planned = current;
          this.options.checkQuota?.(current.selection);
          if (!this.bindRequest(job, current.selection)) throw new AiJobError('book_changed');
          requested = bound = current.selection;
        });
        rejectedPreflight = false;
      };
      let reported = false;
      const onUsage = (usage: AiUsage, alreadyRecorded = false) => {
        if (this.closed || rejectedPreflight) return;
        reported = true;
        if (alreadyRecorded) return;
        const selection = requested ?? planned.selection;
        // An injected analyzer may report chapter-level usage without the request hook.
        if (!requested && this.bindRequest(job, selection)) bound = selection;
        recordAnalysisUsage(this.db, job.id, chapter.id, selection, usage);
      };
      const task = { ...job, base_analysis_id: `progressive:${job.id}` };
      const chunks = readingInputs(chapter);
      const checkpoint = this.chunkCheckpoint(task, chapter, chunks, guardChapter, onUsage, () => requested ?? planned.selection);
      let output: AiChapterCandidate;
      try {
        output = await this.options.analyzeChapter({
          model: initial.model, chapter, signal, resolveRequestModel, beforeRequest, getRetryCount, onUsage, checkpoint,
          deferIfThrottled: true, minStartIntervalMs: this.options.minStartIntervalMs,
        });
      } catch (error) {
        const usage = (error as { usage?: AiUsage } | null)?.usage;
        if (!reported && usage && usage.calls !== 0) onUsage(usage);
        if (!this.closed && !signal.aborted) this.handleFailure(job.id, error, rejectedPreflight ? undefined : requested ?? planned.selection);
        return;
      }
      if (!reported && output?.usage && output.usage.calls !== 0) onUsage(output.usage);
      guardChapter();
      const { reading, ...candidate } = validateChapter(chapter, output);
      const outputs = new Map(reading.map((chunk) => [chunk.digest, chunk]));
      withImmediateTransaction(this.db, () => {
        guardChapter();
        const binding = this.currentCastJob(job.book_id);
        if (binding?.jobId === job.id) task.base_analysis_id = binding.id;
        for (const input of chunks) {
          const stored = readReadingCheckpoint(this.db, 'analysis', job.id, chapter.id, input);
          const output = outputs.get(input.digest);
          // Cross-passage expressions are projected after all checkpointed speaker decisions are known.
          const result = output && matchesReadingInput(output, input) ? output : stored?.chunk ?? parseReading(undefined, chapter, input);
          saveReadingHint(this.db, 'analysis', task, chapter, result,
            { account_id: stored?.accountId ?? null, model_id: stored?.modelId ?? null });
        }
        this.db.prepare(`UPDATE ai_analysis_chapters SET candidate_json = ?
          WHERE job_id = ? AND chapter_id = ? AND candidate_json IS NULL`)
          .run(JSON.stringify(candidate), job.id, chapter.id);
        this.db.prepare('DELETE FROM ai_analysis_chunks WHERE job_id = ? AND chapter_id = ?').run(job.id, chapter.id);
        this.db.prepare("DELETE FROM tts_reading_checkpoints WHERE task_kind = 'analysis' AND task_id = ? AND chapter_id = ?")
          .run(job.id, chapter.id);
        this.db.prepare("UPDATE ai_analysis_jobs SET updated_at = ?, retry_count = 0, retry_history = '[]' WHERE id = ?").run(new Date().toISOString(), job.id);
        if (candidate.dialogue.length) this.options.beforeChapterVisible?.(job.book_id, job.id, chapter.id);
        // An automatic job can be ready after just its current listening window.
        if (this.options.onAnalysisComplete && !this.db.prepare(
          'SELECT 1 FROM ai_analysis_chapters WHERE job_id = ? AND candidate_json IS NULL LIMIT 1',
        ).get(job.id)) this.options.onAnalysisComplete(job.book_id, job.id);
      });
      this.options.onChapterAnalyzed?.(job.book_id);
      if (job.automatic) {
        this.db.prepare('DELETE FROM ai_analysis_starts WHERE job_id=? AND (ordinal=? OR expires<=?)').run(job.id,chapter.ordinal,Date.now());
        // Release the lease between chapters so a new foreground request can go first.
        if (!this.inventory.refresh(job.book_id) && this.row(job.id)?.automatic) {
          this.setStatus(job.id, 'ready', null, null, this.owner);
        }
        return;
      }
    }
  }

  private chunkCheckpoint(task: JobRow & { base_analysis_id: string }, chapter: ReadingChapter, inputs: ReadingInput[], guard: () => void,
    onUsage: (usage: AiUsage, alreadyRecorded?: boolean) => void, selection: () => AiSelection) {
    const chapterId = chapter.id;
    const byIndex = new Map(inputs.map((input) => [input.index, input]));
    const get = this.db.prepare(`SELECT candidate_json, input_digest, structure_version FROM ai_analysis_chunks
      WHERE job_id = ? AND chapter_id = ? AND chunk_index = ?`);
    return {
      get: (index: number, input = byIndex.get(index)) => {
        const row = get.get(task.id, chapterId, index);
        if (!row) return;
        const legacy = row.input_digest === null && row.structure_version === null;
        if (!legacy && (!input || row.input_digest !== input.digest || row.structure_version !== readingStructureVersion)) return;
        const { characters, dialogue, decisions } = JSON.parse(row.candidate_json as string) as AiChunkCandidate;
        const reading = input && (legacy ? readLegacyReadingCheckpoint(this.db, 'analysis', task.id, chapter, input)?.chunk
          : readReadingCheckpoint(this.db, 'analysis', task.id, chapterId, input)?.chunk);
        return { characters, dialogue, ...(decisions && { decisions }), ...(reading && { reading }) };
      },
      save: (index: number, candidate: AiChunkCandidate, usage: AiUsage) => {
        const { reading, ...roles } = candidate;
        const input = byIndex.get(index);
        try {
          withImmediateTransaction(this.db, () => {
            guard();
            const saved = this.db.prepare(`INSERT INTO ai_analysis_chunks (job_id, chapter_id, chunk_index, candidate_json, input_digest, structure_version)
              VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(job_id, chapter_id, chunk_index) DO UPDATE SET
              candidate_json = excluded.candidate_json, input_digest = excluded.input_digest, structure_version = excluded.structure_version
              WHERE ai_analysis_chunks.input_digest IS NOT excluded.input_digest
                OR ai_analysis_chunks.structure_version IS NOT excluded.structure_version`)
              .run(task.id, chapterId, index, JSON.stringify(roles), input?.digest ?? null, input ? readingStructureVersion : null);
            if (saved.changes && input && reading && matchesReadingInput(reading, input)) {
              const model = selection();
              saveReadingCheckpoint(this.db, 'analysis', task, chapterId, reading, model.accountId, model.modelId);
            }
            this.db.prepare("UPDATE ai_analysis_jobs SET retry_count = 0, retry_history = '[]' WHERE id = ? AND retry_count > 0").run(task.id);
            onUsage(usage, !saved.changes);
          });
        } catch (error) {
          onUsage(usage);
          throw error;
        }
      },
    };
  }

  private chapterCandidates(id: string, limit = -1, offset = 0) {
    const rows = this.db.prepare(`SELECT chapter_id, ordinal, candidate_json FROM ai_analysis_chapters
      WHERE job_id = ? AND candidate_json IS NOT NULL ORDER BY completed_sequence, ordinal LIMIT ? OFFSET ?`).iterate(id, limit, offset);
    return Array.from(rows as Iterable<ChapterRow>, (chapter) => ({ chapterId: chapter.chapter_id, ordinal: chapter.ordinal,
      ...JSON.parse(chapter.candidate_json!) as StoredChapter }));
  }

  private reviewEvidence(id: string) {
    const spans = new Map<string, ReturnType<typeof spanValidator>>();
    return (value: unknown): AiEvidence => {
      const item = object(value, 'invalid_revision');
      const chapterId = requiredText(item.chapterId, 200, 'invalid_revision');
      let validator = spans.get(chapterId);
      if (!validator) {
        const chapter = this.db.prepare(`SELECT c.id, c.ordinal, c.title, c.text FROM chapters c JOIN ai_analysis_chapters a
          ON a.chapter_id = c.id AND a.content_hash = c.content_hash WHERE a.job_id = ? AND a.chapter_id = ?`)
          .get(id, chapterId) as AiChapter | undefined;
        if (!chapter) throw new AiJobError('invalid_revision', 400);
        validator = spanValidator(chapter, 'invalid_revision');
        spans.set(chapterId, validator);
      }
      return validator(item);
    };
  }

  private patchCandidate(id: string, base: AiCandidate, value: unknown): AiCandidate {
    const code = 'invalid_revision';
    const patch = object(value, code);
    assertFields(patch, ['characters', 'dialogue'], code);
    const characters = new Map(base.characters.map((item) => [item.id, item]));
    const merges = new Map<string, string>();
    const edited = new Set<string>();
    const checkNames = new Set<string>();
    const evidence = this.reviewEvidence(id);
    for (const value of array(patch.characters ?? [], code)) {
      const item = object(value, code);
      assertFields(item, ['id', 'name', 'aliases', 'gender', 'age', 'personality', 'confidence', 'evidence', 'mergeInto'], code);
      const characterId = requiredText(item.id, 200, code);
      const current = characters.get(characterId);
      if (!current || edited.has(characterId)) throw new AiJobError(code, 400);
      edited.add(characterId);
      if (item.mergeInto !== undefined) {
        const target = requiredText(item.mergeInto, 200, code);
        if (target === characterId || !characters.has(target)) throw new AiJobError(code, 400);
        merges.set(characterId, target);
        checkNames.add(target);
      }
      if (item.aliases !== undefined || item.name !== undefined) checkNames.add(characterId);
      if (item.aliases !== undefined && !Array.isArray(item.aliases)) throw new AiJobError(code, 400);
      const fields = { ...current, ...item };
      const reviewed = characterFields(fields, code, item.evidence === undefined ? (span) => span as AiEvidence : evidence);
      characters.set(characterId, { ...reviewed, aliases: distinctAliases(reviewed.aliases), id: characterId });
    }
    for (const [sourceId, targetId] of merges) {
      if (merges.has(targetId)) throw new AiJobError(code, 400);
      const source = characters.get(sourceId)!;
      const target = characters.get(targetId)!;
      characters.set(targetId, {
        ...target,
        aliases: distinctAliases([...target.aliases, source.name, ...source.aliases]).filter((name) => nameKey(name) !== nameKey(target.name)),
        personality: [...new Set([...target.personality, ...source.personality])],
        evidence: [...new Map([...target.evidence, ...source.evidence].map((span) => [spanKey(span), span])).values()],
      });
      characters.delete(sourceId);
    }
    checkRoleNames(base.characters, [...characters.values()], checkNames, merges);
    const dialogue = new Map(base.dialogue.map((line) => [spanKey(line), {
      ...line, characterId: line.characterId === null ? null : merges.get(line.characterId) ?? line.characterId,
    }]));
    const reassigned = new Set<string>();
    for (const value of array(patch.dialogue ?? [], code)) {
      const item = object(value, code);
      assertFields(item, ['chapterId', 'start', 'end', 'characterId'], code);
      const { start, end } = item;
      const chapterId = requiredText(item.chapterId, 200, code);
      if (typeof start !== 'number' || typeof end !== 'number') throw new AiJobError(code, 400);
      const key = spanKey({ chapterId, start, end });
      const existing = dialogue.get(key);
      const characterId = item.characterId === null ? null : requiredText(item.characterId, 200, code);
      if (!existing || reassigned.has(key) || (characterId !== null && !characters.has(characterId))) {
        throw new AiJobError(code, 400);
      }
      reassigned.add(key);
      dialogue.set(key, { ...existing, characterId });
    }
    return { characters: [...characters.values()], dialogue: [...dialogue.values()] };
  }

  private reviewedCandidate(id: string, input: Record<string, unknown>): AiCandidate {
    const evidence = this.reviewEvidence(id);
    const ids = new Set<string>();
    const characters = array(input.characters, 'invalid_revision').map((value) => {
      const item = object(value, 'invalid_revision');
      const characterId = requiredText(item.id, 200, 'invalid_revision');
      if (ids.has(characterId)) throw new AiJobError('invalid_revision', 400);
      ids.add(characterId);
      return { id: characterId, ...characterFields(item, 'invalid_revision', evidence) };
    });
    const dialogue = array(input.dialogue, 'invalid_revision').map((value) => {
      const item = object(value, 'invalid_revision');
      const characterId = item.characterId === null ? null : requiredText(item.characterId, 200, 'invalid_revision');
      if (characterId !== null && !ids.has(characterId)) throw new AiJobError('invalid_revision', 400);
      return { ...evidence(item), characterId };
    });
    return { characters, dialogue };
  }
}

function object(value: unknown, code: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new AiJobError(code, 400);
  return value as Record<string, unknown>;
}

function assertFields(value: Record<string, unknown>, allowed: string[], code: string): void {
  if (Object.keys(value).some((key) => !allowed.includes(key))) throw new AiJobError(code, 400);
}

function array(value: unknown, code: string): unknown[] {
  if (!Array.isArray(value)) throw new AiJobError(code, 400);
  return value;
}

function requiredText(value: unknown, limit: number, code: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > limit) throw new AiJobError(code, 400);
  return value.trim();
}

function characterFields(item: Record<string, unknown>, code: string, evidence: (value: unknown) => AiEvidence) {
  const age = typeof item.age === 'number' && Number.isFinite(item.age) && item.age >= 0 ? item.age
    : item.age == null ? null : requiredText(item.age, 200, code);
  const personality = typeof item.personality === 'string' ? [item.personality] : item.personality ?? [];
  const confidence = item.confidence ?? null;
  if (confidence !== null && (typeof confidence !== 'number' || !Number.isFinite(confidence) || confidence < 0 || confidence > 1)) {
    throw new AiJobError(code, 400);
  }
  return {
    name: requiredText(item.name, 200, code),
    aliases: [...new Set(array(item.aliases ?? [], code).map((alias) => requiredText(alias, 200, code)))],
    gender: item.gender == null ? null : requiredText(item.gender, 200, code),
    age,
    confidence,
    personality: [...new Set(array(personality, code).map((trait) => requiredText(trait, 500, code)))],
    evidence: array(item.evidence ?? [], code).map(evidence),
  };
}

function spanValidator(chapter: AiChapter, code: string) {
  const paragraphs = [...chapter.text.matchAll(/[^\r\n]+/gu)].filter((part) => part[0].trim());
  const locate = (offset: number) => {
    let low = 0;
    let high = paragraphs.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (paragraphs[middle].index <= offset) low = middle + 1;
      else high = middle;
    }
    const part = paragraphs[low - 1];
    return part && offset < part.index + part[0].length ? low - 1 : -1;
  };
  return (value: unknown): AiEvidence => {
    const item = object(value, code);
    const { start, end } = item;
    if (typeof start !== 'number' || typeof end !== 'number' || !Number.isSafeInteger(start)
      || !Number.isSafeInteger(end) || start < 0 || end <= start || end > chapter.text.length) throw new AiJobError(code, 400);
    const quote = chapter.text.slice(start, end);
    const paragraphIndex = locate(start);
    const endParagraphIndex = locate(end - 1);
    if (paragraphIndex < 0 || endParagraphIndex < 0 || !quote.isWellFormed() || (item.quote !== undefined && item.quote !== quote)) {
      throw new AiJobError(code, 400);
    }
    return { chapterId: chapter.id, paragraphIndex, endParagraphIndex, start, end, quote };
  };
}

function validateChapter(chapter: AiChapter, output: AiChapterCandidate): StoredChapter & { reading: ReadingChunk[] } {
  const code = 'invalid_output';
  const item = object(output, code);
  const evidence = spanValidator(chapter, code);
  return {
    reading: output.reading ?? [],
    characters: array(item.characters, code).map((value) => characterFields(object(value, code), code, evidence)),
    dialogue: array(item.dialogue, code).map((value) => {
      const line = object(value, code);
      return { ...evidence(line), speaker: line.character_name == null ? null : requiredText(line.character_name, 200, code) };
    }),
  };
}

const spanKey = ({ chapterId, start, end }: Pick<AiEvidence, 'chapterId' | 'start' | 'end'>) => `${chapterId}:${start}:${end}`;

function observedValues<T extends string | number>(values: Array<T | null>): Set<T> {
  return new Set(values.filter((value): value is T => value !== null && value !== 'unknown'));
}

function uniqueValue<T>(values: Set<T>): T | null {
  return values.size === 1 ? values.values().next().value! : null;
}

function mergeChapters(jobId: string, chapters: StoredChapter[], seed?: { saved: AiCandidate; state: RoleState }): AiCandidate {
  const names = new Map<string, string>();
  const aliasOwners = new Map<string, Set<string>>();
  const groups = new Map<string, StoredChapter['characters']>();
  const preferredNames = new Map<string, string>();
  const lines = new Map<string, AiDialogue>();
  let distinctNames = seed?.state.reserved ?? 0;
  const removed = new Set(seed?.state.removed);
  const reviewed = new Map<string, Set<string>>();
  const addAlias = (index: Map<string, Set<string>>, alias: string, id: string) => {
    const owners = index.get(alias) ?? new Set<string>();
    owners.add(id);
    index.set(alias, owners);
  };

  for (const { id, ...role } of seed?.saved.characters ?? []) {
    groups.set(id, [role]);
    preferredNames.set(id, role.name);
    names.set(nameKey(role.name), id);
    for (const name of [role.name, ...role.aliases]) addAlias(reviewed, nameKey(name), id);
    for (const alias of role.aliases) addAlias(aliasOwners, nameKey(alias), id);
  }
  for (const line of seed?.saved.dialogue ?? []) lines.set(spanKey(line), line);

  // Attribute a chapter with the evidence known at that point. A later chapter
  // may add aliases or evidence, but cannot change already generated dialogue.
  for (const chapter of chapters) {
    const chapterNames = new Map<string, string>();
    for (const character of chapter.characters) {
      const key = nameKey(character.name);
      if (chapterNames.has(key)) continue;
      const existing = names.get(key) ?? uniqueValue(reviewed.get(key) ?? new Set<string>());
      if (existing) {
        chapterNames.set(key, existing);
        continue;
      }
      const newId = `${jobId}:${++distinctNames}`;
      const earlierOwners = aliasOwners.get(key);
      const directlyNamed = new Set(character.aliases.flatMap((alias) => {
        const normalized = nameKey(alias);
        if (reviewed.has(normalized)) return [...reviewed.get(normalized)!];
        const id = names.get(normalized);
        return id ? [id] : [];
      }));
      const known = removed.has(key) ? null : earlierOwners ? uniqueValue(earlierOwners) : uniqueValue(directlyNamed);
      const id = known ?? newId;
      const preferred = preferredNames.get(id);
      if (!preferred || (!reviewed.has(nameKey(preferred)) && !earlierOwners &&
          character.aliases.some((alias) => nameKey(alias) === nameKey(preferred)))) {
        preferredNames.set(id, character.name);
      }
      chapterNames.set(key, id);
    }
    const chapterAliases = new Map<string, Set<string>>();
    for (const character of chapter.characters) {
      const key = nameKey(character.name);
      const id = chapterNames.get(key)!;
      names.set(key, id);
      const items = groups.get(id) ?? [];
      const aliases = seed ? character.aliases.filter((alias) => {
        const normalized = nameKey(alias);
        const owners = reviewed.get(normalized);
        return !removed.has(normalized) && (!owners || uniqueValue(owners) === id);
      }) : character.aliases;
      items.push({ ...character, aliases });
      groups.set(id, items);
      for (const alias of aliases.map(nameKey)) {
        if (key === alias) continue;
        addAlias(chapterAliases, alias, id);
        addAlias(aliasOwners, alias, id);
      }
    }
    for (const { speaker, ...span } of chapter.dialogue) {
      const name = speaker ? nameKey(speaker) : '';
      const local = chapterAliases.get(name);
      const characterId = reviewed.has(name) ? uniqueValue(reviewed.get(name)!) : chapterNames.get(name) ?? (local ? uniqueValue(local)
        : names.get(name) ?? uniqueValue(aliasOwners.get(name) ?? new Set<string>()));
      const key = spanKey(span);
      const previous = lines.get(key);
      lines.set(key, { ...span, characterId: previous && previous.characterId !== characterId ? null : characterId });
    }
  }
  const characters = [...groups].map(([id, items]) => {
    const name = preferredNames.get(id)!;
    const key = nameKey(name);
    const genders = observedValues(items.map((item) => item.gender));
    const ages = observedValues(items.map((item) => item.age));
    const scores = items.flatMap((item) => item.confidence == null ? [] : [item.confidence]);
    // Use the lowest supplied score when observations agree, and leave the score unset on conflicts.
    const confidence = scores.length && genders.size <= 1 && ages.size <= 1
      ? scores.reduce((lowest, score) => Math.min(lowest, score), 1) : null;
    return {
      id, name,
      aliases: distinctAliases(items.flatMap((item) => [item.name, ...item.aliases]).filter((name) => nameKey(name) !== key)),
      gender: uniqueValue(genders), age: uniqueValue(ages), confidence,
      personality: [...new Set(items.flatMap((item) => item.personality))],
      evidence: [...new Map(items.flatMap((item) => item.evidence).map((item) => [spanKey(item), item])).values()],
    };
  });
  return { characters, dialogue: [...lines.values()] };
}
