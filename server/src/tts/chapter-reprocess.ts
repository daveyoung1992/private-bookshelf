import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { AiJobs } from '../analysis/ai-jobs.ts';
import { AiJobError } from '../analysis/ai-job-runtime.ts';
import { initReadingHints } from '../analysis/reading-hints.ts';
import { recordAudit } from '../audit.ts';
import { findUserById, getChapter } from '../db.ts';
import type { User } from '../types.ts';
import { AudioJobError, type AudioJobs } from './audio-jobs.ts';
import { BookCastError } from './book-cast.ts';
import type { ReadingPlanDiffs, Selection } from './reading-plan-diff.ts';
import { atomic, digest, PlanConflict } from './reading-plan-store.ts';
import { analysisSource, audioRevision, captureAnalysis, previousSpeakers } from './chapter-reprocess-analysis.ts';

type Mode = 'update' | 'analysis' | 'audio';
type Range = { start: number; end: number; mode: Mode; force: boolean };
type Job = Range & {
  id: string; book_id: string; actor: string; base: string; completed: number;
  status: 'running' | 'waiting' | 'ready' | 'failed' | 'canceled'; error: string | null;
};
type Item = {
  ordinal: number; chapter_id: string; chapter_hash: string; generation: number; manifest: string | null;
  revision_id: string | null; diff_id: string | null; estimate_json: string | null; status: string; error: string | null;
  analysis_base: string; analysis_mode: 'missing' | 'rebuild'; request_id: string; ai_job_id: string | null;
  source_job_id: string | null; previous_json: string | null; retry_child: string | null;
};
type Estimate = ReturnType<ReadingPlanDiffs['preview']>['chapters'][number];
type PreviewChapter = { ordinal: number; ai_chars: number; conflict: boolean } & Partial<Estimate>;
type Analyzer = Pick<AiJobs, 'startTarget' | 'get' | 'action' | 'assertReplacementAuthorized'>;
const invalid = () => new PlanConflict('invalid_selection', 400);
const stale = () => new PlanConflict('diff_stale');
const active = "status IN ('running','waiting')";

function parse(input: unknown, confirm: boolean): Range {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(k => !['start','end','mode','force','confirm'].includes(k))) throw invalid();
  const data = input as Range & { confirm?: boolean };
  const { start, end, mode, force } = data;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start ||
      !['update', 'analysis', 'audio'].includes(mode) || typeof force !== 'boolean' ||
      (mode === 'analysis' && force) || (confirm && (data.confirm !== true || mode === 'analysis'))) throw invalid();
  return { start, end, mode, force };
}

function exceedsEstimate(stats: Estimate, estimate?: PreviewChapter) {
  if (estimate?.chars === undefined || !estimate.estimates || estimate.unknown_estimates === undefined) return true;
  return stats.chars > estimate.chars || stats.unknown_estimates > estimate.unknown_estimates ||
    stats.estimates.some(charge => {
      const limit = estimate.estimates!.find(e => e.unit === charge.unit);
      return !limit || charge.max > limit.max || (charge.incomplete && !limit.incomplete);
    });
}

/** Only the cursor is owned here. The two durable queues own all provider calls and retries. */
export class ChapterReprocess {
  readonly #db: DatabaseSync;
  readonly #diffs: ReadingPlanDiffs;
  readonly #jobs: AudioJobs;
  readonly #ai: Analyzer;
  #timer?: ReturnType<typeof setTimeout>;
  #closed = false;

  constructor(diffs: ReadingPlanDiffs, jobs: AudioJobs, ai: Analyzer) {
    this.#db = diffs.db;
    this.#diffs = diffs;
    this.#jobs = jobs;
    this.#ai = ai;
    initReadingHints(this.#db);
    this.#db.exec(`CREATE TABLE IF NOT EXISTS tts_reprocess_jobs (
      id TEXT PRIMARY KEY, book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      actor TEXT NOT NULL, base TEXT NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL,
      mode TEXT NOT NULL, force INTEGER NOT NULL, completed INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL, error TEXT, owner TEXT, lease_until INTEGER
    );
    CREATE UNIQUE INDEX IF NOT EXISTS tts_reprocess_active ON tts_reprocess_jobs(book_id) WHERE ${active};
    CREATE INDEX IF NOT EXISTS tts_reprocess_book ON tts_reprocess_jobs(book_id);
    CREATE TABLE IF NOT EXISTS tts_reprocess_chapters (
      job_id TEXT NOT NULL REFERENCES tts_reprocess_jobs(id) ON DELETE CASCADE,
      ordinal INTEGER NOT NULL, chapter_hash TEXT NOT NULL, generation INTEGER NOT NULL, manifest TEXT,
      status TEXT NOT NULL DEFAULT 'pending', error TEXT, revision_id TEXT, diff_id TEXT,
      usage_json TEXT, changes_json TEXT, estimate_json TEXT, PRIMARY KEY(job_id,ordinal)
    );
    CREATE TABLE IF NOT EXISTS tts_reprocess_previews (
      book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE, actor TEXT NOT NULL,
      selection TEXT NOT NULL, fingerprint TEXT NOT NULL, expires INTEGER NOT NULL, estimates TEXT NOT NULL,
      PRIMARY KEY(book_id,actor,selection)
    )`);
    atomic(this.#db, () => {
      const columns = this.#db.prepare('PRAGMA table_info(tts_reprocess_chapters)').all().map(row => row.name);
      for (const name of ['chapter_id','analysis_base','analysis_mode','request_id','ai_job_id','source_job_id','previous_json','retry_child']) {
        if (!columns.includes(name)) this.#db.exec(`ALTER TABLE tts_reprocess_chapters ADD COLUMN ${name} TEXT`);
      }
      // startTarget opens its own transaction. Link only our private request IDs in that
      // transaction, including when the caller dies before receiving the job receipt.
      this.#db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS tts_reprocess_child ON tts_reprocess_chapters(ai_job_id)
        WHERE ai_job_id IS NOT NULL;
        CREATE UNIQUE INDEX IF NOT EXISTS tts_reprocess_request ON tts_reprocess_chapters(request_id)
        WHERE request_id IS NOT NULL;
        CREATE TRIGGER IF NOT EXISTS tts_reprocess_link AFTER INSERT ON ai_analysis_jobs
        WHEN NEW.targeted=1 AND EXISTS(SELECT 1 FROM tts_reprocess_chapters WHERE request_id=NEW.request_id)
        BEGIN
          UPDATE tts_reprocess_chapters SET ai_job_id=NEW.id WHERE request_id=NEW.request_id
            AND ai_job_id IS NULL AND previous_json IS NOT NULL AND analysis_mode=NEW.scope_mode
            AND json_array_length(NEW.ranges_json)=1 AND json_extract(NEW.ranges_json,'$[0].start')=ordinal
            AND json_extract(NEW.ranges_json,'$[0].end')=ordinal
            AND analysis_base=NEW.content_version||':'||NEW.content_hash
            AND EXISTS(SELECT 1 FROM tts_reprocess_jobs p JOIN chapters c ON c.book_id=p.book_id
              LEFT JOIN ai_current_chapter_heads h ON h.book_id=c.book_id AND h.chapter_id=c.id
              WHERE p.id=tts_reprocess_chapters.job_id AND p.status='running' AND p.actor=NEW.requested_by
                AND p.book_id=NEW.book_id AND c.ordinal=p.start+p.completed AND c.id=tts_reprocess_chapters.chapter_id
                AND c.content_hash=tts_reprocess_chapters.chapter_hash
                AND (NEW.scope_mode='missing' OR h.job_id=tts_reprocess_chapters.source_job_id));
          SELECT CASE WHEN changes()<>1 THEN raise(ABORT,'stale reprocess request') END;
        END`);
    });
    jobs.chapterReserved = (book, ordinal, diffId) => !!this.#db.prepare(`SELECT 1 FROM tts_reprocess_jobs j
      JOIN tts_reprocess_chapters c ON c.job_id=j.id WHERE j.book_id=? AND j.status IN ('running','waiting')
      AND c.ordinal=? AND c.status<>'ready' AND (c.diff_id IS NULL OR c.diff_id IS NOT ?)`)
      .get(book, ordinal, diffId ?? null);
    diffs.assertReplacementAuthorized = book => {
      ai.assertReplacementAuthorized(book);
      const job = this.#db.prepare(`SELECT * FROM tts_reprocess_jobs WHERE book_id=? AND ${active}`).get(book) as Job | undefined;
      if (!job) return;
      const item = this.#item(job);
      if (item?.diff_id && item.chapter_id) this.#verifySource(job, item);
    };
  }

  #admin(id: string) {
    const admin = findUserById(this.#db, id);
    if (!admin || admin.disabled || admin.pending || admin.role !== 'admin') throw new PlanConflict('admin_required', 403);
    return admin;
  }
  #latest(book: string) {
    const row = this.#db.prepare('SELECT * FROM tts_reprocess_jobs WHERE book_id=? ORDER BY rowid DESC LIMIT 1')
      .get(book) as Job | undefined;
    if (row) row.force = Boolean(row.force);
    return row;
  }
  get(bookId: string) {
    const job = this.#latest(bookId);
    if (!job) return null;
    const { id, status, start, end, mode, force, completed, error } = job;
    return { id, status, start, end, mode, force, completed, error };
  }
  details(bookId: string) {
    const job = this.get(bookId);
    if (!job) return null;
    const chapters = this.#db.prepare(`SELECT c.ordinal,c.status,c.error,c.diff_id,c.usage_json,c.changes_json,
      d.job_id AS audio_job_id,d.expires_at FROM tts_reprocess_chapters c LEFT JOIN tts_plan_diffs d ON d.id=c.diff_id
      WHERE c.job_id=? ORDER BY c.ordinal`).all(job.id).map(({ usage_json, changes_json, ordinal, status, error, diff_id, audio_job_id, expires_at }) => ({
        ordinal, status, error, diff_id, audio_job_id, expires_at,
        usage: usage_json ? JSON.parse(String(usage_json)) : null,
        changes: changes_json ? JSON.parse(String(changes_json)) : null }));
    return { ...job, chapters };
  }
  #scope(book: string, range: Range, actor: string) {
    const base = this.#diffs.snapshot(book);
    const rows = this.#db.prepare(`SELECT c.id,c.ordinal,c.content_hash chapter_hash,length(c.text)+length(c.title) chars,
      coalesce(h.generation,0) generation,m.id manifest,ahead.job_id source_job_id,
      EXISTS(SELECT 1 FROM tts_audio_manifests s WHERE s.book_id=c.book_id AND s.content_version=?
        AND s.chapter_ordinal=c.ordinal AND s.cast_revision_id=? AND s.state='staging') OR
      EXISTS(SELECT 1 FROM audio_jobs a JOIN audio_job_chapters t ON t.job_id=a.id AND t.ordinal=c.ordinal
        WHERE a.book_id=c.book_id AND a.cast_revision_id=? AND t.completed=0 AND
        (a.status='running' OR (a.regeneration_json IS NOT NULL AND a.status IN ('queued','waiting','paused')))) conflict
      FROM chapters c LEFT JOIN ai_current_chapter_heads ahead ON ahead.book_id=c.book_id AND ahead.chapter_id=c.id
      LEFT JOIN tts_plan_heads h ON h.book_id=c.book_id AND h.content_version=?
        AND h.content_hash=? AND h.chapter_ordinal=c.ordinal
      LEFT JOIN tts_audio_manifests m ON m.book_id=c.book_id AND m.content_version=? AND m.cast_revision_id=?
        AND m.chapter_ordinal=c.ordinal AND m.state='active'
      WHERE c.book_id=? AND c.ordinal BETWEEN ? AND ? ORDER BY c.ordinal`)
      .all(base.content_version, base.cast_revision_id, base.cast_revision_id, base.content_version, base.content_hash,
        base.content_version, base.cast_revision_id, book, range.start, range.end);
    if (rows.length !== range.end - range.start + 1) throw invalid();
    for (const row of rows) {
      row.latest_revision_id = this.#diffs.store.latestRevisionId({
        book_id: book, content_version: base.content_version, content_hash: base.content_hash,
        chapter_ordinal: Number(row.ordinal),
      }, base.analysis_revision_id) ?? null;
    }
    const ready = new Set(this.#diffs.store.ai.getCastAnalysis(book)?.completedChapterIds);
    const missing = rows.filter(r => !ready.has(String(r.id))).map(r => Number(r.ordinal));
    const version = this.#baseDigest(book, range.mode, base);
    const analysisBase = `${base.content_version}:${base.content_hash}`;
    const current = this.#latest(book);
    const busy = current?.status === 'running' || current?.status === 'waiting';
    const prior = current?.status === 'failed' && current.actor === actor && current.start === range.start &&
      current.end === range.end && current.mode === range.mode && current.force === range.force ? current : null;
    const retry = prior && this.#item(prior);
    if (prior && (!retry || retry.analysis_base !== analysisBase || retry.chapter_id !== rows[prior.completed]?.id ||
        retry.chapter_hash !== rows[prior.completed]?.chapter_hash)) throw stale();
    const child = retry?.ai_job_id ? this.#ai.get(retry.ai_job_id) : null;
    const audio = retry?.diff_id ? this.#jobsForDiff(retry.diff_id) : null;
    const fingerprint = digest([version, rows, missing, current?.id, current?.status, retry, child?.status, audio?.status]);
    return { version, analysisBase, rows, missing, castId: base.cast_revision_id, fingerprint, busy, prior, retry, child, audio };
  }
  #baseDigest(book: string, mode: Mode, base: ReturnType<ReadingPlanDiffs['snapshot']>) {
    return digest([base, mode === 'audio' ? null : this.#diffs.replacementGrants(book)]);
  }
  #selection(ordinal: number, force: boolean, revisionId?: string): Selection {
    return { start: ordinal, end: ordinal, purpose: force ? 'regenerate' : 'migrate',
      publishedOnly: !revisionId, reprocess: { revisionId } };
  }
  preview(admin: User, bookId: string, input: unknown) {
    this.#admin(admin.id);
    const range = parse(input, false);
    const { rows, missing, fingerprint, castId, busy, retry, child, audio } = this.#scope(bookId, range, admin.id);
    const pending = new Set(missing);
    const chapters: PreviewChapter[] = rows.map(row => {
      const ordinal = Number(row.ordinal);
      const ownStage = retry?.ordinal === ordinal && audio?.status === 'failed';
      const conflict = Boolean((row.conflict && !ownStage) || busy);
      const ai_chars = range.mode === 'audio' || (retry && (ordinal < retry.ordinal ||
        (ordinal === retry.ordinal && (retry.revision_id || child?.status === 'ready' || child?.review)))) ? 0 : Number(row.chars);
      if (range.mode === 'analysis' || pending.has(ordinal) || conflict || !castId) return { ordinal, ai_chars, conflict };
      if (retry && ordinal < retry.ordinal)
        return { ordinal, ai_chars, conflict, chars: 0, estimates: [], unknown_estimates: 0 };
      this.#db.exec('SAVEPOINT reprocess_estimate');
      try {
        const revision = range.mode === 'audio' ? audioRevision(this.#diffs, getChapter(this.#db, bookId, ordinal)!,
          row.source_job_id as string | null, row.latest_revision_id as string | null) : retry?.ordinal === ordinal ? retry.revision_id : null;
        const estimate = this.#diffs.preview(admin, bookId,
          this.#selection(ordinal, range.force || (range.mode === 'update' && !revision), revision ?? undefined));
        return { ordinal, ai_chars, conflict, ...estimate.chapters[0] };
      } finally {
        this.#db.exec('ROLLBACK TO reprocess_estimate; RELEASE reprocess_estimate');
      }
    });
    const expires_at = Date.now() + 15 * 60_000;
    this.#db.prepare(`INSERT OR REPLACE INTO tts_reprocess_previews VALUES(?,?,?,?,?,?)`)
      .run(bookId, admin.id, digest(range), fingerprint, expires_at, JSON.stringify(chapters));
    return { ...range, chapters, missing, expires_at, unknown_usage: chapters.some(c => c.ai_chars > 0 || c.unknown_estimates !== 0) };
  }

  start(admin: User, bookId: string, input: unknown, _requirePreview = true) {
    if (this.#closed) throw new PlanConflict('service_closed', 503);
    const range = parse(input, true);
    const result = atomic(this.#db, () => {
      const actor = this.#admin(admin.id);
      const { version, analysisBase, rows, missing, fingerprint, castId, busy, prior, retry, audio } = this.#scope(bookId, range, actor.id);
      if (busy) throw new PlanConflict('regeneration_overlap');
      if (missing.length && range.mode === 'audio') throw new PlanConflict('chapter_analysis_pending');
      if (!castId && (range.mode === 'audio' || retry?.revision_id || !missing.includes(retry?.ordinal ?? range.start)))
        throw new PlanConflict('cast_not_published');
      const preview = this.#db.prepare('DELETE FROM tts_reprocess_previews WHERE book_id=? AND actor=? AND selection=? RETURNING *')
        .get(bookId, actor.id, digest(range));
      if (!preview) throw new PlanConflict('confirmation_required');
      if (Number(preview.expires) <= Date.now() || preview.fingerprint !== fingerprint) throw stale();
      const estimates = JSON.parse(String(preview.estimates)) as PreviewChapter[];
      const id = prior?.id ?? randomUUID();
      if (estimates.some(c => c.conflict)) throw new PlanConflict('regeneration_overlap');
      if (prior && retry) {
        // A fresh estimate may rebind an unqueued audio stage to a new cast or
        // pricing configuration. A staged diff remains bound to its own snapshot.
        if (prior.base !== version && (retry.diff_id || !retry.revision_id)) throw stale();
        if (retry.revision_id || range.mode === 'audio') this.#verifySource(prior, retry);
        if (audio?.status === 'failed') {
          if (!audio.actions.includes('retry')) throw new PlanConflict(audio.error ?? 'diff_stale');
          this.#jobs.action(audio.id, 'retry');
        } else if (!audio || audio.status === 'canceled') {
          if (rows.some(r => r.conflict && Number(r.ordinal) >= retry.ordinal)) throw new PlanConflict('regeneration_overlap');
          this.#db.prepare('UPDATE tts_reprocess_chapters SET diff_id=NULL WHERE job_id=? AND ordinal=?').run(id, retry.ordinal);
        }
        this.#db.prepare("UPDATE tts_reprocess_jobs SET status='running',error=NULL,base=? WHERE id=?").run(version, id);
        const update = this.#db.prepare(`UPDATE tts_reprocess_chapters SET status='pending',error=NULL,estimate_json=?,
          generation=?,manifest=? WHERE job_id=? AND ordinal=? AND chapter_id=? AND chapter_hash=? AND analysis_base=?`);
        for (let i = prior.completed; i < rows.length; i++) {
          const row = rows[i]!;
          if (!update.run(JSON.stringify(estimates[i]), row.generation, row.manifest, id, row.ordinal, row.id, row.chapter_hash, analysisBase).changes)
            throw stale();
        }
        if (retry.ai_job_id && !retry.revision_id) {
          const child = this.#ai.get(retry.ai_job_id);
          if (!child || child.status === 'canceled') throw stale();
          if (child.status === 'failed') {
            if (child.error === 'revision_conflict' || child.completedChapters) throw new PlanConflict('revision_conflict');
            this.#db.prepare('UPDATE tts_reprocess_chapters SET retry_child=? WHERE job_id=? AND ordinal=?')
              .run(child.id, id, retry.ordinal);
          }
        }
      } else {
        if (rows.some(r => r.conflict)) throw new PlanConflict('regeneration_overlap');
        this.#db.prepare(`INSERT INTO tts_reprocess_jobs(id,book_id,actor,base,start,end,mode,force,status)
          VALUES(?,?,?,?,?,?,?,?,'running')`).run(id, bookId, actor.id, version, range.start, range.end, range.mode, Number(range.force));
        const add = this.#db.prepare(`INSERT INTO tts_reprocess_chapters(job_id,ordinal,chapter_id,chapter_hash,generation,manifest,
          revision_id,estimate_json,analysis_base,analysis_mode,request_id,source_job_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`);
        const gaps = new Set(missing);
        for (const [i, row] of rows.entries()) add.run(id, row.ordinal, row.id, row.chapter_hash, row.generation, row.manifest,
          range.mode === 'audio' ? row.latest_revision_id : null, JSON.stringify(estimates[i]), analysisBase,
          gaps.has(Number(row.ordinal)) ? 'missing' : 'rebuild', range.mode === 'update' ? randomUUID() : null, row.source_job_id);
      }
      recordAudit(this.#db, { actor_id: actor.id, actor_username: actor.username, action: 'admin.tts.reprocess',
        target: bookId, outcome: 'success', detail: JSON.stringify({ id, ...range }) });
      return this.get(bookId)!;
    });
    this.#wake();
    return result;
  }

  cancel(admin: User, bookId: string, jobId?: string) {
    if (this.#closed) throw new PlanConflict('service_closed', 503);
    const result = atomic(this.#db, () => {
      const actor = this.#admin(admin.id);
      const job = jobId
        ? (this.#db.prepare('SELECT * FROM tts_reprocess_jobs WHERE id=? AND book_id=?').get(jobId, bookId) as Job | undefined)
        : this.#latest(bookId);
      if (!job) throw new PlanConflict('not_found', 404);
      if (!['running', 'waiting', 'failed'].includes(job.status)) throw new PlanConflict('invalid_reprocess_action', 409);
      const item = this.#item(job);
      const audio = item?.diff_id && this.#jobsForDiff(item.diff_id);
      if (audio && audio.actions.includes('cancel')) this.#jobs.action(audio.id, 'cancel');
      this.#db.prepare("UPDATE tts_reprocess_jobs SET status='canceled',error=NULL,owner=NULL,lease_until=NULL WHERE id=?").run(job.id);
      this.#db.prepare("UPDATE tts_reprocess_chapters SET status='canceled',error=NULL WHERE job_id=? AND status IN ('pending','running','waiting','failed')").run(job.id);
      recordAudit(this.#db, { actor_id: actor.id, actor_username: actor.username, action: 'admin.tts.reprocess.cancel',
        target: bookId, outcome: 'success', detail: JSON.stringify({ id: job.id }) });
      return { id: job.id, status: 'canceled', start: job.start, end: job.end, mode: job.mode,
        force: Boolean(job.force), completed: job.completed, error: null };
    });
    this.#cancelChildren(result.id);
    return result;
  }
  #cancelChildren(parent?: string) {
    const children = this.#db.prepare(`SELECT c.ai_job_id FROM tts_reprocess_chapters c
      JOIN ai_analysis_jobs a ON a.id=c.ai_job_id WHERE c.status='canceled' AND (? IS NULL OR c.job_id=?)
      AND a.status IN ('queued','running','paused','waiting_quota')`).all(parent ?? null, parent ?? null);
    for (const row of children) {
      const id = String(row.ai_job_id);
      try { this.#ai.action(id, 'cancel'); } catch (error) {
        if (!['failed','ready','canceled'].includes(this.#ai.get(id)?.status ?? '')) throw error;
      }
    }
  }
  #item(job: Job) {
    return this.#db.prepare('SELECT * FROM tts_reprocess_chapters WHERE job_id=? AND ordinal=?')
      .get(job.id, job.start + job.completed) as Item;
  }
  #jobsForDiff(id: string) {
    const row = this.#db.prepare('SELECT job_id FROM tts_plan_diffs WHERE id=?').get(id);
    return row?.job_id ? this.#jobs.get(String(row.job_id)) : null;
  }
  #verifySource(job: Job, item: Item) {
    const book = job.book_id;
    const analysis = this.#diffs.store.ai.getCastAnalysis(book);
    const source = this.#db.prepare('SELECT job_id FROM ai_current_chapter_heads WHERE book_id=? AND chapter_id=? AND ordinal=? AND chapter_hash=?')
      .get(book, item.chapter_id, item.ordinal, item.chapter_hash);
    if (!source || source.job_id !== item.source_job_id || !analysis?.completedChapterIds.includes(item.chapter_id) ||
        (this.#diffs.store.latestRevisionId(this.#diffs.store.base(book, item.ordinal), analysis.id) ?? null) !== item.revision_id)
      throw stale();
  }
  #finish(job: Job, item: Item, status: Job['status'], error: string | null = null) {
    if (status === job.status && status === item.status && job.error === error && item.error === error) return;
    const done = status === 'ready';
    const next = done && item.ordinal !== job.end ? 'running' : status;
    this.#db.prepare(`UPDATE tts_reprocess_jobs SET completed=completed+?,status=?,error=?,owner=NULL,lease_until=NULL
      WHERE id=?`).run(Number(done), next, error, job.id);
    this.#db.prepare('UPDATE tts_reprocess_chapters SET status=?,error=? WHERE job_id=? AND ordinal=?')
      .run(status, error, job.id, item.ordinal);
    if (done) this.#jobs.reprocessed(job.book_id, item.ordinal);
  }
  #step(job: Job, item: Item) {
    const book = job.book_id, ordinal = item.ordinal;
    if (item.diff_id) {
      const audio = this.#jobsForDiff(item.diff_id);
      if (!audio || ['failed','superseded','canceled'].includes(audio.status))
        return this.#finish(job, item, 'failed', audio?.error ?? 'audio_job_inactive');
      if (audio.status === 'ready') return this.#finish(job, item, 'ready');
      const waiting = audio.status === 'waiting' || audio.status === 'paused';
      return this.#finish(job, item, waiting ? 'waiting' : 'running', audio.error);
    }
    const admin = this.#admin(job.actor);
    const base = this.#diffs.snapshot(book);
    const store = this.#diffs.store;
    const b = store.base(book, ordinal);
    const manifest = base.cast_revision_id ? store.active(b, base.cast_revision_id) : undefined;
    const chapter = getChapter(this.#db, book, ordinal);
    if (!chapter || chapter.id !== item.chapter_id || chapter.contentHash !== item.chapter_hash ||
        item.analysis_base !== `${base.content_version}:${base.content_hash}` || job.mode === 'analysis' ||
        (store.head(b)?.generation ?? 0) !== item.generation || (manifest?.id ?? null) !== item.manifest) throw stale();
    const sameBase = job.base === this.#baseDigest(book, job.mode, base);
    if (!sameBase && !(item.ai_job_id && !base.cast_revision_id &&
        job.base === this.#baseDigest(book, job.mode, { ...base, analysis_revision_id: null }))) throw stale();
    if (job.mode === 'update') this.#ai.assertReplacementAuthorized(book);
    if (job.mode === 'update' && !item.revision_id) {
      if (!item.ai_job_id) {
        if (!item.request_id || !item.analysis_mode) throw stale();
        // The cursor may have waited on earlier chapters. Do not buy a second
        // rebuild of a chapter another task already replaced in that interval.
        if (item.analysis_mode === 'rebuild' && !this.#db.prepare(`SELECT 1 FROM ai_current_chapter_heads
          WHERE book_id=? AND chapter_id=? AND job_id=?`).get(book, chapter.id, item.source_job_id)) throw stale();
        const previous = previousSpeakers(this.#diffs, chapter, store.head(b)?.plan_id);
        this.#db.prepare('UPDATE tts_reprocess_chapters SET previous_json=? WHERE job_id=? AND ordinal=?')
          .run(JSON.stringify(previous), job.id, ordinal);
        this.#finish(job, item, 'running');
        return () => this.#ai.startTarget(book, job.actor, { analysis_base: item.analysis_base, request_id: item.request_id,
          ranges: [{ start: ordinal, end: ordinal }], mode: item.analysis_mode });
      }
      const child = this.#ai.get(item.ai_job_id);
      if (!child || !child.current || child.bookId !== book || child.requestedBy !== job.actor || child.totalChapters !== 1 ||
          `${child.contentVersion}:${child.contentHash}` !== item.analysis_base) throw stale();
      if (item.retry_child === child.id) {
        // Claim the authorization in the same write transaction as the child retry.
        if (child.status === 'failed') return () => this.#ai.action(child.id, 'retry', () => {
          if (!this.#db.prepare(`UPDATE tts_reprocess_chapters SET retry_child=NULL WHERE job_id=? AND ordinal=?
            AND retry_child=? AND ai_job_id=? AND status='pending' AND EXISTS (
              SELECT 1 FROM tts_reprocess_jobs p WHERE p.id=? AND p.status='running' AND p.start+p.completed=?)`)
            .run(job.id,ordinal,child.id,child.id,job.id,ordinal).changes) throw stale();
        });
        this.#db.prepare('UPDATE tts_reprocess_chapters SET retry_child=NULL WHERE job_id=? AND ordinal=?').run(job.id, ordinal);
      }
      if (child.status === 'failed' || child.status === 'canceled')
        return this.#finish(job, item, 'failed', child.error ?? 'analysis_job_inactive');
      if (child.status !== 'ready') return this.#finish(job, item,
        child.status === 'paused' || child.status === 'waiting_quota' ? 'waiting' : 'running', child.error);
      if (child.completedChapters !== 1) throw stale();
      const source = analysisSource(this.#db, child.id, chapter);
      const result = captureAnalysis(this.#diffs, chapter, source, child.id, item.previous_json);
      this.#db.prepare(`UPDATE tts_reprocess_chapters SET revision_id=?,source_job_id=?,usage_json=?,changes_json=?
        WHERE job_id=? AND ordinal=?`).run(result.revision, source, JSON.stringify(result.usage),
          JSON.stringify(result.changes), job.id, ordinal);
      // Commit the analysis receipt separately so a rejected diff cannot discard it.
      if (!base.cast_revision_id) return this.#finish(job, item, 'failed', 'cast_not_published');
      return this.#finish(job, item, 'running');
    }
    if (!base.cast_revision_id) throw new PlanConflict('cast_not_published');
    this.#verifySource(job, item);
    if (job.mode === 'audio') {
      item.revision_id = audioRevision(this.#diffs, chapter, item.source_job_id, item.revision_id);
      this.#db.prepare('UPDATE tts_reprocess_chapters SET revision_id=? WHERE job_id=? AND ordinal=?')
        .run(item.revision_id, job.id, ordinal);
    }
    const preview = this.#diffs.preview(admin, book, this.#selection(ordinal, job.force, item.revision_id ?? undefined));
    const stats = preview.chapters[0]!;
    const estimate = item.estimate_json ? JSON.parse(item.estimate_json) as PreviewChapter : undefined;
    if (exceedsEstimate(stats, estimate)) throw new PlanConflict('confirmation_required');
    this.#db.prepare(`UPDATE tts_reprocess_chapters SET diff_id=?,changes_json=json_patch(coalesce(changes_json,'{}'),?),
      status='running' WHERE job_id=? AND ordinal=?`).run(preview.diff_id, JSON.stringify(stats), job.id, ordinal);
    const queued = this.#diffs.apply(admin, book, preview.diff_id, this.#jobs).job_id;
    this.#finish(job, item, queued ? 'running' : 'ready');
  }
  recover() {
    this.#cancelChildren();
    this.#wake();
  }
  #wake(delay = 0) {
    if (this.#closed) return;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      try { this.#tick(); } catch {
        if (this.#db.isOpen) this.#wake(1000);
      }
    }, delay).unref();
  }
  #tick() {
    if (this.#closed || !this.#db.isOpen) return;
    const jobs = this.#db.prepare(`SELECT id FROM tts_reprocess_jobs WHERE ${active} ORDER BY completed,rowid`).all();
    for (const { id } of jobs) {
      const dispatch = atomic(this.#db, () => {
        const job = this.#db.prepare(`SELECT * FROM tts_reprocess_jobs WHERE id=? AND ${active}
          AND (lease_until IS NULL OR lease_until<=?)`).get(id, Date.now()) as Job | undefined;
        if (!job) return;
        job.force = Boolean(job.force);
        const item = this.#item(job);
        this.#db.exec('SAVEPOINT reprocess_step');
        try {
          const send = this.#step(job, item);
          if (!send) return;
          const owner = randomUUID();
          this.#db.prepare('UPDATE tts_reprocess_jobs SET owner=?,lease_until=? WHERE id=?').run(owner, Date.now()+5000, job.id);
          return { send, owner };
        } catch (error) {
          this.#db.exec('ROLLBACK TO reprocess_step');
          const code = error instanceof PlanConflict || error instanceof AudioJobError || error instanceof BookCastError ||
            error instanceof AiJobError ? error.code : 'reprocess_failed';
          this.#finish(job, item, 'failed', code);
        } finally {
          this.#db.exec('RELEASE reprocess_step');
        }
      });
      if (dispatch) {
        try { dispatch.send(); } catch (error) {
          atomic(this.#db, () => {
            const job = this.#db.prepare(`SELECT * FROM tts_reprocess_jobs WHERE id=? AND ${active} AND owner=?`)
              .get(id, dispatch.owner) as Job | undefined;
            if (!job) return;
            const item = this.#item(job);
            const child = item.ai_job_id && this.#ai.get(item.ai_job_id);
            if (!child || child.status === 'failed') this.#finish(job, item, 'failed',
              error instanceof AiJobError ? error.code : 'reprocess_failed');
          });
        } finally {
          if (this.#db.isOpen) this.#db.prepare('UPDATE tts_reprocess_jobs SET owner=NULL,lease_until=NULL WHERE id=? AND owner=?')
            .run(id, dispatch.owner);
        }
      }
    }
    if (jobs.length) this.#wake(250);
  }
  close() {
    this.#closed = true;
    clearTimeout(this.#timer);
  }
}
