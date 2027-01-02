import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { VoiceTags } from '../analysis/voice-tags.ts';
import type { RoleMerge } from '../analysis/role-edits.ts';
import { castCandidates, matchCast, type MatchResult } from '../analysis/cast-suggestions.ts';
import { readableBook } from '../acl.ts';
import type { AiCastAnalysis as CastAnalysis, AiCharacter, AiDialogue, AiJobs } from '../analysis/ai-jobs.ts';
import { findUserById, getBookContentIdentity, getChapter, withImmediateTransaction, type BookContentIdentity } from '../db.ts';
import type { Gender, User } from '../types.ts';
import type { ManagedTtsSettings } from './managed-settings.ts';
import { atomic, type ReadingPlanStore } from './reading-plan-store.ts';
import type { AudioJobPlan, AudioJobReading } from './audio-jobs.ts';

const MAX_PARTS = 64;
const MAX_WINDOW_UTF16 = 16_384;
const READER_ACTIVE_MS = 6 * 60_000;
const READER_PAUSE_MS = 5 * 60_000;
// Shared boundaries must survive changes in group membership and account availability.
// 240 code points fit every currently supported provider, including Qwen.
const SHARED_MAX_TEXT_CODEPOINTS = 240;

export type BookCastFallback = 'sentence' | 'hold';
export type BookCastAssignment = { character_id: string; voice_id: string | null };
export type BookCastDraftInput = {
  content_version: number;
  analysis_revision_id: string;
  narration_voice_id: string;
  assignments?: BookCastAssignment[];
  fallback: BookCastFallback;
};
export type BookCastBindingInput = Pick<BookCastDraftInput, 'content_version' | 'analysis_revision_id'> & {
  expected_revision_id: string | null;
  character_id: string | null;
  voice_id: string | null;
};
export type BookCastToken = { content_version: number; cast_revision_id: string };
export type BookCastSharedToken = BookCastToken & { analysis_revision_id: string };
export type BookCastPublication = BookCastSharedToken & { book_id: string };
/** Inclusive chapter ordinals. An omitted character selects all speech. */
export type BookCastRegenerationScope = { start: number; end: number; character_id?: string | null };
export type BookCastSource = 'text' | 'heading';
export type BookCastRange = {
  content_version: number;
  cast_revision_id?: string;
  chapter_ordinal: number;
  source?: BookCastSource;
  start: number;
  end: number;
};
export type BookCastRegenerationRange = Pick<BookCastRange, 'chapter_ordinal' | 'source' | 'start' | 'end'>;
export type BookCastRegenerationAnchor = BookCastPublication & BookCastRegenerationRange;
export type BookCastSegmentRequest = BookCastRange & BookCastToken;
export type BookCastSharedSegmentRequest = BookCastRange & BookCastToken & Partial<Pick<BookCastSharedToken, 'analysis_revision_id'>> & {
  plan_revision_id?: string; manifest_id?: string; format?: string;
};
export type BookCastReaderActivity = 'playing' | 'paused' | 'completed' | 'ended';

export type BookCastUnavailable = 'content_changed' | 'analysis_changed' | 'analysis_not_published'
  | 'chapter_analysis_pending' | 'chapter_cast_pending' | 'cast_not_published' | 'voice_unavailable';
export type BookCastErrorCode = BookCastUnavailable | 'book_not_found' | 'chapter_not_found'
  | 'invalid_cast' | 'invalid_anchor' | 'invalid_character' | 'invalid_voice' | 'draft_changed' | 'cast_changed'
  | 'narrator_required';

export class BookCastError extends Error {
  readonly code: BookCastErrorCode;
  readonly status: number;

  constructor(code: BookCastErrorCode, status = 409) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

export type BookCastAvailability = {
  book_id: string;
  content_version: number;
  analysis_revision_id: string | null;
  cast_revision_id: string | null;
  ready: boolean;
  reason: BookCastUnavailable | null;
};
export const CAST_PREVIEW_MAX_CHARS = 120;
export type BookCastPreviewSample = { text: string; source: 'dialogue' | 'narration' | 'fallback' };
export type BookCastVoiceOption = {
  id: string; label: string; kind: 'voice' | 'group'; language: string;
  gender?: Gender;
  provider: string;
};
export type BookCastRevisionDto = Required<BookCastDraftInput> & {
  id: string;
  updated_at: string;
  stale_reason: 'content_changed' | 'analysis_changed' | null;
};
export type BookCastChapterResult = {
  chapter_ordinal: number;
  analysis_ready: boolean;
  ready: boolean;
  reason: BookCastUnavailable | null;
};
export type BookCastAdminDto = BookCastAvailability & {
  role_source?: CastAnalysis['roleSource'];
  characters: AiCharacter[];
  analyzed_chapters: number[];
  chapter_results: BookCastChapterResult[];
  voice_options: BookCastVoiceOption[];
  published?: BookCastRevisionDto;
  draft?: BookCastRevisionDto;
};
export type BookCastPart = { start: number; end: number; character_id: string | null };
export type BookCastPlan = BookCastToken & {
  book_id: string;
  chapter_ordinal: number;
  source: BookCastSource;
  fallback: BookCastFallback;
  /** Chapters awaiting analysis use live narration outside shared storage. */
  cacheable: boolean;
  parts: BookCastPart[];
  next_offset: number | null;
};
/** In-process result for synthesis. It contains the private cast's target IDs and original text. */
export type BookCastResolution = Omit<BookCastPlan, 'parts'> & {
  requirementId?: string;
  narration_voice_id: string;
  parts: Array<BookCastPart & { voice_id: string; text: string; reading?: AudioJobReading }>;
};

type CastRevision = Omit<Required<BookCastDraftInput>, 'assignments'> & BookContentIdentity & {
  id: string;
  updated_at: string;
  assignments_json: string;
};
type CastRow = CastRevision & { state: 'draft' | 'published' };
type ReaderLease = BookContentIdentity & {
  chapter_ordinal: number;
  cast_revision_id: string;
  analysis_revision_id: string;
  narration_only: number;
  expires_at: number;
  state: Exclude<BookCastReaderActivity, 'ended'>;
};
type CastReview = {
  id: string;
  roleRevision?: string | null;
  generation?: number;
  completed: Set<string>;
  characters: AiCharacter[];
  dialogueByChapter: Map<string, AiDialogue[]>;
};
type Publication = { publication: CastRevision; analysis: CastAnalysis };
type RegenerationReview = {
  token: BookCastPublication;
  review: CastReview;
  voiced: Set<string>;
  chapterIds: Map<number, string>;
};
type Playback = Publication & { limits: Map<string, number> };
type AnalysisSource = Pick<AiJobs, 'getCastAnalysis'> & Partial<Pick<AiJobs, 'getCastAnalysisId' | 'onRoleMerge'>>;
type VoiceSettings = Pick<ManagedTtsSettings, 'getRoutingGroup' | 'getRoutingVoice' | 'resolveTarget'
  | 'canSendBook' | 'publicVoices' | 'listGroups'>;

export type BookCastOptions = {
  now?: () => number;
  /** Runs in the write transaction after the new publication becomes visible. */
  onPublish?: (publication: BookCastPublication, regeneratedScope?: BookCastRegenerationScope,
    previous?: BookCastPublication) => void;
};

export class BookCast {
  readonly #db: DatabaseSync;
  readonly #ai: AnalysisSource;
  readonly #voices: VoiceSettings;
  readonly tags: VoiceTags;
  readonly #now: () => number;
  readonly #onPublish: BookCastOptions['onPublish'];
  #review?: CastReview;
  #regenerationReview?: RegenerationReview;
  #plans?: ReadingPlanStore;
  getAudioPlan?: (user: User, bookId: string, token: BookCastSharedToken, ordinal: number, manifestId?: string) => AudioJobPlan | null;

  attachReadingPlans(plans: ReadingPlanStore) {
    this.#plans = plans;
    this.getAudioPlan = (user, bookId, token, ordinal, manifestId) => {
      this.assertSharedCurrent(user, bookId, { ...token, chapter_ordinal: ordinal });
      return plans.jobPlan(bookId, ordinal, token.cast_revision_id, token.analysis_revision_id, manifestId);
    };
  }

  constructor(db: DatabaseSync, aiJobs: AnalysisSource, settings: VoiceSettings, { now = Date.now, onPublish }: BookCastOptions = {}) {
    this.#db = db;
    this.#ai = aiJobs;
    this.#voices = settings;
    this.tags = new VoiceTags(db);
    // Only publications created by this matcher opt in. A manual publication changes its ID.
    db.exec(`CREATE TABLE IF NOT EXISTS automatic_cast_progress (
      book_id TEXT PRIMARY KEY REFERENCES books(id) ON DELETE CASCADE,
      publication_id TEXT NOT NULL, job_id TEXT NOT NULL REFERENCES ai_analysis_jobs(id) ON DELETE CASCADE,
      requested_by TEXT NOT NULL
    )`);
    this.#now = now;
    this.#onPublish = onPublish;
    db.exec(`CREATE TABLE IF NOT EXISTS book_cast_revisions (
      book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      state TEXT NOT NULL CHECK (state IN ('draft', 'published')),
      id TEXT NOT NULL UNIQUE,
      content_hash TEXT NOT NULL,
      content_version INTEGER NOT NULL,
      analysis_revision_id TEXT NOT NULL,
      narration_voice_id TEXT NOT NULL,
      assignments_json TEXT NOT NULL,
      fallback TEXT NOT NULL CHECK (fallback IN ('sentence', 'hold')),
      updated_at TEXT NOT NULL,
      PRIMARY KEY (book_id, state)
    );
    CREATE TABLE IF NOT EXISTS book_cast_archive (
      book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      id TEXT PRIMARY KEY,
      content_hash TEXT NOT NULL,
      content_version INTEGER NOT NULL,
      analysis_revision_id TEXT NOT NULL,
      narration_voice_id TEXT NOT NULL,
      assignments_json TEXT NOT NULL,
      fallback TEXT NOT NULL CHECK (fallback IN ('sentence', 'hold')),
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS book_cast_reader_leases (
      book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      playback_id TEXT NOT NULL,
      chapter_ordinal INTEGER NOT NULL,
      cast_revision_id TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      content_version INTEGER NOT NULL,
      analysis_revision_id TEXT NOT NULL,
      narration_only INTEGER NOT NULL DEFAULT 0,
      expires_at INTEGER NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('playing', 'paused', 'completed')),
      PRIMARY KEY (book_id, user_id, playback_id)
    );
    CREATE INDEX IF NOT EXISTS book_cast_reader_leases_expiry ON book_cast_reader_leases (expires_at);
    CREATE INDEX IF NOT EXISTS book_cast_reader_leases_revision ON book_cast_reader_leases (book_id, cast_revision_id);
    CREATE INDEX IF NOT EXISTS book_cast_reader_leases_user ON book_cast_reader_leases (user_id)`);
    withImmediateTransaction(db, () => {
      if (!db.prepare("SELECT 1 FROM pragma_table_info('book_cast_reader_leases') WHERE name = 'narration_only'").get()) {
        db.exec('ALTER TABLE book_cast_reader_leases ADD COLUMN narration_only INTEGER NOT NULL DEFAULT 0');
      }
    });
    this.pruneReaderLeases();
    aiJobs.onRoleMerge = (merge) => this.#mergeRole(merge);
  }

  // Runs inside the analysis publication transaction. Never revive a stale cast, publish a
  // draft or inherit an old manifest whose speaker IDs no longer describe the dialogue.
  #mergeRole({ bookId, previous, next, source, target, expectedCastRevisionId, expectedDraftRevisionId }: RoleMerge) {
    const identity = this.#identity(bookId);
    for (const state of ['draft', 'published'] as const) {
      const row = this.#row(bookId, state);
      const expected = state === 'published' ? expectedCastRevisionId : expectedDraftRevisionId;
      if ((row?.id ?? null) !== (expected ?? null)) throw new BookCastError(state === 'published' ? 'cast_changed' : 'draft_changed');
      if (!row || row.analysis_revision_id !== previous || row.content_version !== identity.content_version ||
          row.content_hash !== identity.content_hash) continue;
      const assignments = readAssignments(row);
      const keepTarget = assignments.some(item => item.character_id === target);
      const revised = assignments.flatMap(item => item.character_id !== source ? [item]
        : keepTarget ? [] : [{ ...item, character_id: target }]);
      const revision = { ...row, id: randomUUID(), analysis_revision_id: next, updated_at: new Date().toISOString(),
        assignments_json: JSON.stringify(revised) };
      if (state === 'published') this.#archivePublication(bookId, row);
      this.#writeRevision(bookId, state, revision);
      if (state === 'published') {
        this.#db.prepare(`INSERT INTO automatic_cast_requirements
          SELECT book_id, ?, CASE WHEN character_id=? THEN ? ELSE character_id END, target_id, tags_json, language, free_only
          FROM automatic_cast_requirements WHERE book_id=? AND publication_id=? AND (character_id<>? OR ?=0)`)
          .run(revision.id, source, target, bookId, row.id, source, Number(keepTarget));
        this.#db.prepare('UPDATE automatic_cast_progress SET publication_id=? WHERE book_id=? AND publication_id=?')
          .run(revision.id, bookId, row.id);
        this.#onPublish?.(publicationToken(bookId, revision));
      }
    }
  }

  /** Admin entry points require the caller to authenticate an administrator. Suggestions are previews only. */
  getAdmin(bookId: string): BookCastAdminDto {
    return this.#snapshot(() => this.#admin(bookId));
  }

  suggest(bookId: string, data: BookCastAdminDto): MatchResult {
    const analysis = this.#ai.getCastAnalysis(bookId);
    if (!analysis || analysis.id !== data.analysis_revision_id || data.book_id !== bookId) return { match_notes: [] };
    const language = this.#db.prepare('SELECT language FROM books WHERE id = ?').get(bookId)?.language;
    if (typeof language !== 'string') return { match_notes: [] };
    const profiles = this.tags.profiles();
    return matchCast(data, castCandidates(data, language, this.#voices, profiles),
      this.#effectiveReview(bookId, analysis).dialogueByChapter.values(), profiles);
  }

  captureAutomatic(data: BookCastAdminDto, publicationId: string, assignments: BookCastAssignment[]) {
    if (!assignments.length) return;
    const language = String(this.#db.prepare('SELECT language FROM books WHERE id=?').get(data.book_id)!.language);
    const free = new Set(castCandidates(data, language, this.#voices).filter(v => v.free).map(v => v.id));
    this.tags.capture(data.book_id, publicationId, data.content_version, language, data.characters, assignments, free);
  }

  /** Only append roles first speaking in newly analysed chapters. Previously readable chapters
   * keep their exact mapping, so leases, inventory and the publication token stay valid. */
  extendAutomatic(bookId: string, publicationId: string, chapterId: string) {
    if (!this.#db.isTransaction) throw new Error('automatic cast extension needs a transaction');
    const analysis = this.#ai.getCastAnalysis(bookId);
    const published = this.#row(bookId, 'published');
    if (!analysis || !published || published.id !== publicationId || this.#row(bookId, 'draft') ||
        staleReason(this.#identity(bookId), analysis, published)) return;
    const review = this.#effectiveReview(bookId, analysis);
    const additions = new Set<string>();
    for (const line of review.dialogueByChapter.get(chapterId) ?? []) if (line.characterId) additions.add(line.characterId);
    for (const row of readAssignments(published)) additions.delete(row.character_id);
    if (!additions.size) return;
    for (const [chapter, lines] of review.dialogueByChapter) {
      if (chapter !== chapterId) for (const line of lines) if (line.characterId) additions.delete(line.characterId);
      if (!additions.size) return;
    }
    const cast = this.#admin(bookId);
    const protectedIds = new Set(cast.published!.assignments.map(a => a.character_id));
    cast.characters = cast.characters.filter(c => additions.has(c.id) || protectedIds.has(c.id));
    const extra = this.suggest(bookId, cast).suggested?.assignments.filter(a => additions.has(a.character_id)) ?? [];
    if (extra.length) {
      this.captureAutomatic(cast, publicationId, extra);
      this.#db.prepare(`UPDATE book_cast_revisions SET assignments_json=?, updated_at=?
        WHERE book_id=? AND id=? AND state='published'`)
        .run(JSON.stringify([...cast.published!.assignments, ...extra]), new Date().toISOString(), bookId, publicationId);
    }
    return { added: extra.length, pending: additions.size - extra.length };
  }

  previewSample(bookId: string, characterId?: string): BookCastPreviewSample {
    return this.#snapshot(() => {
      this.#identity(bookId);
      if (characterId === undefined) {
        const chapter = this.#db.prepare('SELECT text FROM chapters WHERE book_id = ? ORDER BY ordinal DESC LIMIT 1')
          .get(bookId) as { text: string } | undefined;
        if (chapter?.text.trim()) return { text: previewSentence(chapter.text), source: 'narration' };
      } else {
        const analysis = this.#ai.getCastAnalysis(bookId);
        const review = analysis && this.#effectiveReview(bookId, analysis);
        if (!review?.characters.some(({ id }) => id === characterId)) throw new BookCastError('invalid_character', 404);
        const chapters = this.#db.prepare('SELECT id FROM chapters WHERE book_id = ? ORDER BY ordinal DESC')
          .iterate(bookId);
        for (const { id } of chapters) {
          let latest: AiDialogue | undefined;
          for (const line of review.dialogueByChapter.get(String(id)) ?? []) {
            if (line.characterId !== characterId || !line.quote.trim()) continue;
            if (!latest || line.start > latest.start || (line.start === latest.start && line.end > latest.end)) latest = line;
          }
          if (latest) return { text: previewSentence(latest.quote), source: 'dialogue' };
        }
      }
      return { text: '你好，我们接着讲这个故事。', source: 'fallback' };
    });
  }

  saveDraft(bookId: string, input: unknown, { publish = false }: { publish?: boolean } = {}): BookCastAdminDto {
    const draft = parseDraft(input);
    return atomic(this.#db, () => {
      const identity = this.#identity(bookId);
      this.#checkContent(identity, draft.content_version);
      const analysis = this.#ai.getCastAnalysis(bookId);
      if (!analysis) throw new BookCastError('analysis_not_published');
      if (analysis.id !== draft.analysis_revision_id) throw new BookCastError('analysis_changed');
      validateAssignments(draft, this.#reviewOf(analysis).characters, (id) => this.#assignable(id));
      const revision = {
        ...identity, id: randomUUID(), analysis_revision_id: analysis.id, narration_voice_id: draft.narration_voice_id,
        assignments_json: JSON.stringify(draft.assignments), fallback: draft.fallback, updated_at: new Date().toISOString(),
      };
      this.#writeRevision(bookId, 'draft', revision);
      if (publish) this.#publish(bookId, revision.id, identity, analysis);
      return this.#admin(bookId);
    });
  }

  /** The expected ID is the current publication, or the current draft if no publication matches. */
  saveBinding(bookId: string, input: unknown): BookCastAdminDto {
    const binding = parseBinding(input);
    const { character_id, voice_id } = binding;
    // A confirmed role change can share its transaction with staging and queue registration.
    return atomic(this.#db, () => {
      const identity = this.#identity(bookId);
      this.#checkContent(identity, binding.content_version);
      const analysis = this.#ai.getCastAnalysis(bookId);
      if (!analysis) throw new BookCastError('analysis_not_published');
      if (analysis.id !== binding.analysis_revision_id) throw new BookCastError('analysis_changed');

      const published = this.#row(bookId, 'published');
      const draft = this.#row(bookId, 'draft');
      const currentPublished = published && !staleReason(identity, analysis, published) ? published : undefined;
      const currentDraft = draft && !staleReason(identity, analysis, draft) ? draft : undefined;
      const base = currentPublished ?? currentDraft;
      if (binding.expected_revision_id !== (base?.id ?? null)) {
        throw new BookCastError(currentPublished ? 'cast_changed' : 'draft_changed');
      }
      if (character_id !== null && !this.#reviewOf(analysis).characters.some(({ id }) => id === character_id)) {
        throw new BookCastError('invalid_character', 400);
      }
      if (voice_id !== null && this.#targetLimit(bookId, voice_id) === null) throw new BookCastError('invalid_voice', 400);
      if (character_id !== null && (!base || (!currentPublished && this.#targetLimit(bookId, base.narration_voice_id) === null))) {
        throw new BookCastError('narrator_required');
      }

      const next = applyBinding(base, identity, binding);
      if (currentPublished) {
        if (currentDraft) this.#writeRevision(bookId, 'draft', applyBinding(currentDraft, identity, binding));
        this.#replacePublication(bookId, next, currentPublished);
        if (this.#plans) {
          // Inherited audio keeps chapter overrides, including roles unrelated to this change.
          const inherited = this.#db.prepare(`SELECT old.id AS source, m.id AS target FROM tts_audio_manifests m
            JOIN tts_audio_manifests old ON old.plan_id=m.plan_id AND old.cast_revision_id=? AND old.state='active'
            JOIN tts_manifest_cast c ON c.manifest_id=old.id
            WHERE m.book_id=? AND m.cast_revision_id=? AND m.state='active'`)
            .all(currentPublished.id, bookId, next.id);
          for (const row of inherited) this.copyManifestCast(String(row.source), String(row.target));
        }
      } else {
        this.#writeRevision(bookId, 'draft', next);
      }
      return this.#admin(bookId);
    });
  }

  saveFallback(bookId: string, input: unknown): BookCastAdminDto {
    const { content_version, analysis_revision_id, expected_revision_id, fallback } = record(input,
      ['content_version', 'analysis_revision_id', 'expected_revision_id', 'fallback']);
    if (typeof content_version !== 'number' || !isId(analysis_revision_id) || !isId(expected_revision_id)
      || (fallback !== 'sentence' && fallback !== 'hold')) throw new BookCastError('invalid_cast', 400);
    return withImmediateTransaction(this.#db, () => {
      const identity = this.#identity(bookId);
      this.#checkContent(identity, content_version);
      const analysis = this.#ai.getCastAnalysis(bookId);
      if (!analysis) throw new BookCastError('analysis_not_published');
      if (analysis.id !== analysis_revision_id) throw new BookCastError('analysis_changed');
      const published = this.#row(bookId, 'published');
      const draft = this.#row(bookId, 'draft');
      const currentPublished = published && !staleReason(identity, analysis, published) ? published : undefined;
      const currentDraft = draft && !staleReason(identity, analysis, draft) ? draft : undefined;
      if ((currentPublished ?? currentDraft)?.id !== expected_revision_id) {
        throw new BookCastError(currentPublished ? 'cast_changed' : 'draft_changed');
      }
      const update = (row: CastRow): CastRevision => ({ ...row, id: randomUUID(), updated_at: new Date().toISOString(), fallback });
      if (currentDraft) this.#writeRevision(bookId, 'draft', update(currentDraft));
      if (currentPublished) this.#replacePublication(bookId, update(currentPublished), currentPublished);
      return this.#admin(bookId);
    });
  }

  publish(bookId: string, draftId: string): BookCastAdminDto {
    if (!isId(draftId)) throw new BookCastError('invalid_cast', 400);
    return withImmediateTransaction(this.#db, () => {
      this.#publish(bookId, draftId, this.#identity(bookId), this.#ai.getCastAnalysis(bookId));
      return this.#admin(bookId);
    });
  }

  regenerate(bookId: string, scope: unknown): BookCastAdminDto {
    const selection = parseRegenerationScope(scope);
    return withImmediateTransaction(this.#db, () => {
      const identity = this.#identity(bookId);
      const { publication, analysis } = this.#currentPublication(bookId, identity);
      const endpoints = this.#db.prepare('SELECT count(*) AS count FROM chapters WHERE book_id = ? AND ordinal IN (?, ?)')
        .get(bookId, selection.start, selection.end)?.count;
      if (endpoints !== (selection.start === selection.end ? 1 : 2)) throw new BookCastError('invalid_cast', 400);
      if (typeof selection.character_id === 'string'
        && !this.#reviewOf(analysis).characters.some(({ id }) => id === selection.character_id)) {
        throw new BookCastError('invalid_character', 400);
      }
      const id = randomUUID();
      this.#archivePublication(bookId, publication);
      this.#db.prepare("UPDATE book_cast_revisions SET id = ?, updated_at = ? WHERE book_id = ? AND state = 'published'")
        .run(id, new Date().toISOString(), bookId);
      this.#carryRequirements(bookId, publication.id, id, publication.assignments_json);
      this.#db.prepare('UPDATE automatic_cast_progress SET publication_id=? WHERE book_id=? AND publication_id=?')
        .run(id, bookId, publication.id);
      if (this.#onPublish) {
        const next = publicationToken(bookId, { ...publication, id });
        try {
          if (selection.character_id !== undefined) this.#regenerationReview = this.#readRegenerationReview(next);
          this.#onPublish(next, selection, publicationToken(bookId, publication));
        } finally {
          this.#regenerationReview = undefined;
        }
      }
      return this.#admin(bookId);
    });
  }

  /** Current compatible publication for server-side storage and migration. */
  publishedToken(bookId: string): BookCastPublication | null {
    return this.#snapshot(() => {
      const identity = getBookContentIdentity(this.#db, bookId);
      const publication = this.#row(bookId, 'published');
      return identity && publication && !staleReason(identity, this.#ai.getCastAnalysis(bookId), publication)
        ? publicationToken(bookId, publication) : null;
    });
  }

  /** Internal targets only. Reader projections must intersect with the public catalog. */
  readerAssignments(bookId: string): BookCastAssignment[] {
    return this.#snapshot(() => {
      const publication = this.#row(bookId, 'published');
      return publication && this.publishedToken(bookId) ? readAssignments(publication) : [];
    });
  }

  /** Capture a revision for matching a batch of ranges in the same operation. */
  regenerationMatcher(token: BookCastPublication): (range: BookCastRegenerationRange) => (string | null)[] {
    const context = this.#regenerationReview;
    const { review, voiced, chapterIds } = context && context.token.book_id === token.book_id
      && context.token.content_version === token.content_version && context.token.cast_revision_id === token.cast_revision_id
      && context.token.analysis_revision_id === token.analysis_revision_id
      ? context : this.#snapshot(() => this.#readRegenerationReview(token));
    return ({ chapter_ordinal, source = 'text', start, end }) => {
      const chapterId = chapterIds.get(chapter_ordinal);
      if (!chapterId) throw new BookCastError('chapter_not_found', 404);
      if (source === 'heading') return [null];
      const roles = new Set<string | null>();
      for (const { character_id } of splitDialogue(review.dialogueByChapter.get(chapterId) ?? [], start, end)) {
        roles.add(character_id);
        if (character_id !== null && !voiced.has(character_id)) roles.add(null);
      }
      return [...roles];
    };
  }

  /** Match analysis roles without relying on the voice metadata of an existing recording. */
  matchesRegeneration(anchor: BookCastRegenerationAnchor, characterId: string | null): boolean {
    return this.regenerationMatcher(anchor)(anchor).includes(characterId);
  }

  #readRegenerationReview(token: BookCastPublication): RegenerationReview {
    const { book_id } = token;
    const identity = this.#identity(book_id);
    this.#checkContent(identity, token.content_version);
    const { publication, analysis } = this.#currentPublication(book_id, identity, token.cast_revision_id);
    if (analysis.id !== token.analysis_revision_id) throw new BookCastError('analysis_changed');
    const chapters = this.#db.prepare('SELECT id, ordinal FROM chapters WHERE book_id = ?').all(book_id) as
      Array<{ id: string; ordinal: number }>;
    return {
      token, review: this.#effectiveReview(book_id, analysis), chapterIds: new Map(chapters.map(({ id, ordinal }) => [ordinal, id])),
      voiced: new Set(readAssignments(publication)
        .filter(({ voice_id }) => voice_id !== null && voice_id !== publication.narration_voice_id)
        .map(({ character_id }) => character_id)),
    };
  }

  getPlayback(user: User, bookId: string): BookCastAvailability {
    return this.#snapshot(() => {
      const identity = this.#readableIdentity(user, bookId);
      const publication = this.#row(bookId, 'published');
      const analysis = this.#ai.getCastAnalysis(bookId);
      return this.#availability(bookId, identity, analysis, publication);
    });
  }

  /** Pass the resolved token back here immediately before each outbound synthesis attempt. */
  assertCurrent(user: User, bookId: string, token: BookCastToken): void {
    if (!isId(token.cast_revision_id)) throw new BookCastError('invalid_anchor', 400);
    this.#snapshot(() => this.#playback(user, bookId, token));
  }

  planChapter(user: User, bookId: string, input: BookCastRange): BookCastPlan {
    return toPlan(this.#snapshot(() => this.#resolve(bookId, input, this.#playback(user, bookId, input))));
  }

  resolveSegment(user: User, bookId: string, input: BookCastSegmentRequest): BookCastResolution {
    if (!isId(input.cast_revision_id)) throw new BookCastError('invalid_anchor', 400);
    return this.#snapshot(() => this.#resolve(bookId, input, this.#playback(user, bookId, input)));
  }

  /** A valid plan without a revision can open a chapter against the current publication. */
  planReaderChapter(user: User, bookId: string, input: BookCastRange, playbackId?: string): BookCastPlan {
    if (playbackId === undefined) {
      return this.#snapshot(() => {
        const identity = this.#readableIdentity(user, bookId);
        this.#checkContent(identity, input.content_version);
        if (input.cast_revision_id !== undefined && !isId(input.cast_revision_id)) {
          throw new BookCastError('invalid_anchor', 400);
        }
        return toPlan(this.#resolve(bookId, input, this.#currentPublication(bookId, identity, input.cast_revision_id)));
      });
    }
    const ordinal = input.chapter_ordinal;
    const id = readerPlaybackId(playbackId, ordinal);
    if (input.cast_revision_id !== undefined) {
      return toPlan(this.resolveReaderSegment(user, bookId, { ...input, cast_revision_id: input.cast_revision_id }, id));
    }
    return atomic(this.#db, () => {
      const now = this.#now();
      const current = this.#readerPublication(user, bookId, input, id, ordinal, now);
      const { publication, analysis, lease } = current;
      const plan = toPlan(this.#resolve(bookId, input, current, {
        planId: lease && this.#readerPlan(bookId, user.id, id, ordinal, publication.id),
      }));
      if (!lease) {
        this.#db.prepare(`INSERT INTO book_cast_reader_leases
          (book_id, user_id, playback_id, chapter_ordinal, cast_revision_id, content_hash, content_version,
           analysis_revision_id, narration_only, expires_at, state)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'playing')
          ON CONFLICT(book_id, user_id, playback_id) DO UPDATE SET chapter_ordinal = excluded.chapter_ordinal,
            cast_revision_id = excluded.cast_revision_id, content_hash = excluded.content_hash,
            content_version = excluded.content_version, analysis_revision_id = excluded.analysis_revision_id,
            narration_only = excluded.narration_only, expires_at = excluded.expires_at, state = excluded.state`)
          .run(bookId, user.id, id, ordinal, publication.id, publication.content_hash, publication.content_version,
            analysis.id, Number(!plan.cacheable), now + READER_ACTIVE_MS);
        this.#sweepReaderLeases(now);
      }
      return plan;
    });
  }

  resolveReaderSegment(user: User, bookId: string, input: BookCastSegmentRequest, playbackId: string): BookCastResolution {
    if (!isId(input.cast_revision_id)) throw new BookCastError('invalid_anchor', 400);
    const id = readerPlaybackId(playbackId, input.chapter_ordinal);
    return this.#snapshot(() => this.#resolve(bookId, input,
      this.#readerPublication(user, bookId, input, id, input.chapter_ordinal, this.#now()), {
        planId: this.#readerPlan(bookId, user.id, id, input.chapter_ordinal, input.cast_revision_id),
      }));
  }

  #readerPlan(bookId: string, userId: string, playbackId: string, ordinal: number, castId: string) {
    if (!this.#plans) return;
    return this.#db.prepare(`SELECT plan_id FROM tts_plan_sessions WHERE book_id=? AND user_id=? AND playback_id=?
      AND mode='cast' AND chapter_ordinal=? AND cast_revision_id=? AND expires>?`)
      .get(bookId, userId, playbackId, ordinal, castId, this.#now())?.plan_id as string | undefined;
  }

  /** The media lease namespace cannot be supplied through the UUID-only clip protocol. */
  checkMediaLease(user: User, bookId: string, token: BookCastToken, leaseId: string, ordinal: number) {
    if (!leaseId.startsWith('media:')) throw new BookCastError('invalid_anchor', 400);
    // Reading WAV blocks only needs the analysis revision. Avoid materializing every chapter ID
    // in a large book thousands of times. Re-evaluate the current revision on every check.
    if (this.#ai.getCastAnalysisId) {
      const identity = this.#readableIdentity(user, bookId);
      this.#checkContent(identity, token.content_version);
      const analysisId = this.#ai.getCastAnalysisId(bookId);
      const now = this.#now();
      const valid = this.#db.prepare(`SELECT 1 FROM book_cast_reader_leases l JOIN book_cast_revisions r
        ON r.book_id=l.book_id AND r.state='published' AND r.analysis_revision_id=l.analysis_revision_id
        AND r.content_hash=l.content_hash AND r.content_version=l.content_version
        WHERE l.book_id=? AND l.user_id=? AND l.playback_id=? AND l.chapter_ordinal=? AND l.cast_revision_id=?
          AND l.expires_at>? AND l.state<>'completed' AND l.content_hash=? AND l.content_version=? AND l.analysis_revision_id=?
          AND (r.id=l.cast_revision_id OR EXISTS (SELECT 1 FROM book_cast_archive a WHERE a.book_id=l.book_id
            AND a.id=l.cast_revision_id AND a.content_hash=l.content_hash AND a.content_version=l.content_version
            AND a.analysis_revision_id=l.analysis_revision_id))`)
        .get(bookId, user.id, leaseId, ordinal, token.cast_revision_id, now, identity.content_hash, identity.content_version, analysisId);
      if (valid) return;
    }
    const { lease } = this.#readerPublication(user, bookId, token, leaseId, ordinal, this.#now());
    if (!lease) throw new BookCastError('cast_changed');
  }

  /** Reader authorization fence for cache access and each outbound synthesis attempt. */
  assertReaderCurrent(user: User, bookId: string, token: BookCastToken, playbackId: string, ordinal: number): void {
    if (!isId(token.cast_revision_id)) throw new BookCastError('invalid_anchor', 400);
    const id = readerPlaybackId(playbackId, ordinal);
    this.#snapshot(() => this.#readerPublication(user, bookId, token, id, ordinal, this.#now()));
  }

  readerActivity(user: User, bookId: string, token: BookCastToken, playbackId: string, ordinal: number,
    state: BookCastReaderActivity): void {
    if (!isId(token.cast_revision_id)
      || (state !== 'playing' && state !== 'paused' && state !== 'completed' && state !== 'ended')) {
      throw new BookCastError('invalid_anchor', 400);
    }
    const id = readerPlaybackId(playbackId, ordinal);
    atomic(this.#db, () => {
      const now = this.#now();
      const { lease } = this.#readerPublication(user, bookId, token, id, ordinal, now);
      if (!lease) {
        if (!getChapter(this.#db, bookId, ordinal)) throw new BookCastError('chapter_not_found', 404);
        return;
      }
      const nextState = state === 'ended' ? 'completed' : state;
      const expires = nextState === 'playing' ? now + READER_ACTIVE_MS
        : nextState === 'paused' && lease.state !== 'paused' ? now + READER_PAUSE_MS : lease.expires_at;
      this.#db.prepare(`UPDATE book_cast_reader_leases SET state = ?, expires_at = ?
        WHERE book_id = ? AND user_id = ? AND playback_id = ?`).run(nextState, expires, bookId, user.id, id);
      if (nextState === 'completed') this.#sweepReaderLeases(now);
    });
  }

  /** Remove expired leases and archives without an active reader. */
  pruneReaderLeases(): void {
    withImmediateTransaction(this.#db, () => this.#sweepReaderLeases(this.#now()));
  }

  /** Shared generation can be scheduled by a current administrator before a book is listed. */
  getSharedPlayback(user: User, bookId: string): BookCastSharedToken {
    return this.#snapshot(() => {
      const identity = this.#sharedIdentity(user, bookId);
      const { publication, analysis } = this.#currentPublication(bookId, identity);
      return { content_version: identity.content_version, cast_revision_id: publication.id, analysis_revision_id: analysis.id };
    });
  }

  getSharedChapterResults(user: User, bookId: string, token: BookCastSharedToken): BookCastChapterResult[] {
    return this.#snapshot(() => {
      const { analysis } = this.#sharedPublication(user, bookId, token);
      return this.#chapterResults(bookId, this.#reviewOf(analysis), null);
    });
  }

  /** Authorization and revision fence for shared audio reads and writes. */
  assertSharedCurrent(user: User, bookId: string,
    token: BookCastToken & Partial<BookCastSharedToken> & { chapter_ordinal?: number }): void {
    this.#snapshot(() => {
      const { analysis } = this.#sharedPublication(user, bookId, token);
      if (token.chapter_ordinal === undefined) return;
      const chapter = this.#db.prepare('SELECT id FROM chapters WHERE book_id = ? AND ordinal = ?')
        .get(bookId, token.chapter_ordinal);
      if (!chapter) throw new BookCastError('chapter_not_found', 404);
      const blocked = chapterBlock(this.#reviewOf(analysis), String(chapter.id));
      if (blocked) throw new BookCastError(blocked);
    });
  }

  planSharedChapter(user: User, bookId: string, input: BookCastSharedSegmentRequest): BookCastPlan {
    return toPlan(this.resolveSharedSegment(user, bookId, input));
  }

  /** Server-only resolution. Every new provider attempt still needs live routing checks. */
  resolveSharedSegment(user: User, bookId: string, input: BookCastSharedSegmentRequest): BookCastResolution {
    return this.#snapshot(() => {
      const publication = this.#sharedPublication(user, bookId, input);
      if (input.plan_revision_id === undefined && input.manifest_id === undefined)
        return this.#resolve(bookId, input, publication, { shared: true });
      if (!this.#plans || !input.plan_revision_id || !input.manifest_id) throw new BookCastError('invalid_anchor',400);
      const {plan,manifest} = this.#plans.pinned(bookId,input.chapter_ordinal,input.plan_revision_id,input.manifest_id,input.cast_revision_id);
      if (!manifest || !['active','staging'].includes(manifest.state) || manifest.format !== input.format ||
          plan.analysis_revision_id !== publication.analysis.id) throw new BookCastError('cast_changed');
      const result = this.#resolve(bookId, input, publication, { shared: true, planId: plan.id });
      const target = plan.parts.find(p=>p.source===result.source && p.start===input.start && p.end===input.end);
      const part = result.parts[0];
      if (!target || result.parts.length !== 1 || result.next_offset !== null || !part || target.character_id !== part.character_id) {
        throw new BookCastError('invalid_anchor',400);
      }
      this.applyManifestCast(manifest.id, result);
      part.reading = { start: target.start, marks: target.pronunciations,
        ...(target.expression && { expression: target.expression }),
        ...(target.softenExclamations && { softenExclamations: target.softenExclamations }) };
      return result;
    });
  }

  manifestCast(id: string) {
    const row = this.#db.prepare('SELECT * FROM tts_manifest_cast WHERE manifest_id=?').get(id);
    if (row) return { narration_voice_id: String(row.narration_voice_id),
      assignments: JSON.parse(String(row.assignments_json)) as BookCastAssignment[] };
  }

  copyManifestCast(from: string, to: string, override?: { character_id: string | null; voice_id: string }) {
    const local = this.manifestCast(from);
    if (!local) return;
    if (override) {
      if (override.character_id === null) local.narration_voice_id = override.voice_id;
      else {
        const assignment = local.assignments.find(a => a.character_id === override.character_id);
        if (assignment) assignment.voice_id = override.voice_id;
        else local.assignments.push({ character_id: override.character_id, voice_id: override.voice_id });
      }
    }
    this.#db.prepare('INSERT INTO tts_manifest_cast VALUES(?,?,?)')
      .run(to, local.narration_voice_id, JSON.stringify(local.assignments));
    this.#db.prepare(`INSERT INTO automatic_cast_requirements
      SELECT book_id, ?, character_id, target_id, tags_json, language, free_only FROM automatic_cast_requirements
      WHERE publication_id=? AND (character_id IS NOT ? OR target_id=?)`)
      .run(to, from, override?.character_id ?? null, override?.voice_id ?? null);
  }

  // Both callers have already resolved and authorized the exact playback or job manifest.
  applyManifestCast(id: string, result: BookCastResolution) {
    const local = this.manifestCast(id);
    if (!local) return;
    result.requirementId = id;
    result.narration_voice_id = local.narration_voice_id;
    for (const part of result.parts) {
      part.voice_id = local.assignments.find(a => a.character_id === part.character_id)?.voice_id ?? local.narration_voice_id;
    }
  }

  #resolve(bookId: string, input: BookCastRange, { publication, analysis, limits, lease }: Publication & {
    limits?: Playback['limits']; lease?: ReaderLease;
  }, { shared = false, planId }: { shared?: boolean; planId?: string } = {}): BookCastResolution {
    const { chapter_ordinal, source = 'text', start, end } = input;
    if (!Number.isSafeInteger(chapter_ordinal) || chapter_ordinal < 1 || (source !== 'text' && source !== 'heading')) {
      throw new BookCastError('invalid_anchor', 400);
    }
    const chapter = getChapter(this.#db, bookId, chapter_ordinal);
    if (!chapter) throw new BookCastError('chapter_not_found', 404);
    const text = source === 'heading' ? chapter.title : chapter.text;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start
      || end > text.length || splitsSurrogate(text, start) || splitsSurrogate(text, end)) {
      throw new BookCastError('invalid_anchor', 400);
    }

    let windowEnd = Math.min(end, start + MAX_WINDOW_UTF16);
    if (splitsSurrogate(text, windowEnd)) windowEnd--;
    const assignments = new Map(readAssignments(publication).map(({ character_id, voice_id }) => [character_id, voice_id]));
    const review = this.#reviewOf(analysis);
    const blocked = chapterBlock(review, chapter.id);
    if (shared && blocked) throw new BookCastError(blocked);
    const cacheable = !lease?.narration_only && blocked === null;
    // A session opened before a correction may still point to the original, unrevised plan.
    // Never fall through from that plan to the new chapter head.
    if (!planId && this.#plans && cacheable && source === 'text') {
      const b = this.#plans.base(bookId, chapter_ordinal);
      planId = this.#plans.active(b, publication.id)?.plan_id ?? this.#plans.head(b)?.plan_id;
    }
    const dialogue = !cacheable || source === 'heading' ? []
      : (planId ? this.#plans?.revisionDialogue(planId, analysis.id) : undefined) ?? review.dialogueByChapter.get(chapter.id) ?? [];
    const { narration_voice_id, fallback } = publication;
    const narratorLimit = fallback === 'sentence' && limits ? limits.get(narration_voice_id)! : Infinity;
    const parts: BookCastResolution['parts'] = [];
    for (const span of splitDialogue(dialogue, start, windowEnd)) {
      const voiceId = (span.character_id === null ? null : assignments.get(span.character_id)) ?? narration_voice_id;
      const limit = limits ? Math.min(limits.get(voiceId)!, narratorLimit) : SHARED_MAX_TEXT_CODEPOINTS;
      for (const bounds of splitCodepoints(text, span, limit)) {
        parts.push({ ...bounds, character_id: span.character_id, voice_id: voiceId, text: text.slice(bounds.start, bounds.end) });
        if (parts.length === MAX_PARTS) break;
      }
      if (parts.length === MAX_PARTS) break;
    }
    const resolvedEnd = parts.at(-1)!.end;
    return {
      book_id: bookId, content_version: publication.content_version, cast_revision_id: publication.id,
      chapter_ordinal, source, fallback, cacheable, narration_voice_id, parts, next_offset: resolvedEnd < end ? resolvedEnd : null,
    };
  }

  #playback(user: User, bookId: string, token: BookCastRange | BookCastToken): Playback {
    const identity = this.#readableIdentity(user, bookId);
    this.#checkContent(identity, token.content_version);
    if (token.cast_revision_id !== undefined && !isId(token.cast_revision_id)) throw new BookCastError('invalid_anchor', 400);
    const { publication, analysis } = this.#currentPublication(bookId, identity, token.cast_revision_id);
    const limits = this.#targetLimits(bookId, publication);
    if (!limits) throw new BookCastError('voice_unavailable');
    return { publication, analysis, limits };
  }

  #readerPublication(user: User, bookId: string, token: Pick<BookCastRange, 'content_version' | 'cast_revision_id'>,
    playbackId: string, ordinal: number, now: number): Publication & { lease?: ReaderLease } {
    const identity = this.#readableIdentity(user, bookId);
    this.#checkContent(identity, token.content_version);
    const current = this.#currentPublication(bookId, identity);
    const lease = this.#db.prepare(`SELECT * FROM book_cast_reader_leases
      WHERE book_id = ? AND user_id = ? AND playback_id = ?`).get(bookId, user.id, playbackId) as ReaderLease | undefined;
    const revisionId = token.cast_revision_id;
    if (!lease) {
      // Legacy readers can play the current revision without a plan binding.
      if (revisionId !== undefined && revisionId !== current.publication.id) throw new BookCastError('cast_changed');
      return current;
    }
    const matchesChapter = lease.chapter_ordinal === ordinal;
    const contentMatches = lease.content_hash === identity.content_hash && lease.content_version === identity.content_version;
    const analysisMatches = lease.analysis_revision_id === current.analysis.id;
    const active = lease.expires_at > now && lease.state !== 'completed';
    if (revisionId === undefined) {
      if (!matchesChapter || !contentMatches || !analysisMatches) return current;
      if (!active) {
        // Replaying this revision of the same chapter requires a fresh UUID.
        if (lease.cast_revision_id === current.publication.id) throw new BookCastError('cast_changed');
        return current;
      }
    } else {
      if (!matchesChapter || revisionId !== lease.cast_revision_id || !active) throw new BookCastError('cast_changed');
      if (!contentMatches) throw new BookCastError('content_changed');
      if (!analysisMatches) throw new BookCastError('analysis_changed');
    }
    if (lease.cast_revision_id === current.publication.id) return { ...current, lease };
    const archived = this.#db.prepare('SELECT * FROM book_cast_archive WHERE book_id = ? AND id = ?')
      .get(bookId, lease.cast_revision_id) as CastRevision | undefined;
    if (!archived) throw new BookCastError('cast_changed');
    const stale = staleReason(identity, current.analysis, archived);
    if (stale) throw new BookCastError(stale);
    return { publication: archived, analysis: current.analysis, lease };
  }

  #sweepReaderLeases(now: number): void {
    this.#db.prepare('DELETE FROM book_cast_reader_leases WHERE expires_at <= ?').run(now);
    this.#db.exec(`DELETE FROM book_cast_archive AS archive WHERE NOT EXISTS (
      SELECT 1 FROM book_cast_reader_leases AS lease WHERE lease.book_id = archive.book_id
        AND lease.cast_revision_id = archive.id AND lease.state <> 'completed'
    )`);
  }

  #sharedPublication(user: User, bookId: string, token: BookCastRange | BookCastToken) {
    const identity = this.#sharedIdentity(user, bookId);
    this.#checkContent(identity, token.content_version);
    if (!isId(token.cast_revision_id)) throw new BookCastError('invalid_anchor', 400);
    const current = this.#currentPublication(bookId, identity, token.cast_revision_id);
    if ('analysis_revision_id' in token && token.analysis_revision_id !== undefined && token.analysis_revision_id !== current.analysis.id) {
      throw new BookCastError('analysis_changed');
    }
    return current;
  }

  #currentPublication(bookId: string, identity: BookContentIdentity, castRevisionId?: string) {
    const publication = this.#row(bookId, 'published');
    const analysis = this.#ai.getCastAnalysis(bookId);
    const reason = publicationReason(identity, analysis, publication);
    if (reason) throw new BookCastError(reason);
    if (castRevisionId !== undefined && castRevisionId !== publication!.id) throw new BookCastError('cast_changed');
    return { publication: publication!, analysis: analysis! };
  }

  #publish(bookId: string, id: string, identity: BookContentIdentity, analysis: CastAnalysis | null): void {
    const published = this.#row(bookId, 'published');
    const draft = published?.id === id ? published : this.#row(bookId, 'draft');
    if (!draft || draft.id !== id) throw new BookCastError('draft_changed');
    const stale = staleReason(identity, analysis, draft);
    if (stale) throw new BookCastError(stale);
    if (draft.state === 'published') {
      if (!this.#targetLimits(bookId, draft)) throw new BookCastError('voice_unavailable');
      return;
    }
    const previous = published && !staleReason(identity, analysis, published) ? published : undefined;
    this.#db.prepare("DELETE FROM book_cast_revisions WHERE id = ?").run(draft.id);
    this.#replacePublication(bookId, { ...draft, updated_at: new Date().toISOString() }, previous);
  }

  #replacePublication(bookId: string, next: CastRevision, previous?: CastRevision): void {
    if (!this.#targetLimits(bookId, next)) throw new BookCastError('voice_unavailable');
    this.#archivePublication(bookId, previous);
    this.#writeRevision(bookId, 'published', next);
    if (previous) this.#carryRequirements(bookId, previous.id, next.id, next.assignments_json);
    this.#onPublish?.(publicationToken(bookId, next), undefined, previous && publicationToken(bookId, previous));
  }

  #carryRequirements(bookId: string, previous: string, next: string, assignments: string) {
    if (previous === next) return;
    this.#db.prepare(`INSERT INTO automatic_cast_requirements
      SELECT r.book_id, ?, r.character_id, r.target_id, r.tags_json, r.language, r.free_only
      FROM json_each(?) j JOIN automatic_cast_requirements r
        ON r.publication_id=? AND r.character_id=j.value->>'character_id' AND r.target_id=j.value->>'voice_id'
      WHERE r.book_id=?`).run(next, assignments, previous, bookId);
    this.#db.prepare(`DELETE FROM automatic_cast_requirements WHERE book_id=? AND publication_id<>?
      AND publication_id NOT IN (SELECT id FROM book_cast_archive WHERE book_id=?)
      ${this.#plans ? "AND publication_id NOT IN (SELECT manifest_id FROM tts_manifest_cast)" : ""}`).run(bookId,next,bookId);
  }

  #writeRevision(bookId: string, state: CastRow['state'], revision: CastRevision): void {
    this.#db.prepare(`INSERT INTO book_cast_revisions
      (book_id, state, id, content_hash, content_version, analysis_revision_id, narration_voice_id,
       assignments_json, fallback, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (book_id, state) DO UPDATE SET id = excluded.id, content_hash = excluded.content_hash,
        content_version = excluded.content_version, analysis_revision_id = excluded.analysis_revision_id,
        narration_voice_id = excluded.narration_voice_id, assignments_json = excluded.assignments_json,
        fallback = excluded.fallback, updated_at = excluded.updated_at`)
      .run(bookId, state, revision.id, revision.content_hash, revision.content_version, revision.analysis_revision_id,
        revision.narration_voice_id, revision.assignments_json, revision.fallback, revision.updated_at);
  }

  #archivePublication(bookId: string, published?: CastRevision): void {
    this.#sweepReaderLeases(this.#now());
    if (!published) return;
    this.#db.prepare(`INSERT INTO book_cast_archive
      (book_id, id, content_hash, content_version, analysis_revision_id, narration_voice_id, assignments_json, fallback, updated_at)
      SELECT book_id, id, content_hash, content_version, analysis_revision_id, narration_voice_id, assignments_json, fallback,
        updated_at FROM book_cast_revisions WHERE id = ? AND EXISTS (
        SELECT 1 FROM book_cast_reader_leases WHERE book_id = ? AND cast_revision_id = ? AND state <> 'completed'
      )`).run(published.id, bookId, published.id);
  }

  #admin(bookId: string): BookCastAdminDto {
    const identity = this.#identity(bookId);
    const analysis = this.#ai.getCastAnalysis(bookId);
    const published = this.#row(bookId, 'published');
    const draft = this.#row(bookId, 'draft');
    const review = analysis && this.#reviewOf(analysis);
    const characters = review ? structuredClone(review.characters) : [];
    const availability = this.#availability(bookId, identity, analysis, published);
    const chapter_results = this.#chapterResults(bookId, review, availability.reason);
    const eligible = this.#voices.publicVoices().filter(({ kind }) => kind === 'voice');
    const groups = this.#voices.listGroups().filter(({ enabled }) => enabled)
      .map((group) => ({ ...group, kind: 'group' as const, provider: 'group' }));
    const voice_options = [...eligible, ...groups].filter(({ id }) => this.#targetLimit(bookId, id) !== null)
      .map(({ id, label, kind, language, gender, provider }) => ({ id, label, kind, language, gender, provider }));
    return {
      ...availability, characters, voice_options, chapter_results,
      ...(analysis?.roleSource && { role_source: analysis.roleSource }),
      analyzed_chapters: chapter_results.filter(({ analysis_ready }) => analysis_ready).map(({ chapter_ordinal }) => chapter_ordinal),
      ...(published && { published: revisionDto(identity, analysis, published) }),
      ...(draft && { draft: revisionDto(identity, analysis, draft) }),
    };
  }

  #availability(bookId: string, identity: BookContentIdentity, analysis: CastAnalysis | null,
    publication: CastRow | undefined): BookCastAvailability {
    let reason = publicationReason(identity, analysis, publication);
    if (!reason && !this.#targetLimits(bookId, publication!)) reason = 'voice_unavailable';
    return {
      book_id: bookId, content_version: identity.content_version, analysis_revision_id: analysis?.id ?? null,
      cast_revision_id: reason === null ? publication!.id : null, ready: reason === null, reason,
    };
  }

  #targetLimits(bookId: string, publication: CastRevision): Map<string, number> | null {
    const voiceIds = [publication.narration_voice_id, ...readAssignments(publication).flatMap(({ voice_id }) => voice_id ?? [])];
    const limits = new Map<string, number>();
    for (const id of new Set(voiceIds)) {
      const limit = this.#targetLimit(bookId, id);
      if (limit === null) return null;
      limits.set(id, limit);
    }
    return limits;
  }

  #assignable(id: string): boolean {
    const voice = this.#voices.getRoutingVoice(id);
    if (voice) return voice.enabled && voice.visibility === 'standalone';
    return this.#voices.getRoutingGroup(id)?.enabled === true;
  }

  #targetLimit(bookId: string, id: string): number | null {
    if (!this.#assignable(id)) return null;
    // The visibility check above admits hidden groups and limits direct bindings to public voices.
    const target = this.#voices.resolveTarget(id, { admin: true });
    let limit = Infinity;
    for (const candidate of target?.candidates ?? []) {
      if (this.#voices.canSendBook(bookId, candidate.account.id)) {
        limit = Math.min(limit, candidate.maxTextCodepoints);
      }
    }
    return Number.isFinite(limit) ? limit : null;
  }

  #row(bookId: string, state: CastRow['state']): CastRow | undefined {
    return this.#db.prepare('SELECT * FROM book_cast_revisions WHERE book_id = ? AND state = ?')
      .get(bookId, state) as CastRow | undefined;
  }

  #identity(bookId: string): BookContentIdentity {
    const identity = getBookContentIdentity(this.#db, bookId);
    if (!identity) throw new BookCastError('book_not_found', 404);
    return identity;
  }

  #readableIdentity(user: User, bookId: string): BookContentIdentity {
    const book = readableBook(this.#db, user, bookId);
    if (!book) throw new BookCastError('book_not_found', 404);
    return { content_hash: book.contentHash, content_version: book.contentVersion ?? 1 };
  }

  #sharedIdentity(user: User, bookId: string): BookContentIdentity {
    const current = user.role === 'admin' ? findUserById(this.#db, user.id) : null;
    return current?.role === 'admin' && !current.disabled ? this.#identity(bookId) : this.#readableIdentity(user, bookId);
  }

  #checkContent(identity: BookContentIdentity, expected: number): void {
    if (!Number.isSafeInteger(expected) || expected < 1) throw new BookCastError('invalid_cast', 400);
    if (identity.content_version !== expected) throw new BookCastError('content_changed');
  }

  #chapterResults(bookId: string, review: CastReview | null, unavailable: BookCastUnavailable | null): BookCastChapterResult[] {
    const chapters = this.#db.prepare('SELECT id, ordinal FROM chapters WHERE book_id = ? ORDER BY ordinal')
      .all(bookId) as Array<{ id: string; ordinal: number }>;
    return chapters.map(({ id, ordinal }) => {
      const analysis_ready = review?.completed.has(id) ?? false;
      const reason = (review && chapterBlock(review, id)) || unavailable;
      return { chapter_ordinal: ordinal, analysis_ready, ready: reason === null, reason };
    });
  }

  chapterDialogue(bookId: string, chapterId: string, planId?: string) {
    const analysis = this.#ai.getCastAnalysis(bookId);
    if (!analysis || !analysis.completedChapterIds.includes(chapterId)) throw new BookCastError('chapter_analysis_pending');
    return (planId ? this.#plans?.revisionDialogue(planId, analysis.id) : undefined)
      ?? this.#reviewOf(analysis).dialogueByChapter.get(chapterId) ?? [];
  }

  #effectiveReview(bookId: string, analysis: CastAnalysis) {
    const base = this.#reviewOf(analysis);
    if (!this.#plans) return base;
    const rows = this.#db.prepare(`SELECT c.id,r.dialogue_json FROM tts_plan_heads h
      JOIN tts_plan_chapter_revisions p ON p.plan_id=h.plan_id JOIN tts_chapter_revisions r ON r.id=p.revision_id
      JOIN books b ON b.id=h.book_id AND b.content_version=h.content_version AND b.content_hash=h.content_hash
      JOIN chapters c ON c.book_id=b.id AND c.ordinal=h.chapter_ordinal AND c.content_hash=r.chapter_hash
      WHERE h.book_id=? AND r.analysis_id=? AND NOT EXISTS (
        SELECT 1 FROM tts_superseded_chapter_revisions s WHERE s.revision_id=r.id)`).all(bookId, analysis.id);
    if (!rows.length) return base;
    const dialogueByChapter = new Map(base.dialogueByChapter);
    for (const row of rows) dialogueByChapter.set(String(row.id), JSON.parse(String(row.dialogue_json)));
    return { ...base, dialogueByChapter };
  }

  #reviewOf(analysis: CastAnalysis) {
    const completed = new Set(analysis.completedChapterIds);
    const cached = this.#review;
    const roleRevision = analysis.roleSource?.baseRevisionId;
    if (cached?.id === analysis.id && cached.generation === analysis.generation && cached.roleRevision === roleRevision && completed.size === cached.completed.size
      && [...completed].every((id) => cached.completed.has(id))) return cached;
    const revision = analysis.read();
    const characters = revision.characters.map((character) => ({
      ...character, evidence: character.evidence.filter(({ chapterId }) => completed.has(chapterId)),
    }));
    const dialogueByChapter = new Map<string, AiDialogue[]>();
    for (const line of revision.dialogue) {
      if (!completed.has(line.chapterId)) continue;
      let lines = dialogueByChapter.get(line.chapterId);
      if (!lines) dialogueByChapter.set(line.chapterId, lines = []);
      lines.push(line);
    }
    return this.#review = { id: analysis.id, generation: analysis.generation, roleRevision, completed, characters, dialogueByChapter };
  }

  #snapshot<T>(work: () => T): T {
    if (this.#db.isTransaction) return work();
    this.#db.exec('BEGIN');
    try {
      const result = work();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 200 && value.trim() === value;
}

function readerPlaybackId(value: unknown, ordinal: number): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)
    || !Number.isSafeInteger(ordinal) || ordinal < 1) throw new BookCastError('invalid_anchor', 400);
  return value.toLowerCase();
}

function chapterBlock(review: CastReview, chapterId: string) {
  return review.completed.has(chapterId) ? null : 'chapter_analysis_pending';
}

function publicationToken(book_id: string, { content_version, id, analysis_revision_id }: CastRevision): BookCastPublication {
  return { book_id, content_version, cast_revision_id: id, analysis_revision_id };
}

function toPlan({ narration_voice_id, requirementId, parts, ...plan }: BookCastResolution): BookCastPlan {
  return { ...plan, parts: parts.map(({ start, end, character_id }) => ({ start, end, character_id })) };
}

function record(value: unknown, fields: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some((key) => !fields.includes(key))) {
    throw new BookCastError('invalid_cast', 400);
  }
  return value as Record<string, unknown>;
}

function parseRegenerationScope(value: unknown): BookCastRegenerationScope {
  const { start, end, character_id } = record(value, ['start', 'end', 'character_id']);
  if (typeof start !== 'number' || typeof end !== 'number' || !Number.isSafeInteger(start) || !Number.isSafeInteger(end)
    || start < 1 || end < start || (character_id !== undefined && character_id !== null && !isId(character_id))) {
    throw new BookCastError('invalid_cast', 400);
  }
  return { start, end, ...(character_id !== undefined && { character_id }) };
}

function parseBinding(value: unknown): BookCastBindingInput {
  const { content_version, analysis_revision_id, expected_revision_id, character_id, voice_id } = record(value,
    ['content_version', 'analysis_revision_id', 'expected_revision_id', 'character_id', 'voice_id']);
  if (typeof content_version !== 'number' || !Number.isSafeInteger(content_version) || content_version < 1
    || !isId(analysis_revision_id) || (expected_revision_id !== null && !isId(expected_revision_id))
    || (character_id !== null && !isId(character_id)) || (!isId(voice_id) && !(voice_id === null && character_id !== null))) {
    throw new BookCastError('invalid_cast', 400);
  }
  return { content_version, analysis_revision_id, expected_revision_id, character_id, voice_id };
}

function applyBinding(base: CastRevision | undefined, identity: BookContentIdentity,
  { analysis_revision_id, character_id, voice_id }: BookCastBindingInput): CastRevision {
  const assignments = base ? readAssignments(base) : [];
  if (character_id !== null) {
    const assignment = assignments.find((row) => row.character_id === character_id);
    if (assignment) assignment.voice_id = voice_id;
    else assignments.push({ character_id, voice_id });
  }
  return {
    ...identity, analysis_revision_id, id: randomUUID(), updated_at: new Date().toISOString(),
    narration_voice_id: character_id === null ? voice_id! : base!.narration_voice_id,
    assignments_json: JSON.stringify(assignments), fallback: base?.fallback ?? 'sentence',
  };
}

function parseDraft(value: unknown): Required<BookCastDraftInput> {
  const input = record(value, ['content_version', 'analysis_revision_id', 'narration_voice_id', 'assignments', 'fallback']);
  const { content_version, analysis_revision_id, narration_voice_id, fallback } = input;
  const rawAssignments = input.assignments === undefined ? [] : input.assignments;
  if (typeof content_version !== 'number' || !Number.isSafeInteger(content_version) || content_version < 1
    || !isId(analysis_revision_id) || !isId(narration_voice_id) || (fallback !== 'sentence' && fallback !== 'hold')
    || !Array.isArray(rawAssignments)) throw new BookCastError('invalid_cast', 400);
  const ids = new Set<string>();
  const assignments = rawAssignments.map((value) => {
    const { character_id, voice_id } = record(value, ['character_id', 'voice_id']);
    if (!isId(character_id) || ids.has(character_id) || (voice_id !== null && !isId(voice_id))) {
      throw new BookCastError('invalid_cast', 400);
    }
    ids.add(character_id);
    return { character_id, voice_id };
  });
  return { content_version, analysis_revision_id, narration_voice_id, assignments, fallback };
}

function validateAssignments(draft: Required<BookCastDraftInput>, characters: readonly AiCharacter[],
  hasVoice: (id: string) => boolean): void {
  const characterIds = new Set(characters.map(({ id }) => id));
  if (draft.assignments.some(({ character_id }) => !characterIds.has(character_id))) throw new BookCastError('invalid_character', 400);
  if (!hasVoice(draft.narration_voice_id) || draft.assignments.some(({ voice_id }) => voice_id !== null && !hasVoice(voice_id))) {
    throw new BookCastError('invalid_voice', 400);
  }
}

function readAssignments(row: CastRevision): BookCastAssignment[] {
  return JSON.parse(row.assignments_json) as BookCastAssignment[];
}

function staleReason(identity: BookContentIdentity, analysis: CastAnalysis | null,
  revision: CastRevision): BookCastRevisionDto['stale_reason'] {
  if (revision.content_version !== identity.content_version || revision.content_hash !== identity.content_hash) {
    return 'content_changed';
  }
  return revision.analysis_revision_id === analysis?.id ? null : 'analysis_changed';
}

function publicationReason(identity: BookContentIdentity, analysis: CastAnalysis | null,
  publication: CastRow | undefined): BookCastUnavailable | null {
  if (publication) return staleReason(identity, analysis, publication);
  return analysis ? 'cast_not_published' : 'analysis_not_published';
}

function revisionDto(identity: BookContentIdentity, analysis: CastAnalysis | null, row: CastRow): BookCastRevisionDto {
  const { id, content_version, analysis_revision_id, narration_voice_id, fallback, updated_at } = row;
  return { id, content_version, analysis_revision_id, narration_voice_id, fallback, updated_at,
    assignments: readAssignments(row), stale_reason: staleReason(identity, analysis, row) };
}

const previewSegmenter = new Intl.Segmenter(undefined, { granularity: 'sentence' });

function previewSentence(text: string): string {
  const start = [...text.trim()].slice(0, CAST_PREVIEW_MAX_CHARS).join('');
  return (previewSegmenter.segment(start)[Symbol.iterator]().next().value?.segment ?? start).trim();
}

function splitsSurrogate(text: string, offset: number): boolean {
  const before = text.charCodeAt(offset - 1);
  const after = text.charCodeAt(offset);
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
}

function* splitDialogue(dialogue: AiDialogue[], start: number, end: number): Generator<BookCastPart> {
  type Event = { characterId: string | null; change: 1 | -1 };
  const events = new Map<number, Event[]>([[start, []], [end, []]]);
  function add(offset: number, event: Event) {
    const existing = events.get(offset);
    if (existing) existing.push(event);
    else events.set(offset, [event]);
  }
  for (const { start: from, end: to, characterId } of dialogue) {
    if (from >= end || to <= start) continue;
    add(Math.max(start, from), { characterId, change: 1 });
    add(Math.min(end, to), { characterId, change: -1 });
  }
  const active = new Map<string | null, number>();
  let part: BookCastPart | undefined;
  let cursor = start;
  for (const offset of [...events.keys()].sort((a, b) => a - b)) {
    if (cursor < offset) {
      // Unattributed or conflicting dialogue is read by the narrator.
      const character_id = active.size === 1 ? active.keys().next().value ?? null : null;
      if (part?.character_id === character_id) part.end = offset;
      else {
        if (part) yield part;
        part = { start: cursor, end: offset, character_id };
      }
    }
    for (const { characterId, change } of events.get(offset)!) {
      const count = (active.get(characterId) ?? 0) + change;
      if (count) active.set(characterId, count);
      else active.delete(characterId);
    }
    cursor = offset;
  }
  if (part) yield part;
}

function* splitCodepoints(text: string, { start, end }: BookCastPart, limit: number): Generator<{ start: number; end: number }> {
  let cursor = start;
  let count = 0;
  for (const codepoint of text.slice(start, end)) {
    if (count === limit) {
      yield { start, end: cursor };
      start = cursor;
      count = 0;
    }
    cursor += codepoint.length;
    count++;
  }
  yield { start, end };
}
