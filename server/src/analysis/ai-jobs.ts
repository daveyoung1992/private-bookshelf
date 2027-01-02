import { coverage, currentSource } from './chapter-heads.ts';
import { AnalysisInventory, type AnalysisWindow } from './analysis-inventory.ts';
import { activeChapter, commitChapterHead, hasFullCoverage, initChapterHeads } from './chapter-heads.ts';
import {
  addTargets, assertAdmin, chapterDemand, claimChapter, clearCheckpoints, dispatchChapter, finishIfSatisfied,
  initChapterExecution, normalizeTarget, recoverExecutions, reuseChapter, reuseTargets, type AnalysisRange, type AnalysisTarget, type Execution,
} from './chapter-execution.ts';
import { createHash, randomUUID } from 'node:crypto';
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
  AiJobError, assertNoActiveJob, assertRequestModel, competingJob, requestModel, leaseDuration,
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
  targeted?: boolean;
  review?: { ordinal:number; resultId:number; revisionId:string };
  mode?: AnalysisTarget['mode'];
  reusedChapters?: number;
  ranges?: AnalysisRange[];
  current: boolean;
};

type JobRow = {
  id: string; book_id: string; content_hash: string; content_version: number;
  account_id: string; model_id: string; config_id: string; status: AiJobStatus; error: string | null;
  retry_at: string | null; requested_by: string; created_at: string; updated_at: string; finished_at: string | null;
  automatic: number; chapter_count: number; completed: number; is_current: number; owner: string | null; retry_count: number; retry_history: string;
  pending_review: string | null;
  targeted: number; scope_mode: 'legacy' | AnalysisTarget['mode']; ranges_json: string | null; reused: number;
};
type ClaimedJob = JobRow & { work: Execution };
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
  generation?: number;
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
  (SELECT json_object('ordinal',ordinal,'resultId',result_id,'revisionId',revision_id)
    FROM ai_chapter_reviews WHERE job_id=j.id) AS pending_review,
  (SELECT count(*) FROM ai_analysis_chapters c WHERE c.job_id=j.id AND c.reused_from_job_id IS NOT NULL) AS reused,
  (SELECT count(*) FROM ai_analysis_chapters c WHERE c.job_id = j.id AND c.candidate_json IS NOT NULL) AS completed,
  EXISTS(SELECT 1 FROM books b WHERE b.id = j.book_id
    AND b.content_hash = j.content_hash AND b.content_version = j.content_version) AS is_current
  FROM ai_analysis_jobs j`;

function publicJob(row: JobRow): AiJob {
  return {
    id: row.id, bookId: row.book_id, contentHash: row.content_hash, contentVersion: row.content_version,
    accountId: row.account_id, modelId: row.model_id, status: row.status, error: row.error, retryAt: row.retry_at,
    requestedBy: row.requested_by, createdAt: row.created_at, updatedAt: row.updated_at, finishedAt: row.finished_at,
    totalChapters: row.chapter_count, completedChapters: row.completed - Number(!!row.pending_review || row.error==='review_discarded'), current: row.is_current === 1,
    ...(row.pending_review && { review: JSON.parse(row.pending_review) }),
    targeted: Boolean(row.targeted), reusedChapters: row.reused,
    ...(row.scope_mode !== 'legacy' && { mode: row.scope_mode }),
    ...(row.ranges_json && { ranges: JSON.parse(row.ranges_json) }),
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
  private active?: ClaimedJob;
  onRoleMerge?: (merge: RoleMerge) => void;
  private readonly adminResults = new Map<string, { version: string; result: AiCandidate; chapters: { chapterId: string; ordinal: number; title: string }[] }>();
  private timer?: ReturnType<typeof setTimeout>;
  private controller?: AbortController;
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
    this.inventory = withImmediateTransaction(db, () => {
      const migrateTargets = initChapterExecution(db);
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
      return new AnalysisInventory(db, options.analysisWindow, migrateTargets);
    });
    this.readingJobs = new ReadingJobs(db, settings, options, (bookId) => this.getCastAnalysis(bookId)?.id ?? null,
      bookId => {
        this.inventory.refresh(bookId);
        this.wake();
      });
    withImmediateTransaction(db, () => initChapterHeads(db));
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

  startTarget(bookId: string, userId: string, input: AnalysisTarget): AiJob {
    const target = normalizeTarget(input);
    return this.enqueue(bookId, userId, false, undefined, target.analysis_base, target)!;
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
        AND j.targeted=0 AND NOT EXISTS (SELECT 1 FROM ai_analysis_work w WHERE w.job_id=j.id AND w.in_flight=1)
        AND NOT EXISTS (SELECT 1 FROM ai_analysis_jobs newer WHERE newer.book_id=j.book_id
          AND newer.content_version=j.content_version AND newer.content_hash=j.content_hash
          AND newer.targeted=0 AND newer.automatic=j.automatic AND newer.rowid>j.rowid)
        AND NOT ${competingJob('tts_reading_jobs', 'j')}`)
      .run(new Date(now).toISOString(), maxRetries, now));
    this.wake();
    return Number(changes);
  }

  private enqueue(bookId: string, userId: string, automatic: boolean, expected?: BookVersion, analysisBase?: string,
    target?: AnalysisTarget): AiJob | null {
    const job = withImmediateTransaction(this.db, () => {
      const book = this.db.prepare('SELECT id AS book_id, content_hash, content_version FROM books WHERE id = ?')
        .get(bookId) as BookVersion | undefined;
      if (!book) throw new AiJobError('book_not_found', 404);
      if (target) {
        assertAdmin(this.db, userId);
        const previous = this.db.prepare(`${jobSelect} WHERE j.requested_by=? AND j.book_id=? AND j.request_id=?`)
          .get(userId, bookId, target.request_id) as JobRow | undefined;
        if (previous) {
          if (previous.scope_mode !== target.mode || previous.ranges_json !== JSON.stringify(target.ranges) ||
              `${previous.content_version}:${previous.content_hash}` !== analysisBase) throw new AiJobError('request_conflict');
          return publicJob(previous);
        }
      }
      if (analysisBase !== undefined && analysisBase !== `${book.content_version}:${book.content_hash}`) {
        throw new AiJobError('book_changed');
      }
      if (expected && (expected.content_version !== book.content_version || expected.content_hash !== book.content_hash)) return null;
      if (!target) {
        const existing = this.db.prepare(`${jobSelect} WHERE j.book_id=? AND j.content_hash=? AND j.content_version=?
          AND j.targeted=0 AND j.automatic=? AND (j.automatic=1 OR j.status IN ('queued','running','paused','waiting_quota'))
          ORDER BY j.rowid DESC LIMIT 1`).get(bookId, book.content_hash, book.content_version, Number(automatic)) as JobRow | undefined;
        if (existing) {
          if (automatic) this.db.prepare('DELETE FROM ai_analysis_deferred WHERE book_id=?').run(bookId);
          return publicJob(existing);
        }
      }
      try {
        assertNoActiveJob(this.db, 'tts_reading_jobs', book);
      } catch (error) {
        if (!automatic || !(error instanceof AiJobError)) throw error;
        this.db.prepare(`INSERT INTO ai_analysis_deferred (book_id, content_version, content_hash, requested_by)
          VALUES (?, ?, ?, ?) ON CONFLICT(book_id) DO UPDATE SET content_version = excluded.content_version,
          content_hash = excluded.content_hash, requested_by = excluded.requested_by`)
          .run(bookId, book.content_version, book.content_hash, userId);
        return null;
      }
      if (automatic) this.db.prepare('DELETE FROM ai_analysis_deferred WHERE book_id=?').run(bookId);
      if (!this.db.prepare('SELECT 1 FROM chapters WHERE book_id=?').get(bookId)) throw new AiJobError('no_chapters');
      const selected = nextModel(this.settings)?.selection;
      // Internal full runs keep their original fresh-analysis semantics. An existing import
      // continues to own its inventory independently, including after a full gap fill.
      const mode = target?.mode ?? (automatic || this.inventory.job(bookId) ? 'missing' : 'legacy');
      const id = randomUUID();
      const now = new Date().toISOString();
      this.db.prepare(`INSERT INTO ai_analysis_jobs
        (id, book_id, content_hash, content_version, account_id, model_id, config_id, status, error, requested_by,
         created_at, updated_at, chapter_count, automatic, targeted, scope_mode, request_id, ranges_json, requires_admin)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, EXISTS(SELECT 1 FROM users WHERE id=?))`)
        .run(id, bookId, book.content_hash, book.content_version, selected?.accountId ?? '', selected?.modelId ?? '',
          selected?.configId ?? '', selected ? null : 'not_configured', userId, now, now, Number(automatic), Number(!!target),
          mode, target?.request_id ?? null, target ? JSON.stringify(target.ranges) : null, userId);
      if (automatic) this.inventory.seed(id, bookId);
      else {
        addTargets(this.db, book, id, target);
        const ready = mode === 'missing' && reuseTargets(this.db, bookId, id);
        if (!ready && !selected) throw new AiJobError(this.settings.getDefault() ? 'model_unavailable' : 'not_configured');
      }
      return publicJob(this.row(id)!);
    });
    this.wake();
    return job;
  }

  resolveReview(id: string, adminId: string, action: 'adopt'|'discard', resultId: number, revisionId: string) {
    const result = withImmediateTransaction(this.db, () => {
      assertAdmin(this.db, adminId);
      const job = this.row(id);
      if (!job) throw new AiJobError('job_not_found',404);
      const pending = this.db.prepare(`SELECT p.*,r.job_id AS producer FROM ai_chapter_reviews p
        JOIN ai_chapter_results r ON r.id=p.result_id WHERE p.job_id=? AND p.result_id=? AND p.revision_id=?`)
        .get(id,resultId,revisionId);
      if (!pending || job.status !== 'failed' || job.error !== 'revision_conflict') throw new AiJobError('revision_conflict');
      if (action === 'adopt') {
        const current = currentSource(this.db,job.book_id);
        const head = this.db.prepare(`SELECT result_id FROM ai_current_chapter_heads WHERE book_id=? AND chapter_id=?`)
          .get(job.book_id,pending.chapter_id!);
        if (!job.is_current || current?.revision_id !== revisionId || !head ||
          (head.result_id !== pending.prior_id && head.result_id !== pending.result_id)) throw new AiJobError('revision_conflict');
        if (head.result_id === pending.prior_id) commitChapterHead(this.db,String(pending.producer),String(pending.chapter_id),current.id,true);
        this.setStatus(id,job.completed===job.chapter_count ? 'ready' : 'queued');
        if (job.completed===job.chapter_count && hasFullCoverage(this.db,job.book_id)) this.options.onAnalysisComplete?.(job.book_id,id);
      } else if (action==='discard') this.setStatus(id,'canceled','review_discarded');
      else throw new AiJobError('invalid_action',400);
      this.db.prepare('DELETE FROM ai_chapter_reviews WHERE job_id=?').run(id);
      return publicJob(this.row(id)!);
    });
    this.wake();
    return result;
  }

  action(id: string, action: AiJobAction, validateParent?: () => void): AiJob | null {
    if (!Object.hasOwn(transitions, action)) throw new AiJobError('invalid_action', 400);
    const transition = transitions[action];
    const job = withImmediateTransaction(this.db, () => {
      const row = this.row(id);
      if (!row) return null;
      validateParent?.();
      if (row.pending_review) throw new AiJobError('revision_conflict');
      if (transition.to === 'queued') {
        if (!row.is_current) throw new AiJobError('book_changed');
        if (row.targeted) assertAdmin(this.db, row.requested_by);
        if (row.error === 'revision_conflict') throw new AiJobError('revision_conflict');
        assertNoActiveJob(this.db, 'tts_reading_jobs', row);
      }
      if (row.status === transition.to) return publicJob(row);
      if (!transition.from.includes(row.status)) throw new AiJobError('invalid_transition');
      this.setStatus(id, transition.to, transition.to === 'queued' && !row.account_id ? 'not_configured' : null);
      if (action === 'retry') this.db.prepare("UPDATE ai_analysis_jobs SET retry_count=0,retry_history='[]' WHERE id=?").run(id);
      if (transition.to === 'queued') {
        if (row.automatic) this.inventory.refresh(row.book_id);
        else if (row.scope_mode !== 'legacy') reuseTargets(this.db, row.book_id, id);
      } else {
        if (action === 'cancel') this.db.prepare('DELETE FROM ai_analysis_starts WHERE job_id=?').run(id);
        this.fenceUnused(row);
      }
      return publicJob(this.row(id)!);
    });
    if (this.active && !this.owns(this.active)) this.controller?.abort();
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
    const candidate = mergeChapters(id, chapters, undefined, row.targeted ? new Map([['', row.book_id]]) : undefined);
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
        : mergeChapters(id, this.chapterCandidates(id), undefined, status.job.targeted ? new Map([['', status.job.bookId]]) : undefined);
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

  // Freeze identities assigned by the original progressive scan before changing any
  // of its inputs. New identities then depend on the book and normalized name only.
  private preserveCharacterKeys(bookId: string) {
    const source = currentSource(this.db,bookId);
    if (!source || this.db.prepare('SELECT 1 FROM ai_character_keys WHERE root_job=? LIMIT 1').get(source.root_job)) return;
    const previous = this.effectiveAnalysis(bookId)?.read();
    const insert = this.db.prepare('INSERT OR IGNORE INTO ai_character_keys VALUES(?,?,?)');
    insert.run(source.root_job, '', bookId);
    for (const role of previous?.characters ?? []) insert.run(source.root_job,nameKey(role.name),role.id);
  }

  /** The binding survives changes to chapter coverage. A snapshot captures immutable
   * result IDs, so a late read never observes a different set of chapters. */
  private effectiveAnalysis(bookId: string) {
    const source = currentSource(this.db, bookId);
    if (!source) return null;
    const covered = this.db.prepare(`SELECT h.chapter_id,h.result_id,e.result_id AS published_id
      FROM ai_current_chapter_heads h LEFT JOIN ai_publication_heads e
      ON e.revision_id=? AND e.chapter_id=h.chapter_id WHERE h.book_id=? ORDER BY h.ordinal`)
      .all(source.revision_id,bookId);
    const publishedId = source.revision_id;
    const jobId = source.root_job;
    const extra = covered.filter(row => row.result_id !== row.published_id).map(row => row.result_id);
    const read = () => {
      const saved = publishedId ? revisionOf(this.revisionRow(jobId,publishedId)!) : undefined;
      if (!extra.length && saved) return saved;
      const role = publishedId && this.roleRow(publishedId);
      if (saved) {
        const replaced = new Set(covered.filter(c => c.published_id && c.result_id !== c.published_id).map(c => c.chapter_id));
        saved.dialogue = saved.dialogue.filter(line => !replaced.has(line.chapterId));
        for (const person of saved.characters) person.evidence = person.evidence.filter(span => !replaced.has(span.chapterId));
      }
      const parts = this.db.prepare(`SELECT a.candidate_json FROM ai_chapter_results r
        JOIN ai_analysis_chapters a ON a.job_id=r.job_id AND a.chapter_id=r.chapter_id
        WHERE r.id IN (SELECT value FROM json_each(?)) ORDER BY r.id`).all(JSON.stringify(extra));
      const seed = saved ? { saved, state: role ? JSON.parse(role.state_json) as RoleState : roleState(jobId,saved,saved) } : undefined;
      const keys = new Map(this.db.prepare('SELECT name_key,character_id FROM ai_character_keys WHERE root_job=?')
        .all(jobId).map(row => [String(row.name_key), String(row.character_id)]));
      if (source.targeted) keys.set('',bookId);
      const result = mergeChapters(jobId, parts.map(row => JSON.parse(String(row.candidate_json)) as StoredChapter), seed, keys);
      return saved ? { ...saved, ...result } : result;
    };
    return { id: source.id, jobId, publishedId, completedChapterIds: covered.map(row => String(row.chapter_id)), read };
  }

  getPublishedRevision(bookId: string): {
    id: string; read: () => AiRevision; complete: boolean; completedChapters: number; totalChapters: number;
  } | null {
    const source = currentSource(this.db,bookId);
    if (!source?.revision_id) return null;
    const counts = coverage(this.db,bookId);
    const snapshot = this.effectiveAnalysis(bookId)!;
    return { id: source.revision_id, complete: counts.complete, completedChapters: counts.completed,
      totalChapters: counts.total, read: () => snapshot.read() as AiRevision };
  }

  private currentCastJob(bookId: string) {
    const source = currentSource(this.db,bookId);
    return source && { jobId: source.root_job, id: source.id,
      published: source.revision_id ? { id: source.revision_id } : null };
  }

  getBriefSource(bookId: string) {
    const binding = this.effectiveAnalysis(bookId);
    if (!binding) return null;
    const counts = coverage(this.db,bookId);
    return { id: binding.id, jobId: binding.jobId, completedChapters: counts.completed,
      generation: counts.generation, complete: counts.complete, read: binding.read };
  }

  getCastAnalysisId(bookId: string): string | null {
    return currentSource(this.db,bookId)?.id ?? null;
  }

  getCastAnalysis(bookId: string): AiCastAnalysis | null {
    const binding = this.effectiveAnalysis(bookId);
    if (!binding) return null;
    const { id, jobId, publishedId, completedChapterIds, read } = binding;
    return { id, completedChapterIds, generation: coverage(this.db,bookId).generation,
      roleSource: { jobId, baseRevisionId: publishedId }, read };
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
          (input.expectedCompletedChapters !== undefined && input.expectedCompletedChapters !== coverage(this.db, job.book_id).completed))) {
        throw new AiJobError('revision_conflict');
      }
      let candidate: AiCandidate;
      let state: RoleState | undefined;
      if (input.patch !== undefined) {
        if (input.characters !== undefined || input.dialogue !== undefined) throw new AiJobError('invalid_revision', 400);
        const base = edit ? this.effectiveAnalysis(job.book_id)!.read()
          : latest ? this.liveRevision(id, latest, job.completed) : mergeChapters(id, this.chapterCandidates(id));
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
        // Publishing a historical subset as a book would hide unrelated chapter results.
        if (!edit && this.db.prepare(`SELECT 1 FROM ai_current_chapter_heads h WHERE h.book_id=? AND h.job_id<>? LIMIT 1`)
          .get(job.book_id, job.id)) throw new AiJobError('revision_conflict');
        this.db.prepare(`INSERT INTO ai_publication_heads(revision_id,chapter_id,result_id)
          SELECT ?,chapter_id,result_id FROM ai_current_chapter_heads WHERE book_id=?`).run(revision.id,job.book_id);
        this.db.prepare(`UPDATE ai_chapter_sources SET root_job=? WHERE book_id=? AND content_hash=? AND content_version=?`)
          .run(id,job.book_id,job.content_hash,job.content_version);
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
        if (coverage(this.db, job.book_id).complete && (!edit || edit.mergeInto)) {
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
    if (this.active?.book_id === bookId) this.controller?.abort();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.readingJobs.close();
    clearTimeout(this.timer);
    this.controller?.abort();
    if (this.active) this.release(this.active);
  }

  private row(id: string): JobRow | undefined {
    return this.db.prepare(`${jobSelect} WHERE j.id = ?`).get(id) as JobRow | undefined;
  }

  private wake(delay = 0): void {
    if (this.closed || !this.started || this.active) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.tick(), delay);
    if (delay > 0) this.timer.unref();
  }

  refreshDemand(bookId: string) {
    if (this.inventory.refresh(bookId)) this.wake();
  }

  prepare(bookId:string, ordinal:number, userId?:string) {
    const chapter = this.db.prepare('SELECT id FROM chapters WHERE book_id=? AND ordinal=?').get(bookId, ordinal);
    if (!chapter) return 'unavailable';
    if (activeChapter(this.db, bookId, String(chapter.id))) return 'ready';
    if (!nextModel(this.settings)) return 'unavailable';
    const job = this.inventory.job(bookId);
    if (job && ['queued','waiting_quota','running','ready'].includes(job.status)) {
      if (userId) {
        this.inventory.start(job.id, userId, ordinal);
        this.refreshDemand(bookId);
      }
      if (this.inventory.needs(job, ordinal)) return 'preparing';
    }
    const pending = this.db.prepare(`SELECT 1 FROM ai_analysis_chapters c JOIN ai_analysis_jobs j ON j.id=c.job_id
      JOIN books b ON b.id=j.book_id AND b.content_version=j.content_version AND b.content_hash=j.content_hash
      WHERE b.id=? AND c.chapter_id=? AND j.automatic=0 AND j.status IN ('queued','running','waiting_quota')`)
      .get(bookId, chapter.id);
    return pending ? 'preparing' : 'unavailable';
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

  private claim(): ClaimedJob | undefined {
    return withImmediateTransaction(this.db, () => {
      const time = Date.now();
      const now = new Date(time).toISOString();
      recoverExecutions(this.db, time);
      const selection = nextModel(this.settings)?.selection;
      // A delay may belong to a different model than the last request. A NULL retry model scopes it to the account.
      const pending = this.db.prepare(`SELECT j.id, j.retry_at, j.requires_admin,
          CASE WHEN j.retry_account_id IS NOT NULL AND j.retry_model_id IS NULL THEN j.retry_account_id
            WHEN j.retry_account_id IS NULL AND (j.status = 'waiting_quota' OR j.error IS NULL) THEN j.account_id END AS deferred_account
        FROM ai_analysis_jobs j LEFT JOIN ai_analysis_turns turn ON turn.book_id=j.book_id
        WHERE j.owner IS NULL AND NOT ${competingJob('tts_reading_jobs', 'j')}
        AND (? OR j.error IS NULL OR j.error NOT IN ('not_configured', 'model_unavailable') OR NOT EXISTS (
          SELECT 1 FROM books b WHERE b.id = j.book_id AND b.content_version = j.content_version AND b.content_hash = j.content_hash))
        AND j.status IN ('queued', 'waiting_quota')
        AND (j.retry_at IS NULL OR j.retry_at <= ?
          OR coalesce(j.retry_account_id, j.account_id) <> ?
          OR (CASE WHEN j.retry_account_id IS NOT NULL THEN j.retry_model_id
            WHEN j.status = 'queued' AND j.error IS NOT NULL THEN j.model_id END) <> ?)
        ORDER BY j.demand_priority DESC, turn.rowid, j.updated_at, j.rowid`)
        .all(Number(Boolean(selection)), now, selection?.accountId ?? null, selection?.modelId ?? null) as
        { id: string; requires_admin: number; retry_at: string | null; deferred_account: string | null }[];
      for (const entry of pending) {
        const job = this.row(entry.id)!;
        if (!job.is_current) { this.setStatus(job.id, 'failed', 'book_changed'); continue; }
        if (entry.requires_admin) {
          try { assertAdmin(this.db, job.requested_by); }
          catch (error) {
            if (!(error instanceof AiJobError)) throw error;
            this.setStatus(job.id, 'failed', error.code);
            continue;
          }
        }
        if (job.automatic && !this.inventory.refresh(job.book_id)) continue;
        let chapter = this.inventory.next(job);
        while (chapter && job.scope_mode !== 'legacy' && reuseChapter(this.db, job.book_id, job.id, chapter)) {
          chapter = this.inventory.next(job);
        }
        if (!chapter) { finishIfSatisfied(this.db, job.id); continue; }
        const work = claimChapter(this.db, job, chapter, randomUUID(), time, selection);
        if (!work) continue;
        if (entry.deferred_account && entry.retry_at && entry.retry_at > now) {
          deferAiAccount(entry.deferred_account, Date.parse(entry.retry_at));
        }
        this.db.prepare(`UPDATE ai_analysis_jobs SET status='running',owner=?,lease_until=?,error=NULL,
          retry_at=NULL,retry_account_id=NULL,retry_model_id=NULL,updated_at=? WHERE id=?`)
          .run(work.owner, time + leaseDuration, now, job.id);
        // Reinsert at the back of the same-priority rotation, regardless of the book's job count.
        this.db.prepare('INSERT OR REPLACE INTO ai_analysis_turns(book_id) VALUES(?)').run(job.book_id);
        return { ...this.row(job.id)!, work };
      }
    });
  }

  private async tick(): Promise<void> {
    if (this.closed || this.active) return;
    const job = this.claimOrPoll();
    if (!job) return;
    this.active = job;
    this.controller = new AbortController();
    const signal = this.controller.signal;
    const heartbeat = setInterval(() => {
      try {
        if (!this.renew(job)) this.controller?.abort();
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
          this.handleFailure(job, error);
        } catch {
          // A busy database leaves the pending chapter recoverable under its lease.
        }
      }
    } finally {
      clearInterval(heartbeat);
      if (!this.closed) {
        try { this.release(job); } catch { /* Recovery follows lease expiry. */ }
      }
      this.active = undefined;
      this.controller = undefined;
      this.readingJobs.wake();
      this.wake();
    }
  }

  private claimOrPoll(): ClaimedJob | undefined {
    try {
      const deferred = this.db.prepare(`SELECT d.* FROM ai_analysis_deferred d JOIN books b ON b.id = d.book_id
        AND b.content_version = d.content_version AND b.content_hash = d.content_hash
        WHERE NOT ${competingJob('tts_reading_jobs', 'd')}
        ORDER BY d.rowid LIMIT 1`).get() as (BookVersion & { requested_by: string }) | undefined;
      if (deferred) this.enqueue(deferred.book_id, deferred.requested_by, true, deferred);
      const job = this.claim();
      if (job) return job;
      const next = this.db.prepare(`SELECT min(due) AS at FROM (
        SELECT lease_until AS due FROM ai_analysis_jobs WHERE owner IS NOT NULL
        UNION ALL SELECT unixepoch(retry_at, 'subsec') * 1000 AS due FROM ai_analysis_jobs
        WHERE status IN ('queued','waiting_quota') AND owner IS NULL AND unixepoch(retry_at,'subsec') * 1000 > ?
        UNION ALL SELECT ? AS due FROM ai_analysis_deferred d JOIN books b ON b.id = d.book_id
          AND b.content_version = d.content_version AND b.content_hash = d.content_hash
        UNION ALL SELECT ? AS due FROM ai_analysis_jobs WHERE status IN ('queued','waiting_quota')
      )`).get(Date.now(), Date.now() + modelPollInterval, Date.now() + modelPollInterval) as { at: number | null };
      if (next.at !== null) this.wake(Math.max(0, Math.min(next.at - Date.now(), leaseDuration)));
    } catch {
      this.wake(1_000);
    }
  }

  private demand(job: BookVersion, work: Execution) {
    return chapterDemand(this.db, job, work).filter(row => this.inventory.needs(row, work.chapter.ordinal));
  }

  private fenceUnused(job: JobRow) {
    const slots = this.db.prepare(`SELECT w.owner,w.generation,w.dispatch_no,w.dispatched,w.chapter_id,c.ordinal,c.content_hash
      FROM ai_analysis_work w JOIN ai_analysis_chapters c ON c.job_id=? AND c.chapter_id=w.chapter_id
      WHERE w.book_id=? AND w.content_version=? AND w.content_hash=? AND c.content_hash=w.chapter_hash
        AND w.owner IS NOT NULL`).all(job.id, job.book_id, job.content_version, job.content_hash);
    for (const slot of slots) {
      const work = { owner: String(slot.owner), generation: Number(slot.generation),
        sequence: Number(slot.dispatch_no) + (slot.dispatched ? 0 : 1),
        chapter: { chapter_id: String(slot.chapter_id), ordinal: Number(slot.ordinal), content_hash: String(slot.content_hash), after_dispatch: null } };
      if (!this.demand(job, work).length) {
        // Keep the lock until the worker exits or expires, even across immediate resume.
        // Revoking ownership does not acknowledge a request already sent to the provider.
        this.db.prepare('UPDATE ai_analysis_work SET generation=generation+1 WHERE owner=?').run(work.owner);
      }
    }
  }

  private handleFailure(job: ClaimedJob, error: unknown, attempt?: AiSelection): void {
    withImmediateTransaction(this.db, () => {
      if (!this.owns(job)) return;
      this.db.prepare('UPDATE ai_analysis_work SET in_flight=0 WHERE owner=?').run(job.work.owner);
      const demands = this.demand(job, job.work);
      const id = demands.find(d => d.id === job.id)?.id ?? demands[0]?.id;
      if (!id) {
        if (job.automatic && !this.inventory.needs(job, job.work.chapter.ordinal)) this.inventory.refresh(job.book_id);
        else if (this.row(job.id)?.status === 'running') this.setStatus(job.id, 'failed', 'book_not_authorized');
        return;
      }
      const row = this.row(id)!;
      const history = retryHistory(row);
      const failure = requestFailure(error, attempt ?? selectionOf(row), this.settings,
        row.retry_count, this.options.retryBaseDelayMs ?? 1_000, !!attempt, history);
      if (attempt && failure.retryCount) rememberFailure(this.db, 'ai_analysis_jobs', id, history, attempt);
      this.setStatus(id, failure.status, failure.reason, failure.retryAt, failure.retryCount, failure.retryTarget);
      if (failure.status === 'queued' || failure.status === 'waiting_quota') {
        this.db.prepare(`UPDATE ai_analysis_work SET (retry_at,retry_count,retry_history,retry_account,retry_model)=(
          SELECT retry_at,retry_count,retry_history,coalesce(retry_account_id,account_id),
            CASE WHEN retry_account_id IS NULL THEN model_id ELSE retry_model_id END
          FROM ai_analysis_jobs WHERE id=?) WHERE owner=?`).run(id,job.work.owner);
      }
      if (failure.status === 'failed' && (attempt || failure.reason === 'revision_conflict')) {
        for (const other of demands) {
          if (other.id !== id && !this.row(other.id)?.owner) this.setStatus(other.id, 'failed', failure.reason);
        }
      }
    });
  }

  private owns(job: ClaimedJob) {
    return this.db.prepare(`SELECT w.baseline,w.publication FROM ai_analysis_work w JOIN ai_analysis_jobs j ON j.id=w.job_id
      WHERE w.owner=? AND w.generation=? AND j.owner=w.owner AND j.id=? AND min(w.lease_until,j.lease_until)>?`)
      .get(job.work.owner, job.work.generation, job.id, Date.now());
  }

  private renew(job: ClaimedJob): boolean {
    return withImmediateTransaction(this.db, () => {
      if (!this.owns(job)) return false;
      const until = Date.now() + leaseDuration;
      this.db.prepare('UPDATE ai_analysis_work SET lease_until=? WHERE owner=?').run(until, job.work.owner);
      this.db.prepare('UPDATE ai_analysis_jobs SET lease_until=? WHERE id=?').run(until, job.id);
      return true;
    });
  }

  private release(job: ClaimedJob): void {
    withImmediateTransaction(this.db, () => {
      if (this.closed || !this.owns(job)) {
        this.db.prepare('UPDATE ai_analysis_work SET lease_until=0 WHERE owner=?').run(job.work.owner);
        recoverExecutions(this.db, Date.now());
        return;
      }
      this.db.prepare(`UPDATE ai_analysis_work SET owner=NULL,lease_until=NULL,in_flight=0 WHERE owner=?`).run(job.work.owner);
      this.db.prepare(`UPDATE ai_analysis_jobs SET status=CASE WHEN status='running' THEN 'queued' ELSE status END,
        owner=NULL,lease_until=NULL WHERE id=? AND owner=?`).run(job.id, job.work.owner);
    });
  }

  private setStatus(id: string, status: AiJobStatus, error: string | null = null, retryAt: string | null = null,
    retryCount?: number, retryTarget?: { accountId: string; modelId?: string }): void {
    const now = new Date().toISOString();
    const finishedAt = status === 'ready' || status === 'failed' || status === 'canceled' ? now : null;
    this.db.prepare(`UPDATE ai_analysis_jobs SET status = ?, error = ?, retry_at = ?, updated_at = ?, finished_at = ?,
      retry_count = coalesce(?, retry_count), retry_account_id = ?, retry_model_id = ?
      WHERE id = ?`)
      .run(status, error, retryAt, now, finishedAt, retryCount ?? null, retryTarget?.accountId ?? null,
        retryTarget?.modelId ?? null, id);
  }

  private assertCurrent(job: ClaimedJob, signal: AbortSignal) {
    signal.throwIfAborted();
    const lease = this.owns(job);
    if (!lease || !this.db.prepare('SELECT 1 FROM books WHERE id=? AND content_hash=? AND content_version=?')
      .get(job.book_id, job.content_hash, job.content_version)) throw new AiJobError('book_changed');
    if (!this.demand(job, job.work).length) throw new AiJobError('book_not_authorized');
    return lease;
  }

  private bindRequest(job: ClaimedJob, selection: AiSelection): boolean {
    return Boolean(this.db.prepare(`UPDATE ai_analysis_jobs SET account_id = ?, model_id = ?, config_id = ?, updated_at = ?
      WHERE id = ? AND owner = ? AND lease_until > ?`)
      .run(selection.accountId, selection.modelId, selection.configId, new Date().toISOString(), job.id, job.work.owner, Date.now()).changes);
  }

  private async run(job: ClaimedJob, signal: AbortSignal): Promise<void> {
    let bound = selectionOf(job);
    const currentModel = () => {
      this.assertCurrent(job, signal);
      const retry = this.db.prepare('SELECT retry_count,retry_history FROM ai_analysis_jobs WHERE id=?')
        .get(job.id) as Pick<JobRow, 'retry_count' | 'retry_history'>;
      const current = requestModel(this.settings, retryHistory(retry));
      if (sameModel(bound, current.selection) && bound.configId !== current.selection.configId) {
        throw new AiJobError('config_changed');
      }
      return current;
    };
    const readRetryCount = this.db.prepare('SELECT retry_count FROM ai_analysis_jobs WHERE id = ?');
    // A checkpoint commits the result and resets the count for the next segment in one transaction.
    const getRetryCount = () => (readRetryCount.get(job.id) as { retry_count: number }).retry_count;
    const pending = job.work.chapter;
    if (!this.closed) {
      const chapter = this.db.prepare(`SELECT id, ordinal, title, text, content_hash FROM chapters
        WHERE id = ? AND book_id = ? AND ordinal = ? AND content_hash = ?`)
        .get(pending.chapter_id, job.book_id, pending.ordinal, pending.content_hash) as ReadingChapter | undefined;
      if (!chapter) throw new AiJobError('book_changed');
      withReadingHeading(this.db, job, chapter);
      const guardChapter = () => {
        const { publication, baseline } = this.assertCurrent(job, signal);
        const current = this.currentCastJob(job.book_id)?.published?.id ?? null;
        const head = this.db.prepare('SELECT job_id FROM ai_current_chapter_heads WHERE book_id=? AND chapter_id=?')
          .get(job.book_id, chapter.id);
        if ((head?.job_id ?? null) !== baseline ||
            (current !== publication && !(current && this.roleRow(current) && this.revisionRow(job.id, current)))) {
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
          dispatchChapter(this.db, job.work, true);
          requested = bound = current.selection;
        });
        rejectedPreflight = false;
      };
      let reported = false;
      const onUsage = (usage: AiUsage, alreadyRecorded = false) => {
        if (!this.db.isOpen || rejectedPreflight) return;
        reported = true;
        const record = () => {
          if (this.owns(job)) {
            this.db.prepare('UPDATE ai_analysis_work SET in_flight=0 WHERE owner=?').run(job.work.owner);
            if (!requested && this.bindRequest(job, planned.selection)) bound = planned.selection;
          }
          // A stale response still consumed quota. It cannot acknowledge another lease.
          if (!alreadyRecorded) recordAnalysisUsage(this.db, job.id, chapter.id, requested ?? planned.selection, usage);
        };
        if (this.db.isTransaction) record();
        else withImmediateTransaction(this.db, record);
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
        if (!this.closed && !signal.aborted) this.handleFailure(job, error, rejectedPreflight ? undefined : requested ?? planned.selection);
        return;
      }
      if (!reported && output?.usage && output.usage.calls !== 0) onUsage(output.usage);
      // The caller may have paused while the provider was returning a completed response.
      // Acknowledge only this invocation; its generation still cannot publish after a fence.
      if (this.db.isOpen && !this.closed && signal.aborted) {
        this.db.prepare('UPDATE ai_analysis_work SET in_flight=0 WHERE owner=?').run(job.work.owner);
      }
      guardChapter();
      const { reading, ...candidate } = validateChapter(chapter, output);
      const outputs = new Map(reading.map((chunk) => [chunk.digest, chunk]));
      const notify = withImmediateTransaction(this.db, () => {
        guardChapter();
        dispatchChapter(this.db, job.work, false);
        const demands = this.demand(job, job.work);
        const producer = demands.find(d => d.id === job.id) ?? demands[0];
        if (!producer) throw new AiJobError('book_not_authorized');
        // Pausing or canceling the initiator leaves the live consumers in charge of the result.
        task.id = producer.id;
        task.base_analysis_id = `progressive:${producer.id}`;
        const binding = this.currentCastJob(job.book_id);
        if (binding && (!binding.published || binding.jobId === producer.id || producer.targeted || producer.automatic)) {
          task.base_analysis_id = binding.id;
        }
        for (const input of chunks) {
          const stored = readReadingCheckpoint(this.db, 'analysis', job.id, chapter.id, input);
          const output = outputs.get(input.digest);
          // Cross-passage expressions are projected after all checkpointed speaker decisions are known.
          const result = output && matchesReadingInput(output, input) ? output : stored?.chunk ?? parseReading(undefined, chapter, input);
          saveReadingHint(this.db, 'analysis', task, chapter, result,
            { account_id: stored?.accountId ?? null, model_id: stored?.modelId ?? null });
        }
        if (!this.db.prepare(`UPDATE ai_analysis_chapters SET candidate_json=?,dispatch_no=?
          WHERE job_id=? AND chapter_id=? AND candidate_json IS NULL`)
          .run(JSON.stringify(candidate), job.work.sequence, producer.id, chapter.id).changes) throw new AiJobError('revision_conflict');
        if (producer.targeted || (binding && binding.jobId !== producer.id)) this.preserveCharacterKeys(job.book_id);
        const accepted = commitChapterHead(this.db, producer.id, chapter.id, task.base_analysis_id);
        this.db.prepare('UPDATE ai_analysis_work SET dispatched=0 WHERE owner=?').run(job.work.owner);
        clearCheckpoints(this.db, job.id, chapter.id);
        this.db.prepare("UPDATE ai_analysis_jobs SET updated_at=?,retry_count=0,retry_history='[]' WHERE id=?")
          .run(new Date().toISOString(), job.id);
        if (!accepted) {
          for (const demand of demands) {
            if (demand.id !== producer.id) {
              this.db.prepare(`INSERT INTO ai_chapter_reviews SELECT ?,result_id,prior_id,revision_id,chapter_id,ordinal
                FROM ai_chapter_reviews WHERE job_id=?`).run(demand.id, producer.id);
              this.db.prepare(`UPDATE ai_analysis_chapters SET candidate_json='null',reused_from_job_id=?,dispatch_no=?
                WHERE job_id=? AND chapter_id=?`).run(producer.id,job.work.sequence,demand.id,chapter.id);
            }
            this.setStatus(demand.id, 'failed', 'revision_conflict');
          }
          return false;
        }
        let notify = false;
        for (const demand of demands) {
          if (demand.id !== producer.id && !reuseChapter(this.db, job.book_id, demand.id, pending)) continue;
          if (demand.automatic) {
            notify = true;
            if (candidate.dialogue.length) this.options.beforeChapterVisible?.(job.book_id, demand.id, chapter.id);
            this.db.prepare('DELETE FROM ai_analysis_starts WHERE job_id=? AND (ordinal=? OR expires<=?)')
              .run(demand.id, chapter.ordinal, Date.now());
            this.inventory.refresh(job.book_id);
          }
          finishIfSatisfied(this.db, demand.id);
        }
        if (this.options.onAnalysisComplete && this.row(producer.id)?.status === 'ready' && hasFullCoverage(this.db, job.book_id)) {
          this.options.onAnalysisComplete(job.book_id, producer.id);
        }
        return notify;
      });
      if (notify) this.options.onChapterAnalyzed?.(job.book_id);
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
    const rows = this.db.prepare(`SELECT chapter_id, ordinal, candidate_json FROM (
      SELECT c.chapter_id,c.ordinal,c.completed_sequence,coalesce(s.candidate_json,c.candidate_json) AS candidate_json
      FROM ai_analysis_chapters c LEFT JOIN ai_analysis_chapters s ON s.job_id=c.reused_from_job_id AND s.chapter_id=c.chapter_id
      WHERE c.job_id=? AND c.candidate_json IS NOT NULL
    ) ORDER BY completed_sequence, ordinal LIMIT ? OFFSET ?`).iterate(id, limit, offset);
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

function mergeChapters(jobId: string, chapters: StoredChapter[], seed?: { saved: AiCandidate; state: RoleState },
  stable = new Map<string, string>()): AiCandidate {
  const names = new Map<string, string>();
  const aliasOwners = new Map<string, Set<string>>();
  const groups = new Map<string, StoredChapter['characters']>();
  const preferredNames = new Map<string, string>();
  const lines = new Map<string, AiDialogue>();
  let distinctNames = seed?.state.reserved ?? 0;
  for (const id of stable.values()) {
    const number = Number(id.slice(jobId.length + 1));
    if (id.startsWith(jobId + ':') && Number.isSafeInteger(number)) distinctNames = Math.max(distinctNames, number);
  }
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
  const ambiguous = new Set<string>();
  for (const chapter of chapters) {
    const chapterNames = new Map<string, string>();
    const uncertain = new Set<string>();
    for (const character of chapter.characters) {
      const key = nameKey(character.name);
      if (chapterNames.has(key)) continue;
      const existing = names.get(key) ?? uniqueValue(reviewed.get(key) ?? new Set<string>());
      if (existing) {
        // Do not transfer a known voice to a new, contradictory observation solely
        // because the model returned the same name. Keep it available for review.
        const scope = stable.get('');
        if (scope && character.gender && character.gender !== 'unknown' && groups.get(existing)?.some(previous =>
          previous.gender && previous.gender !== 'unknown' && previous.gender !== character.gender)) {
          ambiguous.add(key);
          uncertain.add(key);
          const separate = 'role-' + createHash('sha256').update(JSON.stringify([scope,key,character.gender])).digest('base64url');
          chapterNames.set(key,separate);
          preferredNames.set(separate,character.name);
          continue;
        }
        chapterNames.set(key, existing);
        continue;
      }
      const namespace = stable.get('');
      const newId = stable.get(key) ?? (namespace
        ? 'role-' + createHash('sha256').update(JSON.stringify([namespace,key])).digest('base64url')
        : `${jobId}:${++distinctNames}`);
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
      if (!uncertain.has(key)) names.set(key, id);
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
      const characterId = ambiguous.has(name) ? null : reviewed.has(name) ? uniqueValue(reviewed.get(name)!) : chapterNames.get(name) ?? (local ? uniqueValue(local)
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
