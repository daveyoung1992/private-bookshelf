import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { findUserById, getAdminBook, getBookContentIdentity, getChapter, withImmediateTransaction } from '../db.ts';
import type { Chapter, User } from '../types.ts';
import { BookCastError, type BookCast, type BookCastPart, type BookCastPublication, type BookCastSharedToken, type BookCastSource } from './book-cast.ts';
import { DEFAULT_FORMAT } from './formats.ts';
import { ManagedTtsRoutingError } from './managed-router.ts';
import { TtsProviderError } from './provider.ts';
import { audioTableExists, segmentId } from './audio-identity.ts';
import { getTtsPlanWork, recoverTtsPlanWork, releaseNotChargedTtsPlanWork } from './plan-work.ts';
import type { SharedAudio } from './shared-audio.ts';

export type AudioJobSelection = { kind: 'first'; count: number }
  | { kind: 'range'; start: number; end: number } | { kind: 'all' };
export type AudioJobCreate = { book_id: string; selection: AudioJobSelection; format?: string };
export type AudioJobStatus = 'queued' | 'running' | 'paused' | 'waiting' | 'ready' | 'failed' | 'canceled' | 'superseded';
export type AudioJobAction = 'pause' | 'resume' | 'cancel' | 'retry';
export type AudioJobWaitReason = 'capacity' | 'no_candidate' | 'quota' | 'rate_limit' | 'storage_full';
export type AudioJobErrorCode = BookCastError['code'] | AudioJobWaitReason
  | 'invalid_audio_job' | 'invalid_selection' | 'unsupported_format' | 'admin_required'
  | 'storage_disabled' | 'storage_incomplete' | 'audio_job_not_found' | 'invalid_audio_job_action' | 'audio_job_inactive'
  | 'attempt_interrupted' | 'cast_superseded' | 'voice_pin_mismatch' | 'voice_replacement_limit' | 'voice_replacement_in_progress' | 'voice_replacement_expired'
  | 'voice_storage_disabled' | 'voice_not_found'
  | 'regeneration_confirmation_required' | 'regeneration_overlap' | 'regeneration_unverified_range' | 'regeneration_ranges_changed'
  | 'auth' | 'unavailable' | 'timeout' | 'invalid_output' | 'render_failed' | 'reconciliation_required'
  | 'redispatch_required' | 'diff_stale' | 'plan_changed' | 'layout_mismatch' | 'unsplittable'
  | 'pronunciation_unsupported' | 'speech_too_long';

export class AudioJobError extends Error {
  readonly code: AudioJobErrorCode;
  readonly status: number;

  constructor(code: AudioJobErrorCode, status = 409) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

class AudioJobWorkBlocked extends AudioJobError {
  readonly workKey: string;

  constructor(workKey: string, code: 'reconciliation_required' | 'redispatch_required') {
    super(code);
    this.workKey = workKey;
  }
}

/** Callback signal for a known, recoverable block. A quota wait without a reset fails visibly. */
export class AudioJobWait extends Error {
  readonly code: AudioJobWaitReason;
  readonly retryAt?: string;

  constructor(code: AudioJobWaitReason, retryAt?: string) {
    super(code);
    this.code = code;
    this.retryAt = retryAt;
  }
}

/** The renderer confirmed a legal substitute and ruled out an uncertain charge. */
export class AudioJobVoiceUnavailable extends Error {
  readonly previousVoiceId: string;

  constructor(previousVoiceId: string) {
    super('voice_unavailable');
    this.previousVoiceId = previousVoiceId;
  }
}

export type AudioJobRegeneration = { start: number; end: number; character_id?: string | null;
  expected_cast_revision_id: string; confirm: true };

export type AudioJobDto = BookCastSharedToken & {
  id: string;
  book_id: string;
  format: string;
  selection: AudioJobSelection;
  chapter_start: number;
  chapter_end: number;
  status: AudioJobStatus;
  error: AudioJobErrorCode | null;
  retry_at: string | null;
  retry_count?: number;
  max_retries?: number;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
  actions: readonly AudioJobAction[];
  regeneration?: Pick<AudioJobRegeneration, 'character_id'>;
  diff_id?: string;
  replacement?: { chapter_ordinal: number; completed_segments: number; total_segments: number };
  progress: {
    chapters_total: number;
    chapters_planned: number;
    chapters_completed: number;
    segments_total: number;
    segments_completed: number;
    current_chapter_ordinal: number | null;
  };
};

export type CanonicalAudioBoundary = BookCastPart & { source: BookCastSource };
export type AudioPlanIdentity = { plan_revision_id: string; manifest_id: string; format: string };
export type AudioJobChapter = BookCastPublication & { chapter_ordinal: number } & (AudioPlanIdentity | {
  plan_revision_id?: never; manifest_id?: never; format?: never;
});
type AudioJobPlanPart = CanonicalAudioBoundary & { skip?: boolean; voice_independent?: boolean };
export type AudioJobPlan = AudioPlanIdentity & { parts: AudioJobPlanPart[] };
export type AudioJobReading = { start: number; marks: Array<{
  start: number; end: number; original: string; pinyin: string[]; replacement: string | null;
}> };
export type AudioJobPlanTarget = { ordinal: number; manifest_id: string };
export type AudioJobAnchor = AudioJobChapter & CanonicalAudioBoundary;
export type AudioJobReplacement = { id: string; previousVoiceId?: string };
export type AudioJobReplacementStart = Required<AudioJobReplacement> & {
  chapter: AudioJobChapter;
  role: string | null;
  anchors: readonly AudioJobAnchor[];
};
export type AudioJobReplacementPublication = AudioJobReplacementStart & { format: string; actualVoiceId: string };
export type AudioJobPlanReplacementStart = {
  id: string;
  jobId: string;
  chapter: AudioJobChapter & AudioPlanIdentity;
  anchors: readonly AudioJobAnchor[];
  previousVoiceId: string;
  role: string | null;
};
export type AudioJobPlanReplacementPublication = AudioJobPlanReplacementStart & { target: AudioPlanIdentity; actualVoiceId: string };
export type AudioJobRenderRequest = {
  anchor: AudioJobAnchor;
  jobId: string;
  workKey: string;
  reading?: AudioJobReading;
  /** Selective regeneration of dialogue that borrows narration must keep its own affinity. */
  voiceIndependent?: true;
  /** Exclude the unavailable voice while writing to an independent v2 staging manifest. */
  excludedVoiceId?: string;
  bookId: string;
  userId: string;
  text: string;
  voiceId: string;
  rate: 1;
  format: string;
  /** Null denotes narration, including dialogue without a distinct cast voice. */
  role: string | null;
  preferredVoiceId?: string;
  keepVoice: boolean;
  /** Stage under this ID. Automatic fallback also excludes the unavailable voice. */
  replacement?: AudioJobReplacement;
  castAssigned: true;
  background: true;
  requireStorage: true;
  signal: AbortSignal;
  /** Check the lease, ACL and publication before any outbound send. */
  beforeAttempt: () => void;
  /** Invoke synchronously before publishing a new shared storage reference. */
  beforeCommit: (actualVoiceId: string) => void;
};

export type AudioJobRenderResult = { actualVoiceId: string; inherited?: boolean };
export type AudioJobOptions = {
  storageEnabled: () => boolean;
  /** Look up stored audio first. Return only after the shared segment is durably available. */
  render: (request: AudioJobRenderRequest) => Promise<AudioJobRenderResult>;
  /** Synchronous, including during job creation. Return a currently usable shared reference. */
  lookupSharedAudio?: (anchor: AudioJobAnchor, format: string) => { inherited?: boolean; voice_independent?: true; role_key?: string | null; actual_voice_id?: string | null } | null | undefined;
  /** Synchronous. Return chapters with a verified complete canonical manifest for this publication. */
  getCompletedChapters?: (publication: BookCastPublication, format: string) => readonly number[];
  /** Identify partially cached chapters even if they have no previous job plan. */
  getCachedChapterOrdinals?: (publication: BookCastPublication, format: string) => readonly number[];
  /** Publish the canonical chapter manifest when every segment is available. */
  onChapterComplete?: (chapter: AudioJobChapter, anchors: readonly AudioJobAnchor[]) => boolean;
  /** Validate the frozen diff base before sends and cutover. Throw diff_stale on a conflict. */
  assertPlanDiffCurrent?: (jobId: string, diffId: string, chapter: AudioJobChapter) => void;
  /** Verify selected objects and switch the diff target inside the queue transaction. */
  onPlanChapterComplete?: (jobId: string, diffId: string, chapter: AudioJobChapter) => void;
  onPlanDiffDiscard?: (jobId: string, diffId: string) => void;
  /** Synchronously create an independent staging manifest and reuse compatible unselected objects. */
  onPlanReplacementStart?: (replacement: AudioJobPlanReplacementStart) => AudioPlanIdentity;
  /** Synchronously verify staged and reused objects, then switch pointers inside the queue transaction. */
  onPlanReplacementComplete?: (replacement: AudioJobPlanReplacementPublication, user: User) => boolean;
  onPlanReplacementDiscard?: (id: string, target: AudioPlanIdentity) => void;
  /** Read the storage pin, when present, to reconcile with the queue's durable pin. */
  getPublishedChapterVoice?: (chapter: AudioJobChapter, format: string, role: string | null) => string | null | undefined;
  /** Synchronous, inside the queue's SQLite transaction. False rejects staging before any replacement send. */
  onReplacementStart?: (replacement: AudioJobReplacementStart) => boolean;
  /** Synchronous, inside the queue's SQLite transaction. False must leave all published references intact. */
  onReplacementComplete?: (replacement: AudioJobReplacementPublication, user: User) => boolean;
  /** Synchronous, inside the queue's SQLite transaction. Remove only this staging ID's references and reservations. */
  onReplacementDiscard?: (id: string) => void;
  regeneration?: Pick<SharedAudio, 'beginRegeneration' | 'cachedChapterKeys' | 'regenerationVoice'
    | 'commitRegeneration' | 'discardReplacement'>;
  autoStart?: boolean;
};

type JobRow = BookCastSharedToken & {
  id: string;
  book_id: string;
  content_hash: string;
  language: string;
  format: string;
  selection_json: string;
  regeneration_json: string | null;
  diff_id: string | null;
  workflow_version: number;
  attempt_work_key: string | null;
  redispatch_key: string | null;
  chapter_start: number;
  chapter_end: number;
  requested_by: string;
  status: AudioJobStatus;
  error: AudioJobErrorCode | null;
  wait_count: number;
  retry_count: number;
  retry_at: number | null;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
  owner: string | null;
  lease_until: number | null;
  attempt_started: number;
};
type ChapterRow = { ordinal: number; content_hash: string; planned: number; key_version: number;
  plan_revision_id: string | null; manifest_id: string | null; format: string | null; target_manifest_id: string | null;
  plan_generation: number | null };
type SegmentRow = CanonicalAudioBoundary & { position: number; voice_independent?: number };
type PlanReplacementRow = ReplacementRow & { base_manifest_id: string; target_manifest_id: string;
  plan_revision_id: string; format: string };
type ReplacementRow = {
  id: string;
  ordinal: number;
  role_key: string;
  previous_voice_id: string;
  actual_voice_id: string | null;
  positions_json: string;
  cursor: number;
  next_position: number | null;
  total_segments: number;
};
type AudioJobCast = Pick<BookCast, 'getSharedPlayback' | 'getSharedChapterResults' | 'assertSharedCurrent'
  | 'planSharedChapter' | 'resolveSharedSegment' | 'getAdmin' | 'regenerationMatcher'> & {
  getAudioPlan?: (user: User, bookId: string, token: BookCastSharedToken, ordinal: number, manifestId?: string) => AudioJobPlan | null;
};

const LEASE_MS = 30_000;
const POLL_MS = 1_000;
const MAX_WAITS = 8;
const MAX_PROVIDER_RETRIES = 10;
const RECOVERABLE_LEGACY_FAILURES = new Set<AudioJobErrorCode>(['unavailable', 'timeout', 'cast_changed']);
const AUDIBLE_TEXT = /[\p{L}\p{N}\p{S}]/u;
const REGENERATION_ROLE = 'regeneration';
const REGENERATION_IN_PROGRESS = `(
  ((j.regeneration_json IS NOT NULL OR j.diff_id IS NOT NULL) AND j.status IN ('queued', 'running', 'waiting', 'paused'))
  OR (j.status = 'failed' AND (j.diff_id IS NOT NULL OR EXISTS (
    SELECT 1 FROM audio_job_replacements WHERE job_id = j.id AND published = 0
  )))
  OR (j.status NOT IN ('ready', 'canceled', 'superseded') AND EXISTS (
    SELECT 1 FROM tts_manifest_replacements WHERE job_id = j.id AND ordinal = c.ordinal AND state = 'staging'
  ))
)`;
const ACTIONS: Record<AudioJobStatus, readonly AudioJobAction[]> = {
  queued: ['pause', 'cancel'], running: ['pause', 'cancel'], paused: ['resume', 'cancel'],
  waiting: ['pause', 'cancel'], failed: ['retry', 'cancel'], ready: [], canceled: [], superseded: [],
};
const NEXT_STATUS = { pause: 'paused', resume: 'queued', cancel: 'canceled', retry: 'queued' } as const;

/** Audio ranges use original UTF-16 coordinates, independently for heading and body. */
export function canonicalBoundaries(text: string, plan: Pick<ReturnType<BookCast['planSharedChapter']>, 'source' | 'parts'>,
  language = 'en'): CanonicalAudioBoundary[] {
  let segmenter: Intl.Segmenter;
  try {
    segmenter = new Intl.Segmenter([language, 'en'], { granularity: 'sentence' });
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    segmenter = new Intl.Segmenter('en', { granularity: 'sentence' });
  }
  const boundaries: CanonicalAudioBoundary[] = [];
  for (const { start, end, character_id } of plan.parts) {
    let offset = start;
    // Imported chapter text uses line breaks between paragraphs, including EPUB blocks.
    for (const paragraph of text.slice(start, end).split(/(\r\n|[\n\r\u2028\u2029])/u)) {
      if (AUDIBLE_TEXT.test(paragraph)) {
        const sentences = [...segmenter.segment(paragraph)];
        let from = 0;
        for (const [i, { segment, index }] of sentences.entries()) {
          // Foliate joins sentence ranges when a segment ends with an abbreviation.
          if (i + 1 < sentences.length && /(?:^|\s)([A-Z]{1,2}[a-z]{0,5}|[a-z]{1,3})\.\s*$/u.test(segment)) continue;
          const to = index + segment.length;
          const sentence = paragraph.slice(from, to);
          if (AUDIBLE_TEXT.test(sentence)) {
            const start = offset + from + sentence.length - sentence.trimStart().length;
            const end = offset + from + sentence.trimEnd().length;
            boundaries.push({ source: plan.source, start, end, character_id });
          }
          from = to;
        }
      }
      offset += paragraph.length;
    }
  }
  return boundaries;
}

/** Canonical segments in synthesis order for a chapter of the pinned publication. */
export function canonicalChapterBoundaries(cast: Pick<AudioJobCast, 'planSharedChapter' | 'getAudioPlan'>, user: User, bookId: string,
  token: BookCastSharedToken, chapter: Pick<Chapter, 'ordinal' | 'title' | 'text'>, language?: string): CanonicalAudioBoundary[] {
  const plan = cast.getAudioPlan?.(user, bookId, token, chapter.ordinal);
  return plan ? plan.parts.map(({ source, start, end, character_id }) => ({ source, start, end, character_id }))
    : legacyChapterBoundaries(cast, user, bookId, token, chapter, language);
}

function legacyChapterBoundaries(cast: Pick<BookCast, 'planSharedChapter'>, user: User, bookId: string,
  token: BookCastSharedToken, chapter: Pick<Chapter, 'ordinal' | 'title' | 'text'>, language?: string): CanonicalAudioBoundary[] {
  const boundaries: CanonicalAudioBoundary[] = [];
  for (const source of ['heading', 'text'] as const) {
    const text = source === 'heading' ? chapter.title : chapter.text;
    let start = 0;
    while (start < text.length) {
      const plan = cast.planSharedChapter(user, bookId, { ...token, chapter_ordinal: chapter.ordinal, source, start, end: text.length });
      for (const boundary of canonicalBoundaries(text, plan, language)) boundaries.push(boundary);
      if (plan.next_offset === null) break;
      start = plan.next_offset;
    }
  }
  return boundaries;
}

/** Admin queue. Authenticate administrators at the calling boundary for list, get and action. */
export class AudioJobs {
  readonly #db: DatabaseSync;
  readonly #cast: AudioJobCast;
  readonly #options: AudioJobOptions;
  readonly #owner = randomUUID();
  #started = false;
  #closed = false;
  #timer?: ReturnType<typeof setTimeout>;
  #active?: { id: string; bookId: string; controller: AbortController };

  constructor(db: DatabaseSync, cast: AudioJobCast, options: AudioJobOptions) {
    this.#db = db;
    this.#cast = cast;
    this.#options = options;
    db.exec(`
      CREATE TABLE IF NOT EXISTS audio_jobs (
        id TEXT PRIMARY KEY,
        book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
        content_hash TEXT NOT NULL, content_version INTEGER NOT NULL,
        analysis_revision_id TEXT NOT NULL, cast_revision_id TEXT NOT NULL,
        language TEXT NOT NULL, format TEXT NOT NULL, selection_json TEXT NOT NULL,
        chapter_start INTEGER NOT NULL, chapter_end INTEGER NOT NULL, requested_by TEXT NOT NULL,
        status TEXT NOT NULL, error TEXT, retry_at INTEGER, wait_count INTEGER NOT NULL DEFAULT 0,
        retry_count INTEGER NOT NULL DEFAULT 0, automatic INTEGER,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, finished_at TEXT,
        owner TEXT, lease_until INTEGER, attempt_started INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS audio_jobs_book ON audio_jobs(book_id, created_at);
      CREATE INDEX IF NOT EXISTS audio_jobs_due ON audio_jobs(status, retry_at);
      CREATE UNIQUE INDEX IF NOT EXISTS audio_jobs_worker_slot ON audio_jobs((1)) WHERE owner IS NOT NULL;
      CREATE TABLE IF NOT EXISTS audio_job_chapters (
        job_id TEXT NOT NULL REFERENCES audio_jobs(id) ON DELETE CASCADE,
        ordinal INTEGER NOT NULL, content_hash TEXT NOT NULL,
        planned INTEGER NOT NULL DEFAULT 0, completed INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (job_id, ordinal)
      );
      CREATE TABLE IF NOT EXISTS audio_job_segments (
        job_id TEXT NOT NULL, ordinal INTEGER NOT NULL, position INTEGER NOT NULL,
        source TEXT NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL, character_id TEXT,
        completed INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (job_id, ordinal, position),
        FOREIGN KEY (job_id, ordinal) REFERENCES audio_job_chapters(job_id, ordinal) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS audio_job_segments_pending ON audio_job_segments(job_id, ordinal, position) WHERE completed = 0;
      CREATE TABLE IF NOT EXISTS audio_job_voice_pins (
        book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
        content_version INTEGER NOT NULL, cast_revision_id TEXT NOT NULL, format TEXT NOT NULL,
        ordinal INTEGER NOT NULL, role_key TEXT NOT NULL, voice_id TEXT NOT NULL,
        PRIMARY KEY (book_id, content_version, cast_revision_id, format, ordinal, role_key)
      );
      CREATE TABLE IF NOT EXISTS audio_job_replacements (
        id TEXT PRIMARY KEY, job_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
        book_id TEXT NOT NULL, content_version INTEGER NOT NULL, cast_revision_id TEXT NOT NULL, format TEXT NOT NULL,
        role_key TEXT NOT NULL, previous_voice_id TEXT NOT NULL, actual_voice_id TEXT,
        positions_json TEXT NOT NULL, cursor INTEGER NOT NULL DEFAULT 0, published INTEGER NOT NULL DEFAULT 0,
        UNIQUE (book_id, content_version, cast_revision_id, format, ordinal, role_key),
        FOREIGN KEY (job_id, ordinal) REFERENCES audio_job_chapters(job_id, ordinal) ON DELETE CASCADE
      );
      CREATE UNIQUE INDEX IF NOT EXISTS audio_job_replacement_active ON audio_job_replacements(job_id) WHERE published = 0;
    `);
    withImmediateTransaction(db, () => {
      const columns = db.prepare("SELECT name FROM pragma_table_info('audio_jobs')").all();
      if (!columns.some(({ name }) => name === 'retry_count')) {
        db.exec('ALTER TABLE audio_jobs ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0');
      }
      if (!columns.some(({ name }) => name === 'automatic')) db.exec('ALTER TABLE audio_jobs ADD COLUMN automatic INTEGER');
      if (!columns.some(({ name }) => name === 'regeneration_json')) db.exec('ALTER TABLE audio_jobs ADD COLUMN regeneration_json TEXT');
      migrateAudioJobPlans(db);
    });
    if (options.autoStart !== false) this.startScheduler();
  }

  startScheduler(): void {
    if (this.#closed || this.#started) return;
    this.#started = true;
    this.#wake();
  }

  abortBook(bookId: string): void {
    if (this.#active?.bookId === bookId) this.#active.controller.abort();
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    clearTimeout(this.#timer);
    if (!this.#active) return;
    this.#active.controller.abort();
    try { this.#release(this.#active.id); } catch { /* The lease expires if SQLite is busy. */ }
  }

  create(user: User, input: unknown): AudioJobDto {
    return this.#create(user, parseCreate(input));
  }

  queueRegeneration(admin: User, bookId: string, raw: unknown): AudioJobDto {
    const { start, end, character_id, expected_cast_revision_id } = parseRegeneration(raw);
    return this.#create(admin, { book_id: bookId, selection: { kind: 'range', start, end } },
      { regeneration: { character_id, expected_cast_revision_id } });
  }

  /** Register exact staging targets. The caller may already hold the diff confirmation transaction. */
  queuePlanDiff(admin: User, bookId: string, diffId: string, targets: AudioJobPlanTarget[]): AudioJobDto {
    if (!diffId || targets.length === 0 || targets.some(({ ordinal, manifest_id }) => !positiveInteger(ordinal) || !manifest_id)
      || new Set(targets.map(({ ordinal }) => ordinal)).size !== targets.length
      || new Set(targets.map(({ manifest_id }) => manifest_id)).size !== targets.length) {
      throw new AudioJobError('invalid_selection', 400);
    }
    const ordinals = targets.map(({ ordinal }) => ordinal);
    return this.#create(admin, { book_id: bookId, selection: { kind: 'range', start: Math.min(...ordinals), end: Math.max(...ordinals) } },
      { diff: { id: diffId, targets } });
  }

  /** Enqueue only the approved foreground work key inside approveTtsPlanRedispatch's transaction. */
  queuePlanRedispatch(admin: User, anchor: AudioJobAnchor): AudioJobDto {
    if (!this.#db.isTransaction || !this.#cast.getAudioPlan || !anchor.manifest_id || anchor.format !== DEFAULT_FORMAT) {
      throw new AudioJobError('plan_changed');
    }
    const work = getTtsPlanWork(this.#db, segmentId(anchor));
    if (!work?.attempt_id || work.book_id !== anchor.book_id || work.job_id !== null || work.state !== 'ready') {
      throw new AudioJobError('reconciliation_required');
    }
    const token = this.#cast.getSharedPlayback(this.#admin(admin.id), anchor.book_id);
    if (token.cast_revision_id !== anchor.cast_revision_id || token.content_version !== anchor.content_version
      || token.analysis_revision_id !== anchor.analysis_revision_id) throw new AudioJobError('plan_changed');
    return this.#create(admin, { book_id: anchor.book_id, selection: { kind: 'range', start: anchor.chapter_ordinal, end: anchor.chapter_ordinal } },
      { redispatch: anchor });
  }

  /** Recover legacy jobs after the caller has migrated shared references into the current publication. */
  ensureAutomatic(admin: User, bookId: string, { recover = false } = {}): AudioJobDto {
    return this.#create(admin, { book_id: bookId, selection: { kind: 'all' } }, { automatic: true, recover });
  }

  #create(user: User, { book_id, selection, format = DEFAULT_FORMAT }: AudioJobCreate,
    { automatic = false, recover = false, regeneration, diff, redispatch }: {
      automatic?: boolean; recover?: boolean;
      diff?: { id: string; targets: AudioJobPlanTarget[] };
      redispatch?: AudioJobAnchor;
      regeneration?: Pick<AudioJobRegeneration, 'character_id' | 'expected_cast_revision_id'>;
    } = {}): AudioJobDto {
    const create = () => {
      const admin = this.#admin(user.id);
      const existingDiff = diff && this.#db.prepare('SELECT * FROM audio_jobs WHERE diff_id = ?').get(diff.id) as JobRow | undefined;
      if (existingDiff) {
        if (existingDiff.book_id !== book_id || existingDiff.requested_by !== admin.id) throw new AudioJobError('diff_stale');
        return this.#dto(existingDiff);
      }
      this.#assertStorage();
      const workflow = this.#cast.getAudioPlan ? 2 : 1;
      if (diff && (workflow !== 2 || !this.#options.onPlanChapterComplete)) throw new AudioJobError('storage_disabled', 503);
      const token = this.#cast.getSharedPlayback(admin, book_id);
      const selectionJson = JSON.stringify(selection);
      if (regeneration) {
        this.#regenerationStore();
        if (token.cast_revision_id !== regeneration.expected_cast_revision_id) throw new BookCastError('cast_changed');
        const character = regeneration.character_id;
        if (typeof character === 'string' && !this.#cast.getAdmin(book_id).characters.some(({ id }) => id === character)) {
          throw new BookCastError('invalid_character', 400);
        }
      }
      if (automatic) {
        this.#supersede({ book_id, ...token }, format, selectionJson);
        const existing = this.#db.prepare(`SELECT * FROM audio_jobs WHERE book_id = ? AND content_version = ?
          AND analysis_revision_id = ? AND cast_revision_id = ? AND format = ? AND selection_json = ?
          AND workflow_version = ? AND diff_id IS NULL AND regeneration_json IS NULL AND redispatch_key IS NULL AND status <> 'superseded'
          ORDER BY rowid DESC LIMIT 1`).get(book_id, token.content_version, token.analysis_revision_id,
          token.cast_revision_id, format, selectionJson, workflow) as JobRow | undefined;
        if (existing) {
          this.#db.prepare('UPDATE audio_jobs SET automatic = 1 WHERE id = ? AND automatic IS NOT 1').run(existing.id);
          if (recover && (!existing.owner || (existing.lease_until ?? 0) <= Date.now()) && existing.status !== 'canceled') {
            this.#recoverAutomatic(admin, existing);
          }
          return this.#dto(this.#row(existing.id)!);
        }
      }
      const book = getAdminBook(this.#db, book_id)!;
      const chapters = this.#db.prepare('SELECT ordinal FROM chapters WHERE book_id = ? ORDER BY ordinal')
        .all(book_id) as { ordinal: number }[];
      const [first, last] = selectedRange(chapters, selection);
      if (regeneration || redispatch) this.#assertRegenerationRange({ book_id, ...token }, first, last);
      for (const { ordinal } of diff?.targets ?? []) {
        if (!chapters.some((chapter) => chapter.ordinal === ordinal)) throw new AudioJobError('invalid_selection', 400);
        this.#assertRegenerationRange({ book_id, ...token }, ordinal, ordinal);
      }
      const id = randomUUID();
      const now = new Date().toISOString();
      this.#db.prepare(`INSERT INTO audio_jobs (id, book_id, content_hash, content_version, analysis_revision_id,
        cast_revision_id, language, format, selection_json, chapter_start, chapter_end, requested_by, automatic,
        regeneration_json, status, created_at, updated_at, diff_id, workflow_version, redispatch_key)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?)`)
        .run(id, book_id, book.contentHash, token.content_version, token.analysis_revision_id, token.cast_revision_id,
          book.language, format, selectionJson, first, last, admin.id, Number(automatic),
          regeneration ? JSON.stringify({ character_id: regeneration.character_id }) : null, now, now, diff?.id ?? null, workflow,
          redispatch ? segmentId(redispatch) : null);
      if (diff) {
        this.#db.prepare(`INSERT INTO audio_job_chapters (job_id, ordinal, content_hash, target_manifest_id)
          SELECT ?, c.ordinal, c.content_hash, json_extract(t.value, '$.manifest_id') FROM chapters c JOIN json_each(?) t
            ON c.ordinal = json_extract(t.value, '$.ordinal') WHERE c.book_id = ?`)
          .run(id, JSON.stringify(diff.targets), book_id);
      } else {
        this.#db.prepare(`INSERT INTO audio_job_chapters (job_id, ordinal, content_hash)
          SELECT ?, ordinal, content_hash FROM chapters WHERE book_id = ? AND ordinal BETWEEN ? AND ?`).run(id, book_id, first, last);
      }
      if (automatic) this.#recoverAutomatic(admin, this.#row(id)!);
      return this.#dto(this.#row(id)!);
    };
    const job = this.#db.isTransaction ? create() : withImmediateTransaction(this.#db, create);
    this.#wake();
    return job;
  }

  #regenerationStore(): NonNullable<AudioJobOptions['regeneration']> {
    if (!this.#options.regeneration) throw new AudioJobError('storage_disabled', 503);
    return this.#options.regeneration;
  }

  #assertRegenerationRange(publication: BookCastPublication, first: number, last: number, exceptId = ''): void {
    const { book_id, content_version, analysis_revision_id, cast_revision_id } = publication;
    if (this.#db.prepare(`SELECT 1 FROM audio_jobs j JOIN audio_job_chapters c ON c.job_id = j.id
      WHERE j.book_id = ? AND j.content_version = ? AND j.analysis_revision_id = ? AND j.cast_revision_id = ?
        AND c.ordinal BETWEEN ? AND ? AND c.completed = 0 AND j.id <> ? AND ${REGENERATION_IN_PROGRESS}
      LIMIT 1`).get(book_id, content_version, analysis_revision_id, cast_revision_id, first, last, exceptId)) {
      throw new AudioJobError('regeneration_overlap');
    }
  }

  #supersede(publication: BookCastPublication, format: string, selectionJson: string): void {
    const { book_id, content_version, analysis_revision_id, cast_revision_id } = publication;
    // Retain completed manual jobs as history. Incomplete work must use the current cast.
    // Leave a held worker slot in place until the old request has drained or its lease expires.
    const now = new Date().toISOString();
    const old = this.#db.prepare(`UPDATE audio_jobs SET status = 'superseded', error = 'cast_superseded', retry_at = NULL,
      updated_at = ?, finished_at = coalesce(finished_at, ?) WHERE book_id = ? AND format = ?
      AND status NOT IN ('superseded', 'canceled')
      AND (status <> 'ready' OR automatic = 1 OR (automatic IS NULL AND selection_json = ?))
      AND (content_version <> ? OR analysis_revision_id <> ? OR cast_revision_id <> ?) RETURNING id`)
      .all(now, now, book_id, format, selectionJson, content_version, analysis_revision_id, cast_revision_id);
    for (const { id } of old) this.#discardStaging(this.#row(String(id))!);
  }

  #recoverAutomatic(admin: User, job: JobRow): void {
    if (job.workflow_version !== 1 || job.attempt_work_key || job.error === 'reconciliation_required'
      || job.error === 'redispatch_required') return;
    const mayRetryLegacyFailure = job.status === 'failed' && job.retry_count === 0 && job.error !== null
      && RECOVERABLE_LEGACY_FAILURES.has(job.error);
    // Retain the durable cursor of unclear attempts, scheduled retries and staged replacements.
    const replacement = this.#replacement(job.id);
    const protectCursor = replacement !== undefined || (!mayRetryLegacyFailure && Boolean(job.attempt_started || job.retry_count));
    const shared = this.#seedAutomatic(admin, job, protectCursor, replacement?.ordinal);
    if (mayRetryLegacyFailure && shared) {
      this.#db.prepare(`UPDATE audio_jobs SET status = 'queued', error = NULL, owner = NULL, lease_until = NULL,
        attempt_started = 0, wait_count = 0, retry_at = NULL, finished_at = NULL, updated_at = ? WHERE id = ?`)
        .run(new Date().toISOString(), job.id);
    }
    if ((job.status === 'queued' || (mayRetryLegacyFailure && shared))
      && !this.#db.prepare('SELECT 1 FROM audio_job_chapters WHERE job_id = ? AND completed = 0').get(job.id)) {
      this.#finish(job.id, 'ready');
    }
  }

  #seedAutomatic(admin: User, job: JobRow, protectCursor: boolean, replacementOrdinal?: number): boolean {
    const { lookupSharedAudio, getCompletedChapters, getCachedChapterOrdinals } = this.#options;
    if (!lookupSharedAudio && !getCompletedChapters) return false;
    const { id, book_id, content_version, analysis_revision_id, cast_revision_id, format } = job;
    const publication = { book_id, content_version, analysis_revision_id, cast_revision_id };
    const complete = new Set(getCompletedChapters?.(publication, format));
    const cached = new Set(getCachedChapterOrdinals?.(publication, format));
    const chapters = this.#db.prepare(`SELECT ordinal, content_hash, planned FROM audio_job_chapters
      WHERE job_id = ? AND completed = 0 ORDER BY planned DESC, ordinal`).all(id) as ChapterRow[];
    const ready = new Set(this.#cast.getSharedChapterResults(admin, book_id, publication)
      .filter(({ ready }) => ready).map(({ chapter_ordinal }) => chapter_ordinal));
    const protectedOrdinal = protectCursor ? replacementOrdinal ?? chapters.find(({ ordinal }) => ready.has(ordinal))?.ordinal : undefined;
    const source = this.#db.prepare(`SELECT c.job_id FROM audio_job_chapters c JOIN audio_jobs j ON j.id = c.job_id
      WHERE j.book_id = ? AND j.content_version = ? AND j.analysis_revision_id = ? AND j.format = ? AND j.language = ?
        AND j.workflow_version = 1 AND j.diff_id IS NULL AND j.regeneration_json IS NULL AND c.ordinal = ? AND c.content_hash = ? AND c.planned = 1 AND c.job_id <> ?
      ORDER BY j.rowid DESC LIMIT 1`);
    const setCompleted = this.#db.prepare('UPDATE audio_job_segments SET completed = 1 WHERE job_id = ? AND ordinal = ? AND position = ?');
    const completeChapter = this.#db.prepare('UPDATE audio_job_chapters SET completed = 1 WHERE job_id = ? AND ordinal = ?');
    let shared = complete.size > 0;
    for (const row of chapters) {
      const { ordinal, content_hash, planned } = row;
      // Keep the next segment unchanged until the existing request is reconciled by its worker.
      if (!ready.has(ordinal) || ordinal === protectedOrdinal) continue;
      if (!complete.has(ordinal) && getCachedChapterOrdinals && !cached.has(ordinal)) continue;
      if (!planned) {
        if (protectCursor) continue;
        const prior = source.get(book_id, content_version, analysis_revision_id, format, job.language, ordinal, content_hash, id);
        if (prior) this.#copyChapterPlan(id, String(prior.job_id), ordinal);
        else if (complete.has(ordinal) || cached.has(ordinal)) this.#planChapter(admin, job, row);
        else continue;
      }
      for (const { position, ...part } of this.#chapterSegments(id, ordinal)) {
        if (!complete.has(ordinal) && !lookupSharedAudio?.({ ...publication, chapter_ordinal: ordinal, ...part }, format)) continue;
        setCompleted.run(id, ordinal, position);
        shared = true;
      }
      if (complete.has(ordinal)) completeChapter.run(id, ordinal);
    }
    return shared;
  }

  #copyChapterPlan(id: string, sourceId: string, ordinal: number): void {
    this.#db.prepare(`INSERT INTO audio_job_segments (job_id, ordinal, position, source, start, end, character_id)
      SELECT ?, ordinal, position, source, start, end, character_id FROM audio_job_segments WHERE job_id = ? AND ordinal = ?`)
      .run(id, sourceId, ordinal);
    this.#db.prepare('UPDATE audio_job_chapters SET planned = 1 WHERE job_id = ? AND ordinal = ?').run(id, ordinal);
  }

  list({ book_id }: { book_id?: string } = {}): AudioJobDto[] {
    const rows = book_id === undefined
      ? this.#db.prepare('SELECT * FROM audio_jobs ORDER BY rowid DESC').all()
      : this.#db.prepare('SELECT * FROM audio_jobs WHERE book_id = ? ORDER BY rowid DESC').all(book_id);
    return (rows as JobRow[]).map((row) => this.#dto(row));
  }

  get(id: string): AudioJobDto | null {
    const row = this.#row(id);
    return row ? this.#dto(row) : null;
  }

  action(id: string, action: AudioJobAction): AudioJobDto {
    const change = () => {
      const job = this.#row(id);
      if (!job) throw new AudioJobError('audio_job_not_found', 404);
      if (action === 'retry' || action === 'resume') {
        this.#assertAttemptUnlocked(job);
        if (job.diff_id && job.error === 'diff_stale') throw new AudioJobError('diff_stale');
      }
      if (!ACTIONS[job.status].includes(action)) throw new AudioJobError('invalid_audio_job_action');
      if (action === 'resume' || action === 'retry') this.#assertStorage();
      if ((job.regeneration_json || job.diff_id) && (action === 'resume' || action === 'retry')) {
        this.#assertCurrent(job);
        for (const { ordinal } of this.#db.prepare('SELECT ordinal FROM audio_job_chapters WHERE job_id = ? AND completed = 0').all(id)) {
          this.#assertRegenerationRange(job, Number(ordinal), Number(ordinal), id);
        }
      }
      if (action === 'retry' && job.error === 'voice_replacement_expired') {
        if (job.regeneration_json) {
          const replacement = this.#replacement(id);
          if (replacement) this.#resetRegeneration(job, replacement);
        } else if (this.#planReplacement(id)) this.#restartPlanReplacement(job);
        else this.#restartReplacement(job);
      }
      const status = action === 'resume' && job.retry_at !== null ? 'waiting'
        : action === 'resume' && job.owner ? 'running' : NEXT_STATUS[action];
      const preserveWait = (action === 'pause' || action === 'resume') && job.retry_at !== null;
      const reset = Number(action === 'retry');
      const now = new Date().toISOString();
      this.#db.prepare(`UPDATE audio_jobs SET status = ?, updated_at = ?, finished_at = ?, error = ?, retry_at = ?,
        wait_count = CASE WHEN ? THEN 0 ELSE wait_count END, retry_count = CASE WHEN ? THEN 0 ELSE retry_count END,
        attempt_started = CASE WHEN ? THEN 0 ELSE attempt_started END,
        attempt_work_key = CASE WHEN ? THEN NULL ELSE attempt_work_key END WHERE id = ?`)
        .run(status, now, status === 'canceled' ? now : null, preserveWait ? job.error : null, preserveWait ? job.retry_at : null,
          reset, reset, reset, reset, id);
      if (action === 'cancel') this.#discardStaging(job);
      return this.#dto(this.#row(id)!);
    };
    const result = this.#db.isTransaction ? change() : withImmediateTransaction(this.#db, change);
    this.#wake();
    return result;
  }

  /** Available to in-process shared playback integrations as a chapter-wide voice affinity. */
  getChapterVoicePin(anchor: AudioJobChapter, format: string, role: string | null): string | undefined {
    const published = this.#options.getPublishedChapterVoice?.(anchor, format, role);
    if (published != null) return published;
    if (anchor.manifest_id) {
      return this.#db.prepare('SELECT voice_id FROM tts_manifest_pins WHERE manifest_id = ? AND role_key = ?')
        .get(anchor.manifest_id, JSON.stringify(role))?.voice_id as string | undefined;
    }
    if (published === null) return;
    const row = this.#db.prepare(`SELECT voice_id FROM audio_job_voice_pins WHERE book_id = ? AND content_version = ?
      AND cast_revision_id = ? AND format = ? AND ordinal = ? AND role_key = ?`)
      .get(anchor.book_id, anchor.content_version, anchor.cast_revision_id, format, anchor.chapter_ordinal, JSON.stringify(role));
    return row?.voice_id as string | undefined;
  }

  #setVoicePin(chapter: AudioJobChapter, format: string, role: string | null, voiceId: string): void {
    if (chapter.manifest_id) {
      this.#db.prepare(`INSERT INTO tts_manifest_pins (manifest_id, role_key, voice_id) VALUES (?, ?, ?)
        ON CONFLICT DO UPDATE SET voice_id = excluded.voice_id`).run(chapter.manifest_id, JSON.stringify(role), voiceId);
      return;
    }
    this.#db.prepare(`INSERT INTO audio_job_voice_pins (book_id, content_version, cast_revision_id, format, ordinal, role_key, voice_id)
      VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET voice_id = excluded.voice_id`)
      .run(chapter.book_id, chapter.content_version, chapter.cast_revision_id, format, chapter.chapter_ordinal,
        JSON.stringify(role), voiceId);
  }

  #replacement(id: string): ReplacementRow | undefined {
    return this.#db.prepare(`SELECT *, json_extract(positions_json, '$[' || cursor || ']') AS next_position,
      json_array_length(positions_json) AS total_segments FROM audio_job_replacements WHERE job_id = ? AND published = 0`)
      .get(id) as ReplacementRow | undefined;
  }

  #planReplacement(jobId: string): PlanReplacementRow | undefined {
    return this.#db.prepare(`SELECT *, json_extract(positions_json, '$[' || cursor || ']') AS next_position,
      json_array_length(positions_json) AS total_segments FROM tts_manifest_replacements WHERE job_id = ? AND state = 'staging'`)
      .get(jobId) as PlanReplacementRow | undefined;
  }

  #discardStaging(job: JobRow): void {
    this.#discardReplacement(job.id);
    const stage = this.#planReplacement(job.id);
    if (stage) {
      this.#options.onPlanReplacementDiscard?.(stage.id, planReplacementTarget(stage));
      this.#db.prepare("UPDATE tts_manifest_replacements SET state = 'discarded' WHERE id = ?").run(stage.id);
    }
    if (job.diff_id) this.#options.onPlanDiffDiscard?.(job.id, job.diff_id);
  }

  #discardReplacement(jobId: string): void {
    const replacement = this.#replacement(jobId);
    if (!replacement) return;
    if (replacement.role_key === REGENERATION_ROLE) this.#regenerationStore().discardReplacement(replacement.id);
    else {
      if (!this.#options.onReplacementDiscard) throw new AudioJobError('storage_disabled');
      this.#options.onReplacementDiscard(replacement.id);
    }
    this.#db.prepare('DELETE FROM audio_job_replacements WHERE id = ?').run(replacement.id);
  }

  #row(id: string): JobRow | undefined {
    return this.#db.prepare('SELECT * FROM audio_jobs WHERE id = ?').get(id) as JobRow | undefined;
  }

  #dto(row: JobRow): AudioJobDto {
    const { id, book_id, content_version, analysis_revision_id, cast_revision_id, format, chapter_start, chapter_end,
      status, error, retry_at, retry_count, created_at, updated_at, finished_at } = row;
    const chapters = this.#db.prepare(`SELECT count(*) AS chapters_total, coalesce(sum(planned), 0) AS chapters_planned,
      coalesce(sum(completed), 0) AS chapters_completed, coalesce(min(ordinal) FILTER (WHERE completed = 0 AND planned = 1),
        min(ordinal) FILTER (WHERE completed = 0)) AS current_chapter_ordinal
      FROM audio_job_chapters WHERE job_id = ?`).get(id) as Pick<AudioJobDto['progress'], 'chapters_total' | 'chapters_planned'
        | 'chapters_completed' | 'current_chapter_ordinal'>;
    const segments = this.#db.prepare(`SELECT count(*) AS segments_total, coalesce(sum(completed), 0) AS segments_completed
      FROM audio_job_segments WHERE job_id = ?`).get(id) as Pick<AudioJobDto['progress'], 'segments_total' | 'segments_completed'>;
    const replacement = this.#replacement(id) ?? this.#planReplacement(id);
    if (error === 'chapter_analysis_pending' || error === 'chapter_cast_pending') chapters.current_chapter_ordinal = null;
    return { id, book_id, content_version, analysis_revision_id, cast_revision_id, format, chapter_start, chapter_end,
      selection: JSON.parse(row.selection_json) as AudioJobSelection, status, error, retry_at: retry_at === null ? null : new Date(retry_at).toISOString(),
      ...(row.regeneration_json && { regeneration: JSON.parse(row.regeneration_json) as AudioJobDto['regeneration'] }),
      ...(row.diff_id && { diff_id: row.diff_id }),
      ...(retry_count > 0 && { retry_count, max_retries: MAX_PROVIDER_RETRIES }),
      created_at, updated_at, finished_at, actions: (this.#attemptBlock(row) && !this.#notCharged(row))
        || (row.diff_id && error === 'diff_stale' && status === 'failed') ? ['cancel'] : [...ACTIONS[status]],
      progress: { ...chapters, ...segments },
      ...(replacement && { replacement: { chapter_ordinal: replacement.ordinal, completed_segments: replacement.cursor,
        total_segments: replacement.total_segments } }),
    };
  }

  #admin(userId: string): User {
    const user = findUserById(this.#db, userId);
    if (user?.role !== 'admin' || user.disabled) throw new AudioJobError('admin_required', 403);
    return user;
  }

  #assertStorage(): void {
    if (!this.#options.storageEnabled()) throw new AudioJobError('storage_disabled', 503);
  }

  #wake(delay = 0): void {
    if (!this.#started || this.#closed || this.#active) return;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => void this.#tick(), delay);
    this.#timer.unref();
  }

  #claim(): JobRow | undefined {
    return withImmediateTransaction(this.#db, () => {
      const now = Date.now();
      if (audioTableExists(this.#db, 'managed_tts_attempts') &&
        this.#db.prepare("SELECT 1 FROM pragma_table_info('managed_tts_attempts') WHERE name = 'work_key'").get()) {
        recoverTtsPlanWork(this.#db, now);
      }
      this.#db.prepare(`UPDATE audio_jobs SET status = CASE WHEN status = 'running' THEN 'queued' ELSE status END,
        owner = NULL, lease_until = NULL, updated_at = ? WHERE lease_until <= ?`).run(new Date(now).toISOString(), now);
      if (this.#db.prepare('SELECT 1 FROM audio_jobs WHERE owner IS NOT NULL').get()) return;
      const row = this.#db.prepare(`SELECT id FROM audio_jobs WHERE status = 'queued'
        OR (status = 'waiting' AND retry_at <= ?) ORDER BY updated_at, rowid LIMIT 1`).get(now) as { id: string } | undefined;
      if (!row) return;
      this.#db.prepare(`UPDATE audio_jobs SET status = 'running', owner = ?, lease_until = ?,
        error = NULL, retry_at = NULL, updated_at = ? WHERE id = ?`)
        .run(this.#owner, now + LEASE_MS, new Date(now).toISOString(), row.id);
      return this.#row(row.id);
    });
  }

  async #tick(): Promise<void> {
    let job: JobRow | undefined;
    try { job = this.#claim(); } catch { /* Try again after giving other SQLite writers time. */ }
    if (!job) {
      this.#wake(POLL_MS);
      return;
    }
    const { id } = job;
    const controller = new AbortController();
    this.#active = { id, bookId: job.book_id, controller };
    const heartbeat = setInterval(() => {
      try {
        const now = Date.now();
        const renewed = this.#db.prepare('UPDATE audio_jobs SET lease_until = ? WHERE id = ? AND owner = ? AND lease_until > ?')
          .run(now + LEASE_MS, id, this.#owner, now);
        if (!renewed.changes) controller.abort();
      } catch { controller.abort(); }
    }, LEASE_MS / 3);
    heartbeat.unref();
    try {
      await this.#runSegment(job, controller.signal);
    } catch (error) {
      if (!this.#closed && !controller.signal.aborted) {
        try { this.#fail(job, error); } catch { /* The in-flight marker survives until recovery. */ }
      }
    } finally {
      clearInterval(heartbeat);
      if (!this.#closed) {
        try { this.#release(id); } catch { /* The lease expires if SQLite is busy. */ }
      }
      this.#active = undefined;
      this.#wake();
    }
  }

  #release(id: string): void {
    this.#db.prepare(`UPDATE audio_jobs SET status = CASE WHEN status = 'running' THEN 'queued' ELSE status END,
      owner = NULL, lease_until = NULL WHERE id = ? AND owner = ?`).run(id, this.#owner);
  }

  #leased(id: string): JobRow {
    const row = this.#row(id);
    if (row?.owner !== this.#owner || row.lease_until === null || row.lease_until <= Date.now()) {
      throw new AudioJobError('audio_job_inactive');
    }
    return row;
  }

  #guard(job: JobRow, signal: AbortSignal, chapter_ordinal?: number): User {
    signal.throwIfAborted();
    const current = this.#leased(job.id);
    if (current.status !== 'running' && current.status !== 'paused' && !(job.workflow_version === 1 && current.status === 'canceled')) {
      throw new AudioJobError('audio_job_inactive');
    }
    this.#assertStorage();
    if (chapter_ordinal !== undefined) {
      const row = this.#chapterRow(job.id, chapter_ordinal);
      if (this.#db.prepare('SELECT content_hash FROM chapters WHERE book_id = ? AND ordinal = ?')
        .get(job.book_id, chapter_ordinal)?.content_hash !== row.content_hash) throw new BookCastError('content_changed');
    }
    return this.#assertCurrent(job, chapter_ordinal);
  }

  #assertCurrent(job: JobRow, chapter_ordinal?: number): User {
    const admin = this.#admin(job.requested_by);
    this.#cast.assertSharedCurrent(admin, job.book_id, { ...job, chapter_ordinal });
    if (getBookContentIdentity(this.#db, job.book_id)?.content_hash !== job.content_hash) throw new BookCastError('content_changed');
    return admin;
  }

  #nextSegment(job: JobRow, signal: AbortSignal): {
    ordinal: number; segment: SegmentRow | undefined; replacement?: ReplacementRow; planReplacement?: PlanReplacementRow;
  } | undefined {
    const picked = withImmediateTransaction(this.#db, () => {
      const admin = this.#guard(job, signal);
      const planReplacement = this.#planReplacement(job.id);
      const replacement = planReplacement ?? this.#replacement(job.id);
      if (replacement) {
        const { ordinal, next_position } = replacement;
        if (next_position === null) return { ordinal, segment: undefined, replacement, planReplacement };
        const segment = this.#db.prepare(`SELECT position, source, start, end, character_id
          FROM audio_job_segments WHERE job_id = ? AND ordinal = ? AND position = ?`)
          .get(job.id, ordinal, next_position) as SegmentRow | undefined;
        if (!segment) throw new BookCastError('invalid_anchor');
        return { ordinal, segment, replacement, planReplacement };
      }
      const chapters = this.#cast.getSharedChapterResults(admin, job.book_id, job);
      const ready = chapters.filter(({ ready }) => ready).map(({ chapter_ordinal }) => chapter_ordinal);
      // Finish a planned chapter first so an interrupted send still refers to its original segment.
      const blocked = job.regeneration_json || job.diff_id || job.attempt_started ? [] : this.#regeneratingOrdinals(job);
      const row = this.#db.prepare(`SELECT * FROM audio_job_chapters
        WHERE job_id = ? AND completed = 0 AND ordinal IN (SELECT value FROM json_each(?))
          AND ordinal NOT IN (SELECT value FROM json_each(?))
        ORDER BY planned DESC, ordinal LIMIT 1`).get(job.id, JSON.stringify(ready), JSON.stringify(blocked)) as ChapterRow | undefined;
      if (!row) {
        const pending = this.#db.prepare('SELECT ordinal FROM audio_job_chapters WHERE job_id = ? AND completed = 0')
          .all(job.id) as Array<{ ordinal: number }>;
        if (pending.length === 0) {
          this.#finish(job.id, 'ready');
          return;
        }
        if (job.attempt_started) throw new AudioJobError('attempt_interrupted');
        const now = Date.now();
        const blockedReady = new Set(blocked.filter((ordinal) => ready.includes(ordinal)));
        const reason = pending.some(({ ordinal }) => blockedReady.has(ordinal)) ? 'regeneration_overlap' : 'chapter_analysis_pending';
        this.#db.prepare(`UPDATE audio_jobs SET status = 'waiting', error = ?, retry_at = ?, updated_at = ? WHERE id = ?`)
          .run(reason, now + POLL_MS, new Date(now).toISOString(), job.id);
        return;
      }
      return { row, admin };
    });
    if (!picked) return;
    if (!('row' in picked)) return picked;
    if (!picked.row) return;
    const { row, admin } = picked;
    const { ordinal } = row;
    if (row.planned && !job.regeneration_json && (job.diff_id || this.#manifestCurrent(job, this.#boundChapter(job, ordinal), false))) {
      return withImmediateTransaction(this.#db, () => {
        this.#guard(job, signal, ordinal);
        if (this.#leased(job.id).status !== 'running') return;
        this.#guardManifest(job, this.#boundChapter(job, ordinal));
        return { ordinal, segment: this.#pendingSegment(job.id, ordinal) };
      });
    }
    const source = getChapter(this.#db, job.book_id, ordinal);
    if (source?.contentHash !== row.content_hash) throw new BookCastError('content_changed');
    // A plan lookup can compile and persist a new plan. Do this outside the worker-selection transaction.
    const plan = this.#cast.getAudioPlan?.(admin, job.book_id, job, ordinal, row.target_manifest_id ?? undefined) ?? null;
    if ((row.target_manifest_id && plan?.manifest_id !== row.target_manifest_id) || (job.diff_id && !plan)) {
      throw new AudioJobError('diff_stale');
    }
    // On upgrade an existing automatic job can finish a pinned legacy chapter. Only a
    // fresh, unplanned chapter may then adopt the current workflow. Never replay an attempt.
    const adopt = plan && job.workflow_version === 1;
    if (adopt && (row.planned || job.regeneration_json || job.attempt_started || job.attempt_work_key ||
        job.retry_count || job.diff_id || job.redispatch_key)) throw new AudioJobError('plan_changed');
    if (plan && job.regeneration_json) throw new AudioJobError('diff_stale');
    if (plan && (!plan.plan_revision_id || !plan.manifest_id || plan.format !== job.format)) throw new AudioJobError('plan_changed');
    const mustPlan = !row.planned || (row.manifest_id ?? null) !== (plan?.manifest_id ?? null)
      || Boolean(plan && row.plan_generation !== this.#planGeneration(job, ordinal));
    if (mustPlan && row.planned && (job.diff_id || job.attempt_started)) throw new AudioJobError('plan_changed');
    const boundaries = mustPlan && !plan ? legacyChapterBoundaries(this.#cast, admin, job.book_id, job, source, job.language) : [];
    const chapter = jobChapter(job, ordinal);
    const regeneration = job.regeneration_json ? this.#regenerationBoundaries(admin, job, chapter, boundaries) : undefined;
    return withImmediateTransaction(this.#db, () => {
      this.#guard(job, signal, ordinal);
      if (this.#leased(job.id).status !== 'running') return;
      this.#guardManifest(job, plan ? { ...chapter, ...planIdentity(plan) } : chapter, Boolean(job.diff_id), !mustPlan);
      if (!job.diff_id && !job.regeneration_json && !job.attempt_started && this.#regeneratingOrdinals(job).includes(ordinal)) return;
      if (regeneration) {
        this.#planRegeneration(job, ordinal, regeneration);
        return;
      }
      if (adopt) {
        const changed = this.#db.prepare(`UPDATE audio_jobs SET workflow_version=2
          WHERE id=? AND workflow_version=1 AND automatic=1 AND owner=? AND status='running'
          AND attempt_started=0 AND attempt_work_key IS NULL AND NOT EXISTS (
            SELECT 1 FROM audio_job_segments WHERE job_id=? AND ordinal=?)`)
          .run(job.id, this.#owner, job.id, ordinal);
        if (!changed.changes) throw new AudioJobError('plan_changed');
        job.workflow_version = 2;
      }
      if (mustPlan) {
        this.#db.prepare('DELETE FROM audio_job_segments WHERE job_id = ? AND ordinal = ?').run(job.id, ordinal);
        this.#writeChapterPlan(job, ordinal, plan?.parts ?? boundaries, plan);
      } else if (plan && row.plan_revision_id !== plan.plan_revision_id) throw new AudioJobError('plan_changed');
      return { ordinal, segment: this.#pendingSegment(job.id, ordinal) };
    });
  }

  #pendingSegment(jobId: string, ordinal: number): SegmentRow | undefined {
    return this.#db.prepare(`SELECT position, source, start, end, character_id, voice_independent FROM audio_job_segments
      WHERE job_id = ? AND ordinal = ? AND completed = 0 ORDER BY position LIMIT 1`).get(jobId, ordinal) as SegmentRow | undefined;
  }

  #regeneratingOrdinals(job: JobRow): number[] {
    return this.#db.prepare(`SELECT DISTINCT c.ordinal FROM audio_jobs j JOIN audio_job_chapters c ON c.job_id = j.id
      WHERE j.book_id = ? AND j.content_version = ? AND j.analysis_revision_id = ? AND j.cast_revision_id = ?
        AND j.id <> ? AND ${REGENERATION_IN_PROGRESS} AND c.completed = 0 AND c.ordinal BETWEEN ? AND ?`)
      .all(job.book_id, job.content_version, job.analysis_revision_id, job.cast_revision_id, job.id, job.chapter_start, job.chapter_end)
      .map(({ ordinal }) => Number(ordinal));
  }

  #planChapter(admin: User, job: JobRow, { ordinal, content_hash }: ChapterRow): void {
    const chapter = getChapter(this.#db, job.book_id, ordinal);
    if (chapter?.contentHash !== content_hash) throw new BookCastError('content_changed');
    this.#writeChapterPlan(job, ordinal, legacyChapterBoundaries(this.#cast, admin, job.book_id, job, chapter, job.language), null);
  }

  #writeChapterPlan(job: JobRow, ordinal: number, parts: readonly AudioJobPlanPart[], plan: AudioJobPlan | null): void {
    const insert = this.#db.prepare(`INSERT INTO audio_job_segments (job_id, ordinal, position, source, start, end, character_id, voice_independent)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const [position, part] of parts.entries()) {
      if (job.diff_id && part.skip) continue;
      if (job.redispatch_key && (!plan || segmentId({ ...jobChapter(job, ordinal), ...planIdentity(plan), ...part }) !== job.redispatch_key)) continue;
      insert.run(job.id, ordinal, position, part.source, part.start, part.end, part.character_id, Number(Boolean(job.diff_id && part.voice_independent)));
    }
    if (job.redispatch_key && !this.#chapterSegments(job.id, ordinal).length) throw new AudioJobError('plan_changed');
    this.#db.prepare(`UPDATE audio_job_chapters SET planned = 1, key_version = ?, plan_revision_id = ?, manifest_id = ?, format = ?,
      plan_generation = ? WHERE job_id = ? AND ordinal = ?`).run(plan ? 2 : 1, plan?.plan_revision_id ?? null, plan?.manifest_id ?? null,
        plan?.format ?? null, plan && !job.diff_id ? this.#planGeneration(job, ordinal) : null, job.id, ordinal);
  }

  #regenerationBoundaries(admin: User, job: JobRow, chapter: AudioJobChapter,
    canonical: readonly CanonicalAudioBoundary[]): CanonicalAudioBoundary[] {
    const { character_id: character } = JSON.parse(job.regeneration_json!) as Pick<AudioJobRegeneration, 'character_id'>;
    const match = character === undefined ? undefined : this.#cast.regenerationMatcher(chapter);
    const matches = (range: Pick<AudioJobAnchor, 'source' | 'start' | 'end'>) =>
      character === undefined || match?.({ ...range, chapter_ordinal: chapter.chapter_ordinal }).includes(character);
    const key = ({ source, start, end }: Pick<AudioJobAnchor, 'source' | 'start' | 'end'>) => JSON.stringify([source, start, end]);
    const selected = new Map(canonical.filter(matches).map((part) => [key(part), part]));
    for (const { source = 'text', start, end } of this.#regenerationStore().cachedChapterKeys(chapter)) {
      const range = { source, start, end };
      const id = key(range);
      if (selected.has(id) || !matches(range)) continue;
      const result = this.#cast.resolveSharedSegment(admin, job.book_id, { ...chapter, ...range });
      const part = result.parts[0];
      if (result.next_offset !== null || result.parts.length !== 1 || !part?.text.trim()) {
        throw new AudioJobError('regeneration_unverified_range');
      }
      selected.set(id, { ...range, character_id: part.character_id });
    }
    return [...selected.values()];
  }

  #planRegeneration(job: JobRow, ordinal: number, segments: CanonicalAudioBoundary[]): void {
    const chapter = jobChapter(job, ordinal);
    this.#db.prepare('UPDATE audio_job_chapters SET planned = 1, completed = ? WHERE job_id = ? AND ordinal = ?')
      .run(Number(segments.length === 0), job.id, ordinal);
    if (!segments.length) return;
    const id = randomUUID();
    if (!this.#regenerationStore().beginRegeneration(id, chapter, segments.map((part) => ({ ...chapter, ...part })))) {
      throw new AudioJobWait('capacity');
    }
    const insert = this.#db.prepare(`INSERT INTO audio_job_segments (job_id, ordinal, position, source, start, end, character_id)
      VALUES (?, ?, ?, ?, ?, ?, ?)`);
    for (const [position, { source, start, end, character_id }] of segments.entries()) {
      insert.run(job.id, ordinal, position, source, start, end, character_id);
    }
    this.#db.prepare(`INSERT INTO audio_job_replacements (id, job_id, ordinal, book_id, content_version, cast_revision_id,
      format, role_key, previous_voice_id, positions_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', ?)`)
      .run(id, job.id, ordinal, job.book_id, job.content_version, job.cast_revision_id, job.format, REGENERATION_ROLE,
        JSON.stringify(segments.map((_part, position) => position)));
  }

  #resetRegeneration(job: JobRow, replacement: ReplacementRow): void {
    this.#discardReplacement(job.id);
    this.#db.prepare('DELETE FROM audio_job_segments WHERE job_id = ? AND ordinal = ?').run(job.id, replacement.ordinal);
    this.#db.prepare('UPDATE audio_job_chapters SET planned = 0 WHERE job_id = ? AND ordinal = ?').run(job.id, replacement.ordinal);
  }

  #publishRegeneration(admin: User, job: JobRow, chapter: AudioJobChapter, replacement: ReplacementRow): void {
    const anchors = this.#replacementAnchors(job, chapter, replacement);
    const verified = this.#regenerationBoundaries(admin, job, chapter, anchors).map((part) => ({ ...chapter, ...part }));
    const { character_id: character } = JSON.parse(job.regeneration_json!) as Pick<AudioJobRegeneration, 'character_id'>;
    const result = this.#regenerationStore().commitRegeneration(replacement.id, chapter, verified, {
      wholeChapter: character === undefined, preserveNarrationPin: typeof character === 'string',
    });
    if (result === 'expired') throw new AudioJobError('voice_replacement_expired');
    if (result === 'writing') throw new AudioJobWait('capacity');
    if (result === 'ranges_changed') {
      this.#resetRegeneration(job, replacement);
      this.#finish(job.id, 'failed', 'regeneration_ranges_changed');
      return;
    }
    if (result === 'incomplete') {
      this.#db.prepare('UPDATE audio_job_replacements SET cursor = 0 WHERE id = ?').run(replacement.id);
      this.#finish(job.id, 'failed', 'storage_incomplete');
      return;
    }
    this.#db.prepare('DELETE FROM audio_job_replacements WHERE id = ?').run(replacement.id);
    this.#db.prepare('UPDATE audio_job_segments SET completed = 1 WHERE job_id = ? AND ordinal = ?').run(job.id, replacement.ordinal);
    this.#db.prepare('UPDATE audio_job_chapters SET completed = 1 WHERE job_id = ? AND ordinal = ?').run(job.id, replacement.ordinal);
  }

  #chapterRow(jobId: string, ordinal: number): ChapterRow {
    const row = this.#db.prepare('SELECT * FROM audio_job_chapters WHERE job_id = ? AND ordinal = ?').get(jobId, ordinal) as ChapterRow | undefined;
    if (!row) throw new AudioJobError('audio_job_inactive');
    return row;
  }

  #boundChapter(job: JobRow, ordinal: number): AudioJobChapter {
    const row = this.#chapterRow(job.id, ordinal);
    if (row.key_version === 1) return jobChapter(job, ordinal);
    if (row.key_version !== 2 || !row.plan_revision_id || !row.manifest_id || row.format !== job.format) {
      throw new AudioJobError('plan_changed');
    }
    return { ...jobChapter(job, ordinal), plan_revision_id: row.plan_revision_id, manifest_id: row.manifest_id, format: row.format };
  }

  #planGeneration(job: JobRow, ordinal: number): number | null {
    if (!audioTableExists(this.#db, 'tts_plan_heads')) return null;
    return this.#db.prepare(`SELECT generation FROM tts_plan_heads WHERE book_id = ? AND content_version = ? AND content_hash = ?
      AND chapter_ordinal = ?`).get(job.book_id, job.content_version, job.content_hash, ordinal)?.generation as number | undefined ?? null;
  }

  #manifestCurrent(job: JobRow, chapter: AudioJobChapter, staging: boolean, checkGeneration = true): boolean {
    if (!audioTableExists(this.#db, 'tts_audio_manifests')) return true;
    const ordinal = chapter.chapter_ordinal;
    const scope = [job.book_id, job.content_version, job.content_hash, job.cast_revision_id, ordinal, job.format] as const;
    if (!chapter.manifest_id) {
      return !this.#db.prepare(`SELECT 1 FROM tts_audio_manifests WHERE book_id = ? AND content_version = ? AND content_hash = ?
        AND cast_revision_id = ? AND chapter_ordinal = ? AND format = ? AND state = 'active'
        AND json_array_length(storage_chapter_id) = 8 AND json_extract(storage_chapter_id, '$[0]') = 'rp2'`)
        .get(...scope);
    }
    return Boolean(this.#db.prepare(`SELECT 1 FROM tts_audio_manifests WHERE book_id = ? AND content_version = ? AND content_hash = ?
      AND cast_revision_id = ? AND chapter_ordinal = ? AND format = ? AND id = ? AND plan_id = ? AND state = ?`)
      .get(...scope, chapter.manifest_id, chapter.plan_revision_id, staging ? 'staging' : 'active'))
      && (staging || !checkGeneration || this.#chapterRow(job.id, ordinal).plan_generation === this.#planGeneration(job, ordinal));
  }

  #guardManifest(job: JobRow, chapter: AudioJobChapter, staging = Boolean(job.diff_id), checkGeneration = true): void {
    if (!this.#manifestCurrent(job, chapter, staging, checkGeneration)) throw new AudioJobError(job.diff_id ? 'diff_stale' : 'plan_changed');
    if (job.diff_id) this.#options.assertPlanDiffCurrent?.(job.id, job.diff_id, chapter);
  }

  async #runSegment(job: JobRow, signal: AbortSignal): Promise<void> {
    const next = this.#nextSegment(job, signal);
    if (!next) return;
    const { ordinal, segment, replacement, planReplacement } = next;
    const chapter = this.#boundChapter(job, ordinal);
    if (!segment) {
      if (planReplacement) this.#publishPlanReplacement(job, chapter, planReplacement, signal);
      else if (replacement) this.#publishReplacement(job, chapter, replacement, signal);
      else this.#completeChapter(job, chapter, signal);
      return;
    }
    const { position, voice_independent, ...boundary } = segment;
    const voiceIndependent = voice_independent ? true : undefined;
    const guardTarget = () => {
      const admin = this.#guard(job, signal, ordinal);
      this.#guardManifest(job, chapter);
      if (planReplacement) this.#guardManifest(job, { ...chapter, ...planReplacementTarget(planReplacement) }, true);
      return admin;
    };
    const admin = guardTarget();
    const anchor: AudioJobAnchor = planReplacement ? { ...chapter, ...planReplacementTarget(planReplacement), ...boundary }
      : { ...chapter, ...boundary };
    const cached = replacement ? null : this.#options.lookupSharedAudio?.(anchor, job.format);
    if (cached) {
      withImmediateTransaction(this.#db, () => {
        guardTarget();
        this.#advanceSegment(job.id, ordinal, position);
      });
      return;
    }
    const { role, text, voiceId, reading } = this.#resolvePart(admin, anchor);
    const workKey = segmentId(anchor, replacement && !planReplacement ? `replacement:${replacement.id}` : undefined);
    const regeneration = replacement?.role_key === REGENERATION_ROLE;
    const preferred = regeneration ? this.#regenerationStore().regenerationVoice(replacement.id, JSON.stringify(role))
      : replacement ? replacement.actual_voice_id ?? undefined : voiceIndependent ? undefined : this.getChapterVoicePin(anchor, job.format, role);
    const checkReplacement = () => {
      if (replacement) {
        const pin = this.getChapterVoicePin(chapter, job.format, role);
        if (!regeneration && (pin !== replacement.previous_voice_id || replacement.role_key !== JSON.stringify(role))) {
          throw new AudioJobError('voice_pin_mismatch');
        }
        if (this.#leased(job.id).status === 'canceled') throw new AudioJobError('audio_job_inactive');
      }
    };
    const beforeCommit = (actualVoiceId: string) => {
      guardTarget();
      checkReplacement();
      const pin = replacement || voiceIndependent ? preferred : this.getChapterVoicePin(anchor, job.format, role);
      if (!actualVoiceId || (pin && actualVoiceId !== pin) || actualVoiceId === replacement?.previous_voice_id) {
        throw new AudioJobError('voice_pin_mismatch');
      }
      if (replacement && !regeneration && !preferred) {
        // Preserve the selected voice even if the store write succeeds and the queue loses its lease before acknowledging it.
        const tableAndState = planReplacement ? "tts_manifest_replacements SET actual_voice_id = ? WHERE id = ? AND state = 'staging'"
          : 'audio_job_replacements SET actual_voice_id = ? WHERE id = ? AND published = 0';
        const saved = this.#db.prepare(`UPDATE ${tableAndState}
          AND (actual_voice_id IS NULL OR actual_voice_id = ?) AND EXISTS (
            SELECT 1 FROM audio_jobs WHERE id = ? AND owner = ? AND lease_until > ? AND status IN ('running', 'paused')
          )`).run(actualVoiceId, replacement.id, actualVoiceId, job.id, this.#owner, Date.now());
        if (!saved.changes) throw new AudioJobError('voice_pin_mismatch');
      }
    };
    const authorizeAttempt = () => {
      guardTarget();
      if (this.#leased(job.id).status !== 'running') throw new AudioJobError('audio_job_inactive');
      checkReplacement();
      const pending = getTtsPlanWork(this.#db, workKey);
      const blocked = this.#workBlock(workKey);
      if (blocked) throw new AudioJobWorkBlocked(workKey, blocked);
      if (!anchor.manifest_id && !replacement && this.#db.prepare(`SELECT 1 FROM audio_jobs j
        WHERE j.id <> ? AND j.book_id = ? AND j.content_version = ? AND j.cast_revision_id = ? AND j.workflow_version = 1
          AND j.attempt_started = 1 AND j.attempt_work_key IS NULL AND (SELECT ordinal FROM audio_job_chapters c
            WHERE c.job_id = j.id AND c.completed = 0 ORDER BY planned DESC, ordinal LIMIT 1) = ?`)
        .get(job.id, job.book_id, job.content_version, job.cast_revision_id, ordinal)) throw new AudioJobError('reconciliation_required');
      // A matching ledger reservation proves that recovery found a dispatchable attempt.
      if (job.attempt_started && (!pending || !['ready', 'reserved'].includes(pending.state))) {
        throw new AudioJobError(job.attempt_work_key || anchor.manifest_id ? 'reconciliation_required' : 'attempt_interrupted');
      }
      if (!replacement && !job.diff_id && !job.regeneration_json && this.#regeneratingOrdinals(job).includes(ordinal)) {
        throw new AudioJobWait('capacity');
      }
      this.#db.prepare('UPDATE audio_jobs SET attempt_started = 1, attempt_work_key = ? WHERE id = ?').run(workKey, job.id);
    };
    const beforeAttempt = () => this.#db.isTransaction ? authorizeAttempt() : withImmediateTransaction(this.#db, authorizeAttempt);
    let rendered: AudioJobRenderResult;
    try {
      rendered = await this.#options.render({
        anchor, jobId: job.id, workKey, reading, bookId: job.book_id, userId: admin.id, text, voiceId,
        role, rate: 1, format: job.format, preferredVoiceId: preferred, keepVoice: preferred !== undefined,
        excludedVoiceId: planReplacement?.previous_voice_id, voiceIndependent,
        replacement: replacement && !planReplacement ? { id: replacement.id, previousVoiceId: regeneration ? undefined : replacement.previous_voice_id } : undefined,
        castAssigned: true, background: true, requireStorage: true, signal, beforeAttempt, beforeCommit,
      });
    } catch (error) {
      if (!(error instanceof AudioJobVoiceUnavailable)) {
        if (this.#workBlock(workKey)) {
          this.#db.prepare('UPDATE audio_jobs SET attempt_work_key = ? WHERE id = ? AND owner = ? AND lease_until > ?')
            .run(workKey, job.id, this.#owner, Date.now());
        }
        throw error;
      }
      if (this.#workBlock(workKey) || job.attempt_started) throw new AudioJobError('reconciliation_required');
      this.#guard(job, signal, ordinal);
      this.#resetAttempt(job.id);
      if (replacement) throw new AudioJobError('voice_replacement_limit');
      if (job.diff_id) throw new AudioJobError('voice_unavailable');
      if (chapter.manifest_id) this.#startPlanReplacement(job, chapter, role, error.previousVoiceId, signal);
      else this.#startReplacement(job, chapter, role, error.previousVoiceId, signal);
      return;
    }
    const { actualVoiceId } = rendered;
    withImmediateTransaction(this.#db, () => {
      if (!replacement && rendered.inherited) {
        guardTarget();
        this.#advanceSegment(job.id, ordinal, position);
        return;
      }
      beforeCommit(actualVoiceId);
      if (replacement) {
        const table = planReplacement ? 'tts_manifest_replacements' : 'audio_job_replacements';
        this.#db.prepare(`UPDATE ${table} SET cursor = cursor + 1 WHERE id = ?`).run(replacement.id);
        this.#resetAttempt(job.id);
      } else {
        if (!voiceIndependent) this.#setVoicePin(chapter, job.format, role, actualVoiceId);
        this.#advanceSegment(job.id, ordinal, position);
      }
    });
    if (!replacement && !this.#db.prepare('SELECT 1 FROM audio_job_segments WHERE job_id = ? AND ordinal = ? AND completed = 0')
      .get(job.id, ordinal)) {
      this.#completeChapter(job, chapter, signal);
    }
  }

  #advanceSegment(id: string, ordinal: number, position: number): void {
    this.#db.prepare('UPDATE audio_job_segments SET completed = 1 WHERE job_id = ? AND ordinal = ? AND position = ?')
      .run(id, ordinal, position);
    this.#resetAttempt(id);
  }

  #resetAttempt(id: string): void {
    this.#db.prepare(`UPDATE audio_jobs SET attempt_started = 0, attempt_work_key = NULL, wait_count = 0, retry_count = 0, error = NULL,
      retry_at = NULL, updated_at = ? WHERE id = ?`).run(new Date().toISOString(), id);
  }

  #resolvePart(admin: User, anchor: AudioJobAnchor): { role: string | null; text: string; voiceId: string; reading?: AudioJobReading } {
    const result = this.#cast.resolveSharedSegment(admin, anchor.book_id, anchor);
    const part = result.parts[0] as (typeof result.parts[number] & { reading?: AudioJobReading }) | undefined;
    if (!part || result.next_offset !== null || result.parts.length !== 1 || part.character_id !== anchor.character_id || !part.text.trim()) {
      throw new BookCastError('invalid_anchor');
    }
    if (anchor.manifest_id && (part.start !== anchor.start || part.end !== anchor.end)) throw new BookCastError('invalid_anchor');
    return { role: part.voice_id === result.narration_voice_id ? null : part.character_id,
      text: anchor.manifest_id ? part.text : part.text.trim(), voiceId: part.voice_id, reading: part.reading };
  }

  #chapterSegments(jobId: string, ordinal: number): SegmentRow[] {
    return this.#db.prepare(`SELECT position, source, start, end, character_id FROM audio_job_segments
      WHERE job_id = ? AND ordinal = ? ORDER BY position`).all(jobId, ordinal) as SegmentRow[];
  }

  #startReplacement(job: JobRow, chapter: AudioJobChapter, role: string | null, previousVoiceId: string, signal: AbortSignal): void {
    withImmediateTransaction(this.#db, () => {
      const { chapter_ordinal: ordinal } = chapter;
      const admin = this.#guard(job, signal, ordinal);
      const { status } = this.#leased(job.id);
      if (status !== 'running' && status !== 'paused') return;
      if (!this.#options.onReplacementComplete || !this.#options.onReplacementDiscard) throw new AudioJobError('voice_unavailable');
      const current = this.getChapterVoicePin(chapter, job.format, role);
      if (!previousVoiceId || (current && current !== previousVoiceId)) throw new AudioJobError('voice_pin_mismatch');
      const roleKey = JSON.stringify(role);
      this.#assertRoleSwitchAvailable(job, ordinal, roleKey);
      const prior = this.#db.prepare(`SELECT published FROM audio_job_replacements WHERE book_id = ? AND content_version = ?
        AND cast_revision_id = ? AND format = ? AND ordinal = ? AND role_key = ?`)
        .get(job.book_id, job.content_version, job.cast_revision_id, job.format, ordinal, roleKey);
      if (prior) throw new AudioJobError(prior.published ? 'voice_replacement_limit' : 'voice_replacement_in_progress');
      const castRoles = new Map<string | null, string | null>([[null, null]]);
      const segments = this.#chapterSegments(job.id, ordinal).filter(({ position: _position, ...part }) => {
        const cached = this.#options.lookupSharedAudio?.({ ...chapter, ...part }, job.format);
        if (cached?.inherited || cached?.voice_independent) return false;
        if (role !== null) return part.character_id === role;
        // An unassigned character can also use the narration voice throughout the chapter.
        if (!castRoles.has(part.character_id)) {
          castRoles.set(part.character_id, this.#resolvePart(admin, { ...chapter, ...part }).role);
        }
        return castRoles.get(part.character_id) === null;
      });
      if (!segments.length) throw new BookCastError('invalid_anchor');
      const id = randomUUID();
      this.#db.prepare(`INSERT INTO audio_job_replacements (id, job_id, ordinal, book_id, content_version, cast_revision_id,
        format, role_key, previous_voice_id, positions_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, job.id, ordinal, job.book_id, job.content_version, job.cast_revision_id, job.format, roleKey,
          previousVoiceId, JSON.stringify(segments.map(({ position }) => position)));
      const anchors = segments.map(({ position: _position, ...part }) => ({ ...chapter, ...part }));
      this.#beginStaging({ id, chapter, role, previousVoiceId, anchors });
      this.#setVoicePin(chapter, job.format, role, previousVoiceId);
      this.#resetAttempt(job.id);
    });
  }

  #assertRoleSwitchAvailable(job: JobRow, ordinal: number, roleKey: string): void {
    if (this.#db.prepare(`SELECT 1 FROM tts_role_switches WHERE book_id = ? AND content_version = ? AND cast_revision_id = ?
      AND format = ? AND ordinal = ? AND role_key = ?`).get(job.book_id, job.content_version, job.cast_revision_id, job.format, ordinal, roleKey)) {
      throw new AudioJobError('voice_replacement_limit');
    }
  }

  #recordRoleSwitch(job: JobRow, ordinal: number, roleKey: string, replacementId: string): void {
    this.#assertRoleSwitchAvailable(job, ordinal, roleKey);
    this.#db.prepare(`INSERT INTO tts_role_switches (book_id, content_version, cast_revision_id, format, ordinal, role_key, replacement_id)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(job.book_id, job.content_version, job.cast_revision_id, job.format, ordinal, roleKey, replacementId);
  }

  #startPlanReplacement(job: JobRow, chapter: AudioJobChapter & AudioPlanIdentity, role: string | null, previousVoiceId: string,
    signal: AbortSignal): void {
    const ordinal = chapter.chapter_ordinal;
    const admin = this.#guard(job, signal, ordinal);
    const roleKey = JSON.stringify(role);
    this.#assertRoleSwitchAvailable(job, ordinal, roleKey);
    const segments = this.#chapterSegments(job.id, ordinal).filter(({ position: _position, ...part }) =>
      this.#resolvePart(admin, { ...chapter, ...part }).role === role);
    if (!segments.length) throw new BookCastError('invalid_anchor');
    const anchors = segments.map(({ position: _position, ...part }) => ({ ...chapter, ...part }));
    withImmediateTransaction(this.#db, () => {
      this.#guard(job, signal, ordinal);
      this.#guardManifest(job, chapter);
      if (this.#leased(job.id).status !== 'running' && this.#leased(job.id).status !== 'paused') return;
      if (this.getChapterVoicePin(chapter, job.format, role) !== previousVoiceId) throw new AudioJobError('voice_pin_mismatch');
      this.#assertRoleSwitchAvailable(job, ordinal, roleKey);
      this.#assertRegenerationRange(job, ordinal, ordinal, job.id);
      this.#assertReplacementWorkIdle(anchors);
      const id = randomUUID();
      const target = this.#beginPlanReplacement({ id, jobId: job.id, chapter, role, previousVoiceId, anchors });
      this.#db.prepare(`INSERT INTO tts_manifest_replacements (id, job_id, ordinal, base_manifest_id, target_manifest_id,
        plan_revision_id, format, role_key, previous_voice_id, positions_json, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'staging')`)
        .run(id, job.id, ordinal, chapter.manifest_id, target.manifest_id, target.plan_revision_id, target.format, roleKey,
          previousVoiceId, JSON.stringify(segments.map(({ position }) => position)));
      this.#resetAttempt(job.id);
    });
  }

  #assertReplacementWorkIdle(anchors: readonly AudioJobAnchor[]): void {
    for (const anchor of anchors) {
      const key = segmentId(anchor);
      const work = getTtsPlanWork(this.#db, key);
      if (!work) continue;
      const blocked = this.#workBlock(key);
      if (blocked) throw new AudioJobWorkBlocked(key, blocked);
      if (work.state === 'reserved' || work.state === 'dispatched' || work.state === 'awaiting_commit') {
        throw new AudioJobWait('capacity');
      }
    }
  }

  #beginPlanReplacement(input: AudioJobPlanReplacementStart): AudioPlanIdentity {
    if (!this.#options.onPlanReplacementStart || !this.#options.onPlanReplacementComplete || !this.#options.onPlanReplacementDiscard) {
      throw new AudioJobError('voice_unavailable');
    }
    const target = this.#options.onPlanReplacementStart(input);
    if (!target.manifest_id || target.manifest_id === input.chapter.manifest_id || target.format !== input.chapter.format
      || target.plan_revision_id !== input.chapter.plan_revision_id) throw new AudioJobError('plan_changed');
    return target;
  }

  #restartPlanReplacement(job: JobRow): void {
    const stage = this.#planReplacement(job.id)!;
    const chapter = this.#boundChapter(job, stage.ordinal);
    const role = JSON.parse(stage.role_key) as string | null;
    this.#assertCurrent(job, stage.ordinal);
    this.#guardManifest(job, chapter);
    this.#assertRoleSwitchAvailable(job, stage.ordinal, stage.role_key);
    if (chapter.manifest_id !== stage.base_manifest_id || this.getChapterVoicePin(chapter, job.format, role) !== stage.previous_voice_id) {
      throw new AudioJobError('plan_changed');
    }
    this.#options.onPlanReplacementDiscard?.(stage.id, planReplacementTarget(stage));
    const id = randomUUID();
    const target = this.#beginPlanReplacement({ id, jobId: job.id, chapter, role, previousVoiceId: stage.previous_voice_id,
      anchors: this.#replacementAnchors(job, chapter, stage) });
    this.#db.prepare('UPDATE tts_manifest_replacements SET id = ?, target_manifest_id = ?, cursor = 0 WHERE id = ?')
      .run(id, target.manifest_id, stage.id);
  }

  #publishPlanReplacement(job: JobRow, chapter: AudioJobChapter, stage: PlanReplacementRow, signal: AbortSignal): void {
    withImmediateTransaction(this.#db, () => {
      const admin = this.#guard(job, signal, stage.ordinal);
      if (this.#leased(job.id).status !== 'running') return;
      const target = planReplacementTarget(stage);
      this.#guardManifest(job, chapter);
      this.#guardManifest(job, { ...chapter, ...target }, true);
      const role = JSON.parse(stage.role_key) as string | null;
      const actualVoiceId = stage.actual_voice_id;
      if (chapter.manifest_id !== stage.base_manifest_id || !actualVoiceId
        || this.getChapterVoicePin(chapter, job.format, role) !== stage.previous_voice_id) throw new AudioJobError('voice_pin_mismatch');
      this.#assertRoleSwitchAvailable(job, stage.ordinal, stage.role_key);
      const anchors = this.#replacementAnchors(job, chapter, stage);
      this.#assertReplacementWorkIdle(anchors);
      if (!this.#options.onPlanReplacementComplete?.({ id: stage.id, jobId: job.id, chapter, role, anchors, target,
        actualVoiceId, previousVoiceId: stage.previous_voice_id }, admin)) {
        this.#db.prepare('UPDATE tts_manifest_replacements SET cursor = 0 WHERE id = ?').run(stage.id);
        this.#finish(job.id, 'failed', 'storage_incomplete');
        return;
      }
      this.#recordRoleSwitch(job, stage.ordinal, stage.role_key, stage.id);
      this.#db.prepare(`INSERT OR IGNORE INTO tts_manifest_pins (manifest_id, role_key, voice_id)
        SELECT ?, role_key, voice_id FROM tts_manifest_pins WHERE manifest_id = ?`).run(target.manifest_id, chapter.manifest_id);
      this.#setVoicePin({ ...chapter, ...target }, job.format, role, actualVoiceId);
      this.#db.prepare('UPDATE audio_job_chapters SET manifest_id = ?, plan_generation = ? WHERE job_id = ? AND ordinal = ?')
        .run(target.manifest_id, this.#planGeneration(job, stage.ordinal), job.id, stage.ordinal);
      this.#db.prepare(`UPDATE audio_job_segments SET completed = 1 WHERE job_id = ? AND ordinal = ?
        AND position IN (SELECT value FROM json_each(?))`).run(job.id, stage.ordinal, stage.positions_json);
      this.#db.prepare("UPDATE tts_manifest_replacements SET state = 'published' WHERE id = ?").run(stage.id);
    });
  }

  #beginStaging(replacement: AudioJobReplacementStart): void {
    if (this.#options.onReplacementStart?.(replacement) === false) throw new AudioJobError('storage_incomplete');
  }

  #replacementAnchors(job: JobRow, chapter: AudioJobChapter, replacement: ReplacementRow): AudioJobAnchor[] {
    const positions = new Set(JSON.parse(replacement.positions_json) as number[]);
    const anchors = this.#chapterSegments(job.id, chapter.chapter_ordinal).flatMap(({ position, ...part }) =>
      positions.has(position) ? [{ ...chapter, ...part }] : []);
    if (!positions.size || anchors.length !== positions.size) throw new BookCastError('invalid_anchor');
    return anchors;
  }

  #restartReplacement(job: JobRow): void {
    const replacement = this.#replacement(job.id);
    if (!replacement || !this.#options.onReplacementStart || !this.#options.onReplacementDiscard) {
      throw new AudioJobError('voice_replacement_expired');
    }
    this.#assertCurrent(job, replacement.ordinal);
    const chapter = jobChapter(job, replacement.ordinal);
    const role = JSON.parse(replacement.role_key) as string | null;
    const previousVoiceId = replacement.previous_voice_id;
    if (this.getChapterVoicePin(chapter, job.format, role) !== previousVoiceId) throw new AudioJobError('voice_pin_mismatch');
    const anchors = this.#replacementAnchors(job, chapter, replacement);
    const id = randomUUID();
    this.#options.onReplacementDiscard(replacement.id);
    this.#db.prepare('UPDATE audio_job_replacements SET id = ?, cursor = 0 WHERE id = ?').run(id, replacement.id);
    this.#beginStaging({ id, chapter, role, previousVoiceId, anchors });
  }

  #publishReplacement(job: JobRow, chapter: AudioJobChapter, replacement: ReplacementRow, signal: AbortSignal): void {
    withImmediateTransaction(this.#db, () => {
      const admin = this.#guard(job, signal, chapter.chapter_ordinal);
      if (this.#leased(job.id).status !== 'running') return;
      if (replacement.role_key === REGENERATION_ROLE) {
        this.#publishRegeneration(admin, job, chapter, replacement);
        return;
      }
      const publish = this.#options.onReplacementComplete;
      if (!publish) throw new AudioJobError('storage_disabled');
      const { id, actual_voice_id: actualVoiceId, previous_voice_id: previousVoiceId, positions_json } = replacement;
      const role = JSON.parse(replacement.role_key) as string | null;
      if (!actualVoiceId || this.getChapterVoicePin(chapter, job.format, role) !== previousVoiceId) {
        throw new AudioJobError('voice_pin_mismatch');
      }
      const anchors = this.#replacementAnchors(job, chapter, replacement);
      if (!publish({ id, chapter, format: job.format, role, previousVoiceId, actualVoiceId, anchors }, admin)) {
        // An explicit retry checks durable staging again with the same ID and voice.
        this.#db.prepare('UPDATE audio_job_replacements SET cursor = 0 WHERE id = ?').run(id);
        this.#finish(job.id, 'failed', 'storage_incomplete');
        return;
      }
      this.#recordRoleSwitch(job, chapter.chapter_ordinal, replacement.role_key, id);
      this.#setVoicePin(chapter, job.format, role, actualVoiceId);
      this.#db.prepare(`UPDATE audio_job_segments SET completed = 1 WHERE job_id = ? AND ordinal = ?
        AND position IN (SELECT value FROM json_each(?))`).run(job.id, chapter.chapter_ordinal, positions_json);
      this.#db.prepare("UPDATE audio_job_replacements SET published = 1, positions_json = '[]', cursor = 0 WHERE id = ?").run(id);
    });
  }

  #completeChapter(job: JobRow, chapter: AudioJobChapter, signal: AbortSignal): void {
    if (chapter.manifest_id) {
      this.#completePlanChapter(job, chapter, signal);
      return;
    }
    const { id } = job;
    const { chapter_ordinal: ordinal } = chapter;
    this.#guard(job, signal, ordinal);
    let stored = true;
    if (this.#options.onChapterComplete) {
      const plan = this.#chapterSegments(id, ordinal);
      stored = this.#options.onChapterComplete(chapter, plan.map(({ position: _position, ...part }) => ({ ...chapter, ...part })));
    }
    withImmediateTransaction(this.#db, () => {
      this.#guard(job, signal, ordinal);
      const { status } = this.#leased(id);
      if (!stored) {
        // The renderer will check which segments are still present before any new synthesis.
        this.#db.prepare('UPDATE audio_job_segments SET completed = 0 WHERE job_id = ? AND ordinal = ?').run(id, ordinal);
        if (status === 'running') this.#finish(id, 'failed', 'storage_incomplete');
        return;
      }
      this.#db.prepare('UPDATE audio_job_chapters SET completed = 1 WHERE job_id = ? AND ordinal = ?').run(id, ordinal);
      if (status === 'running'
        && !this.#db.prepare('SELECT 1 FROM audio_job_chapters WHERE job_id = ? AND completed = 0').get(id)) {
        this.#finish(id, 'ready');
      }
    });
  }

  #completePlanChapter(job: JobRow, chapter: AudioJobChapter, signal: AbortSignal): void {
    const ordinal = chapter.chapter_ordinal;
    withImmediateTransaction(this.#db, () => {
      this.#guard(job, signal, ordinal);
      if (this.#leased(job.id).status !== 'running') return;
      this.#guardManifest(job, chapter);
      const anchors = this.#chapterSegments(job.id, ordinal).map(({ position: _position, ...part }) => ({ ...chapter, ...part }));
      const lookup = this.#options.lookupSharedAudio;
      if (lookup && anchors.some((anchor) => !lookup(anchor, job.format))) {
        this.#db.prepare('UPDATE audio_job_segments SET completed = 0 WHERE job_id = ? AND ordinal = ?').run(job.id, ordinal);
        this.#finish(job.id, 'failed', 'storage_incomplete');
        return;
      }
      if (job.diff_id) {
        if (!this.#options.onPlanChapterComplete) throw new AudioJobError('storage_disabled');
        this.#options.onPlanChapterComplete(job.id, job.diff_id, chapter);
        this.#invalidateChapterPlans(job, ordinal);
      } else if (!job.redispatch_key && this.#options.onChapterComplete && !this.#options.onChapterComplete(chapter, anchors)) {
        this.#db.prepare('UPDATE audio_job_segments SET completed = 0 WHERE job_id = ? AND ordinal = ?').run(job.id, ordinal);
        this.#finish(job.id, 'failed', 'storage_incomplete');
        return;
      }
      this.#db.prepare('UPDATE audio_job_chapters SET completed = 1 WHERE job_id = ? AND ordinal = ?').run(job.id, ordinal);
      if (!this.#db.prepare('SELECT 1 FROM audio_job_chapters WHERE job_id = ? AND completed = 0').get(job.id)) this.#finish(job.id, 'ready');
    });
  }

  #invalidateChapterPlans(job: JobRow, ordinal: number): void {
    // A pending ordinary task must bind the newly published target. Keep interrupted work and terminal history intact.
    const rows = this.#db.prepare(`SELECT j.id FROM audio_jobs j JOIN audio_job_chapters c ON c.job_id = j.id
      WHERE j.book_id = ? AND j.content_version = ? AND j.cast_revision_id = ? AND c.ordinal = ? AND c.completed = 0
        AND j.workflow_version = 2 AND j.diff_id IS NULL AND j.regeneration_json IS NULL AND j.redispatch_key IS NULL
        AND j.attempt_started = 0 AND j.attempt_work_key IS NULL AND j.status IN ('queued', 'waiting', 'paused')`)
      .all(job.book_id, job.content_version, job.cast_revision_id, ordinal);
    for (const { id } of rows) {
      this.#db.prepare('DELETE FROM audio_job_segments WHERE job_id = ? AND ordinal = ?').run(String(id), ordinal);
      this.#db.prepare(`UPDATE audio_job_chapters SET planned = 0, key_version = 1, plan_revision_id = NULL,
        manifest_id = NULL, format = NULL, plan_generation = NULL WHERE job_id = ? AND ordinal = ?`).run(String(id), ordinal);
    }
  }

  #workBlock(workKey: string): 'reconciliation_required' | 'redispatch_required' | undefined {
    const work = getTtsPlanWork(this.#db, workKey);
    if (!work || work.state !== 'reconciliation_required') return;
    const attempt = work.attempt_id && audioTableExists(this.#db, 'managed_tts_attempts')
      ? this.#db.prepare(`SELECT a.status, r.outcome FROM managed_tts_attempts a
        LEFT JOIN tts_attempt_reconciliations r ON a.id = r.attempt_id WHERE a.id = ?`).get(work.attempt_id) : undefined;
    return attempt?.status === 'succeeded' || attempt?.outcome === 'charged' ? 'redispatch_required' : 'reconciliation_required';
  }

  #attemptBlock(job: JobRow): 'reconciliation_required' | 'redispatch_required' | undefined {
    if (job.status !== 'failed' && job.status !== 'paused') return;
    const key = job.attempt_work_key;
    if (key) {
      const work = getTtsPlanWork(this.#db, key);
      if (work) return work.state === 'dispatched' || work.state === 'awaiting_commit' ? 'reconciliation_required' : this.#workBlock(key);
    }
    if (job.error === 'reconciliation_required' || job.error === 'redispatch_required') return job.error;
  }

  #notCharged(job: JobRow): boolean {
    return Boolean(job.attempt_work_key && audioTableExists(this.#db, 'tts_attempt_reconciliations') && this.#db.prepare(`SELECT 1
      FROM tts_plan_work w JOIN tts_attempt_reconciliations r ON r.attempt_id = w.attempt_id
      WHERE w.work_key = ? AND w.job_id = ? AND w.state = 'reconciliation_required' AND w.committed_hash IS NULL
        AND r.outcome = 'not_charged'`).get(job.attempt_work_key, job.id));
  }

  #assertAttemptUnlocked(job: JobRow): void {
    const blocked = this.#attemptBlock(job);
    if (!blocked) return;
    const key = job.attempt_work_key;
    const work = key ? getTtsPlanWork(this.#db, key) : null;
    if (blocked === 'reconciliation_required' && work?.attempt_id && audioTableExists(this.#db, 'tts_attempt_reconciliations')
      && releaseNotChargedTtsPlanWork(this.#db, { workKey: work.work_key, attemptId: work.attempt_id, bookId: job.book_id, jobId: job.id })) return;
    throw new AudioJobError(blocked);
  }

  #finish(id: string, status: 'ready' | 'failed', error: AudioJobErrorCode | null = null): void {
    const now = new Date().toISOString();
    this.#db.prepare(`UPDATE audio_jobs SET status = ?, error = ?, updated_at = ?, retry_at = NULL, finished_at = ?
      WHERE id = ?`).run(status, error, now, now, id);
  }

  #fail(claim: JobRow, error: unknown): void {
    withImmediateTransaction(this.#db, () => {
      const { id } = claim;
      const job = this.#leased(id);
      if (job.status !== 'running' && job.status !== 'paused') return;
      const { code, wait } = renderFailure(error, Boolean(job.attempt_started));
      const workKey = error instanceof AudioJobWorkBlocked ? error.workKey : job.attempt_work_key;
      const work = workKey ? getTtsPlanWork(this.#db, workKey) : null;
      const blocked = workKey && this.#workBlock(workKey);
      if (claim.attempt_started && wait && (work?.state === 'reserved' || work?.state === 'dispatched' || work?.state === 'awaiting_commit')) {
        const now = Date.now();
        this.#db.prepare(`UPDATE audio_jobs SET status = ?, error = 'capacity', retry_at = ?, updated_at = ? WHERE id = ?`)
          .run(job.status === 'paused' ? 'paused' : 'waiting', now + POLL_MS, new Date(now).toISOString(), id);
        return;
      }
      if (blocked || code === 'reconciliation_required' || code === 'redispatch_required' || code === 'attempt_interrupted'
        || (claim.attempt_started && wait && (!work || work.state !== 'ready'))) {
        if (!work && workKey) {
          this.#db.prepare(`INSERT OR IGNORE INTO tts_plan_work (work_key, book_id, job_id, state, updated_at)
            VALUES (?, ?, ?, 'reconciliation_required', ?)`).run(workKey, job.book_id, id, Date.now());
        }
        this.#db.prepare('UPDATE audio_jobs SET attempt_work_key = ? WHERE id = ?').run(workKey, id);
        this.#finish(id, 'failed', blocked || 'reconciliation_required');
        return;
      }
      const stale = ['content_changed', 'analysis_changed', 'cast_changed', 'cast_not_published', 'analysis_not_published', 'plan_changed', 'diff_stale'].includes(code);
      if (stale && (work?.state === 'dispatched' || work?.state === 'awaiting_commit')) {
        this.#finish(id, 'failed', 'reconciliation_required');
        return;
      }
      if (stale) this.#discardStaging(job);
      if (job.attempt_started && !stale && !(error instanceof TtsProviderError) && !(error instanceof AudioJobWait && wait)
        && work?.state !== 'ready' && work?.state !== 'completed') {
        this.#finish(id, 'failed', 'redispatch_required');
        return;
      }
      const providerRetry = wait && isProviderRetry(wait.code);
      const count = providerRetry ? job.retry_count : job.wait_count;
      const retryAt = wait && count < (providerRetry ? MAX_PROVIDER_RETRIES : MAX_WAITS) ? nextRetry(wait, count) : null;
      if (retryAt === null) {
        this.#db.prepare('UPDATE audio_jobs SET attempt_started = 0, attempt_work_key = NULL WHERE id = ?').run(id);
        if (job.status === 'running' || this.#replacement(id) || this.#planReplacement(id) || code === 'voice_replacement_limit' || providerRetry) {
          this.#finish(id, 'failed', code);
        }
        return;
      }
      this.#db.prepare(`UPDATE audio_jobs SET status = ?, error = ?, retry_at = ?, attempt_started = 0, attempt_work_key = NULL,
        retry_count = retry_count + ?, wait_count = wait_count + ?, updated_at = ? WHERE id = ?`)
        .run(job.status === 'paused' ? 'paused' : 'waiting', code, retryAt, Number(providerRetry), Number(!providerRetry),
          new Date().toISOString(), id);
    });
  }
}

function migrateAudioJobPlans(db: DatabaseSync): void {
  const addColumns = (table: string, columns: Record<string, string>) => {
    const existing = new Set(db.prepare('SELECT name FROM pragma_table_info(?)').all(table).map(({ name }) => name));
    for (const [name, type] of Object.entries(columns)) {
      if (!existing.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
    }
  };
  addColumns('audio_jobs', { workflow_version: 'INTEGER NOT NULL DEFAULT 1', diff_id: 'TEXT', attempt_work_key: 'TEXT', redispatch_key: 'TEXT' });
  addColumns('audio_job_chapters', { key_version: 'INTEGER NOT NULL DEFAULT 1', plan_revision_id: 'TEXT', manifest_id: 'TEXT',
    format: 'TEXT', target_manifest_id: 'TEXT', plan_generation: 'INTEGER' });
  addColumns('audio_job_segments', { voice_independent: 'INTEGER NOT NULL DEFAULT 0' });
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS audio_jobs_diff ON audio_jobs(diff_id) WHERE diff_id IS NOT NULL;
    CREATE TABLE IF NOT EXISTS tts_manifest_pins (
      manifest_id TEXT NOT NULL, role_key TEXT NOT NULL, voice_id TEXT NOT NULL,
      PRIMARY KEY (manifest_id, role_key)
    );
    CREATE TABLE IF NOT EXISTS tts_manifest_replacements (
      id TEXT PRIMARY KEY, job_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
      base_manifest_id TEXT NOT NULL, target_manifest_id TEXT NOT NULL, plan_revision_id TEXT NOT NULL, format TEXT NOT NULL,
      role_key TEXT NOT NULL, previous_voice_id TEXT NOT NULL, actual_voice_id TEXT,
      positions_json TEXT NOT NULL, cursor INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL,
      FOREIGN KEY (job_id, ordinal) REFERENCES audio_job_chapters(job_id, ordinal) ON DELETE CASCADE
    );
    CREATE UNIQUE INDEX IF NOT EXISTS tts_manifest_replacement_base ON tts_manifest_replacements(base_manifest_id) WHERE state = 'staging';
    CREATE UNIQUE INDEX IF NOT EXISTS tts_manifest_replacement_job ON tts_manifest_replacements(job_id) WHERE state = 'staging';
    CREATE TABLE IF NOT EXISTS tts_role_switches (
      book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      content_version INTEGER NOT NULL, cast_revision_id TEXT NOT NULL, format TEXT NOT NULL,
      ordinal INTEGER NOT NULL, role_key TEXT NOT NULL, replacement_id TEXT NOT NULL,
      PRIMARY KEY (book_id, content_version, cast_revision_id, format, ordinal, role_key)
    );
    INSERT OR IGNORE INTO tts_role_switches (book_id, content_version, cast_revision_id, format, ordinal, role_key, replacement_id)
      SELECT book_id, content_version, cast_revision_id, format, ordinal, role_key, id
      FROM audio_job_replacements WHERE published = 1 AND role_key <> '${REGENERATION_ROLE}';
    CREATE TABLE IF NOT EXISTS tts_plan_work (
      work_key TEXT PRIMARY KEY, book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      manifest_id TEXT, attempt_id TEXT, job_id TEXT, state TEXT NOT NULL, committed_hash TEXT, updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS tts_plan_work_attempt ON tts_plan_work(attempt_id);
    CREATE TABLE IF NOT EXISTS tts_plan_redispatches (
      attempt_id TEXT PRIMARY KEY, book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      work_key TEXT NOT NULL, actor_id TEXT NOT NULL, job_id TEXT, created_at TEXT NOT NULL
    );
  `);
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'tts_audio_manifests' AND type = 'table'").get()) {
    db.exec(`CREATE TRIGGER IF NOT EXISTS tts_manifest_pins_delete AFTER DELETE ON tts_audio_manifests
      BEGIN DELETE FROM tts_manifest_pins WHERE manifest_id = OLD.id; END;`);
  }
}

function planIdentity({ plan_revision_id, manifest_id, format }: AudioPlanIdentity): AudioPlanIdentity {
  return { plan_revision_id, manifest_id, format };
}

function planReplacementTarget(stage: PlanReplacementRow): AudioPlanIdentity {
  return { plan_revision_id: stage.plan_revision_id, manifest_id: stage.target_manifest_id, format: stage.format };
}

function jobChapter(job: JobRow, ordinal: number): AudioJobChapter {
  return { book_id: job.book_id, content_version: job.content_version, analysis_revision_id: job.analysis_revision_id,
    cast_revision_id: job.cast_revision_id, chapter_ordinal: ordinal };
}

function parseRegeneration(raw: unknown): AudioJobRegeneration {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new AudioJobError('invalid_audio_job', 400);
  const { start, end, character_id, expected_cast_revision_id, confirm } = raw as Record<string, unknown>;
  if (confirm !== true) throw new AudioJobError('regeneration_confirmation_required', 400);
  if (Object.keys(raw).some((key) => !['start', 'end', 'character_id', 'expected_cast_revision_id', 'confirm'].includes(key)) ||
      typeof expected_cast_revision_id !== 'string' || !expected_cast_revision_id.trim()) throw new AudioJobError('invalid_audio_job', 400);
  if (character_id !== undefined && character_id !== null && (typeof character_id !== 'string' || !character_id.trim())) {
    throw new BookCastError('invalid_character', 400);
  }
  if (!positiveInteger(start) || !positiveInteger(end) || start > end) throw new AudioJobError('invalid_selection', 400);
  return { start, end, character_id, expected_cast_revision_id, confirm };
}

function parseCreate(input: unknown): AudioJobCreate {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new AudioJobError('invalid_audio_job', 400);
  const { book_id, selection, format } = input as Record<string, unknown>;
  if (Object.keys(input).some((key) => !['book_id', 'selection', 'format'].includes(key))
    || typeof book_id !== 'string' || !book_id || book_id.length > 200 || book_id.trim() !== book_id) {
    throw new AudioJobError('invalid_audio_job', 400);
  }
  if (format !== undefined && format !== DEFAULT_FORMAT) {
    throw new AudioJobError('unsupported_format', 400);
  }
  return { book_id, format, selection: parseSelection(selection) };
}

function parseSelection(input: unknown): AudioJobSelection {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new AudioJobError('invalid_selection', 400);
  const { kind, count, start, end } = input as Record<string, unknown>;
  const keys = Object.keys(input);
  if (kind === 'all' && keys.length === 1) return { kind };
  if (kind === 'first' && keys.length === 2 && positiveInteger(count)) return { kind, count };
  if (kind === 'range' && keys.length === 3 && positiveInteger(start) && positiveInteger(end) && start <= end) {
    return { kind, start, end };
  }
  throw new AudioJobError('invalid_selection', 400);
}

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function selectedRange(chapters: { ordinal: number }[], selection: AudioJobSelection): [number, number] {
  const first = chapters[0]?.ordinal;
  const last = chapters.at(-1)?.ordinal;
  if (first !== undefined && last !== undefined) {
    if (selection.kind === 'all') return [first, last];
    if (selection.kind === 'first' && selection.count <= chapters.length) return [first, chapters[selection.count - 1].ordinal];
    if (selection.kind === 'range' && chapters.some(({ ordinal }) => ordinal === selection.start)
      && chapters.some(({ ordinal }) => ordinal === selection.end)) return [selection.start, selection.end];
  }
  throw new AudioJobError('invalid_selection', 400);
}

type RetryWait = { code: AudioJobWaitReason | 'unavailable' | 'timeout'; retryAt?: string };

function isProviderRetry(code: RetryWait['code']): boolean {
  return code === 'unavailable' || code === 'timeout' || code === 'rate_limit' || code === 'quota';
}

function renderFailure(error: unknown, attempted: boolean): { code: AudioJobErrorCode; wait?: RetryWait } {
  if (error instanceof AudioJobError || error instanceof BookCastError) return { code: error.code };
  if (error instanceof ManagedTtsRoutingError) {
    if (error.code !== 'capacity' && error.code !== 'no_candidate') return { code: error.code };
    error = new AudioJobWait(error.code);
  }
  if (error instanceof AudioJobWait) {
    const canWaitAfterAttempt = error.code === 'quota' || error.code === 'rate_limit';
    return { code: error.code, wait: attempted && !canWaitAfterAttempt ? undefined : error };
  }
  if (error instanceof TtsProviderError) {
    if (error.uncertain) return { code: 'reconciliation_required' };
    const { code, retryAt } = error;
    const retryable = code === 'unavailable' || code === 'timeout' || code === 'quota' || code === 'rate_limit';
    return { code, wait: retryable ? { code, retryAt } : undefined };
  }
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 'no_candidate' || code === 'voice_not_found' || code === 'unsupported_format' || code === 'diff_stale'
    || code === 'plan_changed' || code === 'layout_mismatch' || code === 'unsplittable' || code === 'content_changed'
    || code === 'analysis_changed' || code === 'storage_incomplete' || code === 'reconciliation_required') return { code };
  return { code: 'render_failed' };
}

function nextRetry(wait: RetryWait, waitCount: number): number | null {
  const now = Date.now();
  const requested = wait.retryAt ? Date.parse(wait.retryAt) : NaN;
  if (wait.code === 'quota' && !Number.isFinite(requested)) return null;
  // Match the router's default cooldowns when the provider supplies no reset time.
  const base = wait.code === 'unavailable' || wait.code === 'timeout' ? 15_000
    : wait.code === 'rate_limit' && !Number.isFinite(requested) ? 30_000 : 5_000;
  const backoff = Math.min(300_000, base * 2 ** waitCount);
  return Math.max(now + backoff, Number.isFinite(requested) ? requested : 0);
}
