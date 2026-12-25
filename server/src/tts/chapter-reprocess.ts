import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { AiCharacter, AiDialogue } from '../analysis/ai-jobs.ts';
import { AiJobError } from '../analysis/ai-job-runtime.ts';
import { AiProviderError, type AiChapterResult } from '../analysis/ai-provider.ts';
import { initReadingHints } from '../analysis/reading-hints.ts';
import { recordAudit } from '../audit.ts';
import { findUserById, getChapter } from '../db.ts';
import type { Chapter, User } from '../types.ts';
import { AudioJobError, type AudioJobs } from './audio-jobs.ts';
import { BookCastError } from './book-cast.ts';
import type { ReadingPlanDiffs, Selection } from './reading-plan-diff.ts';
import { atomic, digest, PlanConflict } from './reading-plan-store.ts';

type Mode = 'update' | 'analysis' | 'audio';
type Range = { start: number; end: number; mode: Mode; force: boolean };
type Job = Range & {
  id: string; book_id: string; actor: string; base: string; completed: number;
  status: 'running' | 'waiting' | 'ready' | 'failed'; error: string | null;
};
type Item = {
  ordinal: number; chapter_hash: string; generation: number; manifest: string | null;
  revision_id: string | null; diff_id: string | null; estimate_json: string | null; status: string; error: string | null;
};
type Estimate = ReturnType<ReadingPlanDiffs['preview']>['chapters'][number];
type PreviewChapter = { ordinal: number; ai_chars: number; conflict: boolean } & Partial<Estimate>;
type Analyzer = {
  analyzeReplacement(bookId: string, ordinal: number, signal: AbortSignal): Promise<AiChapterResult>;
  assertReplacementAuthorized?(bookId: string): void;
};
const key = (name: string) => name.normalize('NFKC').trim().toLowerCase();
const invalid = () => new PlanConflict('invalid_selection', 400);
const stale = () => new PlanConflict('diff_stale');
const active = "status IN ('running','waiting')";
const leaseMs = 60_000;

// Model-local names are evidence, never book IDs. A conflicting alias cannot join two
// known people. Unknown names stay unassigned until a book-level identity is established.
function resolveDialogue(chapter: Chapter, result: AiChapterResult, characters: AiCharacter[]): AiDialogue[] {
  const known = new Map<string, Set<string>>();
  for (const c of characters) for (const name of [c.name, ...c.aliases].map(key).filter(Boolean)) {
    if (!known.has(name)) known.set(name, new Set());
    known.get(name)!.add(c.id);
  }
  const owners = new Map(known);
  for (const c of result.characters) {
    const names = [c.name, ...c.aliases].map(key).filter(Boolean);
    const matches = new Set(names.flatMap(name => [...(known.get(name) ?? [])]));
    for (const name of names) owners.set(name, new Set([...(owners.get(name) ?? []), ...matches]));
  }
  const paragraphs = [...chapter.text.matchAll(/[^\r\n]+/gu)].filter(p => p[0].trim());
  const locate = (offset: number) => paragraphs.findIndex(p => p.index <= offset && offset < p.index + p[0].length);
  const lines = new Map<string, AiDialogue>();
  for (const { start, end, quote, character_name } of result.dialogue) {
    const paragraphIndex = locate(start), endParagraphIndex = locate(end - 1);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= end || paragraphIndex < 0 ||
        endParagraphIndex < 0 || chapter.text.slice(start, end) !== quote || !quote.isWellFormed())
      throw new PlanConflict('invalid_output');
    const ids = character_name && owners.get(key(character_name));
    const characterId = ids && ids.size === 1 ? [...ids][0]! : null;
    const span = `${start}:${end}`;
    const prior = lines.get(span);
    lines.set(span, { chapterId: chapter.id, paragraphIndex, endParagraphIndex, start, end, quote,
      characterId: prior && prior.characterId !== characterId ? null : characterId });
  }
  return [...lines.values()];
}

function parse(input: unknown, confirm: boolean): Range {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(k => !['start','end','mode','force','confirm'].includes(k))) throw invalid();
  const data = input as Range & { confirm?: boolean };
  const { start, end, mode, force } = data;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start ||
      !['update', 'analysis', 'audio'].includes(mode) || typeof force !== 'boolean' ||
      (mode === 'analysis' && force) || (confirm && data.confirm !== true)) throw invalid();
  return { start, end, mode, force };
}

/** Durable per-book cursor. AI runs outside transactions. The existing audio queue owns
 * every synthesis attempt, its billing state and the atomic manifest switch. */
export class ChapterReprocess {
  readonly #db: DatabaseSync;
  readonly #diffs: ReadingPlanDiffs;
  readonly #jobs: AudioJobs;
  readonly #ai: Analyzer;
  readonly #owner = randomUUID();
  readonly #running = new Map<string, AbortController>();
  #analyzing = false;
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
    jobs.chapterReserved = (book, ordinal, diffId) => !!this.#db.prepare(`SELECT 1 FROM tts_reprocess_jobs j
      JOIN tts_reprocess_chapters c ON c.job_id=j.id WHERE j.book_id=? AND j.status IN ('running','waiting')
      AND c.ordinal=? AND c.status<>'ready' AND (c.diff_id IS NULL OR c.diff_id IS NOT ?)`)
      .get(book, ordinal, diffId ?? null);
    diffs.assertReplacementAuthorized = book => ai.assertReplacementAuthorized?.(book);
  }

  #admin(id: string) {
    const admin = findUserById(this.#db, id);
    if (!admin || admin.disabled || admin.role !== 'admin') throw new PlanConflict('admin_required', 403);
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
  #scope(book: string, range: Range) {
    const base = this.#diffs.snapshot(book);
    const rows = this.#db.prepare(`SELECT c.id,c.ordinal,c.content_hash chapter_hash,length(c.text)+length(c.title) chars,
      coalesce(h.generation,0) generation,m.id manifest,
      EXISTS(SELECT 1 FROM tts_audio_manifests s WHERE s.book_id=c.book_id AND s.content_version=?
        AND s.chapter_ordinal=c.ordinal AND s.cast_revision_id=? AND s.state='staging') OR
      EXISTS(SELECT 1 FROM audio_jobs a JOIN audio_job_chapters t ON t.job_id=a.id AND t.ordinal=c.ordinal
        WHERE a.book_id=c.book_id AND a.cast_revision_id=? AND t.completed=0 AND
        (a.status='running' OR (a.regeneration_json IS NOT NULL AND a.status IN ('queued','waiting','paused')))) conflict
      FROM chapters c LEFT JOIN tts_plan_heads h ON h.book_id=c.book_id AND h.content_version=?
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
    return { base: version, rows, missing, castId: base.cast_revision_id, fingerprint: digest([version, rows, missing]) };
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
    const { rows, missing, fingerprint, base, castId } = this.#scope(bookId, range);
    const pending = new Set(missing);
    const current = this.#latest(bookId);
    const busy = current?.status === 'running' || current?.status === 'waiting';
    const retry = current?.status === 'failed' && this.#matches(current, admin.id, base, range) ? this.#item(current) : null;
    const chapters: PreviewChapter[] = rows.map(row => {
      const ordinal = Number(row.ordinal);
      const ownStage = retry?.ordinal === ordinal && retry.diff_id && this.#jobsForDiff(retry.diff_id)?.status === 'failed';
      const conflict = Boolean((row.conflict && !ownStage) || busy);
      const ai_chars = range.mode === 'audio' || (retry && (ordinal < retry.ordinal ||
        (ordinal === retry.ordinal && retry.revision_id))) ? 0 : Number(row.chars);
      if (range.mode === 'analysis' || pending.has(ordinal) || conflict || !castId) return { ordinal, ai_chars, conflict };
      if (retry && ordinal < retry.ordinal)
        return { ordinal, ai_chars, conflict, chars: 0, estimates: [], unknown_estimates: 0 };
      // Before AI, the full current plan is an estimate. Segmentation and model charges can change.
      this.#db.exec('SAVEPOINT reprocess_estimate');
      try {
        const revision = range.mode === 'audio' ? row.latest_revision_id as string | null :
          retry?.ordinal === ordinal ? retry.revision_id : null;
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
    return { ...range, chapters, missing, expires_at, unknown_usage: range.mode !== 'audio' ||
      chapters.some(c => c.unknown_estimates !== 0) };
  }
  #matches(job: Job, actor: string, base: string, range: Range) {
    return job.actor === actor && job.base === base && job.start === range.start && job.end === range.end &&
      job.mode === range.mode && job.force === range.force && job.error !== 'diff_stale';
  }

  start(admin: User, bookId: string, input: unknown, requirePreview = false) {
    if (this.#closed) throw new PlanConflict('service_closed', 503);
    const range = parse(input, true);
    const result = atomic(this.#db, () => {
      const actor = this.#admin(admin.id);
      const prior = this.#latest(bookId);
      if (prior && ['running','waiting'].includes(prior.status)) throw new PlanConflict('regeneration_overlap');
      const { base, rows, missing, fingerprint, castId } = this.#scope(bookId, range);
      if (missing.length) throw new PlanConflict('chapter_analysis_pending');
      if (!castId && range.mode !== 'analysis') throw new PlanConflict('cast_not_published');
      const preview = this.#db.prepare('DELETE FROM tts_reprocess_previews WHERE book_id=? AND actor=? AND selection=? RETURNING *')
        .get(bookId, actor.id, digest(range));
      if (requirePreview && !preview) throw new PlanConflict('confirmation_required');
      if (preview && (Number(preview.expires) <= Date.now() || preview.fingerprint !== fingerprint)) throw stale();
      const estimates = preview ? JSON.parse(String(preview.estimates)) as PreviewChapter[] : [];
      const retry = prior?.status === 'failed' && this.#matches(prior, actor.id, base, range);
      const id = retry ? prior.id : randomUUID();
      if (retry) {
        const item = this.#item(prior);
        const diff = item.diff_id && this.#jobsForDiff(item.diff_id);
        if (diff && diff.status === 'failed') {
          if (!diff.actions.includes('retry')) throw new PlanConflict(diff.error ?? 'diff_stale');
          this.#jobs.action(diff.id, 'retry');
        } else if (!diff || diff.status === 'canceled') {
          if (rows.some(r => r.conflict && Number(r.ordinal) >= item.ordinal)) throw new PlanConflict('regeneration_overlap');
          this.#db.prepare('UPDATE tts_reprocess_chapters SET diff_id=NULL WHERE job_id=? AND ordinal=?').run(id, item.ordinal);
        }
        this.#db.prepare("UPDATE tts_reprocess_jobs SET status='running',error=NULL WHERE id=?").run(id);
        const estimate = estimates[prior.completed];
        if (prior.error === 'confirmation_required' && !estimate) throw new PlanConflict('confirmation_required');
        this.#db.prepare(`UPDATE tts_reprocess_chapters SET status='pending',error=NULL,estimate_json=coalesce(?,estimate_json)
          WHERE job_id=? AND ordinal=?`).run(estimate ? JSON.stringify(estimate) : null, id, item.ordinal);
      } else {
        if (rows.some(r => r.conflict)) throw new PlanConflict('regeneration_overlap');
        this.#db.prepare(`INSERT INTO tts_reprocess_jobs(id,book_id,actor,base,start,end,mode,force,status)
          VALUES(?,?,?,?,?,?,?,?,'running')`).run(id, bookId, actor.id, base, range.start, range.end, range.mode, Number(range.force));
        const add = this.#db.prepare(`INSERT INTO tts_reprocess_chapters(job_id,ordinal,chapter_hash,generation,manifest,revision_id,estimate_json)
          VALUES(?,?,?,?,?,?,?)`);
        for (const [i, row] of rows.entries()) add.run(id, row.ordinal, row.chapter_hash, row.generation, row.manifest,
          range.mode === 'audio' ? row.latest_revision_id : null, estimates[i] ? JSON.stringify(estimates[i]) : null);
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
      const items = this.#db.prepare('SELECT diff_id FROM tts_reprocess_chapters WHERE job_id=? AND diff_id IS NOT NULL')
        .all(job.id) as { diff_id: string }[];
      for (const { diff_id } of items) {
        const audio = this.#jobsForDiff(diff_id);
        if (audio && audio.actions.includes('cancel')) this.#jobs.action(audio.id, 'cancel');
      }
      this.#db.prepare("UPDATE tts_reprocess_jobs SET status='canceled',error=NULL,owner=NULL,lease_until=NULL WHERE id=?").run(job.id);
      this.#db.prepare("UPDATE tts_reprocess_chapters SET status='canceled',error=NULL WHERE job_id=? AND status IN ('pending','running','waiting','failed')").run(job.id);
      recordAudit(this.#db, { actor_id: actor.id, actor_username: actor.username, action: 'admin.tts.reprocess.cancel',
        target: bookId, outcome: 'success', detail: JSON.stringify({ id: job.id }) });
      const updated = this.#db.prepare('SELECT * FROM tts_reprocess_jobs WHERE id=?').get(job.id) as unknown as Job;
      return {
        id: updated.id, status: updated.status, start: updated.start, end: updated.end,
        mode: updated.mode, force: Boolean(updated.force), completed: updated.completed, error: updated.error,
      };
    });
    this.#running.get(result.id)?.abort();
    return result;
  }
  #item(job: Job) {
    return this.#db.prepare('SELECT * FROM tts_reprocess_chapters WHERE job_id=? AND ordinal=?')
      .get(job.id, job.start + job.completed) as Item;
  }
  #jobsForDiff(id: string) {
    const row = this.#db.prepare('SELECT job_id FROM tts_plan_diffs WHERE id=?').get(id);
    return row?.job_id ? this.#jobs.get(String(row.job_id)) : null;
  }
  #guard(job: Job, item: Item) {
    const admin = this.#admin(job.actor);
    const base = this.#diffs.snapshot(job.book_id);
    const store = this.#diffs.store;
    const b = store.base(job.book_id, item.ordinal);
    const manifest = base.cast_revision_id ? store.active(b, base.cast_revision_id) : undefined;
    const chapter = getChapter(this.#db, job.book_id, item.ordinal);
    if (!chapter || chapter.contentHash !== item.chapter_hash || job.base !== this.#baseDigest(job.book_id, job.mode, base) ||
        (store.head(b)?.generation ?? 0) !== item.generation || (manifest?.id ?? null) !== item.manifest ||
        ((job.mode === 'audio' || item.revision_id) &&
          (store.latestRevisionId(b, base.analysis_revision_id) ?? null) !== item.revision_id) ||
        !this.#db.prepare(`SELECT 1 FROM tts_reprocess_jobs WHERE id=? AND owner=? AND lease_until>? AND ${active}`)
          .get(job.id, this.#owner, Date.now())) throw stale();
    if (job.mode !== 'audio') this.#ai.assertReplacementAuthorized?.(job.book_id);
    return { admin, chapter, b, analysisId: base.analysis_revision_id! };
  }
  #finish(job: Job, item: Item, status: Job['status'], error: string | null = null) {
    atomic(this.#db, () => {
      const done = status === 'ready';
      const next = done && item.ordinal !== job.end ? 'running' : status;
      if (!this.#db.prepare(`UPDATE tts_reprocess_jobs SET completed=completed+?,status=?,error=?,owner=NULL,lease_until=NULL
        WHERE id=? AND owner=? AND completed=?`).run(Number(done), next, error, job.id, this.#owner, job.completed).changes) return;
      this.#db.prepare('UPDATE tts_reprocess_chapters SET status=?,error=? WHERE job_id=? AND ordinal=?')
        .run(status, error, job.id, item.ordinal);
      if (done && job.mode !== 'analysis') this.#jobs.reprocessed(job.book_id, item.ordinal);
    });
  }
  async #step(job: Job, item: Item, signal: AbortSignal) {
    const book = job.book_id, ordinal = item.ordinal;
    if (item.diff_id) {
      const audio = this.#jobsForDiff(item.diff_id);
      if (!audio || ['failed','superseded','canceled'].includes(audio.status))
        return this.#finish(job, item, 'failed', audio?.error ?? 'audio_job_inactive');
      if (audio.status === 'ready') return this.#finish(job, item, 'ready');
      const waiting = audio.status === 'waiting' || audio.status === 'paused';
      return this.#finish(job, item, waiting ? 'waiting' : 'running', audio.error);
    }
    if (job.mode !== 'audio' && !item.revision_id) {
      this.#guard(job, item);
      this.#analyzing = true;
      let result: AiChapterResult;
      try {
        result = await this.#ai.analyzeReplacement(book, ordinal, signal);
      } finally {
        this.#analyzing = false;
      }
      signal.throwIfAborted();
      atomic(this.#db, () => {
        const { chapter, b, analysisId } = this.#guard(job, item);
        const dialogue = resolveDialogue(chapter, result, this.#diffs.cast.getAdmin(book).characters);
        item.revision_id = this.#diffs.store.saveRevision(b, analysisId, dialogue, result.reading);
        const previous = this.#diffs.cast.chapterDialogue(book, chapter.id, this.#diffs.store.head(b)?.plan_id);
        const original = new Map(previous.map(line => [`${line.start}:${line.end}`, line.characterId]));
        let added = 0, reassigned = 0, unresolved = 0;
        for (const line of dialogue) {
          const span = `${line.start}:${line.end}`;
          if (!original.has(span)) added++;
          else if (original.get(span) !== line.characterId) reassigned++;
          if (!line.characterId) unresolved++;
        }
        this.#db.prepare(`UPDATE tts_reprocess_chapters SET revision_id=?,usage_json=?,changes_json=?
          WHERE job_id=? AND ordinal=?`).run(item.revision_id, JSON.stringify(result.usage),
            JSON.stringify({ added, reassigned, unresolved }), job.id, ordinal);
      });
    }
    atomic(this.#db, () => {
      const { admin, chapter } = this.#guard(job, item);
      if (job.mode === 'analysis') return this.#finish(job, item, 'ready');
      const preview = this.#diffs.preview(admin, book, this.#selection(ordinal, job.force, item.revision_id ?? undefined));
      const stats = preview.chapters[0]!;
      const estimate = item.estimate_json ? JSON.parse(item.estimate_json) as PreviewChapter : undefined;
      const maxChars = estimate?.chars ?? ([...chapter.text].length + [...chapter.title].length);
      const exceeds = estimate?.estimates && stats.estimates.some(charge => {
        const limit = estimate.estimates!.find(e => e.unit === charge.unit);
        return limit ? !limit.incomplete && charge.max > limit.max : estimate.unknown_estimates === 0;
      });
      if (stats.chars > maxChars || exceeds ||
          (estimate?.unknown_estimates === 0 && stats.unknown_estimates > 0)) throw new PlanConflict('confirmation_required');
      this.#db.prepare(`UPDATE tts_reprocess_chapters SET diff_id=?,changes_json=json_patch(coalesce(changes_json,'{}'),?),
        status='running' WHERE job_id=? AND ordinal=?`)
        .run(preview.diff_id, JSON.stringify(stats), job.id, ordinal);
      if (!this.#diffs.apply(admin, book, preview.diff_id, this.#jobs).job_id)
        this.#finish(job, item, 'ready');
      else this.#finish(job, item, 'running');
    });
  }
  recover() { this.#wake(); }
  #wake(delay = 0) {
    if (this.#closed) return;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      try { this.#tick(); } catch {
        // SQLite contention must not terminate the server or trigger another provider send.
        if (this.#db.isOpen) this.#wake(1000);
      }
    }, delay).unref();
  }
  #tick() {
    if (this.#closed || !this.#db.isOpen) return;
    const jobs = this.#db.prepare(`SELECT * FROM tts_reprocess_jobs WHERE ${active} ORDER BY completed,rowid`).all() as unknown as Job[];
    for (const job of jobs) {
      job.force = Boolean(job.force);
      if (this.#running.has(job.id)) continue;
      const item = atomic(this.#db, () => {
        const pending = this.#item(job);
        if (!pending || (this.#analyzing && !pending.revision_id && !pending.diff_id && job.mode !== 'audio')) return;
        const now = Date.now();
        if (!this.#db.prepare(`UPDATE tts_reprocess_jobs SET owner=?,lease_until=? WHERE id=? AND ${active}
          AND completed=? AND (owner IS NULL OR lease_until<=?)`).run(this.#owner, now+leaseMs, job.id, job.completed, now).changes) return;
        this.#db.prepare("UPDATE tts_reprocess_chapters SET status='running' WHERE job_id=? AND ordinal=? AND status='pending'")
          .run(job.id, pending.ordinal);
        return pending;
      });
      if (!item) continue;
      const controller = new AbortController();
      this.#running.set(job.id, controller);
      const heartbeat = setInterval(() => {
        try {
          if (this.#closed || !this.#db.prepare(`UPDATE tts_reprocess_jobs SET lease_until=?
            WHERE id=? AND owner=? AND lease_until>?`).run(Date.now()+leaseMs, job.id, this.#owner, Date.now()).changes)
            controller.abort();
          else this.#guard(job, item);
        } catch (error) {
          controller.abort(error);
        }
      }, leaseMs / 3).unref();
      void this.#step(job, item, controller.signal).catch(error => {
        if (this.#closed || !this.#db.isOpen) return;
        if (controller.signal.aborted) error = controller.signal.reason;
        const code = error instanceof PlanConflict || error instanceof AudioJobError || error instanceof BookCastError ||
          error instanceof AiJobError || error instanceof AiProviderError ? error.code : 'reprocess_failed';
        try { this.#finish(job, item, 'failed', code); } catch { /* Another worker can recover the expired lease. */ }
      }).finally(() => {
        clearInterval(heartbeat);
        this.#running.delete(job.id);
        this.#wake(item.diff_id ? 250 : 0);
      });
    }
    if (jobs.length) this.#wake(1000);
  }
  close() {
    if (this.#closed) return;
    this.#closed = true;
    clearTimeout(this.#timer);
    for (const controller of this.#running.values()) controller.abort();
    if (this.#db.isOpen) this.#db.prepare('UPDATE tts_reprocess_jobs SET owner=NULL,lease_until=NULL WHERE owner=?').run(this.#owner);
  }
}
