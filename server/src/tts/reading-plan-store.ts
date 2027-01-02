import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { getAdminBook, getChapter, withImmediateTransaction } from '../db.ts';
import type { AiDialogue, AiJobs } from '../analysis/ai-jobs.ts';
import { readingInputs } from '../analysis/ai-provider.ts';
import { matchesReadingInput, saveReadingHint, withReadingHeading, type ReadingChunk } from '../analysis/reading-hints.ts';
import type { Chapter } from '../types.ts';
import { chapterId, segmentId } from './audio-identity.ts';
import { DEFAULT_FORMAT } from './formats.ts';
import { ReadingDrafts } from './reading-drafts.ts';
import { compileChapterPlan, hasGeneratedHeading, type ReadingPart, type ReadingPause, type ReadingRange } from './reading-plan.ts';
import { initReadingPlanSchema } from './reading-plan-schema.ts';
import type { SharedAudio, SharedAudioChapter } from './shared-audio.ts';
import type { BookCastPublication, BookCastRegenerationScope } from './book-cast.ts';

export class PlanConflict extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code = 'plan_changed', status = 409) {
    super(code);
    this.code = code;
    this.status = status;
  }
}
export type PlanPart = ReadingPart & { position: number; part_digest: string; text_hash: string };
export type PlanBase = { book_id: string; content_version: number; content_hash: string; chapter_ordinal: number };
export type Plan = PlanBase & {
  id: string;
  chapter_hash: string;
  analysis_revision_id: string | null;
  dictionary_revision_id: string | null;
  origin: 'rules' | 'ai' | 'legacy';
  parts: PlanPart[];
  expressionConflicts?: number[];
  // Editorial anchors are needed only in the draft review. Playback uses the pinned duration.
  pauses?: (ReadingPause & { conflict?: boolean })[];
  hintStatus?: string;
  input_digest: string;
};
export type Manifest = PlanBase & {
  id: string;
  plan_id: string;
  cast_revision_id: string;
  storage_chapter_id: string;
  format: string;
  state: 'staging' | 'active' | 'retained' | 'retired';
  parent_id: string | null;
  retained_ready_json: string | null;
};
export type Head = { plan_id: string; generation: number };
export type PlanTarget = { plan: Plan; manifest?: Manifest };
const RULES = 'reading-1';
const RETAIN_MS = 7 * 24 * 3600_000;
// Keep historical input digests for plans without expression data. Evidence changes
// affect review state, while audio compatibility uses the actual rendered request.
function expressionMetadata(p: ReadingPart) {
  if (!p.expression && !p.expressionOrigin && !p.expressionEvidence && !p.softenExclamations) return null;
  return { expression: p.expression, expressionOrigin: p.expressionOrigin, expressionEvidence: p.expressionEvidence,
    ...(p.softenExclamations && { softenExclamations: true }) };
}

export const digest = (input: unknown) => createHash('sha256').update(JSON.stringify(input)).digest('hex');
export const keyOf = ({ source, start, end }: ReadingRange) => JSON.stringify([source, start, end]);
export function physical(m: Manifest): SharedAudioChapter {
  const { book_id, content_version, chapter_ordinal, cast_revision_id } = m;
  const key = { book_id, content_version, chapter_ordinal, cast_revision_id };
  return m.storage_chapter_id === chapterId(key)
    ? key
    : { ...key, plan_revision_id: m.plan_id, manifest_id: m.id, format: m.format };
}
export const sourceText = (chapter: Chapter, source: string) => (source === 'text' ? chapter.text : chapter.title);
const baseArgs = (b: PlanBase) => [b.book_id, b.content_version, b.content_hash, b.chapter_ordinal] as const;
const whereBase = 'book_id=? AND content_version=? AND content_hash=? AND chapter_ordinal=?';
export function sameBase(a: PlanBase, b: PlanBase) {
  return (
    a.book_id === b.book_id &&
    a.content_version === b.content_version &&
    a.content_hash === b.content_hash &&
    a.chapter_ordinal === b.chapter_ordinal
  );
}
export function atomic<T>(db: DatabaseSync, fn: () => T): T {
  return db.isTransaction ? fn() : withImmediateTransaction(db, fn);
}

export class ReadingPlanStore {
  readonly db: DatabaseSync;
  readonly audio: SharedAudio;
  readonly drafts: ReadingDrafts;
  // Initial plans with delivery cues must respect the same provider byte limits as review.
  expressionLimits?: (bookId: string) => ((part: ReadingPart, text: string) => boolean) | undefined;
  reusePreviousAnalysis?: (manifest: Manifest, plan: Plan) => void;
  readonly ai: Pick<AiJobs, 'getCastAnalysis'>;
  readonly #headings = new Map<string, boolean>();
  #analysis?: {
    generation?: number;
    id: string;
    count: number;
    dialogue: Map<string, Array<{ start: number; end: number; characterId: string | null }>>;
  };
  constructor(db: DatabaseSync, audio: SharedAudio, ai: Pick<AiJobs, 'getCastAnalysis'>) {
    this.db = db;
    this.audio = audio;
    this.ai = ai;
    initReadingPlanSchema(db);
    db.exec(`CREATE TABLE IF NOT EXISTS tts_chapter_revisions (
      id TEXT PRIMARY KEY, book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      content_version INTEGER NOT NULL, chapter_ordinal INTEGER NOT NULL, chapter_hash TEXT NOT NULL,
      analysis_id TEXT NOT NULL, dialogue_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS tts_superseded_chapter_revisions (
      revision_id TEXT PRIMARY KEY REFERENCES tts_chapter_revisions(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS tts_chapter_revisions_latest ON tts_chapter_revisions
      (book_id,content_version,chapter_ordinal,chapter_hash,analysis_id);
    CREATE TABLE IF NOT EXISTS tts_plan_chapter_revisions (
      plan_id TEXT PRIMARY KEY REFERENCES tts_reading_plans(id) ON DELETE CASCADE,
      revision_id TEXT NOT NULL REFERENCES tts_chapter_revisions(id) ON DELETE CASCADE
    )`);
    this.drafts = new ReadingDrafts(db);
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='book_cast_revisions'").get()) this.registerLegacy();
  }

  base(bookId: string, ordinal: number): PlanBase {
    const row = this.db
      .prepare(`SELECT b.id book_id,b.content_version,b.content_hash,c.ordinal chapter_ordinal
      FROM books b JOIN chapters c ON c.book_id=b.id WHERE b.id=? AND c.ordinal=?`)
      .get(bookId, ordinal);
    if (!row) throw new PlanConflict('chapter_not_found', 404);
    return row as PlanBase;
  }
  head(b: PlanBase): Head | undefined {
    return this.db.prepare(`SELECT plan_id,generation FROM tts_plan_heads WHERE ${whereBase}`).get(...baseArgs(b)) as
      | Head
      | undefined;
  }
  active(b: PlanBase, castId: string): Manifest | undefined {
    return this.db
      .prepare(
        `SELECT * FROM tts_audio_manifests WHERE ${whereBase} AND cast_revision_id=? AND format=? AND state='active'`,
      )
      .get(...baseArgs(b), castId, DEFAULT_FORMAT) as Manifest | undefined;
  }
  manifest(id: string): Manifest {
    const row = this.db.prepare('SELECT * FROM tts_audio_manifests WHERE id=?').get(id) as Manifest | undefined;
    if (!row || row.state === 'retired') throw new PlanConflict();
    return row;
  }
  load(id: string): Plan {
    const row = this.db
      .prepare(`SELECT p.* FROM tts_reading_plans p JOIN books b ON b.id=p.book_id
      AND b.content_version=p.content_version AND b.content_hash=p.content_hash JOIN chapters c ON c.book_id=b.id
      AND c.ordinal=p.chapter_ordinal AND c.content_hash=p.chapter_hash WHERE p.id=?`)
      .get(id);
    if (!row) throw new PlanConflict();
    const parts = this.db
      .prepare('SELECT * FROM tts_reading_parts WHERE plan_id=? ORDER BY position')
      .all(id)
      .map(({ pronunciations_json, expression_json, pause_after_ms, ...rest }) => ({
        ...rest,
        ...(pause_after_ms != null && { pause_after_ms }),
        ...(expression_json ? JSON.parse(String(expression_json)) : {}),
        pronunciations: JSON.parse(String(pronunciations_json)),
      })) as PlanPart[];
    return { ...row, parts } as Plan;
  }
  registerLegacy(publication?: BookCastPublication) {
    const rows = this.db
      .prepare(`SELECT c.id, c.book_id,c.content_version,c.cast_revision_id,c.chapter_ordinal,b.content_hash,
      ch.content_hash chapter_hash, r.analysis_revision_id FROM shared_audio_chapters c JOIN books b ON b.id=c.book_id AND b.content_version=c.content_version
      JOIN chapters ch ON ch.book_id=b.id AND ch.ordinal=c.chapter_ordinal
      JOIN book_cast_revisions r ON r.id=c.cast_revision_id AND r.book_id=b.id AND r.state='published' AND r.content_hash=b.content_hash
      WHERE ${publication ? 'c.book_id=? AND c.cast_revision_id=? AND' : ''}
      NOT EXISTS (SELECT 1 FROM tts_audio_manifests m WHERE m.storage_chapter_id=c.id)
      AND NOT EXISTS (SELECT 1 FROM shared_audio_playback_snapshots s WHERE s.chapter_id=c.id)`)
      .all(...(publication ? [publication.book_id, publication.cast_revision_id] : []));
    for (const row of rows) {
      const b = row as PlanBase;
      const castId = String(row.cast_revision_id);
      if (row.id !== chapterId({ ...b, cast_revision_id: castId })) continue;
      atomic(this.db, () => {
        if (this.active(b, castId)) return;
        const plan = this.persist(
          b,
          String(row.chapter_hash),
          String(row.analysis_revision_id),
          null,
          'legacy',
          digest(['legacy', row.id]),
          [],
          [],
        );
        if (!this.head(b)) this.advance(plan);
        this.createManifest(plan, castId, 'active', null, true);
      });
    }
  }
  private persist(
    b: PlanBase,
    chapterHash: string,
    analysis: string | null,
    dictionary: string | null,
    origin: Plan['origin'],
    input: string,
    parts: PlanPart[],
    diagnostics: unknown[],
  ): Plan {
    const existing = this.db
      .prepare(`SELECT id FROM tts_reading_plans WHERE ${whereBase} AND input_digest=?`)
      .get(...baseArgs(b), input);
    if (existing) return this.load(String(existing.id));
    const id = randomUUID();
    this.db
      .prepare(`INSERT INTO tts_reading_plans (id,book_id,content_version,content_hash,chapter_ordinal,chapter_hash,
      analysis_revision_id,rules_version,dictionary_revision_id,input_digest,origin,diagnostics_json,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(
        id,
        ...baseArgs(b),
        chapterHash,
        analysis,
        RULES,
        dictionary,
        input,
        origin,
        JSON.stringify(diagnostics),
        Date.now(),
      );
    const insert =
      this.db.prepare(`INSERT INTO tts_reading_parts(plan_id,position,source,start,end,character_id,sentence_start,text_hash,pronunciations_json,part_digest,expression_json,pause_after_ms)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
    for (const p of parts) {
      const meta = expressionMetadata(p);
      insert.run(
        id,
        p.position,
        p.source,
        p.start,
        p.end,
        p.character_id,
        p.sentence_start,
        p.text_hash,
        JSON.stringify(p.pronunciations),
        p.part_digest,
        meta ? JSON.stringify(meta) : null,
        p.pause_after_ms ?? null,
      );
    }
    return this.load(id);
  }
  private heading(b: PlanBase) {
    const file = this.db
      .prepare('SELECT epub_hash FROM reading_files WHERE book_id=? AND content_hash=?')
      .get(b.book_id, b.content_hash);
    const key = JSON.stringify([b.book_id, b.content_version, b.content_hash, file?.epub_hash ?? null]);
    const cached = this.#headings.get(key);
    if (cached !== undefined) return cached;
    const result = hasGeneratedHeading(this.db, b.book_id);
    if (this.#headings.size >= 128) this.#headings.clear();
    this.#headings.set(key, result);
    return result;
  }
  // Saved analysis is independent of audio publication. Each immutable plan still
  // selects its own speaker map, including plans pinned by older sessions.
  saveRevision(b: PlanBase, analysisId: string, dialogue: AiDialogue[], reading: ReadingChunk[]) {
    const source = getChapter(this.db, b.book_id, b.chapter_ordinal);
    if (!source || !sameBase(b, this.base(b.book_id, b.chapter_ordinal))) throw new PlanConflict('content_changed');
    const chapter = withReadingHeading(this.db, b, { ...source, content_hash: source.contentHash });
    const id = randomUUID();
    const inputs = new Map(readingInputs(chapter).map(input => [input.index, input]));
    return atomic(this.db, () => {
      this.db.prepare('INSERT INTO tts_chapter_revisions VALUES(?,?,?,?,?,?,?)')
        .run(id, b.book_id, b.content_version, b.chapter_ordinal, chapter.contentHash, analysisId, JSON.stringify(dialogue));
      for (const chunk of reading) {
        const input = inputs.get(chunk.index);
        if (!input || !matchesReadingInput(chunk, input)) throw new PlanConflict('invalid_output');
        inputs.delete(chunk.index);
        saveReadingHint(this.db, 'analysis', { ...b, id, base_analysis_id: `inactive:${id}` }, chapter, chunk, { revision_id: id });
      }
      return id;
    });
  }
  latestRevisionId(b: PlanBase, analysisId: string | null): string | undefined {
    if (!analysisId) return;
    return this.db.prepare(`SELECT r.id FROM tts_chapter_revisions r
      JOIN books b ON b.id=r.book_id AND b.content_version=r.content_version
      JOIN chapters c ON c.book_id=b.id AND c.ordinal=r.chapter_ordinal AND c.content_hash=r.chapter_hash
      WHERE r.book_id=? AND r.content_version=? AND b.content_hash=? AND r.chapter_ordinal=? AND r.analysis_id=?
        AND NOT EXISTS (SELECT 1 FROM tts_superseded_chapter_revisions s WHERE s.revision_id=r.id)
      ORDER BY r.rowid DESC LIMIT 1`).get(...baseArgs(b), analysisId)?.id as string | undefined;
  }
  revisionId(planId?: string, analysisId?: string | null): string | undefined {
    if (!planId || analysisId === null) return;
    return this.db.prepare(`SELECT p.revision_id FROM tts_plan_chapter_revisions p
      JOIN tts_chapter_revisions r ON r.id=p.revision_id WHERE p.plan_id=?
      ${analysisId === undefined ? '' : 'AND r.analysis_id=?'}`)
      .get(planId, ...(analysisId === undefined ? [] : [analysisId]))?.revision_id as string | undefined;
  }
  revisionDialogue(planId: string, analysisId: string): AiDialogue[] | undefined {
    const row = this.db.prepare(`SELECT r.dialogue_json FROM tts_plan_chapter_revisions p
      JOIN tts_chapter_revisions r ON p.revision_id=r.id WHERE p.plan_id=? AND r.analysis_id=?`).get(planId, analysisId);
    if (row) return JSON.parse(String(row.dialogue_json));
  }
  // Keep the existing hint validator, supplement and manual annotation precedence.
  // Only the active chapter's hints are visible under the book-wide analysis ID.
  private switchHints(b: PlanBase, analysisId: string, from?: string, to?: string) {
    if (from === to) return;
    const move = this.db.prepare(`UPDATE tts_reading_hints SET base_analysis_id=? WHERE ${whereBase} AND base_analysis_id=?`);
    move.run(`inactive:${from ?? analysisId}`, ...baseArgs(b), analysisId);
    move.run(analysisId, ...baseArgs(b), `inactive:${to ?? analysisId}`);
  }
  compile(
    b: PlanBase,
    draft: string | null = null,
    preview = false,
    fits?: (part: ReadingPart, text: string) => boolean,
    replacementId?: string,
  ): Plan {
    const chapter = getChapter(this.db, b.book_id, b.chapter_ordinal);
    const book = getAdminBook(this.db, b.book_id);
    if (!chapter || !book || b.content_hash !== book.contentHash || b.content_version !== book.contentVersion)
      throw new PlanConflict('content_changed');
    const analysis = this.ai.getCastAnalysis(b.book_id);
    const analysisId = analysis?.completedChapterIds.includes(chapter.id) ? analysis.id : null;
    if (
      analysis &&
      analysisId &&
      (this.#analysis?.id !== analysisId || this.#analysis.generation !== analysis.generation || this.#analysis.count !== analysis.completedChapterIds.length)
    ) {
      const dialogue = new Map<string, Array<{ start: number; end: number; characterId: string | null }>>();
      for (const line of analysis.read().dialogue) {
        const lines = dialogue.get(line.chapterId) ?? [];
        lines.push(line);
        dialogue.set(line.chapterId, lines);
      }
      this.#analysis = { id: analysisId, generation: analysis.generation, count: analysis.completedChapterIds.length, dialogue };
    }
    const current = this.revisionId(this.head(b)?.plan_id, analysisId);
    const latest = this.latestRevisionId(b, analysisId);
    if (replacementId && replacementId !== latest) throw new PlanConflict('diff_stale');
    const revision = latest && this.db.prepare('SELECT id,dialogue_json FROM tts_chapter_revisions WHERE id=?').get(latest);
    const dialogue = revision ? JSON.parse(String(revision.dialogue_json)) as AiDialogue[]
      : analysisId ? (this.#analysis?.dialogue.get(chapter.id) ?? []) : [];
    const inputHints = () => this.drafts.input(b.book_id, b.chapter_ordinal, analysisId, draft);
    const hints = (() => {
      if (latest === current) return inputHints();
      // Read the latest saved analysis with the applicable annotations. The hint
      // namespace of the published plan remains intact until audio publication.
      this.db.exec('SAVEPOINT preview_chapter_hints');
      try {
        this.switchHints(b, analysisId!, current, latest);
        return inputHints();
      } finally {
        this.db.exec('ROLLBACK TO preview_chapter_hints; RELEASE preview_chapter_hints');
      }
    })();
    const heading = this.heading(b);
    if (!fits && dialogue.some(line => line.characterId)) fits = this.expressionLimits?.(b.book_id);
    const result = compileChapterPlan({
      ...hints,
      title: chapter.title,
      text: chapter.text,
      language: book.language,
      heading,
      dialogue,
      fits,
    });
    const parts = result.parts.map((part, position) => {
      const { source, start, end, character_id } = part;
      const text_hash = digest(sourceText(chapter, source).slice(start, end));
      const marks = part.pronunciations.map((m) => [m.start, m.end, m.pinyin, m.replacement]);
      return {
        ...part,
        position,
        text_hash,
        // Silence is added to the playback timeline, never to the cached voice object.
        part_digest: digest([source, start, end, character_id, text_hash, marks]),
      };
    });
    const origin = hints.status === 'ready' || hints.legacyReady ? 'ai' : 'rules';
    const input = digest([
      RULES,
      origin,
      book.language,
      chapter.contentHash,
      heading,
      analysisId,
      hints.dictionary_revision_id,
      parts.map((p) => {
        const meta = expressionMetadata(p);
        return [p.part_digest, p.sentence_start, p.pronunciations, ...(meta ? [meta] : []),
          ...(p.pause_after_ms ? [p.pause_after_ms] : [])];
      }),
      result.diagnostics,
      ...(revision ? [revision.id] : []),
      ...(hints.pauses?.length ? [hints.pauses] : []),
    ]);
    if (preview)
      return {
        ...b,
        id: input,
        parts,
        pauses: hints.pauses?.map(rule => ({ ...rule, ...(result.diagnostics.some(d =>
          d.code === 'pause_boundary_conflict' && d.source === rule.source && d.offset === rule.end) && { conflict: true }) })),
        expressionConflicts: result.diagnostics.filter(d => d.code === 'expression_boundary_conflict').map(d => d.offset),
        hintStatus: hints.status,
        origin,
        chapter_hash: chapter.contentHash,
        analysis_revision_id: analysisId,
        dictionary_revision_id: hints.dictionary_revision_id,
        input_digest: input,
      };
    return atomic(this.db, () => {
      if (!sameBase(this.base(b.book_id, b.chapter_ordinal), b)) throw new PlanConflict('content_changed');
      const plan = this.persist(
        b,
        chapter.contentHash,
        analysisId,
        hints.dictionary_revision_id,
        origin,
        input,
        parts,
        result.diagnostics,
      );
      if (revision) this.db.prepare('INSERT OR IGNORE INTO tts_plan_chapter_revisions VALUES(?,?)').run(plan.id, revision.id);
      return plan;
    });
  }
  previousPlan(b: PlanBase) {
    return this.db.prepare(`SELECT plan_id FROM tts_plan_history WHERE ${whereBase}`).get(...baseArgs(b))?.plan_id as
      | string
      | undefined;
  }
  advance(plan: Plan) {
    const previous = this.head(plan);
    if (plan.analysis_revision_id && previous?.plan_id !== plan.id) {
      const prior = this.revisionId(previous?.plan_id, plan.analysis_revision_id);
      const next = this.revisionId(plan.id);
      if (next || prior) this.switchHints(plan, plan.analysis_revision_id, prior, next);
    }
    if (previous && previous.plan_id !== plan.id)
      this.db
        .prepare(`INSERT INTO tts_plan_history
      (book_id,content_version,content_hash,chapter_ordinal,generation,plan_id) VALUES(?,?,?,?,?,?)
      ON CONFLICT(book_id,content_version,content_hash,chapter_ordinal) DO UPDATE SET
      generation=excluded.generation,plan_id=excluded.plan_id`)
        .run(...baseArgs(plan), previous.generation, previous.plan_id);
    this.db
      .prepare(`INSERT INTO tts_plan_heads (book_id,content_version,content_hash,chapter_ordinal,plan_id,generation)
      VALUES (?,?,?,?,?,1) ON CONFLICT(book_id,content_version,content_hash,chapter_ordinal)
      DO UPDATE SET plan_id=excluded.plan_id,generation=generation+1`)
      .run(...baseArgs(plan), plan.id);
  }
  createManifest(
    plan: Plan,
    castId: string,
    state: 'active' | 'staging',
    parent: string | null,
    legacy = false,
  ): Manifest {
    const id = randomUUID();
    const key = {
      book_id: plan.book_id,
      content_version: plan.content_version,
      chapter_ordinal: plan.chapter_ordinal,
      cast_revision_id: castId,
    };
    const storage = chapterId(
      legacy ? key : { ...key, plan_revision_id: plan.id, manifest_id: id, format: DEFAULT_FORMAT },
    );
    this.db
      .prepare(`INSERT INTO tts_audio_manifests(id,book_id,content_version,content_hash,chapter_ordinal,plan_id,cast_revision_id,
      format,storage_chapter_id,state,parent_id,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, ...baseArgs(plan), plan.id, castId, DEFAULT_FORMAT, storage, state, parent, Date.now());
    this.db
      .prepare(`INSERT INTO tts_manifest_entries(manifest_id,position,source,start,end,character_id,part_digest)
      SELECT ?,position,source,start,end,character_id,part_digest FROM tts_reading_parts WHERE plan_id=?`)
      .run(id, plan.id);
    return this.manifest(id);
  }
  inherit(next: BookCastPublication, previous?: BookCastPublication | null, scope?: BookCastRegenerationScope) {
    if (
      !previous ||
      previous.analysis_revision_id !== next.analysis_revision_id ||
      previous.content_version !== next.content_version
    )
      return;
    this.db
      .prepare(
        `INSERT OR IGNORE INTO tts_plan_inheritance(cast_revision_id,book_id,previous_id,scope_json) VALUES(?,?,?,?)`,
      )
      .run(next.cast_revision_id, next.book_id, previous.cast_revision_id, scope ? JSON.stringify(scope) : null);
    // The binding response already reports which inherited voices are stale. Link existing
    // published objects inside the cast publication transaction, without parsing a book.
    const prior = this.db
      .prepare(`SELECT m.plan_id FROM tts_audio_manifests m
      JOIN tts_plan_heads h ON h.plan_id=m.plan_id AND h.book_id=m.book_id AND h.chapter_ordinal=m.chapter_ordinal
      JOIN tts_reading_plans p ON p.id=m.plan_id AND p.origin<>'legacy'
      WHERE m.book_id=? AND m.content_version=? AND m.cast_revision_id=? AND m.state='active'
        AND m.format=? AND EXISTS(SELECT 1 FROM shared_audio_segments s WHERE s.chapter_id=m.storage_chapter_id)`)
      .all(next.book_id, next.content_version, previous.cast_revision_id, DEFAULT_FORMAT);
    for (const { plan_id } of prior) {
      const plan = this.load(String(plan_id));
      if (plan.analysis_revision_id !== next.analysis_revision_id || this.active(plan, next.cast_revision_id)) continue;
      this.inheritParts(this.createManifest(plan, next.cast_revision_id, 'active', null), plan);
    }
  }
  private inheritParts(m: Manifest, plan: Plan) {
    const seen = new Set<string>();
    let id = m.cast_revision_id;
    while (!seen.has(id)) {
      seen.add(id);
      const link = this.db
        .prepare('SELECT previous_id,scope_json FROM tts_plan_inheritance WHERE book_id=? AND cast_revision_id=?')
        .get(m.book_id, id);
      if (!link) return;
      const scope = link.scope_json ? (JSON.parse(String(link.scope_json)) as BookCastRegenerationScope) : null;
      id = String(link.previous_id);
      const previous = this.active(plan, id);
      if (!previous) {
        if (scope) return;
        continue;
      }
      if (previous.plan_id !== plan.id) return;
      const keys = [];
      for (const p of plan.parts) {
        const target = { ...physical(m), source: p.source, start: p.start, end: p.end };
        keys.push(target);
        if (
          scope &&
          m.chapter_ordinal >= scope.start &&
          m.chapter_ordinal <= scope.end &&
          (scope.character_id === undefined || scope.character_id === p.character_id)
        )
          continue;
        this.audio.copyPart({ ...physical(previous), source: p.source, start: p.start, end: p.end }, target, true);
      }
      if (keys.length && keys.every((k) => this.audio.lookup(k))) this.audio.markComplete(physical(m), keys);
      return;
    }
  }
  ensureCurrent(bookId: string, ordinal: number, castId?: string, expectedAnalysis?: string | null): PlanTarget {
    const b = this.base(bookId, ordinal);
    const existing = castId && this.active(b, castId);
    if (existing) {
      const plan = this.load(existing.plan_id);
      if (expectedAnalysis !== undefined && plan.analysis_revision_id !== expectedAnalysis)
        throw new PlanConflict('analysis_changed');
      return { plan, manifest: existing };
    }
    const head = this.head(b);
    const prior = head && this.load(head.plan_id);
    const plan =
      prior &&
      prior.origin !== 'legacy' &&
      (expectedAnalysis === undefined || prior.analysis_revision_id === expectedAnalysis)
        ? prior
        : this.compile(b);
    if (expectedAnalysis !== undefined && plan.analysis_revision_id !== expectedAnalysis)
      throw new PlanConflict('analysis_changed');
    if (!castId && prior) return { plan };
    return atomic(this.db, () => {
      if (!sameBase(b, this.base(bookId, ordinal))) throw new PlanConflict('content_changed');
      const current = this.head(b);
      if (current?.plan_id !== head?.plan_id && current?.plan_id !== plan.id) throw new PlanConflict();
      if (!current || current.plan_id !== plan.id) this.advance(plan);
      if (!castId) return { plan };
      const race = this.active(b, castId);
      if (race) return { plan: this.load(race.plan_id), manifest: race };
      const manifest = this.createManifest(plan, castId, 'active', null);
      this.inheritParts(manifest, plan);
      if (prior && prior.analysis_revision_id !== plan.analysis_revision_id) this.reusePreviousAnalysis?.(manifest, plan);
      return { plan, manifest };
    });
  }
  pinned(bookId: string, ordinal: number, planId: string, manifestId?: string | null, castId?: string): PlanTarget {
    const plan = this.load(planId);
    if (plan.book_id !== bookId || plan.chapter_ordinal !== ordinal) throw new PlanConflict();
    if (!manifestId) return { plan };
    const m = this.manifest(manifestId);
    if (!sameBase(plan, m) || m.plan_id !== planId || m.cast_revision_id !== castId) throw new PlanConflict();
    return { plan, manifest: m };
  }
  jobPlan(bookId: string, ordinal: number, castId: string, analysisId: string, manifestId?: string) {
    const target = manifestId
      ? this.pinned(bookId, ordinal, this.manifest(manifestId).plan_id, manifestId, castId)
      : this.ensureCurrent(bookId, ordinal, castId, analysisId);
    const { plan, manifest: m } = target;
    if (!m || plan.origin === 'legacy') return null;
    if (plan.analysis_revision_id !== analysisId || (m.state !== 'active' && m.state !== 'staging'))
      throw new PlanConflict();
    const flags = new Map(
      this.db
        .prepare('SELECT position,skip FROM tts_manifest_entries WHERE manifest_id=? AND skip<>0')
        .all(m.id)
        .map((r) => [r.position, r.skip] as const),
    );
    return {
      plan_revision_id: plan.id,
      manifest_id: m.id,
      format: m.format,
      parts: plan.parts.map(({ source, start, end, position, character_id }) => ({
        source,
        start,
        end,
        character_id,
        ...(m.state === 'staging' && flags.get(position) === 1 && { skip: true }),
        ...(flags.get(position) === 2 && { voice_independent: true }),
      })),
    };
  }
  readySnapshot(m: Manifest) {
    return this.db
      .prepare('SELECT source,start,end,hash FROM shared_audio_segments WHERE chapter_id=? ORDER BY source,start,end')
      .all(m.storage_chapter_id)
      .map((r) => ({
        source: r.source as ReadingRange['source'],
        start: Number(r.start),
        end: Number(r.end),
        hash: String(r.hash),
      }));
  }
  activate(m: Manifest, previous?: Manifest) {
    if (!this.db.isTransaction) throw new Error('Manifest publication requires a transaction');
    if (previous) {
      this.audio.invalidateWriters(physical(previous));
      const snapshot = this.readySnapshot(previous);
      this.db
        .prepare(
          `UPDATE tts_audio_manifests SET state='retained',protect_until=?,retained_ready_json=? WHERE id=? AND state='active'`,
        )
        .run(Date.now() + RETAIN_MS, JSON.stringify(snapshot), previous.id);
    }
    if (
      !this.db
        .prepare(`UPDATE tts_audio_manifests SET state='active',protect_until=NULL,retained_ready_json=NULL
      WHERE id=? AND state IN ('retained','staging')`)
        .run(m.id).changes
    )
      throw new PlanConflict('diff_stale');
    this.advance(this.load(m.plan_id));
  }
  key(m: Manifest, r: ReadingRange) {
    return { ...physical(m), source: r.source, start: r.start, end: r.end };
  }
  discardStage(id: string) {
    const row = this.db.prepare("SELECT * FROM tts_audio_manifests WHERE id=? AND state='staging'").get(id) as
      | Manifest
      | undefined;
    if (!row) return;
    this.db.prepare("UPDATE tts_audio_manifests SET state='retired' WHERE id=?").run(id);
    this.audio.releaseRetiredManifest(physical(row));
  }
  objectHash(m: Manifest, r: ReadingRange) {
    const key = this.key(m, r);
    if (!this.audio.lookup(key)) return null;
    return this.db.prepare('SELECT hash FROM shared_audio_segments WHERE id=?').get(segmentId(key))?.hash ?? null;
  }
}
