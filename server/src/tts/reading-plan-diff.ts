import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Chapter, User } from '../types.ts';
import { getChapter, getBookContentIdentity } from '../db.ts';
import type {
  AudioJobChapter,
  AudioJobDto,
  AudioJobPlanReplacementStart,
  AudioJobPlanReplacementPublication,
  AudioJobs,
} from './audio-jobs.ts';
import { BookCastError, type BookCast, type BookCastAssignment } from './book-cast.ts';
import { ttsModelBilling, type ManagedTtsSettings } from './managed-settings.ts';
import { DEFAULT_FORMAT } from './formats.ts';
import type { ReadingPart } from './reading-plan.ts';
import { prepareSpeech, type Prepared } from './prepare-speech.ts';
import type { SharedAudioRecord } from './shared-audio.ts';
import {
  atomic,
  digest,
  keyOf,
  physical,
  PlanConflict,
  sameBase,
  sourceText,
  type Manifest,
  type Plan,
  type PlanPart,
  type ReadingPlanStore,
} from './reading-plan-store.ts';

type ChapterCast = { narration_voice_id: string; assignments: BookCastAssignment[] };
export type Selection = {
  // Server-side full chapter regeneration only. Never accept voice bindings from a reader.
  chapterCast?: ChapterCast;
  // Internal, single-chapter operation. Never publish unrelated annotation drafts.
  reprocess?: { revisionId?: string; grants?: string };
  start: number;
  end: number;
  purpose: 'migrate' | 'regenerate';
  character_id?: string | null;
  publishedOnly?: boolean;
};
type RecordingTarget = { character_id: string | null; voice_id: string };
type FrozenRange = { ordinal: number; keys: string[] };
type DiffSelection = Omit<Selection, 'start' | 'end'> & { recordings?: RecordingTarget; recordingRanges?: FrozenRange[] };
type UnitEstimate = { unit: string; min: number; max: number; incomplete: boolean };
type Compare = {
  ordinal: number;
  generation: number;
  previous: string | null;
  planId: string;
  before: string;
  beforeParts?: Record<string, string>;
  reuse: number[];
  estimates: Record<string, UnitEstimate>;
  unknown: number;
  missing: number[];
  replace: number[];
  retire: number;
  chars: number;
  skip: number[];
  unresolved: number;
  independent: number[];
  sameVoice?: number;
};
type DiffRow = {
  id: string;
  book_id: string;
  created_by: string;
  status: string;
  job_id: string | null;
  expires_at: number;
  base_json: string;
  target_json: string;
  operations_json: string;
};
type Snapshot = {
  content_version: number;
  content_hash: string;
  analysis_revision_id: string | null;
  cast_revision_id: string | null;
  draft_id: string | null;
  dictionary_revision_id: string | null;
  config: string;
};
const stale = () => new PlanConflict('diff_stale');
const invalid = () => new PlanConflict('invalid_selection', 400);
const identity = (m: Manifest) => ({ manifest_id: m.id, plan_revision_id: m.plan_id, format: m.format });

const speechInput = (part: ReadingPart, text: string) => ({
  text,
  format: DEFAULT_FORMAT,
  rate: 1,
  reading: { start: part.start, marks: part.pronunciations, expression: part.expression, softenExclamations: part.softenExclamations },
});

export class ReadingPlanDiffs {
  readonly store: ReadingPlanStore;
  readonly db: DatabaseSync;
  readonly cast: BookCast;
  readonly settings: ManagedTtsSettings;
  assertReplacementAuthorized?: (bookId: string) => void;
  constructor(store: ReadingPlanStore, cast: BookCast, settings: ManagedTtsSettings) {
    this.store = store;
    this.db = store.db;
    this.cast = cast;
    this.settings = settings;
    store.reusePreviousAnalysis = (manifest, plan) => this.reusePreviousAnalysis(manifest, plan);
  }
  // A final analysis can replace a progressive one after the reader already filled part of a chapter.
  // Only consider the preceding plan and never cross an explicit recast, replacement or cleanup.
  private reusePreviousAnalysis(target: Manifest, plan: Plan) {
    const previousId = this.store.previousPlan(plan);
    if (!previousId || target.parent_id || plan.origin === 'legacy' || this.store.audio.isReclaimed(target) ||
        this.db.prepare('SELECT 1 FROM tts_plan_inheritance WHERE cast_revision_id=?').get(target.cast_revision_id)) return;
    const source = this.db.prepare(`SELECT m.* FROM tts_audio_manifests m JOIN tts_reading_plans p ON p.id=m.plan_id
      WHERE m.plan_id=? AND m.book_id=? AND m.content_version=? AND m.content_hash=? AND m.chapter_ordinal=?
        AND p.chapter_hash=? AND p.analysis_revision_id<>? AND p.origin<>'legacy' AND m.state='active' AND m.format=?
      ORDER BY m.created_at DESC,m.rowid DESC LIMIT 1`).get(previousId, plan.book_id, plan.content_version,
        plan.content_hash, plan.chapter_ordinal, plan.chapter_hash, plan.analysis_revision_id, target.format) as Manifest | undefined;
    if (!source) return;
    const chapter = getChapter(this.db, plan.book_id, plan.chapter_ordinal);
    if (!chapter || chapter.contentHash !== plan.chapter_hash) return;
    const local = this.cast.manifestCast(target.id);
    const { published, assignments, accounts } = this.constraints(plan.book_id, target.cast_revision_id, undefined, local);
    if (!published || published.analysis_revision_id !== plan.analysis_revision_id) return;
    const { compatible } = this.inventory(chapter, source, accounts);
    const missing = new Set(this.db.prepare(`SELECT position FROM tts_manifest_entries
      WHERE manifest_id=? AND state='missing' AND skip=0`).all(target.id).map(row => row.position));
    const voices = new Map<string, Set<string>>();
    let copied = false;
    for (const part of plan.parts) {
      if (!missing.has(part.position)) continue;
      const from = this.store.key(source, part);
      const clip = this.store.audio.lookup(from);
      if (!clip?.actual_voice_id) continue;
      const logical = (part.character_id && assignments.get(part.character_id)) ?? published.narration_voice_id;
      const role = JSON.stringify([part.character_id, logical]);
      let allowed = voices.get(role);
      if (!allowed) {
        const filter = part.character_id ? this.cast.tags.memberFilter(local ? target.id : target.cast_revision_id,
          part.character_id, logical) : undefined;
        const candidates = this.settings.resolveTarget(logical, { admin: true, format: DEFAULT_FORMAT })?.candidates ?? [];
        allowed = new Set(candidates.filter(c => {
          if (!filter) return true;
          const voice = this.settings.getRoutingVoice(c.voice.id);
          const account = accounts.get(c.account.id);
          if (!voice || !account) return false;
          const model = 'model' in account.connection ? account.connection.model : undefined;
          return filter(voice, account.local || !!account.free || ttsModelBilling(voice.provider, model) === 'free');
        }).map(c => c.voice.id));
        voices.set(role, allowed);
      }
      if (!allowed.has(clip.actual_voice_id) || !compatible(part, clip)) continue;
      if (this.store.audio.copyPart(from, this.store.key(target, part), false)) copied = true;
    }
    if (copied) this.store.audio.markComplete(physical(target));
  }
  recoverAnalysisInventory() {
    if (this.db.prepare('SELECT 1 FROM tts_plan_schema WHERE version=4').get()) return;
    const targets = this.db.prepare(`SELECT m.* FROM tts_audio_manifests m
      JOIN book_cast_revisions r ON r.book_id=m.book_id AND r.id=m.cast_revision_id AND r.state='published'
      JOIN tts_plan_heads h ON h.book_id=m.book_id AND h.plan_id=m.plan_id AND h.generation>1
      JOIN books b ON b.id=m.book_id AND b.content_version=m.content_version AND b.content_hash=m.content_hash
      WHERE m.state='active' AND m.parent_id IS NULL AND m.format=?
        AND EXISTS(SELECT 1 FROM tts_manifest_entries e WHERE e.manifest_id=m.id AND e.state='missing' AND e.skip=0)
        AND NOT EXISTS(SELECT 1 FROM tts_audio_manifests s WHERE s.parent_id=m.id AND s.state='staging')`)
      .all(DEFAULT_FORMAT) as Manifest[];
    let failed = false;
    for (const target of targets) {
      try {
        if (this.cast.publishedToken(target.book_id)?.cast_revision_id !== target.cast_revision_id) continue;
        atomic(this.db, () => this.reusePreviousAnalysis(target, this.store.load(target.plan_id)));
      } catch {
        failed = true;
        console.warn('[private-bookshelf] could not restore compatible chapter audio, will retry on restart');
      }
    }
    if (!failed) this.db.prepare("INSERT OR IGNORE INTO tts_plan_schema VALUES (4,datetime('now'))").run();
  }
  replacementGrants(bookId: string) {
    if (!this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='ai_book_grants'").get()) return undefined;
    return digest(this.db.prepare('SELECT account_id,target_hash FROM ai_book_grants WHERE book_id=? ORDER BY account_id').all(bookId));
  }
  snapshot(bookId: string): Snapshot {
    const book = getBookContentIdentity(this.db, bookId);
    if (!book) throw new PlanConflict('book_not_found', 404);
    const token = this.cast.publishedToken(bookId);
    const settings = this.settings;
    // Identity hashes deliberately exclude credentials and instantaneous quota/health.
    const config = digest([
      settings
        .listRoutingAccounts()
        .map((a) => [
          a.id,
          a.enabled,
          settings.canSendBook(bookId, a.id),
          a.maxChars,
          a.maxRenderedChars,
          a.maxRequestBytes,
          a.connection.provider,
          'model' in a.connection ? a.connection.model : null,
          a.speechMeters,
        ]),
      settings.listGroups(),
      settings.accounts().map((a) => a.voices.map((v) => settings.getRoutingVoice(v.id))),
    ]);
    return {
      ...book,
      ...this.store.drafts.heads(bookId),
      analysis_revision_id: this.store.ai.getCastAnalysis(bookId)?.id ?? null,
      cast_revision_id: token?.cast_revision_id ?? null,
      config,
    };
  }
  private row(id: string): DiffRow {
    const row = this.db.prepare('SELECT * FROM tts_plan_diffs WHERE id=?').get(id) as DiffRow | undefined;
    if (!row) throw stale();
    return row;
  }
  private objectSummary(m: Manifest | undefined) {
    if (!m) return digest([]);
    // Across plan revisions even a metadata-only change can invalidate the reuse decision.
    if (physical(m).manifest_id) return digest(this.objectParts(m));
    return digest(
      this.store.readySnapshot(m).map((p) => [p.source, p.start, p.end, p.hash, !!this.store.objectHash(m, p)]),
    );
  }
  private recordedClips(m: Manifest) {
    return new Map(this.store.audio.chapterClips(physical(m)).map(({ key, record }) => [keyOf(key), record]));
  }
  private objectParts(m: Manifest, recordings?: Map<string, SharedAudioRecord>): Record<string, string> {
    const rows = this.db.prepare(`SELECT s.source, s.start, s.end, s.hash, s.actual_voice_id, s.provider, s.role_key,
        s.account_id, s.inherited, s.voice_independent, e.part_digest, e.character_id, e.render_digest, e.model_key,
        e.applied_digest, e.unresolved_count, e.actual_voice_id AS entry_voice, e.provider AS entry_provider
      FROM shared_audio_segments s JOIN tts_manifest_entries e ON e.manifest_id = ? AND e.source = s.source
        AND e.start = s.start AND e.end = s.end AND e.state = 'ready' AND e.object_hash = s.hash
      WHERE s.chapter_id = ? ORDER BY e.position`).all(m.id, m.storage_chapter_id);
    return Object.fromEntries(rows.flatMap(({ source, start, end, ...dependencies }) => {
      const range = { source: source as ReadingPart['source'], start: Number(start), end: Number(end) };
      // A binding publication relinks the same objects as inherited inside the confirmation transaction.
      if (recordings) delete dependencies.inherited;
      const key = keyOf(range);
      const usable = recordings ? recordings.has(key) : this.store.audio.lookup(this.store.key(m, range));
      return usable ? [[key, digest(dependencies)]] : [];
    }));
  }
  private compatibleAdditions(before: Record<string, string>, current: Record<string, string>, allowed: Set<string>) {
    if (Object.entries(before).some(([key, value]) => current[key] !== value)) throw stale();
    const additions = Object.keys(current).filter((key) => before[key] === undefined);
    if (additions.some((key) => !allowed.has(key))) throw stale();
    return new Set(additions);
  }
  constraints(bookId: string, cast: string | null, characterId?: string | null, local?: ChapterCast) {
    const publication = cast ? this.cast.getAdmin(bookId).published : null;
    const published = publication && local ? { ...publication, ...local } : publication;
    if (cast && (!published || published.id !== cast)) throw stale();
    const assignments = new Map(published?.assignments?.map((a) => [a.character_id, a.voice_id]));
    const accounts = new Map(this.settings.listRoutingAccounts().map((a) => [a.id, a]));
    const targets = new Map<string, Array<Parameters<typeof prepareSpeech>[0]>>();
    const fits = (part: ReadingPart, text: string) => {
      if (!published || (characterId !== undefined && characterId !== part.character_id)) return true;
      const logical = (part.character_id && assignments.get(part.character_id)) ?? published.narration_voice_id;
      let options = targets.get(logical);
      if (!options) {
        const allowed = this.settings.resolveTarget(logical, { admin: true, format: DEFAULT_FORMAT })?.candidates ?? [];
        options = allowed.flatMap((c) => {
          const account = accounts.get(c.account.id);
          const voice = this.settings.getRoutingVoice(c.voice.id);
          if (!account || !voice || !this.settings.canSendBook(bookId, account.id)) return [];
          return [
            {
              provider: account.provider,
              voice,
              model: 'model' in account.connection ? account.connection.model : undefined,
              pronunciation: voice.pronunciation,
              maxOriginalChars: account.maxChars,
              maxRenderedChars: account.maxRenderedChars,
              maxRequestBytes: account.maxRequestBytes,
            },
          ];
        });
        targets.set(logical, options);
      }
      return options.length === 0 || options.some((o) => prepareSpeech(o, speechInput(part, text)));
    };
    return { fits, published, assignments, accounts };
  }
  private inventory(
    chapter: Chapter,
    manifest: Manifest | undefined,
    accounts = new Map(this.settings.listRoutingAccounts().map((a) => [a.id, a])),
  ) {
    const entries = manifest
      ? this.db.prepare('SELECT * FROM tts_manifest_entries WHERE manifest_id=?').all(manifest.id)
      : [];
    const byRange = new Map(entries.map((e) => [JSON.stringify([e.source, e.start, e.end]), e]));
    const prepare = (part: ReadingPart, id: string) => {
      const voice = this.settings.getRoutingVoice(id);
      const account = voice && accounts.get(voice.accountId);
      if (!voice || !account) return null;
      return prepareSpeech(
        {
          provider: account.connection.provider,
          model: 'model' in account.connection ? account.connection.model : undefined,
          voice,
          pronunciation: voice.pronunciation,
          maxOriginalChars: account.maxChars,
          maxRenderedChars: account.maxRenderedChars,
          maxRequestBytes: account.maxRequestBytes,
          meters: account.speechMeters,
        },
        speechInput(part, sourceText(chapter, part.source).slice(part.start, part.end)),
      );
    };
    const compatible = (part: PlanPart, clip: SharedAudioRecord) => {
      const entry = byRange.get(keyOf(part));
      if (
        !clip.actual_voice_id || entry?.part_digest !== part.part_digest ||
        entry.actual_voice_id !== clip.actual_voice_id || entry.provider !== clip.provider
      ) return false;
      const prepared = prepare(part, clip.actual_voice_id);
      return (
        prepared !== null &&
        clip.provider === prepared.provider &&
        entry.render_digest === prepared.renderDigest &&
        entry.applied_digest === prepared.appliedDigest &&
        entry.model_key === prepared.modelKey
      );
    };
    return { byRange, prepare, compatible };
  }
  // An immediate fill, a recovered job or a fallback voice may supply the final clip.
  // Validate the staged dialogue against its actual member, including a return to natural speech.
  private checkDialogue(m: Manifest, parts: PlanPart[]) {
    const chapter = getChapter(this.db, m.book_id, m.chapter_ordinal)!;
    const { compatible } = this.inventory(chapter, m);
    for (const part of parts) {
      if (part.character_id === null) continue;
      const clip = this.store.audio.lookup(this.store.key(m, part));
      if (clip && !compatible(part, clip)) throw stale();
    }
  }
  review(bookId: string, ordinal: number, base: Snapshot) {
    const source = this.store.base(bookId, ordinal);
    const current = base.cast_revision_id ? this.store.active(source, base.cast_revision_id) : undefined;
    const { fits } = this.constraints(bookId, base.cast_revision_id, undefined, current && this.cast.manifestCast(current.id));
    return this.store.compile(source, base.draft_id, true, fits);
  }
  private localCast(bookId: string, selection: DiffSelection, previous?: string | null) {
    if (selection.chapterCast) return selection.chapterCast;
    const local = previous ? this.cast.manifestCast(previous) : undefined;
    if (!local || !selection.reprocess?.revisionId) return local;
    // Preserve the entire independent cast, including characters absent from this revision.
    const bound = new Set(local.assignments.map(a => a.character_id));
    const published = this.cast.getAdmin(bookId).published!;
    for (const assignment of published.assignments) {
      if (!bound.has(assignment.character_id)) local.assignments.push(assignment);
    }
    return local;
  }
  // Only active versioned manifests provide a verified role for each exact recording.
  // A null ordinal denotes a missing listening position, undefined denotes the whole book.
  recordingOperations(bookId: string, base: Snapshot, recordings: RecordingTarget, ordinal?: number | null) {
    if (ordinal === null || !base.cast_revision_id) return [];
    const hasAudioJobs = Boolean(this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='audio_job_segments'").get());
    const rows = this.db.prepare(`SELECT m.chapter_ordinal FROM tts_audio_manifests m
      JOIN shared_audio_chapters c ON c.id=m.storage_chapter_id AND c.reclaimed=0
      WHERE m.book_id=? AND m.content_version=? AND m.content_hash=? AND m.cast_revision_id=?
        AND m.format=? AND m.state='active' AND (? IS NULL OR m.chapter_ordinal=?)
        AND NOT EXISTS (SELECT 1 FROM shared_audio_reclaims r WHERE r.book_id=m.book_id
          AND r.content_version=m.content_version AND r.chapter_ordinal=m.chapter_ordinal)
        AND (
          EXISTS (SELECT 1 FROM tts_manifest_entries e JOIN shared_audio_segments s
            ON s.chapter_id=c.id AND s.source=e.source AND s.start=e.start AND s.end=e.end AND s.hash=e.object_hash
            WHERE e.manifest_id=m.id AND e.state='ready' AND e.character_id IS ?)
          ${hasAudioJobs ? `OR EXISTS (SELECT 1 FROM audio_job_segments s JOIN audio_jobs j ON j.id=s.job_id
            WHERE j.book_id=m.book_id AND j.content_version=m.content_version AND j.analysis_revision_id=?
              AND j.cast_revision_id=m.cast_revision_id AND j.status IN ('queued','running','waiting','paused')
              AND s.ordinal=m.chapter_ordinal AND s.completed=0 AND s.character_id IS ?)` : ''}
        )
      ORDER BY m.chapter_ordinal`).all(bookId, base.content_version, base.content_hash, base.cast_revision_id,
        DEFAULT_FORMAT, ordinal ?? null, ordinal ?? null, recordings.character_id,
        ...(hasAudioJobs ? [base.analysis_revision_id, recordings.character_id] : []));
    const constraints = this.constraints(bookId, base.cast_revision_id, recordings.character_id);
    const selection: DiffSelection = { purpose: 'regenerate', publishedOnly: true, character_id: recordings.character_id, recordings };
    return rows.map(r => this.compare(bookId, Number(r.chapter_ordinal), base, selection, constraints))
      .filter(op => op.replace.length > 0);
  }

  private pendingRecordingKeys(bookId: string, base: Snapshot, ordinal: number, characterId: string | null) {
    if (!this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='audio_job_segments'").get()) return new Set<string>();
    const rows = this.db.prepare(`SELECT s.source, s.start, s.end FROM audio_job_segments s JOIN audio_jobs j ON j.id=s.job_id
      WHERE j.book_id=? AND j.content_version=? AND j.analysis_revision_id=?
        AND j.status IN ('queued','running','waiting','paused')
        AND (s.completed=1 OR (j.owner IS NOT NULL AND j.attempt_started=1 AND j.attempt_work_key IS NOT NULL))
        AND s.ordinal=? AND s.character_id IS ?`)
      .all(bookId, base.content_version, base.analysis_revision_id, ordinal, characterId);
    return new Set(rows.map((row) => keyOf({ source: row.source as ReadingPart['source'], start: Number(row.start), end: Number(row.end) })));
  }
  private compare(bookId: string, ordinal: number, base: Snapshot, selection: DiffSelection,
    constraints?: ReturnType<ReadingPlanDiffs['constraints']>): Compare {
    const b = this.store.base(bookId, ordinal);
    const chapter = getChapter(this.db, bookId, ordinal)!;
    const cast = base.cast_revision_id;
    const previous = cast ? this.store.active(b, cast) : undefined;
    const { recordings } = selection;
    const local = this.localCast(bookId, selection, previous?.id);
    const { fits, published, assignments, accounts } = constraints ?? this.constraints(bookId, cast, selection.character_id, local);
    const initial = this.store.head(b);
    // Regeneration follows the published plan, including a rollback before the first cast manifest.
    const publishedId = selection.publishedOnly && (previous?.plan_id ?? initial?.plan_id);
    const current = publishedId ? this.store.load(publishedId) : undefined;
    if (recordings && (!previous || !current || current.origin === 'legacy' || initial?.plan_id !== current.id)) throw stale();
    const target =
      current && current.origin !== 'legacy' && (previous || current.analysis_revision_id === base.analysis_revision_id)
        ? current
        : this.store.compile(b, selection.publishedOnly || selection.reprocess ? null : base.draft_id, false, fits,
          selection.reprocess?.revisionId);
    if (cast && target.analysis_revision_id !== base.analysis_revision_id)
      throw new PlanConflict('chapter_analysis_pending');
    const clips = recordings && previous ? this.recordedClips(previous) : undefined;
    const beforeParts = previous?.plan_id === target.id && physical(previous).manifest_id
      ? this.objectParts(previous, clips) : undefined;
    const result: Compare = {
      ordinal,
      planId: target.id,
      generation: initial?.generation ?? 0,
      previous: previous?.id ?? null,
      before: beforeParts ? digest(beforeParts) : this.objectSummary(previous),
      beforeParts,
      reuse: [],
      missing: [],
      replace: [],
      retire: 0,
      chars: 0,
      skip: [],
      unresolved: 0,
      independent: [],
      estimates: {},
      unknown: 0,
    };
    if (!cast || !published) return result;
    const originals = previous && !recordings ? this.store.readySnapshot(previous) : [];
    const group = recordings && this.settings.getRoutingGroup(recordings.voice_id);
    const sameVoices = new Set(group ? group.members.map(m => m.voiceId) : [recordings?.voice_id]);
    const oldKeys = new Set(originals.map(keyOf));
    const { byRange, prepare, compatible } = this.inventory(chapter, previous, accounts);
    const pending = recordings ? this.pendingRecordingKeys(bookId, base, ordinal, recordings.character_id) : undefined;
    const frozen = recordings && selection.recordingRanges
      ? new Set(selection.recordingRanges.find(range => range.ordinal === ordinal)?.keys ?? []) : undefined;
    for (const p of target.parts) {
      const key = keyOf(p);
      const old = byRange.get(key);
      const selected = selection.character_id === undefined || p.character_id === selection.character_id;
      const force = selected && selection.purpose === 'regenerate';
      const text = sourceText(chapter, p.source).slice(p.start, p.end);
      const prior = clips ? clips.get(key) : previous && this.store.audio.lookup(this.store.key(previous, p));
      if (recordings) {
        // A rebased retry keeps the exact target set frozen by the original task.
        if (frozen && !frozen.has(key)) {
          (prior ? result.reuse : result.skip).push(p.position);
          continue;
        }
        // Never fill a gap or reinterpret another role's original render using today's settings.
        // A matching pending segment is part of the fixed recording target even before it has a stored clip.
        if ((!prior && !pending?.has(key)) || !selected) {
          (prior ? result.reuse : result.skip).push(p.position);
          continue;
        }
        if (prior?.actual_voice_id && sameVoices.has(prior.actual_voice_id)) {
          result.reuse.push(p.position);
          continue;
        }
      }
      // A same-plan voice command can preserve an untouched title from before render metadata.
      // Dialogue always requires proof, even when the plan and original range are unchanged.
      const keepTitle =
        selection.publishedOnly && !selected && previous?.plan_id === target.id && p.source === 'heading' &&
        old?.render_digest === null && old.applied_digest === null && old.model_key === null;
      if (!force && !selection.reprocess && !prior && old?.part_digest === p.part_digest && old.state === 'missing')
        result.skip.push(p.position);
      else if (!force && prior && (keepTitle || compatible(p, prior)))
        result.reuse.push(p.position);
      else if (!selected) {
        if (prior || originals.some((q) => q.source === p.source && q.start < p.end && q.end > p.start))
          throw new PlanConflict('range_dependency');
        result.skip.push(p.position);
      } else {
        const logical = recordings?.voice_id ?? (p.character_id && assignments.get(p.character_id)) ?? published.narration_voice_id;
        if (selection.character_id && logical === (local?.narration_voice_id ?? published.narration_voice_id)) {
          result.independent.push(p.position);
        }
        (prior ? result.replace : result.missing).push(p.position);
        result.chars += [...text].length;
        const eligible =
          this.settings
            .resolveTarget(logical, { admin: true, format: DEFAULT_FORMAT })
            ?.candidates.filter((c) => this.settings.canSendBook(bookId, c.account.id)) ?? [];
        if (recordings && !eligible.length) throw new PlanConflict('voice_unavailable');
        const candidates = eligible.map((c) => prepare(p, c.voice.id)).filter((c): c is Prepared => !!c);
        if (eligible.length && !candidates.length) throw new PlanConflict('speech_too_long', 422);
        result.unresolved += candidates.length
          ? Math.max(...candidates.map((c) => c.unresolved.length))
          : p.pronunciations.length;
        if (
          !candidates.length ||
          candidates.some((c) => !c.estimates.some((e) => e.unit !== 'requests' && e.amount !== null))
        )
          result.unknown++;
        const units = new Set(
          candidates.flatMap((c) => c.estimates.filter((e) => e.amount !== null).map((e) => e.currency ?? e.unit)),
        );
        for (const unit of units) {
          const amounts = candidates
            .map((c) => c.estimates.find((e) => (e.currency ?? e.unit) === unit)?.amount)
            .filter((amount): amount is number => amount != null);
          const total = (result.estimates[unit] ??= { unit, min: 0, max: 0, incomplete: false });
          total.incomplete ||= amounts.length !== candidates.length;
          total.min += amounts.length === candidates.length ? Math.min(...amounts) : 0;
          total.max += Math.max(...amounts);
        }
      }
      oldKeys.delete(key);
    }
    result.retire = oldKeys.size;
    return result;
  }
  preview(admin: User, bookId: string, selection: Selection) {
    const base = this.snapshot(bookId);
    const { start, end, character_id, chapterCast } = selection;
    if (selection.reprocess && (start !== end || chapterCast || (!base.cast_revision_id && !selection.reprocess.revisionId) ||
      Boolean(selection.reprocess.revisionId) === Boolean(selection.publishedOnly))) throw invalid();
    if (chapterCast && (!base.cast_revision_id || start !== end || selection.purpose !== 'regenerate' ||
      character_id !== undefined || selection.publishedOnly)) throw invalid();
    const count = Number(this.db.prepare('SELECT count(*) n FROM chapters WHERE book_id=?').get(bookId)?.n);
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 1 ||
      end < start ||
      end > count ||
      !['migrate', 'regenerate'].includes(selection.purpose)
    )
      throw invalid();
    if (character_id != null && !this.cast.getAdmin(bookId).characters.some((c) => c.id === character_id))
      throw new PlanConflict('invalid_character', 400);
    if (selection.reprocess?.revisionId) {
      selection = { ...selection, reprocess: { ...selection.reprocess, grants: this.replacementGrants(bookId) } };
    }
    const operations: Compare[] = [];
    for (let ordinal = start; ordinal <= end; ordinal++)
      operations.push(this.compare(bookId, ordinal, base, selection));
    const diff_id = randomUUID();
    const expires_at = Date.now() + 15 * 60_000;
    this.db
      .prepare(`INSERT INTO tts_plan_diffs(id,book_id,created_by,base_json,target_json,operations_json,status,expires_at)
      VALUES(?,?,?,?,?,?,'preview',?)`)
      .run(
        diff_id,
        bookId,
        admin.id,
        JSON.stringify(base),
        JSON.stringify(selection),
        JSON.stringify(operations),
        expires_at,
      );
    return {
      diff_id,
      expires_at,
      chapters: operations.map((op) => ({
        chapter_ordinal: op.ordinal,
        reuse: op.reuse.length,
        replace: op.replace.length,
        missing: op.missing.length,
        retire: op.retire,
        chars: op.chars,
        estimates: Object.values(op.estimates),
        unknown_estimates: op.unknown,
      })),
      estimated_chars: operations.reduce((n, o) => n + o.chars, 0),
      unresolved_count: operations.reduce((n, o) => n + o.unresolved, 0),
    };
  }
  private validate(row: DiffRow, op: Compare, checkObjects: boolean, current = this.snapshot(row.book_id)) {
    const base = JSON.parse(row.base_json) as Snapshot;
    const plan = this.store.load(op.planId);
    if (row.status === 'running' && current.dictionary_revision_id === plan.dictionary_revision_id)
      base.dictionary_revision_id = current.dictionary_revision_id;
    if (
      Object.keys(base).some((k) => base[k as keyof Snapshot] !== current[k as keyof Snapshot]) ||
      (this.store.head(plan)?.generation ?? 0) !== op.generation
    )
      throw stale();
    const selection = JSON.parse(row.target_json) as DiffSelection;
    if (selection.reprocess?.revisionId) {
      if (selection.reprocess.grants !== this.replacementGrants(row.book_id)) throw stale();
      this.assertReplacementAuthorized?.(row.book_id);
    }
    if (checkObjects && !selection.publishedOnly) {
      const { fits } = this.constraints(row.book_id, base.cast_revision_id, selection.character_id,
        this.localCast(row.book_id, selection, op.previous));
      const reviewed = this.store.compile(plan, selection.reprocess ? null : base.draft_id, true, fits,
        selection.reprocess?.revisionId);
      if (reviewed.input_digest !== plan.input_digest) throw stale();
    }
    const previous = base.cast_revision_id ? this.store.active(plan, base.cast_revision_id) : undefined;
    if ((previous?.id ?? null) !== op.previous ||
        (selection.recordings && (!previous || this.store.audio.isReclaimed(physical(previous))))) throw stale();
    let additions: Set<string> | undefined;
    if (checkObjects) {
      if (previous?.plan_id === plan.id && op.beforeParts) {
        const clips = selection.recordings ? this.recordedClips(previous) : undefined;
        additions = this.compatibleAdditions(op.beforeParts, this.objectParts(previous, clips),
          new Set(op.skip.map((position) => keyOf(plan.parts[position]!))));
      } else if (op.before !== this.objectSummary(previous)) throw stale();
    }
    return { base, previous, plan, additions };
  }
  apply(admin: User, bookId: string, diffId: string, jobs: AudioJobs, existingJobId?: string) {
    return atomic(this.db, () => {
      const row = this.row(diffId);
      if (row.created_by !== admin.id || row.book_id !== bookId) throw stale();
      if (row.status === 'running' || row.status === 'published') return { job_id: row.job_id };
      if (row.status !== 'preview' || row.expires_at <= Date.now()) throw stale();
      const targets: Array<{ ordinal: number; manifest_id: string }> = [];
      const operations = JSON.parse(row.operations_json) as Compare[];
      const selection = JSON.parse(row.target_json) as DiffSelection;
      const current = this.snapshot(bookId);
      const validated = operations.map((op) => this.validate(row, op, true, current));
      for (const [i, op] of operations.entries()) {
        const { base, plan, previous, additions } = validated[i];
        if (!base.cast_revision_id) {
          if (!selection.reprocess)
            this.store.drafts.publish(bookId, op.ordinal, base.draft_id, base.dictionary_revision_id);
          this.store.advance(plan);
          continue;
        }
        if (previous?.plan_id === plan.id && !op.replace.length && !op.missing.length) continue;
        const m = this.store.createManifest(plan, base.cast_revision_id, 'staging', op.previous);
        const local = selection.chapterCast;
        if (local) {
          const speakers = new Set(plan.parts.flatMap(p => p.character_id ? [p.character_id] : []));
          if (local.assignments.length !== speakers.size || !local.assignments.every(a => a.voice_id && speakers.delete(a.character_id))) throw invalid();
          this.db.prepare('INSERT INTO tts_manifest_cast VALUES(?,?,?)')
            .run(m.id, local.narration_voice_id, JSON.stringify(local.assignments));
          this.cast.captureAutomatic(this.cast.getAdmin(bookId), m.id, local.assignments);
        } else if (previous) {
          this.cast.copyManifestCast(previous.id, m.id, selection.recordings);
          if (selection.reprocess?.revisionId) this.extendLocalCast(m, plan, selection);
        }
        const skip = this.db.prepare('UPDATE tts_manifest_entries SET skip=? WHERE manifest_id=? AND position=?');
        for (const position of op.reuse) {
          const part = plan.parts[position];
          if (!previous || !this.store.audio.copyPart(this.store.key(previous, part), this.store.key(m, part), false))
            throw stale();
          skip.run(1, m.id, position);
        }
        for (const position of op.skip) skip.run(1, m.id, position);
        for (const position of op.independent) skip.run(2, m.id, position);
        if (op.replace.length || op.missing.length) targets.push({ ordinal: op.ordinal, manifest_id: m.id });
        else this.publish(row, op, m, plan, previous, additions);
      }
      const job_id = targets.length
        ? (existingJobId ? jobs.rebasePlanDiff(admin, existingJobId, bookId, diffId, targets, !!selection.recordings).id
          : jobs.queuePlanDiff(admin, bookId, diffId, targets, !!selection.recordings).id)
        : (existingJobId ? jobs.completePlanRebase(existingJobId).id : null);
      this.db
        .prepare('UPDATE tts_plan_diffs SET status=?,job_id=? WHERE id=?')
        .run(job_id && targets.length ? 'running' : 'published', job_id, diffId);
      return { job_id };
    });
  }
  private publish(row: DiffRow, op: Compare, m: Manifest, plan: Plan, previous?: Manifest, additions?: Set<string>) {
    const skip = new Set(op.skip);
    for (const position of op.skip) {
      const part = plan.parts[position]!;
      if (previous && additions?.has(keyOf(part))) {
        const to = this.store.key(m, part);
        if (this.store.audio.lookup(to) || !this.store.audio.copyPart(this.store.key(previous, part), to, false)) throw stale();
        skip.delete(position);
      }
    }
    const selection = JSON.parse(row.target_json) as DiffSelection;
    this.checkDialogue(m, selection.recordings ? op.replace.map(position => plan.parts[position]!) : plan.parts);
    const keys = plan.parts.filter((p) => !skip.has(p.position)).map((p) => this.store.key(m, p));
    if (
      !keys.every((k) => selection.reprocess ? this.store.audio.verifiedObjectHash(k) : this.store.audio.lookup(k)) ||
      (!skip.size && !this.store.audio.markComplete(physical(m), keys))
    ) {
      throw new PlanConflict('storage_incomplete');
    }
    const base = JSON.parse(row.base_json) as Snapshot;
    if (!selection.publishedOnly && !selection.reprocess)
      this.store.drafts.publish(row.book_id, op.ordinal, base.draft_id, base.dictionary_revision_id);
    this.store.activate(m, previous);
  }
  check(jobId: string, diffId: string, chapter: AudioJobChapter, publish = false) {
    const row = this.row(diffId);
    if (!chapter.manifest_id || row.status !== 'running' || row.job_id !== jobId || row.book_id !== chapter.book_id)
      throw stale();
    const op = (JSON.parse(row.operations_json) as Compare[]).find((o) => o.ordinal === chapter.chapter_ordinal);
    if (!op || op.planId !== chapter.plan_revision_id) throw stale();
    const { plan, previous, additions } = this.validate(row, op, publish);
    if (publish) {
      const m = this.store.manifest(chapter.manifest_id);
      if (m.state !== 'staging' || m.plan_id !== plan.id || m.parent_id !== op.previous) throw stale();
      this.publish(row, op, m, plan, previous, additions);
      if (
        !this.db
          .prepare('SELECT 1 FROM audio_job_chapters WHERE job_id=? AND completed=0 AND ordinal<>?')
          .get(jobId, op.ordinal)
      ) {
        this.db.prepare("UPDATE tts_plan_diffs SET status='published' WHERE id=?").run(diffId);
      }
    }
  }
  discard(jobId: string, diffId: string) {
    for (const row of this.db.prepare('SELECT target_manifest_id FROM audio_job_chapters WHERE job_id=?').all(jobId)) {
      if (row.target_manifest_id) this.store.discardStage(String(row.target_manifest_id));
    }
    this.db
      .prepare(`UPDATE tts_plan_diffs SET status='canceled' WHERE id=? AND job_id=? AND status='running'`)
      .run(diffId, jobId);
  }

  /** Rebase a failed role-recording task onto the current publication while keeping its frozen target ranges. */
  rebaseRecordingsJob(admin: User, jobId: string, jobs: AudioJobs): AudioJobDto {
    return atomic(this.db, () => {
      const job = this.db.prepare('SELECT * FROM audio_jobs WHERE id=?').get(jobId) as {
        book_id: string; diff_id: string | null; requested_by: string;
      } | undefined;
      if (!job?.diff_id || job.requested_by !== admin.id) throw stale();
      const bookId = job.book_id;
      const previousDiff = this.row(job.diff_id);
      this.db.prepare('UPDATE tts_plan_diffs SET job_id = NULL WHERE id = ?').run(job.diff_id);
      const oldOperations = JSON.parse(previousDiff.operations_json) as Compare[];
      const oldSelection = JSON.parse(previousDiff.target_json) as DiffSelection;
      const oldRecordings = oldSelection.recordings;
      if (!oldRecordings) throw stale();
      const frozen: FrozenRange[] = [];
      for (const op of oldOperations) {
        const plan = this.store.load(op.planId);
        const keys = [...op.replace, ...op.missing]
          .map(position => plan.parts[position])
          .filter((part): part is PlanPart => Boolean(part))
          .map(keyOf);
        if (keys.length) frozen.push({ ordinal: op.ordinal, keys: [...new Set(keys)] });
      }
      const base = this.snapshot(bookId);
      const cast = this.cast.getAdmin(bookId);
      if (!base.cast_revision_id || !cast.published) throw new BookCastError(cast.reason ?? 'cast_changed');
      const { character_id } = oldRecordings;
      const voice_id = character_id === null ? cast.published.narration_voice_id
        : cast.published.assignments.find(assignment => assignment.character_id === character_id)?.voice_id
          ?? cast.published.narration_voice_id;
      const recordings = { character_id, voice_id };
      const selection: DiffSelection = {
        purpose: 'regenerate', publishedOnly: true, character_id, recordings,
        recordingRanges: frozen,
      };
      const constraints = this.constraints(bookId, base.cast_revision_id, character_id);
      const operations = frozen.map(range => this.compare(bookId, range.ordinal, base, selection, constraints))
        .filter(op => op.replace.length > 0 || op.missing.length > 0);
      const diff_id = randomUUID();
      const expires_at = Date.now() + 15 * 60_000;
      this.db.prepare(`INSERT INTO tts_plan_diffs(id,book_id,created_by,base_json,target_json,operations_json,status,expires_at)
        VALUES(?,?,?,?,?,?,'preview',?)`).run(diff_id, bookId, admin.id, JSON.stringify(base),
        JSON.stringify(selection), JSON.stringify(operations), expires_at);
      this.apply(admin, bookId, diff_id, jobs, jobId);
      const result = jobs.get(jobId);
      if (!result) throw stale();
      return result;
    });
  }
  private extendLocalCast(m: Manifest, plan: Plan, selection: DiffSelection) {
    const local = this.cast.manifestCast(m.id);
    if (!local) return;
    const speakers = new Set(plan.parts.map(p => p.character_id));
    for (const a of local.assignments) speakers.delete(a.character_id);
    const extras = this.localCast(m.book_id, selection, m.parent_id)!.assignments.filter(a => speakers.has(a.character_id));
    if (!extras.length) return;
    this.db.prepare('UPDATE tts_manifest_cast SET assignments_json=? WHERE manifest_id=?')
      .run(JSON.stringify([...local.assignments, ...extras]), m.id);
    this.db.prepare(`INSERT INTO automatic_cast_requirements
      SELECT book_id, ?, character_id, target_id, tags_json, language, free_only FROM automatic_cast_requirements
      WHERE publication_id=? AND character_id IN (SELECT value FROM json_each(?))`)
      .run(m.id, m.cast_revision_id, JSON.stringify(extras.map(a => a.character_id)));
  }
  startReplacement(input: AudioJobPlanReplacementStart) {
    const prev = this.store.manifest(input.chapter.manifest_id);
    const plan = this.store.load(prev.plan_id);
    if (prev.state !== 'active') throw stale();
    const next = this.store.createManifest(plan, prev.cast_revision_id, 'staging', prev.id);
    this.cast.copyManifestCast(prev.id, next.id);
    // While staging, save the predecessor dependencies in the snapshot field. Activation clears it.
    this.db.prepare('UPDATE tts_audio_manifests SET retained_ready_json = ? WHERE id = ?')
      .run(JSON.stringify(this.objectParts(prev)), next.id);
    const selected = new Set(input.anchors.map(keyOf));
    for (const part of plan.parts) {
      if (selected.has(keyOf(part))) continue;
      const from = this.store.key(prev, part);
      if (this.store.audio.lookup(from) && !this.store.audio.copyPart(from, this.store.key(next, part), false))
        throw stale();
    }
    return identity(next);
  }
  completeReplacement(input: AudioJobPlanReplacementPublication) {
    const prev = this.store.manifest(input.chapter.manifest_id);
    const next = this.store.manifest(input.target.manifest_id);
    if (
      next.parent_id !== prev.id ||
      prev.state !== 'active' ||
      next.state !== 'staging' ||
      prev.plan_id !== next.plan_id
    )
      return false;
    const selected = new Set(input.anchors.map(keyOf));
    const parts = this.store.load(next.plan_id).parts;
    if (!next.retained_ready_json) return false;
    const current = this.objectParts(prev);
    this.compatibleAdditions(JSON.parse(next.retained_ready_json), current,
      new Set(parts.map(keyOf).filter((key) => !selected.has(key))));
    for (const p of parts) {
      const key = keyOf(p);
      const to = this.store.key(next, p);
      const clip = this.store.audio.lookup(to);
      if (selected.has(key)) {
        if (!clip || clip.actual_voice_id !== input.actualVoiceId) return false;
      } else if (!clip && current[key] && !this.store.audio.copyPart(this.store.key(prev, p), to, false)) {
        return false;
      }
    }
    this.checkDialogue(next, parts);
    this.store.activate(next, prev);
    return true;
  }
  rollback(bookId: string, ordinal: number, generation: number, planId: string, manifestId: string | null) {
    const b = this.store.base(bookId, ordinal);
    const plan = this.store.load(planId);
    const token = this.cast.publishedToken(bookId);
    if (!sameBase(plan, b) || this.store.head(b)?.generation !== generation) throw stale();
    if (manifestId && token) {
      const m = this.store.manifest(manifestId);
      const active = this.store.active(b, token.cast_revision_id);
      if (
        !active ||
        active.parent_id !== m.id ||
        m.state !== 'retained' ||
        !m.retained_ready_json ||
        m.plan_id !== planId ||
        m.cast_revision_id !== token.cast_revision_id ||
        plan.analysis_revision_id !== token.analysis_revision_id ||
        !sameBase(b, m)
      )
        throw stale();
      for (const item of JSON.parse(m.retained_ready_json))
        if (this.store.audio.verifiedObjectHash(this.store.key(m, item)) !== item.hash) throw stale();
      this.store.activate(m, active);
    } else if (!manifestId && !token && this.store.previousPlan(b) === planId) {
      const chapter = getChapter(this.db, bookId, ordinal)!;
      const analysis = this.store.ai.getCastAnalysis(bookId);
      const expected = analysis?.completedChapterIds.includes(chapter.id) ? analysis.id : null;
      if (plan.analysis_revision_id !== expected || plan.origin === 'legacy') throw stale();
      this.store.advance(plan);
    } else throw stale();
    return { generation: generation + 1, plan_revision_id: planId, manifest_id: manifestId };
  }
}
