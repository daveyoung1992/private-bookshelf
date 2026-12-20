import { randomUUID } from 'node:crypto';
import { nextModel } from './model-pool.ts';
import type { DatabaseSync } from 'node:sqlite';
import { withImmediateTransaction } from '../db.ts';
import type { AiJobAction, AiJobOptions, AiJobSettings, AiJobStatus, AiSelection, AiUsage } from './ai-jobs.ts';
import { analyzeReadingChunk, deferAiAccount, readingInputs } from './ai-provider.ts';
import { recordAnalysisUsage } from './ai-usage.ts';
import {
  activeJob, activeStatuses, AiJobError, assertNoActiveJob, assertRequestModel, competingJob, requestModel, leaseDuration,
  modelPollInterval, requestFailure, sameModel, transitions, initRetryHistory, retryHistory, rememberFailure,
} from './ai-job-runtime.ts';
import {
  hasReadingAnalysisChapter, initReadingHints, legacyReadingStructureVersion, matchesReadingInput, readLegacyReadingCheckpoint,
  readReadingCheckpoint, readingHintRows, readingStructureVersion, saveReadingCheckpoint, saveReadingHint, withReadingHeading,
  type ReadingChapter, type ReadingChunk, type ReadingInput, type ReadingProducer,
} from './reading-hints.ts';

type Range = { start: number; end: number };
type Cursor = { ordinal: number; completed: number; total: number };
type Row = ReadingProducer & {
  range_json: string; cursor_json: string; requested_by: string; status: AiJobStatus; error: string | null;
  retry_at: string | null; retry_count: number; retry_history: string; retry_account_id: string | null; retry_model_id: string | null;
  owner: string | null; lease_until: number | null; account_id: string | null; model_id: string | null; config_id: string | null;
  structure_version: number;
};
export type ReadingJob = {
  id: string; book_id: string; status: AiJobStatus; completed: number; total: number;
  error: string | null; retry_at: string | null; retry_count: number; model_id: string | null; actions: AiJobAction[];
};

function publicJob(row: Row): ReadingJob {
  const { completed, total } = JSON.parse(row.cursor_json) as Cursor;
  return { id: row.id, book_id: row.book_id, status: row.status, completed, total, error: row.error, retry_at: row.retry_at,
    retry_count: row.retry_count, model_id: row.model_id,
    actions: (Object.keys(transitions) as AiJobAction[]).filter((action) => transitions[action].from.includes(row.status)) };
}

export class ReadingJobs {
  readonly #db: DatabaseSync;
  readonly #settings: AiJobSettings;
  readonly #options: Pick<AiJobOptions, 'checkQuota' | 'minStartIntervalMs' | 'retryBaseDelayMs'>;
  readonly #analysisId: (bookId: string) => string | null;
  readonly #onRelease: (bookId: string) => void;
  readonly #owner = randomUUID();
  #timer?: ReturnType<typeof setTimeout>;
  #active?: { row: Row; controller: AbortController };
  #started = false;
  #closed = false;

  constructor(db: DatabaseSync, settings: AiJobSettings, options: AiJobOptions,
    analysisId: (bookId: string) => string | null, onRelease: (bookId: string) => void) {
    this.#db = db;
    this.#settings = settings;
    this.#options = options;
    this.#analysisId = analysisId;
    this.#onRelease = onRelease;
    initReadingHints(db);
    db.exec(`CREATE TABLE IF NOT EXISTS tts_reading_jobs (
      id TEXT PRIMARY KEY, book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      content_version INTEGER NOT NULL, content_hash TEXT NOT NULL, base_analysis_id TEXT,
      range_json TEXT NOT NULL, cursor_json TEXT NOT NULL, status TEXT NOT NULL,
      owner TEXT, lease_until INTEGER, retry_at TEXT, retry_count INTEGER NOT NULL DEFAULT 0,
      retry_account_id TEXT, retry_model_id TEXT, requested_by TEXT NOT NULL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, error TEXT, account_id TEXT, model_id TEXT, config_id TEXT,
      structure_version INTEGER NOT NULL DEFAULT ${legacyReadingStructureVersion}
    );
    CREATE UNIQUE INDEX IF NOT EXISTS tts_reading_jobs_active_idx ON tts_reading_jobs(book_id, content_version, content_hash)
      WHERE status IN (${activeStatuses});`);
    withImmediateTransaction(db, () => {
      initRetryHistory(db, 'tts_reading_jobs');
      if (!db.prepare(`SELECT 1 FROM pragma_table_info('tts_reading_jobs') WHERE name = 'structure_version'`).get()) {
        db.exec(`ALTER TABLE tts_reading_jobs ADD COLUMN structure_version INTEGER NOT NULL DEFAULT ${legacyReadingStructureVersion}`);
      }
    });
  }

  start(bookId: string, userId: string, start: number, end: number): ReadingJob {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) {
      throw new AiJobError('invalid_range', 400);
    }
    const enqueue = () => {
      const book = this.#book(bookId);
      if (!book) throw new AiJobError('book_not_found', 404);
      this.#authorize(userId);
      const task = { ...book, id: randomUUID(), base_analysis_id: this.#analysisId(bookId) };
      assertNoActiveJob(this.#db, 'ai_analysis_jobs', task);
      assertNoActiveJob(this.#db, 'tts_reading_jobs', task);
      const range = { start, end };
      const { n, last } = this.#db.prepare('SELECT count(*) AS n, max(ordinal) AS last FROM chapters WHERE book_id = ?')
        .get(bookId) as { n: number; last: number | null };
      if (!n || end > last!) throw new AiJobError('invalid_range', 400);
      const selected = this.#settings.getDefault();
      const model = nextModel(this.#settings);
      if (!model) throw new AiJobError(selected ? 'model_unavailable' : 'not_configured');
      const total = this.#db.prepare('SELECT count(*) AS n FROM chapters WHERE book_id = ? AND ordinal BETWEEN ? AND ?')
        .get(bookId, start, end)!.n as number;
      const cursor: Cursor = { ordinal: start - 1, completed: 0, total };
      const now = new Date().toISOString();
      this.#db.prepare(`INSERT INTO tts_reading_jobs (id, book_id, content_version, content_hash, base_analysis_id,
        range_json, cursor_json, status, requested_by, created_at, updated_at, structure_version) VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?)`)
        .run(task.id, bookId, task.content_version, task.content_hash, task.base_analysis_id,
          JSON.stringify(range), JSON.stringify(cursor), userId, now, now, readingStructureVersion);
      return publicJob(this.#row(task.id)!);
    };
    const job = this.#db.isTransaction ? enqueue() : withImmediateTransaction(this.#db, enqueue);
    this.wake();
    return job;
  }

  get(id: string): ReadingJob | null {
    const row = this.#row(id);
    return row ? publicJob(row) : null;
  }

  action(id: string, action: string): ReadingJob | null {
    if (!Object.hasOwn(transitions, action)) throw new AiJobError('invalid_action', 400);
    const transition = transitions[action as AiJobAction];
    const job = withImmediateTransaction(this.#db, () => {
      const row = this.#row(id);
      if (!row) return null;
      if (transition.to === 'queued') {
        this.#assertBookAndAnalysis(row);
        this.#authorize(row.requested_by);
        assertNoActiveJob(this.#db, 'ai_analysis_jobs', row);
        assertNoActiveJob(this.#db, 'tts_reading_jobs', row, id);
      }
      if (row.status === transition.to) return publicJob(row);
      if (!transition.from.includes(row.status)) throw new AiJobError('invalid_transition');
      this.#setStatus(id, transition.to);
      if (action === 'retry') this.#db.prepare('UPDATE tts_reading_jobs SET retry_count = 0 WHERE id = ?').run(id);
      if (action === 'cancel') this.#clearCheckpoints(id);
      return publicJob(this.#row(id)!);
    });
    if (this.#active?.row.id === id && (action === 'pause' || action === 'cancel')) this.#active.controller.abort();
    if (action === 'cancel' && job) this.#onRelease(job.book_id);
    this.wake();
    return job;
  }

  startScheduler(): void {
    if (this.#closed || this.#started) return;
    this.#started = true;
    this.wake();
  }

  wake(delay = 0): void {
    if (this.#closed || !this.#started || this.#active) return;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => void this.#tick(), delay);
    if (delay > 0) this.#timer.unref();
  }

  abortBook(bookId: string): void {
    if (this.#active?.row.book_id === bookId) this.#active.controller.abort();
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    clearTimeout(this.#timer);
    if (this.#active) {
      this.#active.controller.abort();
      this.#release(this.#active.row.id);
    }
  }

  #row(id: string): Row | undefined {
    return this.#db.prepare('SELECT * FROM tts_reading_jobs WHERE id = ?').get(id) as Row | undefined;
  }

  #book(bookId: string) {
    return this.#db.prepare('SELECT id AS book_id, content_version, content_hash FROM books WHERE id = ?')
      .get(bookId) as Omit<ReadingProducer, 'id' | 'base_analysis_id'> | undefined;
  }

  #authorize(userId: string): void {
    if (!this.#db.prepare("SELECT 1 FROM users WHERE id = ? AND role = 'admin' AND disabled = 0").get(userId)) {
      throw new AiJobError('book_not_authorized', 403);
    }
  }

  #assertBookAndAnalysis(row: Row): void {
    const book = this.#book(row.book_id);
    if (!book || book.content_version !== row.content_version || book.content_hash !== row.content_hash) throw new AiJobError('book_changed');
    if (this.#analysisId(row.book_id) !== row.base_analysis_id) throw new AiJobError('revision_conflict');
  }

  #guard(row: Row, signal: AbortSignal): void {
    signal.throwIfAborted();
    const current = this.#row(row.id);
    if (current?.status !== 'running' || current.owner !== this.#owner || (current.lease_until ?? 0) <= Date.now()) {
      throw new AiJobError('book_changed');
    }
    this.#assertBookAndAnalysis(row);
    this.#authorize(row.requested_by);
  }

  #claim(): Row | undefined {
    return withImmediateTransaction(this.#db, () => {
      const time = Date.now();
      const now = new Date(time).toISOString();
      this.#db.prepare(`UPDATE tts_reading_jobs SET status = CASE WHEN status = 'running' THEN 'queued' ELSE status END,
        owner = NULL, lease_until = NULL, updated_at = ? WHERE lease_until <= ?`).run(now, time);
      const selection = nextModel(this.#settings)?.selection;
      const row = this.#db.prepare(`SELECT j.* FROM tts_reading_jobs j WHERE j.owner IS NULL
        AND j.status IN ('queued', 'waiting_quota') AND NOT ${competingJob('ai_analysis_jobs', 'j')}
        AND NOT EXISTS (SELECT 1 FROM tts_reading_jobs other WHERE other.id <> j.id AND other.book_id = j.book_id
          AND other.content_version = j.content_version AND other.content_hash = j.content_hash AND ${activeJob('other')})
        AND (? OR j.error IS NULL OR j.error NOT IN ('not_configured', 'model_unavailable') OR NOT EXISTS (
          SELECT 1 FROM books b WHERE b.id = j.book_id AND b.content_version = j.content_version AND b.content_hash = j.content_hash))
        AND (j.retry_at IS NULL OR j.retry_at <= ? OR j.retry_account_id <> ? OR j.retry_model_id <> ?)
        ORDER BY j.updated_at, j.rowid LIMIT 1`).get(Number(Boolean(selection)), now, selection?.accountId ?? null,
        selection?.modelId ?? null) as Row | undefined;
      if (!row) return;
      if (row.retry_account_id && row.retry_model_id === null && row.retry_at && row.retry_at > now) {
        deferAiAccount(row.retry_account_id, Date.parse(row.retry_at));
      }
      this.#db.prepare(`UPDATE tts_reading_jobs SET status = 'running', owner = ?, lease_until = ?, error = NULL,
        retry_at = NULL, retry_account_id = NULL, retry_model_id = NULL, updated_at = ? WHERE id = ?`)
        .run(this.#owner, time + leaseDuration, now, row.id);
      return row;
    });
  }

  async #tick(): Promise<void> {
    if (this.#closed || this.#active) return;
    let row: Row | undefined;
    try {
      row = this.#claim();
      if (!row) {
        const pending = this.#db.prepare(`SELECT min(CASE
          WHEN owner IS NOT NULL THEN lease_until
          WHEN retry_at IS NOT NULL AND unixepoch(retry_at, 'subsec') * 1000 > ? THEN unixepoch(retry_at, 'subsec') * 1000
          ELSE ? END) AS at FROM tts_reading_jobs WHERE status IN ('queued', 'waiting_quota') OR owner IS NOT NULL`)
          .get(Date.now(), Date.now() + modelPollInterval) as { at: number | null };
        if (pending.at !== null) this.wake(Math.max(5, Math.min(pending.at - Date.now(), modelPollInterval)));
        return;
      }
    } catch {
      this.wake(modelPollInterval);
      return;
    }
    const controller = new AbortController();
    this.#active = { row, controller };
    const id = row.id;
    const heartbeat = setInterval(() => {
      try {
        if (!this.#db.prepare(`UPDATE tts_reading_jobs SET lease_until = ? WHERE id = ? AND owner = ?
          AND status = 'running' AND lease_until > ?`).run(Date.now() + leaseDuration, id, this.#owner, Date.now()).changes) controller.abort();
      } catch { controller.abort(); }
    }, leaseDuration / 3);
    heartbeat.unref();
    try {
      await this.#run(row, controller.signal);
    } catch (error) {
      this.#failure(row, controller.signal, error);
    } finally {
      clearInterval(heartbeat);
      if (!this.#closed) {
        try { this.#release(id); } catch { /* The expired lease will be reclaimed. */ }
        this.#onRelease(row.book_id);
      }
      this.#active = undefined;
      this.wake();
    }
  }

  #release(id: string): void {
    this.#db.prepare(`UPDATE tts_reading_jobs SET status = CASE WHEN status = 'running' THEN 'queued' ELSE status END,
      owner = NULL, lease_until = NULL WHERE id = ? AND owner = ?`).run(id, this.#owner);
  }

  #setStatus(id: string, status: AiJobStatus, error?: string, retryAt?: string, retryCount?: number,
    retryTarget?: { accountId: string; modelId?: string }, owner?: string): void {
    this.#db.prepare(`UPDATE tts_reading_jobs SET status = ?, error = ?, retry_at = ?, updated_at = ?,
      retry_count = coalesce(?, retry_count), retry_account_id = ?, retry_model_id = ?
      WHERE id = ? AND (? IS NULL OR (owner = ? AND status = 'running' AND lease_until > ?))`)
      .run(status, error ?? null, retryAt ?? null, new Date().toISOString(), retryCount ?? null,
        retryTarget?.accountId ?? null, retryTarget?.modelId ?? null, id, owner ?? null, owner ?? null, Date.now());
  }

  #failure(row: Row, signal: AbortSignal, error: unknown, attempt?: AiSelection): void {
    if (this.#closed || signal.aborted) return;
    try {
      withImmediateTransaction(this.#db, () => {
        const current = this.#row(row.id);
        if (current?.owner !== this.#owner || current.status !== 'running' || (current.lease_until ?? 0) <= Date.now()) return;
        const selection = this.#settings.getDefault();
        const target = attempt ?? { accountId: current.account_id ?? selection?.account_id ?? '',
          modelId: current.model_id ?? selection?.model_id ?? '', configId: current.config_id ?? '' };
        const history = retryHistory(current);
        const failure = requestFailure(error, target, this.#settings, current.retry_count, this.#options.retryBaseDelayMs ?? 1_000, !!attempt, history);
        if (attempt && failure.retryCount) rememberFailure(this.#db, 'tts_reading_jobs', row.id, history, attempt);
        this.#setStatus(row.id, failure.status, failure.reason, failure.retryAt, failure.retryCount, failure.retryTarget, this.#owner);
      });
    } catch { /* Release or lease expiry makes the checkpoint recoverable. */ }
  }

  #clearCheckpoints(id: string, chapterId?: string): void {
    this.#db.prepare(`DELETE FROM tts_reading_checkpoints WHERE task_kind = 'supplement' AND task_id = ?
      AND (? IS NULL OR chapter_id = ?)`).run(id, chapterId ?? null, chapterId ?? null);
  }

  async #run(row: Row, signal: AbortSignal): Promise<void> {
    const cursor = JSON.parse(row.cursor_json) as Cursor;
    const range = JSON.parse(row.range_json) as Range;
    for (;;) {
      this.#guard(row, signal);
      const chapter = this.#db.prepare(`SELECT id, ordinal, title, text, content_hash FROM chapters
        WHERE book_id = ? AND ordinal > ? AND ordinal <= ? ORDER BY ordinal LIMIT 1`)
        .get(row.book_id, cursor.ordinal, range.end) as ReadingChapter | undefined;
      if (!chapter) {
        withImmediateTransaction(this.#db, () => {
          this.#guard(row, signal);
          this.#setStatus(row.id, 'ready', undefined, undefined, undefined, undefined, this.#owner);
        });
        return;
      }
      withReadingHeading(this.#db, row, chapter);
      const eligible = hasReadingAnalysisChapter(this.#db, row, chapter, row.base_analysis_id);
      if (eligible && !await this.#fillChapter(row, chapter, signal)) return;
      withImmediateTransaction(this.#db, () => {
        this.#guardChapter(row, chapter, signal);
        if (eligible) {
          for (const input of readingInputs(chapter)) {
            const stored = this.#checkpoint(row, chapter, input);
            if (stored) saveReadingHint(this.#db, 'supplement', row, chapter, stored.chunk,
              { account_id: stored.accountId, model_id: stored.modelId });
          }
          this.#clearCheckpoints(row.id, chapter.id);
        }
        cursor.ordinal = chapter.ordinal;
        cursor.completed++;
        this.#db.prepare('UPDATE tts_reading_jobs SET cursor_json = ?, updated_at = ? WHERE id = ?')
          .run(JSON.stringify(cursor), new Date().toISOString(), row.id);
      });
    }
  }

  #guardChapter(row: Row, chapter: ReadingChapter, signal: AbortSignal): void {
    this.#guard(row, signal);
    if (!this.#db.prepare(`SELECT 1 FROM chapters WHERE id = ? AND book_id = ? AND ordinal = ?
      AND content_hash = ? AND title = ? AND text = ?`).get(chapter.id, row.book_id, chapter.ordinal,
      chapter.content_hash, chapter.title, chapter.text)) throw new AiJobError('book_changed');
  }

  #checkpoint(row: Row, chapter: ReadingChapter, input: ReadingInput) {
    return readReadingCheckpoint(this.#db, 'supplement', row.id, chapter.id, input)
      ?? (row.structure_version === legacyReadingStructureVersion
        ? readLegacyReadingCheckpoint(this.#db, 'supplement', row.id, chapter, input) : undefined);
  }

  async #fillChapter(row: Row, chapter: ReadingChapter, signal: AbortSignal): Promise<boolean> {
    const legacy = row.structure_version === legacyReadingStructureVersion;
    const ready = readingHintRows(this.#db, row, chapter, row.base_analysis_id)
      .filter((hint) => hint.status === 'ready')
      .map((hint) => ({ version: hint.structure_version, chunk: JSON.parse(hint.hints_json) as ReadingChunk }))
      .filter(({ chunk }) => chunk.status === 'ready');
    for (const input of readingInputs(chapter)) {
      const complete = ready.some(({ version, chunk }) => version === readingStructureVersion
        && Array.isArray(chunk.expressions) && matchesReadingInput(chunk, input));
      const oldComplete = legacy && ready.some(({ version, chunk }) => version === legacyReadingStructureVersion
        && matchesReadingInput({ ...chunk, digest: input.digest }, input));
      if (complete || oldComplete || this.#checkpoint(row, chapter, input)) continue;
      const currentModel = () => {
        this.#guardChapter(row, chapter, signal);
        const bound = this.#row(row.id)!;
        const model = requestModel(this.#settings, retryHistory(bound));
        if (bound.account_id === model.selection.accountId && bound.model_id === model.selection.modelId
            && bound.config_id !== model.selection.configId) throw new AiJobError('config_changed');
        return model;
      };
      let planned = currentModel();
      let requested: AiSelection | undefined;
      const onUsage = (usage: AiUsage) => {
        if (requested && !this.#closed) recordAnalysisUsage(this.#db, row.id, chapter.id, requested, usage);
      };
      try {
        const { result, usage } = await analyzeReadingChunk({ chapter, signal, model: planned.model,
          resolveRequestModel: () => (planned = currentModel()).model,
          beforeRequest: (connection) => withImmediateTransaction(this.#db, () => {
            const current = currentModel();
            assertRequestModel(planned, current, connection);
            this.#options.checkQuota?.(current.selection);
            this.#db.prepare('UPDATE tts_reading_jobs SET account_id = ?, model_id = ?, config_id = ? WHERE id = ?')
              .run(current.selection.accountId, current.selection.modelId, current.selection.configId, row.id);
            requested = current.selection;
          }),
          onUsage, deferIfThrottled: true, minStartIntervalMs: this.#options.minStartIntervalMs,
          getRetryCount: () => this.#row(row.id)!.retry_count,
        }, input);
        try {
          withImmediateTransaction(this.#db, () => {
            this.#guardChapter(row, chapter, signal);
            const saved = saveReadingCheckpoint(this.#db, 'supplement', row, chapter.id, result, requested!.accountId, requested!.modelId);
            this.#db.prepare("UPDATE tts_reading_jobs SET retry_count = 0, retry_history = '[]' WHERE id = ?").run(row.id);
            if (saved) onUsage(usage);
          });
        } catch (error) {
          onUsage(usage);
          throw error;
        }
      } catch (error) {
        const usage = (error as { usage?: AiUsage } | null)?.usage;
        if (usage) onUsage(usage);
        this.#failure(row, signal, error, requested);
        return false;
      }
    }
    return true;
  }
}
