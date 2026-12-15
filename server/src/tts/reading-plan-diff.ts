import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { User } from '../types.ts';
import { getChapter, getBookContentIdentity } from '../db.ts';
import type {
  AudioJobChapter,
  AudioJobPlanReplacementStart,
  AudioJobPlanReplacementPublication,
  AudioJobs,
} from './audio-jobs.ts';
import type { BookCast } from './book-cast.ts';
import type { ManagedTtsSettings } from './managed-settings.ts';
import { DEFAULT_FORMAT } from './formats.ts';
import type { ReadingPart } from './reading-plan.ts';
import { prepareSpeech, type Prepared } from './prepare-speech.ts';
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
  type ReadingPlanStore,
} from './reading-plan-store.ts';

export type Selection = {
  start: number;
  end: number;
  purpose: 'migrate' | 'regenerate';
  character_id?: string | null;
  publishedOnly?: boolean;
};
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

export class ReadingPlanDiffs {
  readonly store: ReadingPlanStore;
  readonly db: DatabaseSync;
  readonly cast: BookCast;
  readonly settings: ManagedTtsSettings;
  constructor(store: ReadingPlanStore, cast: BookCast, settings: ManagedTtsSettings) {
    this.store = store;
    this.db = store.db;
    this.cast = cast;
    this.settings = settings;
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
          a.allowStorage,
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
    return digest(
      this.store.readySnapshot(m).map((p) => [p.source, p.start, p.end, p.hash, !!this.store.objectHash(m, p)]),
    );
  }
  private objectParts(m: Manifest): Record<string, string> {
    const rows = this.db.prepare(`SELECT s.source, s.start, s.end, s.hash, s.actual_voice_id, s.provider, s.role_key,
        s.account_id, s.inherited, s.voice_independent, e.part_digest, e.character_id, e.render_digest, e.model_key,
        e.applied_digest, e.unresolved_count
      FROM shared_audio_segments s JOIN tts_manifest_entries e ON e.manifest_id = ? AND e.source = s.source
        AND e.start = s.start AND e.end = s.end AND e.state = 'ready' AND e.object_hash = s.hash
      WHERE s.chapter_id = ?`).all(m.id, m.storage_chapter_id);
    return Object.fromEntries(rows.flatMap(({ source, start, end, ...dependencies }) => {
      const range = { source: source as ReadingPart['source'], start: Number(start), end: Number(end) };
      return this.store.audio.lookup(this.store.key(m, range)) ? [[keyOf(range), digest(dependencies)]] : [];
    }));
  }
  private compatibleAdditions(before: Record<string, string>, current: Record<string, string>, allowed: Set<string>) {
    if (Object.entries(before).some(([key, value]) => current[key] !== value)) throw stale();
    const additions = Object.keys(current).filter((key) => before[key] === undefined);
    if (additions.some((key) => !allowed.has(key))) throw stale();
    return new Set(additions);
  }
  private constraints(bookId: string, cast: string | null, characterId?: string | null) {
    const published = cast ? this.cast.getAdmin(bookId).published : null;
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
          if (!account || !voice || !account.allowStorage || !this.settings.canSendBook(bookId, account.id)) return [];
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
      return (
        options.length === 0 ||
        options.some((o) =>
          prepareSpeech(o, {
            text,
            rate: 1,
            format: DEFAULT_FORMAT,
            reading: { start: part.start, marks: part.pronunciations },
          }),
        )
      );
    };
    return { fits, published, assignments, accounts };
  }
  review(bookId: string, ordinal: number, base: Snapshot) {
    const { fits } = this.constraints(bookId, base.cast_revision_id);
    return this.store.compile(this.store.base(bookId, ordinal), base.draft_id, true, fits);
  }
  private compare(bookId: string, ordinal: number, base: Snapshot, selection: Selection): Compare {
    const b = this.store.base(bookId, ordinal);
    const chapter = getChapter(this.db, bookId, ordinal)!;
    const cast = base.cast_revision_id;
    const previous = cast ? this.store.active(b, cast) : undefined;
    const { fits, published, assignments, accounts } = this.constraints(bookId, cast, selection.character_id);
    // A voice regeneration command must never publish a pending correction.
    const target =
      selection.publishedOnly && previous && physical(previous).manifest_id
        ? this.store.load(previous.plan_id)
        : this.store.compile(b, selection.publishedOnly ? null : base.draft_id, false, fits);
    if (cast && target.analysis_revision_id !== base.analysis_revision_id)
      throw new PlanConflict('chapter_analysis_pending');
    const initial = this.store.head(b);
    const result: Compare = {
      ordinal,
      planId: target.id,
      generation: initial?.generation ?? 0,
      previous: previous?.id ?? null,
      before: this.objectSummary(previous),
      ...(previous?.plan_id === target.id && physical(previous).manifest_id && { beforeParts: this.objectParts(previous) }),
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
    const originals = previous ? this.store.readySnapshot(previous) : [];
    const oldKeys = new Set(originals.map(keyOf));
    const entries = previous
      ? this.db.prepare('SELECT * FROM tts_manifest_entries WHERE manifest_id=?').all(previous.id)
      : [];
    const byRange = new Map(entries.map((e) => [JSON.stringify([e.source, e.start, e.end]), e]));
    for (const p of target.parts) {
      const key = keyOf(p);
      const old = byRange.get(key);
      const selected = selection.character_id === undefined || p.character_id === selection.character_id;
      const force = selected && selection.purpose === 'regenerate';
      const text = sourceText(chapter, p.source).slice(p.start, p.end);
      const prior = previous && this.store.audio.lookup(this.store.key(previous, p));
      const prepare = (id: string) => {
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
          { text, format: DEFAULT_FORMAT, rate: 1, reading: { start: p.start, marks: p.pronunciations } },
        );
      };
      const prepared = prior?.actual_voice_id ? prepare(prior.actual_voice_id) : null;
      const compatible =
        old?.part_digest === p.part_digest &&
        prior &&
        prepared &&
        old.render_digest === prepared.renderDigest &&
        old.applied_digest === prepared.appliedDigest &&
        old.model_key === prepared.modelKey;
      if (!force && !prior && old?.part_digest === p.part_digest && old.state === 'missing')
        result.skip.push(p.position);
      else if (!force && (compatible || (selection.publishedOnly && prior && previous?.plan_id === target.id)))
        result.reuse.push(p.position);
      else if (!selected) {
        if (prior || originals.some((q) => q.source === p.source && q.start < p.end && q.end > p.start))
          throw new PlanConflict('range_dependency');
        result.skip.push(p.position);
      } else {
        if (
          selection.character_id &&
          (assignments.get(selection.character_id) ?? published.narration_voice_id) === published.narration_voice_id
        ) {
          result.independent.push(p.position);
        }
        (prior ? result.replace : result.missing).push(p.position);
        result.chars += [...text].length;
        const logical = (p.character_id && assignments.get(p.character_id)) ?? published.narration_voice_id;
        const eligible =
          this.settings
            .resolveTarget(logical, { admin: true, format: DEFAULT_FORMAT })
            ?.candidates.filter((c) => c.account.allowStorage && this.settings.canSendBook(bookId, c.account.id)) ?? [];
        const candidates = eligible.map((c) => prepare(c.voice.id)).filter((c): c is Prepared => !!c);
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
    const { start, end, character_id } = selection;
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
  private validate(row: DiffRow, op: Compare, checkObjects: boolean) {
    const base = JSON.parse(row.base_json) as Snapshot;
    const current = this.snapshot(row.book_id);
    const plan = this.store.load(op.planId);
    if (row.status === 'running' && current.dictionary_revision_id === plan.dictionary_revision_id)
      base.dictionary_revision_id = current.dictionary_revision_id;
    if (
      Object.keys(base).some((k) => base[k as keyof Snapshot] !== current[k as keyof Snapshot]) ||
      (this.store.head(plan)?.generation ?? 0) !== op.generation
    )
      throw stale();
    if (checkObjects && !JSON.parse(row.target_json).publishedOnly) {
      const selection = JSON.parse(row.target_json) as Selection;
      const { fits } = this.constraints(row.book_id, base.cast_revision_id, selection.character_id);
      const reviewed = this.store.compile(plan, base.draft_id, true, fits);
      if (reviewed.input_digest !== plan.input_digest) throw stale();
    }
    const previous = base.cast_revision_id ? this.store.active(plan, base.cast_revision_id) : undefined;
    if ((previous?.id ?? null) !== op.previous) throw stale();
    let additions: Set<string> | undefined;
    if (checkObjects) {
      if (previous?.plan_id === plan.id && op.beforeParts) {
        additions = this.compatibleAdditions(op.beforeParts, this.objectParts(previous),
          new Set(op.skip.map((position) => keyOf(plan.parts[position]!))));
      } else if (op.before !== this.objectSummary(previous)) throw stale();
    }
    return { base, previous, plan, additions };
  }
  apply(admin: User, bookId: string, diffId: string, jobs: AudioJobs) {
    return atomic(this.db, () => {
      const row = this.row(diffId);
      if (row.created_by !== admin.id || row.book_id !== bookId) throw stale();
      if (row.status === 'running' || row.status === 'published') return { job_id: row.job_id };
      if (row.status !== 'preview' || row.expires_at <= Date.now()) throw stale();
      const targets: Array<{ ordinal: number; manifest_id: string }> = [];
      const operations = JSON.parse(row.operations_json) as Compare[];
      const validated = operations.map((op) => this.validate(row, op, true));
      for (const [i, op] of operations.entries()) {
        const { base, plan, previous, additions } = validated[i];
        if (!base.cast_revision_id) {
          this.store.drafts.publish(bookId, op.ordinal, base.draft_id, base.dictionary_revision_id);
          this.store.advance(plan);
          continue;
        }
        if (previous?.plan_id === plan.id && !op.replace.length && !op.missing.length) continue;
        if (
          this.db
            .prepare(
              `SELECT 1 FROM tts_audio_manifests WHERE book_id=? AND chapter_ordinal=? AND cast_revision_id=? AND state='staging'`,
            )
            .get(bookId, op.ordinal, base.cast_revision_id)
        )
          throw new PlanConflict('regeneration_overlap');
        const m = this.store.createManifest(plan, base.cast_revision_id, 'staging', op.previous);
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
      const job_id = targets.length ? jobs.queuePlanDiff(admin, bookId, diffId, targets).id : null;
      this.db
        .prepare('UPDATE tts_plan_diffs SET status=?,job_id=? WHERE id=?')
        .run(job_id ? 'running' : 'published', job_id, diffId);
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
    const keys = plan.parts.filter((p) => !skip.has(p.position)).map((p) => this.store.key(m, p));
    if (
      !keys.every((k) => this.store.audio.lookup(k)) ||
      (!skip.size && !this.store.audio.markComplete(physical(m), keys))
    ) {
      throw new PlanConflict('storage_incomplete');
    }
    const base = JSON.parse(row.base_json) as Snapshot;
    if (!JSON.parse(row.target_json).publishedOnly)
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
  startReplacement(input: AudioJobPlanReplacementStart) {
    const prev = this.store.manifest(input.chapter.manifest_id);
    const plan = this.store.load(prev.plan_id);
    if (prev.state !== 'active') throw stale();
    const next = this.store.createManifest(plan, prev.cast_revision_id, 'staging', prev.id);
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
